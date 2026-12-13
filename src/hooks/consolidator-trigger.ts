/**
 * Phase B consolidator clock. When the PROMOTABLE observation pool (in-prefix observations
 * only — T4) crosses `consolidateAtPoolTokens`, promote the oldest promotable observations
 * (above `poolTargetTokens`) into durable `.memory/` topic files via a subprocess
 * consolidator, then tombstone exactly the timestamps it reports back.
 *
 * Runs in the BACKGROUND, mirroring the observer trigger (turn_end / agent_start), strictly
 * one at a time (design risk 4). Compaction does not wait for it (R5).
 *
 * Tombstone safety (design risk 4): the orchestrator tombstones the batch it handed the
 * consolidator, intersected with what is STILL active at exit — never an observation an
 * observer committed during the run (those are not in the handed batch). The consolidator does
 * not report back: it must consolidate everything it was given (filing or discarding junk is a
 * valid outcome), so on clean exit we trust it and drop the whole batch. This guarantees the
 * buffer always drains; a flaked-out partial run is recoverable from the worker's global session
 * recording (the standing safety net for lossy rewrites) and is the critic tier's job to catch.
 */
import type { AgentStartEvent, ExtensionAPI, TurnEndEvent } from "@earendil-works/pi-coding-agent";
import {
	OM_OBSERVATIONS_DROPPED,
	foldLedger,
	lastSourceEntryId,
	observationToLine,
	poolTokens,
	promotableObservations,
	scanCoverage,
	selectPromotionOverflow,
	sortObservations,
	unresolvedCliffs,
	type Entry,
	type Observation,
} from "../ledger/index.js";
import { nowTimestamp } from "../ledger/serialize.js";
import { renderIndexFile } from "../memory/index-render.js";
import { atomicWrite, indexPath, listTopics, readJourney } from "../memory/paths.js";
import { reconcileNestedMemoryDir, type NestedMemoryReconciliation } from "../memory/reconcile.js";
import type { Runtime } from "../runtime.js";
import { resolveWorkerExtensionEntries } from "../spawn/extensions.js";
import { buildWorkerArgv, buildWorkerEnv, spawnWorker } from "../spawn/launch.js";
import { workerFailureMessage } from "../spawn/stderr.js";
import { recordWorkerCost } from "./observer-trigger.js";

type TriggerCtx = {
	hasUI: boolean;
	ui?: { notify: (message: string, level?: "info" | "warning" | "error") => void };
	sessionManager: { getBranch: () => Entry[]; getEntries: () => Entry[] };
	/**
	 * Live context-usage accessor. `contextWindow` rides along when the runtime exposes it: it
	 * is the fallback window source for the footer gauges' window-aware limit resolution (the
	 * primary is `model.contextWindow`, below).
	 */
	getContextUsage?: () => { tokens: number | null; contextWindow?: number } | undefined;
	/** Current session model (may be undefined); its contextWindow feeds the resolved limits. */
	model?: { contextWindow?: number };
};

let runCounter = 0;

function nextRunId(): string {
	runCounter += 1;
	const stamp = new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14);
	return `cons-${stamp}-${process.pid}-${runCounter}`;
}

/**
 * Insert one mechanical coverage-discontinuity line per unresolved cliff (T3's single owner
 * flavor) into a consolidator batch — batch metadata for observations that ride OVER a
 * declared unobserved window. `anchor` names the sorted observation line the note precedes;
 * `undefined` = the head of the batch (the batch starts inside the discontinuity).
 */
export type ConsolidatorBatchNote = {
	anchor: string | undefined;
	line: string;
};

