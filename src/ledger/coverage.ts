import { entryIndexById } from "./progress.js";
import {
	type Entry,
	type Observation,
	type PendingAttemptTier,
	type PendingOutcome,
	PRIMARY_ATTEMPT_CAP,
	FALLBACK_ATTEMPT_CAP,
	buildObservationsPendingData,
	isNonEmptyString,
	isObservationsCliffEntry,
	isObservationsDroppedEntry,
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

/** A pending failure/empty marker that still blocks coverage, keyed to its branch boundary. */
export type BlockingPending = {
	/** Id of the attempted slice's last source entry (the dispatch boundary). */
	coversUpToId: string;
	/** Branch index of `coversUpToId` — strictly beyond the caller's watermark when returned. */
	index: number;
};

/**
 * Branch indexes of pending boundaries that are already resolved by positional supersession:
 * a pending whose coversIndex is covered EXACTLY by some recorded marker anywhere on the
 * branch (C == P) is resolved — the region IS covered now, regardless of walk order (a marker
 * committed after the hole but before the late successful retry was never re-considerable in
 * the single-pass walk). The exact-cover resolution is outcome-independent: "empty" attempts
 * commit pending, never recorded, so a recorded marker at C == P always means success.
 */
function exactCoveredPendingBounds(branch: Entry[], idToIndex: Map<string, number>): Set<number> {
	const recordedCovers = new Set<number>();
	for (const entry of branch) {
		if (!isObservationsRecordedEntry(entry)) continue;
		const coversIndex = idToIndex.get(entry.data.coversUpToId);
		if (coversIndex !== undefined) recordedCovers.add(coversIndex);
	}

	const resolved = new Set<number>();
	for (const entry of branch) {
		if (!isObservationsPendingEntry(entry)) continue;
		const bound = idToIndex.get(entry.data.coversUpToId);
		if (bound !== undefined && recordedCovers.has(bound)) resolved.add(bound);
	}
	return resolved;
}

/** A cliff entry with its resolvable branch geometry, in branch order. */
export type UnresolvedCliff = {
	/** The declared span's end — the boundary the cliff declares accounted-for. */
	coversUpToId: string;
	/** The declaring covered-prefix tip id at commit (undefined for pre-shape entries). */
	fromId: string | undefined;
	/** Branch index of `coversUpToId` (the span's end, inclusive). */
	coversIndex: number;
	/** Branch index of `fromId`, or −1 when absent/unresolvable (span reads from the head). */
	fromIndex: number;
	/** Branch index of the cliff entry itself. */
	index: number;
};

/**
 * Declared-pending pre-pass (T3, load-bearing): branch indexes of pending boundaries that sit
 * inside a cliff's declared span `(fromIndex, coversIndex]` and therefore never block — the
 * declaration is a BRANCH PROPERTY, not walk order. Without this pre-pass the walk is
 * branch-order and a recorded marker AFTER the cliff but covering a region the walk reads
 * BEFORE the cliff stays blocked by the declared region's pending forever (machine-verified
 * under-claim: with a cliff at raw-6, om-7/om-8 can never extend the tip and every later
 * session snap re-folds at the cliff boundary). A cliff without a resolvable `fromId` reads
 * from the branch head (`fromIndex` −1).
 */
export function declaredPendingBounds(branch: Entry[], idToIndex: Map<string, number>): Set<number> {
	const spans: Array<{ fromIndex: number; coversIndex: number }> = [];
	for (const entry of branch) {
		if (!isObservationsCliffEntry(entry)) continue;
		const coversIndex = idToIndex.get(entry.data.coversUpToId);
		if (coversIndex === undefined) continue; // stale/foreign cliff — declares nothing locatable
		const fromIndex = entry.data.fromId !== undefined ? (idToIndex.get(entry.data.fromId) ?? -1) : -1;
		spans.push({ fromIndex, coversIndex });
	}

	const declared = new Set<number>();
	if (spans.length === 0) return declared;
	for (const entry of branch) {
		if (!isObservationsPendingEntry(entry)) continue;
		const bound = idToIndex.get(entry.data.coversUpToId);
		if (bound === undefined) continue;
		for (const span of spans) {
			if (bound > span.fromIndex && bound <= span.coversIndex) {
				declared.add(bound);
				break;
			}
		}
	}
	return declared;
}

/**
 * The pending boundaries that still count as holes for consumers that need "unresolved"
 * directly (compaction's R5 wait guard): neither exact-covered (superseded by a recorded
 * marker at C == P) nor declared (inside a cliff's accounted-for span). Same rule as
 * coveredPrefix's pass-1 collection — one definition, every consumer.
 */
export function unresolvedPendingBounds(branch: Entry[], idToIndex?: Map<string, number>): Set<number> {
	const indexes = idToIndex ?? entryIndexById(branch);
	const resolved = exactCoveredPendingBounds(branch, indexes);
	const declared = declaredPendingBounds(branch, indexes);
	const bounds = new Set<number>();
	for (const entry of branch) {
		if (!isObservationsPendingEntry(entry)) continue;
		const bound = indexes.get(entry.data.coversUpToId);
		if (bound === undefined || resolved.has(bound) || declared.has(bound)) continue;
		bounds.add(bound);
	}
	return bounds;
}

/**
 * Unresolved cliffs in branch order: cliff entries whose declared region has never been
 * observed — no recorded marker anywhere on the branch covers exactly `coversIndex` (the
 * exact mirror of the exactCoveredPendingBounds rule; backfill success commits recorded at
 * C == P, which drops the cliff from this set without mutating the durable record —
 * resolution is always branch-derived).
 */
export function unresolvedCliffs(branch: Entry[]): UnresolvedCliff[] {
	const idToIndex = entryIndexById(branch);
	const recordedCovers = new Set<number>();
	for (const entry of branch) {
		if (!isObservationsRecordedEntry(entry)) continue;
		const coversIndex = idToIndex.get(entry.data.coversUpToId);
		if (coversIndex !== undefined) recordedCovers.add(coversIndex);
	}

	const cliffs: UnresolvedCliff[] = [];
	for (let i = 0; i < branch.length; i++) {
		const entry = branch[i];
		if (!isObservationsCliffEntry(entry)) continue;
		const coversIndex = idToIndex.get(entry.data.coversUpToId);
		if (coversIndex === undefined) continue;
		if (recordedCovers.has(coversIndex)) continue; // superseded: the region is observed now
		cliffs.push({
			coversUpToId: entry.data.coversUpToId,
			fromId: entry.data.fromId,
			coversIndex,
			fromIndex: entry.data.fromId !== undefined ? (idToIndex.get(entry.data.fromId) ?? -1) : -1,
			index: i,
		});
	}
	return cliffs;
}

/** The in-prefix promotable observation pool: consolidation's drain set (T4). */
export type PromotableObservations = {
	/** Active (non-tombstoned) observations whose originating marker lies inside the covered prefix, in fold (first-valid-record-wins) order. */
	observations: Observation[];
	/** Token total of `observations`. */
	tokens: number;
};

/**
 * The promotion batches a consolidator may legally drain: observations whose ORIGINATING
 * `om.observations.recorded` marker lies inside the contiguous covered prefix (T4, task
 * 2a95360e — owner's determinism rule). Consolidating conclusions delivered by a marker
 * BEYOND the prefix while the prefix is severed severs the durable tier's derivation chains:
 * the memory would present x+1 conclusions as standing facts while x is missing. Post-hole
 * observations wait in the raw pool until a hole-closing retry or a T3 cliff extends the tip
 * past their origin (then they become promotable, with the cliff fee note as batch metadata).
 *
 * Attribution mirrors foldLedger exactly: FIRST-VALID-RECORD-WINS by timestamp — an attempt-
 * duplicate of an older timestamp in a LATER marker never re-attributes the observation.
 * Marker validity mirrors coveredPrefix: a recorded marker whose coversUpToId does not resolve
 * on the branch is stale/foreign and is skipped BOTH as a tip candidate and as an attribution
 * origin (its observations stay raw-pool-only unless a later in-prefix marker re-delivers
 * them). Tombstones subtract at timestamp level exactly as foldLedger drops them — drop
 * entries are walk-invisible to the coverage prefix and contribute nothing else here.
 */
export function promotableObservations(branch: Entry[]): PromotableObservations {
	const idToIndex = entryIndexById(branch);
	const tipIndex = coveredPrefix(branch).tipIndex;

	// Attribution walk — branch order, first-valid-record-wins. The branch index of the first
	// valid marker carrying a timestamp IS that observation's origin for prefix-range tests.
	const attributed = new Map<string, { observation: Observation; coversIndex: number }>();
	for (const entry of branch) {
		if (!isObservationsRecordedEntry(entry)) continue;
		const coversIndex = idToIndex.get(entry.data.coversUpToId);
		if (coversIndex === undefined) continue; // stale/foreign marker — no prefix evidence
		for (const observation of entry.data.observations) {
			if (attributed.has(observation.timestamp)) continue;
			attributed.set(observation.timestamp, { observation, coversIndex });
		}
	}

	// Tombstone subtraction at timestamp level, exactly as foldLedger does (all valid drop
	// entries subtract, regardless of their anchor — drops never figure in coverage semantics).
	const dropped = new Set<string>();
	for (const entry of branch) {
		if (!isObservationsDroppedEntry(entry)) continue;
		for (const timestamp of entry.data.observationTimestamps) dropped.add(timestamp);
	}

	const observations: Observation[] = [];
	let tokens = 0;
	for (const { observation, coversIndex } of attributed.values()) {
		// An origin at/before the tip lies inside the covered prefix — promotable. Beyond it
		// (blocked or fresh frontier, tipIndex −1 included) it waits for a retry or a cliff.
		if (coversIndex > tipIndex) continue;
		if (dropped.has(observation.timestamp)) continue;
		observations.push(observation);
		tokens += observation.tokenCount;
	}
	return { observations, tokens };
}

/**
 * The latest valid pending marker (append-only supersession — latest in branch order wins)
 * for one dispatch boundary. `undefined` means never attempted (or only invalid markers):
 * pre-spawn dispatch reads this to derive the tier (see dispatchTierFor), and the failure-
 * bookkeeping path feeds it as `prev` into nextPendingAttempt.
 */
export function latestPendingAttemptFor(
	branch: Entry[],
	coversUpToId: string,
): ObservationsPendingEntryData | undefined {
	let latest: ObservationsPendingEntryData | undefined;
	for (const entry of branch) {
		if (isObservationsPendingEntry(entry) && entry.data.coversUpToId === coversUpToId) latest = entry.data;
	}
	return latest;
}

/**
 * Tier bookkeeping decision for one boundary, from its latest pending marker's counters.
 * Exhausting primary (2 attempts) moves the chain to the fallback tier (the session model,
 * 3 attempts); exhausting both is the terminal condition — dispatch skips the boundary
 * in-process and T3's cliff declares it durably.
 */
export function dispatchTierFor(pending: ObservationsPendingEntryData | undefined): "primary" | "fallback" | "terminal" {
	if (!pending || pending.primaryAttempts < PRIMARY_ATTEMPT_CAP) return "primary";
	if (pending.fallbackAttempts < FALLBACK_ATTEMPT_CAP) return "fallback";
	return "terminal";
}

/**
 * The earliest still-blocking pending boundary strictly beyond `afterIndex` — the dispatch
 * re-dispatch anchor (T2): a failed chunk's region is truncated exactly at its failed
 * boundary so a successful retry's recorded marker ends on it (C == P) and resolves it.
 * Exact-cover-resolved pendings (see the pre-pass above) are not holes.
 */
export function earliestBlockingPendingBeyond(branch: Entry[], afterIndex: number): BlockingPending | undefined {
	const idToIndex = entryIndexById(branch);
	// One unresolved-hole rule for every consumer (T2 dispatch shares the exact-cover rule and
	// now the declared-span rule too): resolved-by-exact-cover and declared-with-accounting
	// pendings are not holes.
	const unresolved = unresolvedPendingBounds(branch, idToIndex);

	let earliest: BlockingPending | undefined;
	for (const entry of branch) {
		if (!isObservationsPendingEntry(entry)) continue;
		const index = idToIndex.get(entry.data.coversUpToId);
		if (index === undefined || index <= afterIndex) continue;
		if (!unresolved.has(index)) continue;
		if (!earliest || index < earliest.index) earliest = { coversUpToId: entry.data.coversUpToId, index };
	}
	return earliest;
}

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
 *   supersedes the pending marker without any mutation — append-only ledger semantics. The
 *   supersession is walk-order independent: a pending whose boundary is covered EXACTLY by
 *   some recorded marker anywhere on the branch (C == P) does not block, even when the
 *   marker landed after later ones (removes the walk-order under-claim where om-7/om-8
 *   stayed blocked after a late appended retry resolved the hole between them).
 * - A cliff extends the tip to its coversIndex regardless of pendings within — the cliff IS
 *   the declaration that those regions are resolved-with-accounting. Declared pendings are
 *   resolved BEFORE the walk (declaredPendingBounds): a pending inside a cliff's declared
 *   span `(fromIndex, coversIndex]` never blocks, so recorded markers covering regions the
 *   walk reads before the cliff can still advance the tip — declaration is a branch property,
 *   not walk order. Pendings beyond the cliff's coversIndex (unresolved by the declaration)
 *   keep blocking later markers.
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
	// already walked, so collect them all before any cover marker is evaluated. Pendings
	// resolved by exact cover (below) are excluded here: they no longer block anything.
	const resolved = exactCoveredPendingBounds(branch, idToIndex);
	const declared = declaredPendingBounds(branch, idToIndex);
	const pendingBounds = new Set<number>();
	for (const entry of branch) {
		if (!isObservationsPendingEntry(entry)) continue;
		const bound = idToIndex.get(entry.data.coversUpToId);
		if (bound === undefined) continue; // unresolved ids ignored
		if (resolved.has(bound)) continue; // resolved by exact cover anywhere on the branch
		if (declared.has(bound)) continue; // resolved-with-accounting by a cliff declaration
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
