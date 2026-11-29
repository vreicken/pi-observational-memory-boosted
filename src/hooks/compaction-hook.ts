import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { renderMemoryMap } from "../memory/index-render.js";
import { listTopics, readJourney } from "../memory/paths.js";
import type { Runtime } from "../runtime.js";
import { resolveLimits, sessionContextWindow } from "../config.js";
import {
	buildCompactionProjection,
	entryIndexById,
	isSourceEntry,
	isValidCutPoint,
	rawTokensAfterIndex,
	renderSummary,
	scanUnitFlags,
	unresolvedCliffs,
	type Entry,
} from "../ledger/index.js";

/**
 * Distinct, branch-resolved coversUpToId indices of committed chunk boundaries, ascending —
 * the OBSERVED canonical unit ends (a recorded — observer or verbatim — marker at the unit's
 * canonical end id). RE-BASED onto the unit scan (task 6090069b AC 6): coveredPrefix is gone;
 * "covered" is the scan's `observed` flag. Used as the coverage proxy for the /om:compact
 * emptiness pre-check (approximate by design): an observed unit boundary is the cheapest
 * proxy for "the projection would hold observations".
 */
export function chunkBoundaryIndices(branch: Entry[]): number[] {
	return scanUnitFlags(branch)
		.filter((flag) => flag.observed)
		.map((flag) => flag.unit.endIndex)
		.sort((a, b) => a - b);
}

/** First source entry after `boundaryIndex` that is a valid cut point, or undefined. */
function firstKeptAfterBoundary(branch: Entry[], boundaryIndex: number): Entry | undefined {
	for (let i = boundaryIndex + 1; i < branch.length; i++) {
		if (!isSourceEntry(branch[i])) continue;
		return isValidCutPoint(branch[i]) ? branch[i] : undefined;
	}
	return undefined;
}

/**
 * Snap pi's proposed `firstKeptEntryId` to a canonical unit boundary so the verbatim tail
 * starts exactly where a unit ends — no unit straddles the cutoff, so nothing is both
 * rendered into the summary and kept verbatim (and nothing is lost).
 *
 * The candidate set is SCAN-DERIVED (task 6090069b AC 6): the legal cut region ends before
 * the oldest canonical unit that is unobserved-under-cap or in-flight (cutting past such a
 * unit would drop unobserved raw content with no observations and no notice — data loss).
 * Exhausted units are honest accounting (they render durable gap notices) and do NOT bound
 * the region. WITHIN the legal region the targeting is today's closest-to-tailTokens rule:
 * among boundaries whose next entry is a valid cut point, pick the one whose resulting tail
 * is closest to `tailTokens`. Falls back to pi's proposal when no boundary qualifies
 * (`tail` undefined).
 *
 * In-flight overlay: an in-flight observer's unit blocks the cut (its commit could extend
 * the legal region), so `inFlightUnitIds` feeds the scan — callers pass
 * `runtime.inFlightObserverUnitIds()`.
 *
 * Mid-cycle-eviction note (evictObservedEntries): on a branch that contains `context_edit`
 * omissions the snap is unaffected positionally — unit boundaries are source entries
 * (context_edit entries are non-source and skip cleanly), and the OM compaction block folds
 * ONLY `om.observations.recorded`/`dropped` custom entries, so an omitted source can neither
 * double-represent in the summary nor in `details` (which is a MemoryDetails blob only).
 * The raw-token tail estimates below count EVICTED (omitted) entries too, so measured tails
 * run LARGER than the model-visible tail — the snap can therefore cut deeper than the visible
 * geometry suggests. That direction is safe for eviction (deeper cuts fold MORE, never less),
 * but it means eviction must never target spans inside the measured tail: the eviction
 * measured tail: the eviction policy's verbatim-tail guard (src/ledger/eviction.ts) requires
 * a span's depth ≥ the RESOLVED tail (resolveLimits' `tail`, fed by the flush) with this
 * same raw gauge.
 */