/**
 * Coverage-discontinuity fee notes for one promotion batch (T4, task 2a95360e; re-based from
 * unresolvedCliffs onto the canonical unit scan — task 6090069b AC 7, so NEW sessions keep
 * the anti-cross-window-narration guarantee now that cliffs are never declared).
 *
 * Sources, in order: (a) the coverage scan's TERMINAL-GAP regions — the durable gap records
 * (terminal pending chains, attempt caps hit, no recorded marker — task 0f61db18 AC 8) whose
 * end post-dates the batch's first observation, and (b) grandfathered unresolved cliff
 * declarations (cursor-era sessions, read-only). A batch carries the note
 * exactly when at least one promoted observation post-dates the window's end (`timestamp >
 * toTs`): those observations ride across the unobserved window, so the durable files they
 * feed would otherwise narrate over a severed derivation chain without knowing it. A batch
 * that sits entirely BEFORE the window carries no note — it cannot narrate across a
 * discontinuity it never reaches; the batch that eventually sits on the other side carries
 * its own. A batch sitting entirely AFTER the window still gets the note, anchored at the
 * head of the batch (span-edge attachment).
 *
 * Timestamps compare lexicographically — both sides are UTC (the local-vs-UTC frame split is
 * gone since the id swap), but their shapes differ: observation ids are
 * "YYYY-MM-DDTHH:MM:SSZ" (".NN" disambiguator before the Z: "…SS.NNZ"), branch-entry
 * timestamps are "YYYY-MM-DDTHH:MM:SS.sssZ" (toISOString). Because 'Z' > '.', an observation
 * id for the boundary second ("…:00Z") compares GREATER than a branch-entry timestamp in that
 * same second ("…:00.123Z"), so such an observation is treated as post-dating the window
 * (timestamp > toTs). Same within-second imprecision class accepted by VR decision 2026-11-13
 * (option b); parsing the ids instead would be a behaviour change and is not part of that
 * decision. Superseded (re-observed) windows never appear here: the scan
 * only derives gaps where the terminal chain's end is still uncovered (a re-observed region
 * resolves the gap positionally), and unresolvedCliffs' recordedCovers supersession derives
 * cliff notes out the same way.
 */
export function consolidatedBatchCoverageNotes(branch: Entry[], promote: Observation[]): ConsolidatorBatchNote[] {
	if (promote.length === 0) return [];
	const sorted = sortObservations(promote);
	const notes: ConsolidatorBatchNote[] = [];

	// New sessions: terminal-gap regions (the same scan the compaction gap notices use).
	for (const gap of scanCoverage(branch).gaps) {
		const fromEntry = branch[gap.fromIndex];
		const toEntry = branch[gap.toIndex];
		const toTs = toEntry?.timestamp;
		if (typeof toTs !== "string") continue; // fail-closed: no resolvable window end, no note
		const fromTs = fromEntry?.timestamp ?? "the start";
		const anchorIdx = sorted.findIndex((observation) => observation.timestamp > toTs);
		if (anchorIdx === -1) continue; // batch sits entirely before the window
		notes.push({
			anchor: anchorIdx === 0 ? undefined : sorted[anchorIdx].timestamp,
			line: `no observations exist for this window between ${fromTs} and ${toTs}; observation attempts were exhausted`,
		});
	}

	// Grandfathered cursor-era sessions: unresolved cliff declarations (read-only).
	for (const cliff of unresolvedCliffs(branch)) {
		// Same span-entry derivation as T3's compaction notice (coverageGapNoticeLines): raw
		// entries survive every cut, so fromId/coversUpToId stay resolvable here.
		const fromEntry = cliff.fromIndex >= 0 ? branch[cliff.fromIndex] : undefined;
		const toEntry = branch[cliff.coversIndex];
		const toTs = toEntry?.timestamp;
		if (typeof toTs !== "string") continue; // fail-closed: no resolvable window end, no note
		const fromTs = fromEntry?.timestamp ?? "the start";
		const anchorIdx = sorted.findIndex((observation) => observation.timestamp > toTs);
		if (anchorIdx === -1) continue; // batch sits entirely before the window
		notes.push({
			anchor: anchorIdx === 0 ? undefined : sorted[anchorIdx].timestamp,
			line: `no observations exist for this window between ${fromTs} and ${toTs}; observation attempts were exhausted`,
		});
	}
	return notes;
}

