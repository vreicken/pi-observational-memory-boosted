import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	confirmedEvictionSpans,
	evictionRecordStats,
	foldLedger,
	omissionTargetIds,
	poolTokens,
	promotableObservations,
	rawTokensAfterIndex,
	resolveImminenceMargin,
	scanCoverage,
	scanReserveTokens,
	serializeSourceAddressedBranchEntries,
	splitCoverageRegions,
	sumSessionCost,
	unresolvedCliffs,
	type CoverageInterval,
	type Entry,
	type SplitCoverageRegions,
} from "../ledger/index.js";
import { listTopics, readJourney } from "../memory/paths.js";
import { estimateStringTokens } from "../tokens.js";
import { resolveLimits, sessionContextWindow } from "../config.js";
import { reserveTailMeasurement } from "../hooks/compaction-hook.js";
import type { Runtime } from "../runtime.js";
import { renderTimeline } from "../ui/timeline.js";

/**
 * The promotable-pool gate note (task 74c136eb): the drain gate is the FIRST hole (the coverage
 * watermark stops at it); it is an interior hole iff any interior hole exists — holes are
 * disjoint ascending, so the interior ones precede the tail. With NO hole at all (reachable
 * only through legacy/grandfathered markers that contribute no coverage — with no holes the
 * watermark is tipOrd and every coverage-contributing marker is promotable) the mass never
 * drains through the coverage gate, so the note says so instead of promising a drain.
 */
function drainGateNote(split: SplitCoverageRegions): string {
	if (split.interior.length > 0) {
		return "waits behind an interior coverage hole (drains when the region is covered — automatic dispatch, retry, or cliff)";
	}
	if (split.tail) {
		return "waits behind the unobserved tail (drains when the tail is observed or at the next cliff)";
	}
	return "waits behind a marker that contributes no coverage (legacy/grandfathered shape — no coverage-gated drain exists for it)";
}