export function snapCutoff(
	branch: Entry[],
	proposedFirstKeptId: string,
	tailTokens: number,
	inFlightUnitIds?: ReadonlySet<string>,
): { firstKeptId: string; tail: number | undefined } {
	const flags = scanUnitFlags(branch, inFlightUnitIds);
	// The legal region: every unit strictly before the FIRST blocking unit (unobserved-under-
	// cap or in-flight). Units before it are observed-or-exhausted by construction.
	let boundOrdinal = flags.length;
	for (const flag of flags) {
		if (flag.blocking) {
			boundOrdinal = flag.unit.index;
			break;
		}
	}

	let bestId: string | undefined;
	let bestTail: number | undefined;
	let bestDelta = Number.POSITIVE_INFINITY;

	for (const flag of flags) {
		if (flag.unit.index >= boundOrdinal) continue;
		const boundaryIndex = flag.unit.endIndex;
		const firstKept = firstKeptAfterBoundary(branch, boundaryIndex);
		if (!firstKept) continue;
		const tail = rawTokensAfterIndex(branch, boundaryIndex);
		const delta = Math.abs(tail - tailTokens);
		if (delta < bestDelta) {
			bestDelta = delta;
			bestId = firstKept.id;
			bestTail = tail;
		}
	}

	return bestId ? { firstKeptId: bestId, tail: bestTail } : { firstKeptId: proposedFirstKeptId, tail: undefined };
}

export function snapFirstKeptEntryId(branch: Entry[], proposedFirstKeptId: string, tailTokens: number): string {
	return snapCutoff(branch, proposedFirstKeptId, tailTokens).firstKeptId;
}

/**
 * Fast-path test: can compaction skip waiting for in-flight observers entirely?
 *
 * The wait exists so just-committed observations are folded before rendering. But an observer
 * only affects the rendered block if its unit's canonical end lands strictly before the
 * cutoff (the projection includes an `om.observations.recorded` entry iff its coverage index
 * is `< index(firstKeptId)` — see `buildCompactionProjection`'s `beforeEntry` boundary).
 * Observers working a unit in the verbatim tail are excluded regardless, so waiting for them
 * is dead time.
 *
 * Re-based onto the unit scan (task 6090069b AC 6). Two conditions must hold for a truly
 * no-op skip (identical block AND identical cutoff):
 *  1. The snapped cutoff's tail is already `<= tailTokens`. Then the snap is provably stable
 *     under any later commit: the legal cut region only ever EXTENDS deeper (units become
 *     observed/exhausted-resolved, never the reverse), and every new candidate boundary is
 *     deeper than every current one — deeper means a larger measured tail, hence a delta no
 *     smaller than the current best's (the old unresolved-pending clause dissolves: commits
 *     beyond the cutoff can only add tipward candidates, whose smaller tails are also
 *     farther from an at-or-below-target tail).
 *  2. Every in-flight observer's unit lies at-or-after the cutoff entry (none can enter the
 *     projection). Unresolved ids are treated conservatively as "before" → wait.
 */
export function canSkipObserverWait(
	branch: Entry[],
	snappedFirstKeptId: string,
	snappedTail: number | undefined,
	tailTokens: number,
	observersInFlight: Iterable<{ unitIds: readonly string[] }>,
): boolean {
	// Condition 1: snap is only stable under skipped observers when its tail is already <= target.
	if (snappedTail === undefined || snappedTail > tailTokens) return false;

	const indexes = entryIndexById(branch);
	const cutoffIndex = indexes.get(snappedFirstKeptId);
	if (cutoffIndex === undefined) return false; // can't reason about the boundary → wait

	// Condition 2: every unit covered by an in-flight run must end at-or-after the cutoff. A
	// dispatch batch (task 59dcd1f8) lists ALL its contained unit ids, so an in-flight batch
	// blocks the wait unless every one of its units lies at-or-past the cutoff.
	for (const { unitIds } of observersInFlight) {
		for (const unitId of unitIds) {
			const idx = indexes.get(unitId);
			if (idx === undefined || idx < cutoffIndex) return false;
		}
	}
	return true;
}

/**
 * Branch + notification surface needed to prepare a compaction. Both call sites feed this:
 * the `session_before_compact` hook (pi-proposed cutoff, dedupe guard) and the actionable
 * `turn_end` boundary (no proposal — the fallback estimator supplies one).
 */
