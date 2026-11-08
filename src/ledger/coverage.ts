import { entryIndexById } from "./progress.js";
import {
	type Entry,
	type PendingAttemptTier,
	type PendingOutcome,
	PRIMARY_ATTEMPT_CAP,
	FALLBACK_ATTEMPT_CAP,
	buildObservationsPendingData,
	isNonEmptyString,
	isObservationsCliffEntry,
	isObservationsPendingEntry,
	isObservationsRecordedEntry,
	type ObservationsPendingEntryData,
} from "./types.js";

/** Where the maximal contiguous covered prefix of a branch ends. */
export type CoveredPrefixTip = {
	/** Id of the last source entry the prefix covers; undefined when nothing covers yet. */
	tipId: string | undefined;
	/** Branch index of `tipId`, or −1 when nothing covers yet. */
	tipIndex: number;
};

/**
 * Pacing helper — the attempt builder behind durable failure markers. Returns the next
 * pending-marker state after committing one more attempt on `tier`, or undefined when that
 * tier already sits at its cap (undefined IS the per-tier terminal condition: no further
 * spawns on this boundary — T2 stops dispatching, T3 declares the cliff).
 *
 * Attempt counters are SHARED across outcomes: an empty pass consumes the same per-boundary,
 * per-tier attempt slot as a hard failure. `outcome` is honest-accounting metadata carried
 * on the marker (T3/cliff and /om:status consumers), not a pacing rule.
 *
 * On `prev === undefined` (first attempt on this boundary) pass the slice's `coversUpToId`;
 * the marker starts with count 1 on the named tier, 0 on the other. With `prev` defined the
 * boundary id is preserved from prev and `coversUpToId` is ignored.
 */
export function nextPendingAttempt(
	prev: ObservationsPendingEntryData | undefined,
	tier: PendingAttemptTier,
	coversUpToId?: string,
	outcome: PendingOutcome = "failed",
): ObservationsPendingEntryData | undefined {
	if (prev) {
		const primaryAttempts = tier === "primary" ? prev.primaryAttempts + 1 : prev.primaryAttempts;
		const fallbackAttempts = tier === "fallback" ? prev.fallbackAttempts + 1 : prev.fallbackAttempts;
		// Cap check happens against the STORED state (prev counts): the marker for an attempt
		// at the cap already exists — one more spawn would exceed it, so this is terminal.
		if (tier === "primary" && prev.primaryAttempts >= PRIMARY_ATTEMPT_CAP) return undefined;
		if (tier === "fallback" && prev.fallbackAttempts >= FALLBACK_ATTEMPT_CAP) return undefined;
		return buildObservationsPendingData(prev.coversUpToId, outcome, primaryAttempts, fallbackAttempts);
	}
	if (!isNonEmptyString(coversUpToId)) return undefined;
	return buildObservationsPendingData(
		coversUpToId,
		outcome,
		tier === "primary" ? 1 : 0,
		tier === "fallback" ? 1 : 0,
	);
}

/**
 * The maximal contiguous covered prefix of a branch, computed from committed markers:
 * the single contiguous-coverage primitive the arc's four consumers share (dispatch
 * watermark = T2, compaction snap = T3, consolidation batching = T4, eviction = already
 * implicit). Pure; reads the branch, writes nothing.
 *
 * Rules, in walk order over valid markers only (unknown-data markers are ignored fail-closed):
 * - `om.observations.recorded` (commit) and `om.observations.cliff` (declaration) are cover
 *   markers; `om.observations.pending` is a block marker — ALWAYS, outcome-agnostic
 *   ("empty" blocks like "failed": a slice that produced nothing is not covered content).
 * - A recorded marker at coversIndex C extends the tip T iff NO pending marker on the
 *   branch has coversIndex P with T < P < C. The block rule is POSITIONAL, not branch-order:
 *   a stale retry that lost its race (its pending marker appended after a later recorded
 *   marker) still blocks that recorded marker's span. The interval is open at C, so a
 *   successful re-attempt whose recorded marker covers exactly the failed boundary (C == P)
 *   supersedes the pending marker without any mutation — append-only ledger semantics.
 * - A cliff extends the tip to its coversIndex regardless of pendings within — the cliff IS
 *   the declaration that those regions are resolved-with-accounting. Pendings beyond the
 *   cliff's coversIndex (unresolved by the declaration) keep blocking later markers.
 * - Markers whose coversUpToId does not resolve on the branch, or resolves at/before the
 *   tip, are stale/foreign and ignored.
 *
 * Every source entry between the tip and an advancing marker's coversIndex is considered
 * covered by that marker: slices are contiguous forward runs from the dispatch watermark,
 * so positional evidence plus the pending-marker block rule is exactly what contiguity
 * means here — no pending marker sitting inside the claimed region means the claimed
 * region cannot contain a hole.
 */
export function coveredPrefix(branch: Entry[]): CoveredPrefixTip {
	const idToIndex = entryIndexById(branch);

	// Pass 1 — collect every resolvable pending marker's boundary position. Blocking is
	// positional over the whole branch (see the block rule above), not just over pendings
	// already walked, so collect them all before any cover marker is evaluated.
	const pendingBounds = new Set<number>();
	for (const entry of branch) {
		if (!isObservationsPendingEntry(entry)) continue;
		const bound = idToIndex.get(entry.data.coversUpToId);
		if (bound === undefined) continue; // unresolved ids ignored
		pendingBounds.add(bound);
	}

	const hasPendingBetween = (from: number, toExclusive: number): boolean => {
		for (const bound of pendingBounds) {
			if (bound > from && bound < toExclusive) return true;
		}
		return false;
	};

	// Pass 2 — walk cover markers in branch order, advancing the tip monotonically.
	let tipIndex = -1;
	let tipId: string | undefined;

	for (const entry of branch) {
		if (isObservationsRecordedEntry(entry)) {
			const coversIndex = idToIndex.get(entry.data.coversUpToId);
			if (coversIndex === undefined || coversIndex <= tipIndex) continue; // stale/foreign
			// Open interval at coversIndex: a recorded marker covering exactly the pending
			// marker's failed boundary supersedes it (the successful re-attempt).
			if (hasPendingBetween(tipIndex, coversIndex)) continue; // blocked: hole inside the claim
			tipIndex = coversIndex;
			tipId = entry.data.coversUpToId;
		} else if (isObservationsCliffEntry(entry)) {
			const coversIndex = idToIndex.get(entry.data.coversUpToId);
			if (coversIndex === undefined || coversIndex <= tipIndex) continue; // stale/foreign
			// Pendings within (tip, coversIndex] are declared resolved-with-accounting;
			// pendings beyond the declared region do not block this claim.
			tipIndex = coversIndex;
			tipId = entry.data.coversUpToId;
		}
	}

	return { tipId, tipIndex };
}