function renderBatchObservationLines(promote: Observation[], notes: ConsolidatorBatchNote[]): string {
	const sorted = sortObservations(promote);
	const headNotes = notes.filter((note) => note.anchor === undefined);
	const notesByAnchor = new Map<string, string[]>();
	for (const note of notes) {
		if (note.anchor === undefined) continue; // head notes render first, in cliff order
		const lines = notesByAnchor.get(note.anchor) ?? [];
		lines.push(note.line);
		notesByAnchor.set(note.anchor, lines);
	}

	const lines: string[] = [];
	for (const note of headNotes) lines.push(`[coverage note] ${note.line}`);
	for (const observation of sorted) {
		for (const noteLine of notesByAnchor.get(observation.timestamp) ?? []) {
			lines.push(`[coverage note] ${noteLine}`);
		}
		lines.push(observationToLine(observation));
	}
	return lines.join("\n");
}

/**
 * Build the consolidator's kickoff pieces. The stdin payload carries current time + current
 * index + current journey + the overflow lines; the instruction travels as the `-p` message.
 * The journey is included verbatim so the consolidator updates it in place (append a segment
 * for this batch; compress the old tail only if over `journeyTargetTokens`). `branch` feeds
 * the cliff fee notes — batch metadata for observations riding over an unobserved window
 * (T4).
 *
 * Transport: the payload goes via piped stdin, never argv — Windows' CreateProcessW caps the
 * joined command line at 32,767 chars and the index + journey + batch realistically exceed
 * it (spawn ENAMETOOLONG). pi trims trailing whitespace off the piped payload and joins it
 * to the `-p` message with no separator, so the visible seam is the leading blank line on
 * the instruction; the data blocks still land ABOVE it in the recorded message.
 */
export function buildConsolidatorPrompt(
	memoryRoot: string,
	promote: Observation[],
	journeyTargetTokens: number,
	branch: Entry[],
): { stdinPayload: string; instruction: string } {
	const indexText = renderIndexFile(listTopics(memoryRoot));
	const journeyText = readJourney(memoryRoot);
	const journeyWords = Math.round((journeyTargetTokens * 3) / 4);
	const obsLines = renderBatchObservationLines(promote, consolidatedBatchCoverageNotes(branch, promote));
	return {
		stdinPayload:
			`Current UTC time: ${nowTimestamp()}\n\n` +
			"You are folding the observations below into the durable topic files under .memory/. " +
			"Use this exact time string in the `updated` front-matter of any file you write, and in any new JOURNEY.md entry.\n\n" +
			"===== CURRENT MEMORY INDEX (generated; do not edit INDEX.md) =====\n" +
			`${indexText}\n` +
			"===== END MEMORY INDEX =====\n\n" +
			"===== CURRENT JOURNEY (.memory/JOURNEY.md — the running descriptive project history) =====\n" +
			`${journeyText ?? "(empty — no journey yet; start one)"}\n` +
			"===== END JOURNEY =====\n\n" +
			"===== OBSERVATIONS TO CONSOLIDATE (each line is `<timestamp-id>  <content>`) =====\n" +
			`${obsLines}\n` +
			"===== END OBSERVATIONS =====\n\n",
		instruction:
			"\n\n" +
			"Fold every observation above into topic files (create/merge/rewrite as needed). Then update " +
			".memory/JOURNEY.md per your instructions — keep it under ~" + journeyTargetTokens + " tokens (~" + journeyWords + " words), " +
			"purely descriptive, no advice or next steps. Where the observation list carries a `[coverage note]` " +
			"line, acknowledge the discontinuity in place — a JOURNEY segment or topic file drawing on observations " +
			"from both sides of the note must not narrate across the gap it marks. Finish with a one-sentence confirmation.",
	};
}