export type CompactionPreparationInputs = {
	/** Current branch, resolved lazily (a re-read happens after the observer wait). */
	getBranch: () => Entry[];
	/** pi's proposed `firstKeptEntryId` when the compaction originated from pi's own preparation. */
	proposedFirstKeptEntryId?: string;
	/**
	 * The CURRENT session model's context window (the caller's `sessionContextWindow(ctx)`),
	 * snapshot at the boundary event — the stateless pass-in pattern (resolveLimits' doc).
	 * The verbatim-tail target resolves window-relatively from it; `undefined` (unknown
	 * window) falls back to the configured `tailTokens` absolute.
	 */
	contextWindow?: number;
	notify?: (message: string, level?: "info" | "warning" | "error") => void;
};

export type CompactionDraft = {
	summary: string;
	firstKeptEntryId: string;
	details: unknown;
};

/**
 * Approximate, cheap pre-check for the manual `/om:compact` command: would a compaction RIGHT
 * NOW render an empty block (and thus be vetoed by the hook, wasting the wait)? True when the
 * would-be block has nothing to render — no observed canonical unit (the scan's coverage
 * proxy), no grandfathered unresolved cliff (the Coverage-notes lines), and neither a journey
 * nor a memory map on disk — i.e. `renderSummary` would return "". Approximate BY DESIGN: an
 * in-flight observer might commit a moment later, and an observed unit with a fully
 * tombstoned buffer can still render empty (the hook's veto on the actually prepared draft
 * is the exact backstop) — the user can simply retry.
 */
export function couldCompactionRenderEmpty(runtime: Runtime, branch: Entry[]): boolean {
	const journey = readJourney(runtime.memoryRoot)?.trim();
	const map = renderMemoryMap(listTopics(runtime.memoryRoot));
	return (
		chunkBoundaryIndices(branch).length === 0 &&
		unresolvedCliffs(branch).length === 0 &&
		!journey &&
		!(map && map.trim().length > 0)
	);
}

/**
 * The floor-veto warning, shared by the hook's veto and the `/om:compact` refusal. Honest for
 * BOTH empty-block causes — the observer clock disengaged below the floor AND engaged-but-
 * nothing-committed-yet — and names both knob families so the user can fix either side. The
 * context/window figures are best-effort (live usage + the session model's window); absent
 * values render as "?".
 */
export function emptyBlockWarning(contextTokens: number | null | undefined, contextWindow: number | undefined): string {
	const tok = typeof contextTokens === "number" ? contextTokens.toLocaleString() : "?";
	const win = typeof contextWindow === "number" ? contextWindow.toLocaleString() : "?";
	return (
		`om: compaction blocked — no observations committed yet (context ${tok} tok / window ${win} tok): ` +
		"lower observeFromTokens/engageObserverPercent or raise compactAtContextTokens/compactWindowPercent"
	);
}

/**
 * Coverage-gap notice lines for one compaction: ONE mechanical deterministic line per
 * EXHAUSTED canonical unit (attempt caps hit, no recorded marker) whose end lies strictly
 * before the snapped cutoff, plus — for GRANDFATHERED cursor-era sessions — one line per
 * unresolved cliff whose declared region lies strictly before the cutoff (an unresolved
 * cliff AT-or-past the cutoff rides verbatim in the tail — accounted-for content the model
 * still sees raw; new sessions never declare cliffs, so the exhausted-unit scan is the only
 * source there). Exhausted units AT-or-past the cutoff ride verbatim in the tail.
 *
 * All windows are derived from entry timestamps at render time (raw entries survive
 * compaction, so ids stay resolvable after any number of cuts); the lines are regenerated
 * every compaction — each must survive subsequent cuts while its region is unresolved.
 * OWNER-DECIDED single flavor (2026-11-09), regardless of failed/empty marker mix.
 */
export function coverageGapNoticeLines(branch: Entry[], firstKeptId: string): string[] {
	const indexes = entryIndexById(branch);
	const cutoff = indexes.get(firstKeptId) ?? -1;
	const lines: string[] = [];

	// New sessions: exhausted units, scan-derived from durable attempt flags.
	for (const flag of scanUnitFlags(branch)) {
		if (!flag.exhausted) continue;
		const end = flag.unit.endIndex;
		if (end >= cutoff) continue;
		const fromEntry = branch[flag.unit.startIndex];
		const toEntry = branch[end];
		const fromTs = fromEntry?.timestamp ?? "the start";
		const toTs = toEntry?.timestamp ?? "the tip";
		lines.push(
			`no observations exist for this window between ${fromTs} and ${toTs}; observation attempts were exhausted`,
		);
	}

	// Grandfathered cursor-era sessions: unresolved cliff declarations (read-only; the
	// recordedCovers supersession inside unresolvedCliffs keeps re-observed regions quiet).
	for (const cliff of unresolvedCliffs(branch)) {
		if (cliff.coversIndex >= cutoff) continue;
		const fromEntry = cliff.fromIndex >= 0 ? branch[cliff.fromIndex] : undefined;
		const toEntry = branch[cliff.coversIndex];
		const fromTs = fromEntry?.timestamp ?? "the start";
		const toTs = toEntry?.timestamp ?? "the tip";
		lines.push(
			`no observations exist for this window between ${fromTs} and ${toTs}; observation attempts were exhausted`,
		);
	}
	return lines;
}