export function registerStatusCommand(pi: ExtensionAPI, runtime: Runtime): void {
	pi.registerCommand("om:status", {
		description: "Show observational-memory status (workers, buffer, clocks)",
		handler: async (_args, ctx) => {
			if (!ctx.hasUI) return;
			if (!runtime.enabled) {
				ctx.ui.notify("om is off (use /om on to enable)", "info");
				return;
			}
			runtime.ensureConfig(ctx.cwd);
			const branch = ctx.sessionManager.getBranch() as Entry[];
			const folded = foldLedger(branch);
			// Window-aware limits, resolved against the CURRENT session model — the same chain the
			// observer trigger, footer gauges and compaction hook use, so the status display can
			// never disagree with what the clocks actually do.
			const window = sessionContextWindow(ctx);
			const { compactLimit, observeFloor, tail: resolvedTail } = resolveLimits(runtime.config, { contextWindow: window });
			// The imminence margin, resolved the SAME way the eviction flush resolves it (the scan
			// reserve moves as the blocking backlog moves — that is the honest display; the
			// coverage scan's holes include in-flight regions inherently — they committed nothing).
			const scanReserve = scanReserveTokens(branch) ?? reserveTailMeasurement(branch, resolvedTail);
			const imminenceMargin = resolveImminenceMargin(scanReserve, runtime.config.imminenceMarginPercent, window);
			// Engagement floor: window-aware limit resolution against the CURRENT session model (the
			// same chain the trigger, gauges and hook use). While the branch's total raw tokens sit
			// below the floor the observer clock is disengaged — this line shows the engagement
			// countdown instead of the chunk countdown (same stateless rawTotal the footer gauge uses).
			const rawTotal = rawTokensAfterIndex(branch, -1);
			const disengaged = rawTotal < observeFloor;
			const contextTokens = ctx.getContextUsage?.()?.tokens ?? null;
			const pool = poolTokens(folded.activeObservations);
			// Raw/promotable split (T4 display decision): the raw buffer can legitimately sit
			// above the consolidator's drain set while an unresolved hole gates the prefix —
			// shown explicitly, never used to gate anything.
			const promotable = promotableObservations(branch);
			// The coverage scan feeds BOTH the pool-gate note and the next-observer/hole lines below
			// (task 0f61db18's one scan; the tail/interior split is task 74c136eb's). Classification
			// reads `holes`, NOT `dispatchable` — an in-flight run has committed nothing, so a hole
			// it fully claims is still genuinely unobserved and still renders; the claim itself
			// stays visible in the observers/batch-in-flight lines. The TAIL (the hole touching the
			// branch tip) is the open end the tip lanes cover once thresholds are met; an INTERIOR
			// hole gates the drain, pools observations behind it and blocks legal compaction cuts —
			// the two states must not render alike.
			const scan = scanCoverage(branch, { inFlight: runtime.inFlightIntervals() });
			const split = splitCoverageRegions(scan.holes, scan.tipOrd);
			// The drain gate is the FIRST hole (the coverage watermark stops at it); it is an interior
			// hole iff any interior hole exists (holes are disjoint ascending, so the interior ones
			// precede the tail). When the pool sits above the promotable mass with NO hole at all,
			// the gate is a marker that contributes no coverage (legacy/grandfathered shapes) — those
			// never drain through the coverage gate, so the note says so instead of promising a drain.
			// (pool > promotable with zero holes is reachable only through such markers: with no holes
			// the watermark is tipOrd and every coverage-contributing marker is promotable.)
			const poolLines =
				pool === promotable.tokens
					? [
						`  pool: ${pool.toLocaleString()} tok (target ${runtime.config.poolTargetTokens.toLocaleString()}, consolidate at ${runtime.config.consolidateAtPoolTokens.toLocaleString()})`,
					]
					: [
						`  pool: ${pool.toLocaleString()} tok (target ${runtime.config.poolTargetTokens.toLocaleString()}, consolidate at ${runtime.config.consolidateAtPoolTokens.toLocaleString()})`,
						`  promotable: ${promotable.tokens.toLocaleString()} tok — ${(pool - promotable.tokens).toLocaleString()} tok ${drainGateNote(split)}`,
					];
			const topicCount = listTopics(runtime.memoryRoot).length;
			const journey = readJourney(runtime.memoryRoot);
			const { costUsd, runs } = sumSessionCost(ctx.sessionManager.getEntries() as Entry[]);
			// Counts ONLY omissions OM appended this process AND that actually landed on the branch
			// (confirmed against context_edit omissions keyed to recorded target ids) — pi's own
			// recovery omissions are indistinguishable on the branch and are never counted, and a
			// dispatch pi dropped wholesale (failed validation) is de-credited rather than reported.
			const confirmed = confirmedEvictionSpans(runtime.evictionRecords, omissionTargetIds(branch));
			const evictions = evictionRecordStats(confirmed);
			// Unresolved coverage cliffs, derived from branch state (never mutated — a re-observed
			// region flips this line automatically when its recorded marker supersedes the cliff).
			// Grandfathered cursor-era sessions only — new sessions never declare cliffs.
			const cliffs = unresolvedCliffs(branch);
			// Positional coverage display (task 0f61db18, split by task 74c136eb).
			// A region is fully claimed by the in-flight overlay iff no dispatchable interval
			// intersects it (valid: holes are disjoint and dispatchable ⊆ holes − overlay).
			const fullyClaimed = (region: CoverageInterval): boolean =>
				!scan.dispatchable.some((d) => d.fromOrd <= region.toOrd && d.toOrd >= region.fromOrd);
			// Same metric regionFromInterval (observer-trigger.ts) sizes a region on.
			const regionTokens = (region: CoverageInterval): number =>
				estimateStringTokens(
					serializeSourceAddressedBranchEntries(
						branch.slice(scan.sourceIndexes[region.fromOrd], scan.sourceIndexes[region.toOrd] + 1),
					).text,
				);
			const holeLine = (hole: CoverageInterval): string => {
				const from = branch[scan.sourceIndexes[hole.fromOrd]]?.timestamp ?? "the start";
				const to = branch[scan.sourceIndexes[hole.toOrd]]?.timestamp ?? "the tip";
				return `  coverage hole: ${from} to ${to} (~${regionTokens(hole).toLocaleString()} tok) — not yet observed; gates the drain (the hunter re-attempts oldest-first)${fullyClaimed(hole) ? " (observer in flight)" : ""}`;
			};
			// Interior holes render one line per region when ≤3, else one summary line — after the
			// next-observer line, before the `coverage gap:` lines (they are coverage-state issues
			// like gaps/cliffs, so they render on a DISengaged branch too, AC 4).
			const interiorLines: string[] =
				split.interior.length === 0
					? []
					: split.interior.length <= 3
						? split.interior.map(holeLine)
						: [
							`  coverage holes: ${split.interior.length} interior regions (~${split.interior.reduce((sum, hole) => sum + regionTokens(hole), 0).toLocaleString()} tok total) — not yet observed; gating the drain (the hunter re-attempts oldest-first)`,
						];

			// Batch composition (the region era of task 59dcd1f8's AC 13): region count per
			// in-flight multi-region batch. The in-flight count below still counts RUNS.
			const batchLines: string[] = [];
			for (const run of runtime.observersInFlight.values()) {
				if (run.intervals.length <= 1) continue;
				batchLines.push(`  batch in flight: ${run.intervals.length} regions as one batch`);
			}
			// The most recent multi-unit run's composition (nothing batched in flight right now).
			if (batchLines.length === 0 && runtime.lastObserverBatch) {
				batchLines.push(`  last batch: ${runtime.lastObserverBatch}`);
			}

			const lines = [
				`om status`,
				`  observers in flight: ${runtime.observersInFlight.size} / ${runtime.config.observerConcurrency}`,
				...batchLines,
				`  active observations: ${folded.activeObservations.length}`,
			// The next-observer line: the countdown stays on it while disengaged (AC 4 — and no tail
			// line then; the countdown IS the next-observer info). Engaged, the tail line is
			// deliberately non-alarming (an open tail is normal); interior holes render their own
			// lines below; a fully covered branch says so (the old `0 uncovered regions pending`
			// wording is dead).
				`  next observer: ${disengaged
					? `clock disengaged — engages at ${observeFloor.toLocaleString()} tok (${(observeFloor - rawTotal).toLocaleString()} to go)`
					: split.tail
						? `unobserved tail — ~${regionTokens(split.tail).toLocaleString()} tok (fires at the next settled turn)${fullyClaimed(split.tail) ? " (observer in flight)" : ""}`
						: split.interior.length > 0
							? `interior coverage hole dispatch — the hunter re-attempts oldest-first (fires at the next settled turn)`
							: `coverage current (the tail dispatches once new settled material reaches the floor)`}`,
				...interiorLines,
				...scan.gaps.map(
					(gap) =>
						`  coverage gap: ${branch[gap.fromIndex]?.timestamp ?? "the start"} to ${branch[gap.toIndex]?.timestamp ?? "the tip"} — attempts exhausted; retry available via /om:retry-obs`,
				),
				...(cliffs.length === 0
					? []
					: cliffs.map(
						(cliff) =>
							`  coverage cliff: covers ${cliff.coversUpToId} (from ${cliff.fromId ?? "start"}) — no observations; attempts exhausted; retry available via /om:retry-obs`,
					)),
				...poolLines,
				`  evictions: ${evictions.count.toLocaleString()} entr${evictions.count === 1 ? "y" : "ies"} omitted (~${evictions.tokens.toLocaleString()} tok projected-context freed)`,
				`  consolidator: ${runtime.consolidatorInFlight ? "running" : "idle"}`,
				`  last compaction wait: ${runtime.lastCompactionObserverWait ?? "n/a"}`,
				`  topic files: ${topicCount}`,
				`  journey: ${journey ? `~${estimateStringTokens(journey).toLocaleString()} / ${runtime.config.journeyTargetTokens.toLocaleString()} tok` : "none yet"}`,
				`  context: ${contextTokens != null ? contextTokens.toLocaleString() : "?"} / ${compactLimit.toLocaleString()} tok`,
				`  verbatim tail: ${resolvedTail.toLocaleString()} tok / imminence margin: ${imminenceMargin.toLocaleString()} tok (resolved)`,
				`  session cost: $${costUsd.toFixed(4)} (${runs} run${runs === 1 ? "" : "s"})`,
				runtime.lastWorkerError ? `  last error: ${runtime.lastWorkerError}` : `  last error: none`,
				"",
				renderTimeline(branch, runtime.config),
			];
			ctx.ui.notify(lines.join("\n"), "info");
		},
	});
}