/**
 * Backstop (task bfbbffd2 AC 4): after a consolidator exit — clean OR failed — detect and
 * reconcile a nested `<memoryRoot>/.memory/` dir the child may have written (model-invented
 * paths no static test can reach, plus dirs stranded by older builds). Warns via the worker
 * error channel (runtime.lastWorkerError + notify) when anything moved; swallows every
 * failure so the dispatch itself never crashes over a backstop.
 */
function reconcileAfterConsolidator(runtime: Runtime, ctx: TriggerCtx): NestedMemoryReconciliation | undefined {
	try {
		const summary = reconcileNestedMemoryDir(runtime.memoryRoot);
		if (!summary || (summary.migrated.length === 0 && summary.discarded.length === 0 && summary.errors.length === 0)) {
			return summary;
		}
		const parts: string[] = [];
		if (summary.migrated.length > 0) parts.push(`migrated ${summary.migrated.join(", ")}`);
		if (summary.discarded.length > 0) parts.push(`discarded ${summary.discarded.join(", ")}`);
		if (summary.errors.length > 0) parts.push(`FAILED: ${summary.errors.join("; ")}`);
		const message = `om: reconciled nested .memory/ dir after consolidator run — ${parts.join("; ")}`;
		runtime.lastWorkerError = message;
		if (ctx.hasUI) ctx.ui?.notify(message, "warning");
		return summary;
	} catch (error) {
		// The backstop must never crash dispatch; a persistently failing reconciliation retries
		// on the next consolidator run.
		runtime.lastWorkerError = `om: nested .memory/ reconciliation failed: ${
			error instanceof Error ? error.message : String(error)
		}`;
		return undefined;
	}
}

/**
 * Append the reconciliation outcome to a failure message so a failed run's warning is not
 * silently overwritten by the failure error that follows it: the files were still migrated,
 * and /om:status should show both facts. Unchanged when there was nothing to reconcile.
 */
function withReconciliation(failureMessage: string, reconciled: NestedMemoryReconciliation | undefined): string {
	if (!reconciled || reconciled.errors.length > 0) return failureMessage;
	return `${failureMessage}; nested .memory/ dir reconciled (migrated ${reconciled.migrated.length}, discarded ${reconciled.discarded.length})`;
}

export function evaluateConsolidatorTrigger(pi: ExtensionAPI, runtime: Runtime, ctx: TriggerCtx): void {
	if (!runtime.enabled || runtime.config.passive) return;
	if (runtime.consolidatorInFlight) return;

	const branch = ctx.sessionManager.getBranch();
	// PIN (window-aware-limits task, 2026-11-12): the consolidator clock stays POOL-denominated
	// — `consolidateAtPoolTokens` against committed observation tokens, NO window-relative term
	// (no percent of the model window ever enters this trigger). Owner decision: the consolidator
	// must stay independent of the model's window, unlike the observer floor and the compact
	// limit, whose resolveLimits() min() chains never apply here.
	// T4 (task 2a95360e): trigger conditioning — the threshold AND the drain evaluate on the
	// PROMOTABLE pool (in-prefix observations), never the raw pool. A spawn while a hole holds
	// could legally do nothing (every drainable observation sits behind the hole); after a
	// drain the promotable remainder is below target, so self-suppression is structural — no
	// hysteresis. The raw pool legitimately staying above threshold during a hole is expected
	// behavior, not a condition to trigger around (owner ruling 2026-11-11: no bypass).
	const promotable = promotableObservations(branch).observations;
	if (poolTokens(promotable) < runtime.config.consolidateAtPoolTokens) return;

	const { promote } = selectPromotionOverflow(promotable, runtime.config.poolTargetTokens);
	if (promote.length === 0) return;

	runtime.consolidatorInFlight = true;
	if (ctx.hasUI) {
		ctx.ui?.notify(`om: consolidator started (${promote.length} obs, ~${poolTokens(promote).toLocaleString()} tok)`, "info");
	}
	// Deliberately NOT tracked in observerTasks: compaction waits only for in-flight observers,
	// never the consolidator (design R5). The consolidatorInFlight flag enforces one-at-a-time.
	void dispatchConsolidator(pi, runtime, ctx, promote);
}