/**
 * Propose a kept-start for the boundary path, where pi has no preparation to borrow. Walk the
 * branch backwards accumulating raw tokens; the kept start is the first valid cut point after
 * the entry where the accumulated tail first fits `tailTokens` (conservatively keeps MORE
 * verbatim than requested, mirroring pi's overflow-preparation spirit).
 */
export function boundaryTailProposal(branch: Entry[], tailTokens: number): string {
	for (let i = branch.length - 2; i >= 0; i--) {
		if (!isSourceEntry(branch[i])) continue;
		if (rawTokensAfterIndex(branch, i) > tailTokens) {
			for (let j = i + 1; j < branch.length; j++) {
				if (isSourceEntry(branch[j]) && isValidCutPoint(branch[j])) return branch[j].id;
			}
		}
	}
	const lastSource = [...branch].reverse().find((entry) => isSourceEntry(entry));
	if (!lastSource) throw new Error("branch has no source entries to compact");
	return lastSource.id;
}

/**
 * The tail measurement the imminence margin's no-blocker branch uses (owner ruling
 * 2026-11-18: the margin's reservation is what the next compaction cannot legally fold —
 * with nothing blocking, that is the region the next snap will keep). Runs the SAME
 * closest-to-target boundary scan the snap runs (nothing blocks, so the legal region is the
 * whole branch) and reports the measured tail of the boundary it would keep; when no
 * boundary qualifies, the resolved target itself is the reservation. Lives beside the snap
 * arithmetic on purpose: the two must never drift.
 */
export function reserveTailMeasurement(branch: Entry[], resolvedTail: number): number {
	// A branch with no source entries has nothing to keep verbatim — the reservation is 0.
	// (boundaryTailProposal throws on exactly this shape, and /om:status runs on any branch.)
	if (!branch.some((entry) => isSourceEntry(entry))) return 0;
	const proposal = boundaryTailProposal(branch, resolvedTail);
	return snapCutoff(branch, proposal, resolvedTail).tail ?? resolvedTail;
}

/**
 * Shared compaction preparation: wait for in-flight observers (unless the R5 fast path proves
 * the wait is a no-op), snap the cutoff to a canonical unit boundary inside the legal region,
 * and render the summary block from the observation pool plus the long-term tier read live
 * from disk. Used by the `session_before_compact` hook (pi-initiated / `/om:compact`
 * compactions) and by the actionable `turn_end` boundary (threshold-triggered mid-run
 * compaction).
 *
 * No cliff declaration (task 6090069b AC 6): the cut point is scan-derived from the durable
 * attempt flags — exhausted units render gap notices, no `om.observations.cliff` record is
 * required (grandfathered cliffs remain honored, read-only). The pre-check/hook ordering
 * catch-22 of the declare-then-snap era dissolves with it.
 */
