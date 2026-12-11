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
	sumSessionCost,
	unresolvedCliffs,
	type Entry,
} from "../ledger/index.js";
import { listTopics, readJourney } from "../memory/paths.js";
import { estimateStringTokens } from "../tokens.js";
import { resolveLimits, sessionContextWindow } from "../config.js";
import { reserveTailMeasurement } from "../hooks/compaction-hook.js";
import type { Runtime } from "../runtime.js";
import { renderTimeline } from "../ui/timeline.js";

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
			const poolLines =
				pool === promotable.tokens
					? [
						`  pool: ${pool.toLocaleString()} tok (target ${runtime.config.poolTargetTokens.toLocaleString()}, consolidate at ${runtime.config.consolidateAtPoolTokens.toLocaleString()})`,
					]
					: [
						`  pool: ${pool.toLocaleString()} tok (target ${runtime.config.poolTargetTokens.toLocaleString()}, consolidate at ${runtime.config.consolidateAtPoolTokens.toLocaleString()})`,
						`  promotable: ${promotable.tokens.toLocaleString()} tok — ${(pool - promotable.tokens).toLocaleString()} tok waits behind an unresolved coverage hole (drains at the next retry or cliff)`,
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
			// Positional dispatch state (task 0f61db18): the hunter fires at the next boundary with
			// uncovered regions under the budget — no token countdown exists, so the clock line is
			// a state summary over the coverage scan's dispatchable regions (holes minus what a
			// live run already claims), not a "N / chunkTokens tok" prediction.
			const dispatchable = scanCoverage(branch, { inFlight: runtime.inFlightIntervals() }).dispatchable.length;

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
				`  next observer: ${disengaged
					? `clock disengaged — engages at ${observeFloor.toLocaleString()} tok (${(observeFloor - rawTotal).toLocaleString()} to go)`
					: `positional dispatch — ${dispatchable} uncovered region${dispatchable === 1 ? "" : "s"} pending (fires at the next settled turn)`}`,
				...scanCoverage(branch).gaps.map(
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
