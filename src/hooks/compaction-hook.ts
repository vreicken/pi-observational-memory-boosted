import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { renderMemoryMap } from "../memory/index-render.js";
import { listTopics, readJourney } from "../memory/paths.js";
import type { Runtime } from "../runtime.js";
import { sessionContextWindow } from "../config.js";
import {
	buildCompactionProjection,
	buildObservationsCliffData,
	coveredPrefix,
	dispatchTierFor,
	entryIndexById,
	isObservationsCliffEntry,
	isObservationsRecordedEntry,
	isSourceEntry,
	isValidCutPoint,
	latestPendingAttemptFor,
	rawTokensAfterIndex,
	renderSummary,
	unresolvedCliffs,
	unresolvedPendingBounds,
	earliestBlockingPendingBeyond,
	OM_OBSERVATIONS_CLIFF,
	type Entry,
} from "../ledger/index.js";

/**
 * Distinct, branch-resolved coversUpToId indices of committed chunk boundaries, ascending —
 * from recorded AND cliff markers, restricted to the covered prefix (hole-aware snap, T3):
 * a boundary beyond the prefix tip folds an unresolved hole — unobserved chunk content is
 * represented by ZERO observations in the summary — so it is not a snap candidate. The cut
 * may only land inside the covered prefix; unresolved gaps force the cut to the prefix tip
 * and the hole rides verbatim in the tail (the tail may exceed `tailTokens` while a hole is
 * unresolved — the tail is the safety margin, never a blocker on compaction itself). The
 * prefix tip (T1's coveredPrefix) is undefined on a fresh frontier (nothing committed yet),
 * where every boundary is un-covered — the caller falls back to pi's proposal unchanged.
 *
 * Exported for the `/om:compact` emptiness pre-check (approximate by design): a covered chunk
 * boundary is the cheapest proxy for "the projection would hold observations".
 */