export async function prepareCompactionDraft(
	inputs: CompactionPreparationInputs,
	runtime: Runtime,
): Promise<CompactionDraft> {
	// The verbatim-tail target is WINDOW-RELATIVE (task f144ad12): resolved through the same
	// min() chain as compactLimit/observeFloor against the CURRENT session model's window,
	// snapshotted at the boundary event by the caller. Unknown window → the configured
	// `tailTokens` absolute (resolveLimits' fallback).
	const { tail: tailTokens } = resolveLimits(runtime.config, { contextWindow: inputs.contextWindow });

	let branch = inputs.getBranch();
	const proposal =
		inputs.proposedFirstKeptEntryId ?? boundaryTailProposal(branch, tailTokens);

	// Compute the snap from the CURRENT (pre-wait) branch. The snap only reads the canonical
	// partition + committed markers (fixed at entry), so this is safe to do before any wait
	// and lets us decide whether the wait is needed at all.
	let snap = snapCutoff(branch, proposal, tailTokens, runtime.inFlightObserverUnitIds());

	// R5 fast path: skip the wait when no in-flight observer can affect this compaction
	// (its unit lands in the verbatim tail and the snap is stable). Otherwise wait for
	// observers to settle, then re-read the branch and recompute the snap so just-committed
	// `om.observations.recorded` entries are folded (the pre-wait branch is stale) — and the
	// legal region re-derives with the in-flight overlay now empty.
	const skip = canSkipObserverWait(branch, snap.firstKeptId, snap.tail, tailTokens, runtime.observersInFlight.values());
	runtime.lastCompactionObserverWait = skip ? "skipped" : "waited";
	if (!skip) {
		inputs.notify?.("om: waiting for in-flight observers before folding…", "info");
		await runtime.whenObserversIdle();
		branch = inputs.getBranch();
		snap = snapCutoff(branch, proposal, tailTokens);
	}

	const snapped = snap.firstKeptId;
	const projection = buildCompactionProjection(branch, snapped);
	// Phase B: render the long-term tier live from disk, regenerated each compaction
	// (throwaway projections — cannot decay). The journey is the running descriptive history
	// the consolidator maintains; the map is the topic-file index.
	const journey = readJourney(runtime.memoryRoot);
	const map = renderMemoryMap(listTopics(runtime.memoryRoot));
	const summary = renderSummary(journey, map, projection.observations, coverageGapNoticeLines(branch, snapped));

	return { summary, firstKeptEntryId: snapped, details: projection.details };
}

export function registerCompactionHook(pi: ExtensionAPI, runtime: Runtime): void {
	pi.on("session_before_compact", async (event, ctx) => {
		if (!runtime.enabled || runtime.config.passive) return undefined;

		const hasUI = ctx.hasUI;
		if (runtime.compactHookInFlight) {
			if (hasUI) ctx.ui.notify("om: another compaction is already in progress; cancelling duplicate", "warning");
			return { cancel: true };
		}

		runtime.compactHookInFlight = true;
		try {
			runtime.ensureConfig(ctx.cwd);
			const { firstKeptEntryId, tokensBefore } = event.preparation;
			const draft = await prepareCompactionDraft(
				{
					getBranch: () =>
						(ctx.sessionManager?.getBranch?.() as Entry[] | undefined) ?? (event.branchEntries as Entry[]),
					proposedFirstKeptEntryId: firstKeptEntryId,
					contextWindow: sessionContextWindow(ctx),
					notify: hasUI
						? (message, level) => ctx.ui.notify(message, level)
						: undefined,
				},
				runtime,
			);

			// Empty-block guard, evaluated AFTER the observer wait on the actually prepared draft
			// (`renderSummary(...) === ""` is the exact harm condition — pi takes an extension
			// summary verbatim on both the manual and auto paths, never falling back on "", so an
			// empty block would drop unattempted history with an EMPTY summary). A pre-wait check
			// could veto a compaction whose in-flight observers were about to fill the block;
			// preparing first is the honest order.
			if (draft.summary === "") {
				// MANUAL-only veto (owner decision 2026-11-12): pi-initiated compactions (reason
				// "threshold"/"overflow") fire ONLY within pi's reserveTokens of the window — they
				// are ALL survival-tier by construction and are never vetoed (cancelling one kills
				// the run: no compaction is appended and no retry is scheduled). A manual compaction
				// has no retry either, so cancelling it is harmless anywhere in the geometry — the
				// veto needs no contextTokens/window knowledge at all.
				if (event.reason === "manual") {
					if (hasUI) {
						ctx.ui.notify(emptyBlockWarning(ctx.getContextUsage?.()?.tokens, sessionContextWindow(ctx)), "warning");
					}
					return { cancel: true };
				}
				// Survival fallback (pi-initiated, ANY reason): the OM block is empty, so it must not
				// replace pi's summary — omit the extension result so pi's own summarizer runs. Late
				// but honest memory instead of a dead run or a silent empty block.
				return undefined;
			}

			return {
				compaction: {
					summary: draft.summary,
					firstKeptEntryId: draft.firstKeptEntryId,
					tokensBefore,
					details: draft.details,
				},
			};
		} finally {
			runtime.compactHookInFlight = false;
		}
	});
}