async function dispatchConsolidator(
	pi: ExtensionAPI,
	runtime: Runtime,
	ctx: TriggerCtx,
	promote: Observation[],
): Promise<void> {
	const runId = nextRunId();
	const controller = new AbortController();
	runtime.consolidatorController = controller;
	runtime.status.workerStart("consolidator", runId);

	try {
		const { stdinPayload, instruction } = buildConsolidatorPrompt(
			runtime.memoryRoot,
			promote,
			runtime.config.journeyTargetTokens,
			ctx.sessionManager.getBranch(),
		);
		const argv = buildWorkerArgv({
			model: runtime.config.models.consolidator,
			sessionName: `om-consolidator-${runId}`,
			kickoffPrompt: instruction,
			// Same shared whitelist as the observer spawns (see observer-trigger.ts) — a
			// package-registered consolidator provider needs the same -e entries.
			workerExtensions: resolveWorkerExtensionEntries(runtime.config.workerExtensions, runtime.masterCwd),
		});
		const env = buildWorkerEnv("consolidator", { memoryRoot: runtime.memoryRoot, runId });
		const exit = await spawnWorker({ argv, cwd: runtime.memoryRoot, env, stdin: stdinPayload, signal: controller.signal });
		// Backstop (AC 4): reconciliation runs BEFORE the exit-code check — a failed run strands
		// files too — and before the INDEX re-render below, so migrated topics already appear.
		const reconciled = reconcileAfterConsolidator(runtime, ctx);
		// Capture cost before the exit-code check so a partial run's spend is still recorded.
		recordWorkerCost(pi, runtime, ctx, "consolidator", runId);
		if (exit.code !== 0) {
			throw new Error(withReconciliation(workerFailureMessage("consolidator", exit), reconciled));
		}

		// Trust the consolidator: on clean exit it has folded (or discarded) everything we handed it.
		// Re-fold against the CURRENT branch so we never tombstone something already dropped or an
		// observation an observer committed during this run (those are not in the handed batch).
		const branch = ctx.sessionManager.getBranch();
		const stillActive = new Set(foldLedger(branch).activeObservations.map((o) => o.timestamp));
		const toDrop = promote.map((o) => o.timestamp).filter((t) => stillActive.has(t));

		if (toDrop.length > 0) {
			const coversUpToId = lastSourceEntryId(branch);
			if (coversUpToId) {
				pi.appendEntry(OM_OBSERVATIONS_DROPPED, { observationTimestamps: toDrop, coversUpToId });
			}
		}

		// Re-render INDEX.md so live ls/grep truth leads the pushed map (design risk 3).
		atomicWrite(indexPath(runtime.memoryRoot), renderIndexFile(listTopics(runtime.memoryRoot)));

		runtime.status.workerDone(runId, toDrop.length);
		runtime.refreshFooterGauges(ctx.sessionManager.getBranch(), ctx.getContextUsage?.()?.tokens ?? null, ctx);
		if (ctx.hasUI && ctx.ui) {
			runtime.queueToast(`om: consolidator promoted ${toDrop.length} obs`, "info", ctx.ui.notify.bind(ctx.ui));
		}
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		runtime.lastWorkerError = message;
		runtime.status.workerError(runId);
		if (ctx.hasUI) ctx.ui?.notify(`om: consolidator failed: ${message}`, "error");
	} finally {
		runtime.consolidatorController = undefined;
		runtime.consolidatorInFlight = false;
	}
}

export function registerConsolidatorTrigger(pi: ExtensionAPI, runtime: Runtime): void {
	const handler = (_event: TurnEndEvent | AgentStartEvent, ctx: TriggerCtx): void => evaluateConsolidatorTrigger(pi, runtime, ctx);
	pi.on("turn_end", handler);
	pi.on("agent_start", handler);
}