export function chunkBoundaryIndices(branch: Entry[]): number[] {
	const indexes = entryIndexById(branch);
	const set = new Set<number>();
	for (const entry of branch) {
		if (!isObservationsRecordedEntry(entry) && !isObservationsCliffEntry(entry)) continue;
		const idx = indexes.get(entry.data.coversUpToId);
		if (idx !== undefined) set.add(idx);
	}
	const tip = coveredPrefix(branch);
	const withinPrefix = tip.tipIndex < 0 ? [] : Array.from(set).filter((idx) => idx <= tip.tipIndex);
	return withinPrefix.sort((a, b) => a - b);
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
 * Snap pi's proposed `firstKeptEntryId` to an observation chunk boundary so the verbatim tail
 * starts exactly where a chunk ends — no chunk straddles the cutoff, so nothing is both
 * rendered into the summary and kept verbatim (and nothing is lost). Among boundaries whose
 * next entry is a valid cut point, pick the one whose resulting tail is closest to
 * `tailTokens`. Falls back to pi's proposal when no boundary qualifies (`tail` undefined).
 *
 * Mid-cycle-eviction note (evictObservedEntries): on a branch that contains `context_edit`
 * omissions the snap is unaffected positionally — chunk boundaries are source entries
 * (context_edit entries are non-source and skip cleanly), and the OM compaction block folds
 * ONLY `om.observations.recorded`/`dropped` custom entries, so an omitted source can neither
 * double-represent in the summary nor in `details` (which is a MemoryDetails blob only).
 * The raw-token tail estimates below count EVICTED (omitted) entries too, so measured tails
 * run LARGER than the model-visible tail — the snap can therefore cut deeper than the visible
 * geometry suggests. That direction is safe for eviction (deeper cuts fold MORE, never less),
 * but it means eviction must never target spans inside the measured tail: the eviction policy's
 * own verbatim-tail guard (src/ledger/eviction.ts) requires a span's depth ≥ `tailTokens`
 * with this same raw gauge.
 */
export function snapCutoff(
	branch: Entry[],
	proposedFirstKeptId: string,
	tailTokens: number,
): { firstKeptId: string; tail: number | undefined } {
	const boundaries = chunkBoundaryIndices(branch);
	let bestId: string | undefined;
	let bestTail: number | undefined;
	let bestDelta = Number.POSITIVE_INFINITY;

	for (const boundaryIndex of boundaries) {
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
 * only affects the rendered block if its chunk's `coversUpToId` lands at-or-before the cutoff
 * (the projection includes an `om.observations.recorded` entry iff its coverage index is
 * `< index(firstKeptId)` — see `buildCompactionProjection`'s `beforeEntry` boundary). Observers
 * working a chunk in the verbatim tail are excluded regardless, so waiting for them is dead time.
 *
 * Two conditions must hold for a truly no-op skip (identical block AND identical cutoff):
 *  1. No in-flight observer has `coversUpToId` strictly before the cutoff entry (none can enter
 *     the projection). Unresolved ids are treated conservatively as "before" → wait.
 *  2. The snapped cutoff's tail is already `<= tailTokens`. Then committing the (tail-region)
 *     skipped observers can only produce SMALLER tails (further from target), so the snap is
 *     provably stable. If the tail is `> tailTokens` (nothing committed near the tip), a
 *     just-committed tail boundary could become a better snap target — so we wait, which also
 *     yields a tighter tail.
 */
export function canSkipObserverWait(
	branch: Entry[],
	snappedFirstKeptId: string,
	snappedTail: number | undefined,
	tailTokens: number,
	observersInFlight: Iterable<{ coversUpToId: string }>,
): boolean {
	// Condition 2: snap is only stable under skipped observers when its tail is already <= target.
	if (snappedTail === undefined || snappedTail > tailTokens) return false;

	const indexes = entryIndexById(branch);
	const cutoffIndex = indexes.get(snappedFirstKeptId);
	if (cutoffIndex === undefined) return false; // can't reason about the boundary → wait

	// Condition 1: every in-flight observer must cover a chunk that ends at-or-after the cutoff.
	for (const { coversUpToId } of observersInFlight) {
		const idx = indexes.get(coversUpToId);
		if (idx === undefined || idx < cutoffIndex) return false;
	}

	// Condition 3 (T3, conservative): an UNRESOLVED pending whose boundary lies at-or-beyond the
	// snapped cutoff could extend the prefix tip when it resolves (a recorded commit is exactly
	// such an extension), and a moved tip moves the snap. Hole-free branches have no such
	// pending, so this clause changes nothing there; declared (cliff-accounted) and exact-
	// covered pendings are resolved and excluded by the same rule coveredPrefix uses.
	for (const bound of unresolvedPendingBounds(branch)) {
		if (bound >= cutoffIndex) return false;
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
	notify?: (message: string, level?: "info" | "warning" | "error") => void;
	/**
	 * Durable commit callback (T3): appends a ledger custom entry to the session. Both call
	 * sites provide `pi.appendEntry`. When absent, cliff declaration is skipped — analysis
	 * without a commit path would silently re-discover the same impending cliff every
	 * compaction, so the honest shape is to declare nothing.
	 */
	appendEntry?: (customType: string, data?: unknown) => void;
};

export type CompactionDraft = {
	summary: string;
	firstKeptEntryId: string;
	details: unknown;
};

/**
 * Cliff declaration at compaction preparation (T3, declare-then-snap): while the earliest
 * unresolved hole beyond the current covered-prefix tip is TERMINAL — its latest pending
 * marker has exhausted both pacing tiers (2 primary + 3 fallback, read from the durable
 * branch, no wall clock) — commit an `om.observations.cliff` record naming the unobserved
 * span, recompute the prefix, and continue; STOP at the first NON-terminal hole (a later
 * cliff would falsely declare an unresolved non-terminal region: the cliff declares EVERY
 * region from the tip through its coversUpToId accounted-for). An already-unresolved cliff
 * naming the same boundary is never re-declared. Deterministic and idempotent: every commit
 * is a NEW declaration, so the caller's warning notify fires exactly once per cliff.
 *
 * Recoverability rationale (why this is honest accounting, not loss): pi compaction never
 * deletes raw entries from the branch file — the cliff is a CONTEXT-LEVEL state. The failed
 * slice's deterministic entry ids survive compaction, so the chunk stays re-observable from
 * raw branch entries (manual `/om:backfill` re-dispatches an observer over exactly this
 * span; owner decision 2026-11-09: manual only).
 */
function declareTerminalCliffs(inputs: CompactionPreparationInputs): void {
	if (!inputs.appendEntry) return;
	for (;;) {
		const branch = inputs.getBranch();
		const tip = coveredPrefix(branch);
		const hole = earliestBlockingPendingBeyond(branch, tip.tipIndex);
		if (!hole) return; // no unresolved hole beyond the tip
		if (dispatchTierFor(latestPendingAttemptFor(branch, hole.coversUpToId)) !== "terminal") {
			return; // STOP: the earliest hole could still succeed — never declare behind it
		}
		// Dedupe guard: a boundary already carrying an unresolved cliff is declared (its
		// pendings are branch-resolved and cannot reappear as holes); do not re-commit, and
		// do not declare past it.
		if (unresolvedCliffs(branch).some((cliff) => cliff.coversIndex === hole.index)) return;
		const data = buildObservationsCliffData(hole.coversUpToId, tip.tipId);
		if (!data) return; // fails closed; retries at the next compaction
		inputs.appendEntry(OM_OBSERVATIONS_CLIFF, data);
		inputs.notify?.(
			"om: coverage cliff declared — no observations exist for this window; observation attempts were exhausted",
			"warning",
		);
	}
}

/**
 * Approximate, cheap pre-check for the manual `/om:compact` command: would a compaction RIGHT
 * NOW render an empty block (and thus be vetoed by the hook, wasting the wait)? True when the
 * would-be block has nothing to render — no covered chunk boundary (the cheapest proxy for
 * "the projection would hold observations"), no unresolved cliff (the Coverage-notes lines),
 * and neither a journey nor a memory map on disk — i.e. `renderSummary` would return "".
 * Approximate BY DESIGN: an in-flight observer might commit a moment later, and a covered
 * boundary with a fully tombstoned buffer can still render empty (the hook's veto on the
 * actually prepared draft is the exact backstop) — the user can simply retry.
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
 * unresolved cliff whose declared region lies strictly before the snapped cutoff (an
 * unresolved cliff AT-or-past the cutoff rides verbatim in the tail — accounted-for content
 * the model still sees raw). Derived from the span entry timestamps (raw entries survive
 * compaction, so fromId/coversUpToId stay resolvable after any number of cuts), regenerated
 * every compaction — the line must survive subsequent cuts while the region is unresolved.
 * OWNER-DECIDED single flavor (2026-11-09), regardless of failed/empty marker mix.
 */
export function coverageGapNoticeLines(branch: Entry[], firstKeptId: string): string[] {
	const indexes = entryIndexById(branch);
	const cutoff = indexes.get(firstKeptId) ?? -1;
	const lines: string[] = [];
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
 * Shared compaction preparation: wait for in-flight observers (unless the R5 fast path proves
 * the wait is a no-op), snap the cutoff to a committed chunk boundary, and render the summary
 * block from the observation pool plus the long-term tier read live from disk. Used by the
 * `session_before_compact` hook (pi-initiated / `/om:compact` compactions) and by the
 * actionable `turn_end` boundary (threshold-triggered mid-run compaction).
 */
export async function prepareCompactionDraft(
	inputs: CompactionPreparationInputs,
	runtime: Runtime,
): Promise<CompactionDraft> {
	const tailTokens = runtime.config.tailTokens;

	// Declare-then-snap: terminal holes become durable cliff records BEFORE the cutoff
	// decision, so the declaration can extend the covered prefix past the declared region and
	// the snap may legally advance past it (the cliff's coversIndex joins the candidate set).
	declareTerminalCliffs(inputs);
	let branch = inputs.getBranch();
	const proposal =
		inputs.proposedFirstKeptEntryId ?? boundaryTailProposal(branch, tailTokens);

	// Compute the snap from the CURRENT (pre-wait) branch. The snap only reads committed
	// chunk boundaries (fixed at entry), so this is safe to do before any wait and lets
	// us decide whether the wait is needed at all.
	let snap = snapCutoff(branch, proposal, tailTokens);

	// R5 fast path: skip the wait when no in-flight observer can affect this compaction
	// (its chunk lands in the verbatim tail and the snap is stable). Otherwise wait for
	// observers to settle, then re-read the branch and recompute the snap so just-committed
	// `om.observations.recorded` entries are folded (the pre-wait branch is stale).
	const skip = canSkipObserverWait(branch, snap.firstKeptId, snap.tail, tailTokens, runtime.observersInFlight.values());
	runtime.lastCompactionObserverWait = skip ? "skipped" : "waited";
	if (!skip) {
		inputs.notify?.("om: waiting for in-flight observers before folding…", "info");
		await runtime.whenObserversIdle();
		branch = inputs.getBranch();
		// Observers settled: their commits resolved (or prolonged) holes, so re-declare before
		// the re-snap — idempotent by construction (dedupe + stop-at-first-non-terminal). A
		// fresh commit changes the branch, so re-read before re-snapping/rendering.
		declareTerminalCliffs(inputs);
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
					notify: hasUI
						? (message, level) => ctx.ui.notify(message, level)
						: undefined,
					appendEntry:
						typeof pi.appendEntry === "function"
							? (customType: string, data?: unknown) => pi.appendEntry(customType, data)
							: undefined,
				},
				runtime,
			);

			// Empty-block guard, evaluated AFTER the observer wait on the actually prepared draft
			// (`renderSummary(...) === ""` is the exact harm condition — pi takes an extension
			// summary verbatim on both the manual and auto paths, never falling back on "", so an
			// empty block would drop unattempted history with an EMPTY summary). A pre-wait check
			// could veto a compaction whose in-flight observers were about to fill the block;
			// preparing first may commit cliff records — durable honest accounting, raw history
			// intact, idempotent on re-compact.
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
