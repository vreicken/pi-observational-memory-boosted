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
	isObservationsRecordedEntry,
	type ObservationsPendingEntryData,
} from "./types.js";
import { scanCoverage } from "./coverage-scan.js";

/**
 * A cliff entry with its resolvable branch geometry, in branch order. RETAINED read-only for
 * grandfathered display (task 6090069b AC 4/AC 8): cursor-era sessions recorded cliff
 * declarations whose /om:status and gap-notice lines must keep rendering; NEW sessions never
 * declare cliffs (declareTerminalCliffs is deleted — the compaction cut is scan-derived).
 */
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
 * Unresolved cliffs in branch order: cliff entries whose declared region has never been
 * observed — no recorded marker anywhere on the branch covers exactly `coversIndex` (the
 * recordedCovers supersession rule, RETAINED: a re-observed grandfathered region still
 * resolves its /om:status line and its gap notice — deleting the supersession wholesale
 * would strand old-session hole notices forever). Resolution is always branch-derived; the
 * durable record is never mutated.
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

/** The promotable observation pool: consolidation's drain set (T4, re-based onto the coverage scan). */
export type PromotableObservations = {
	/** Active (non-tombstoned) observations whose originating marker is promotable, in coverage order. */
	observations: Observation[];
	/** Token total of `observations`. */
	tokens: number;
};

/**
 * The promotion batches a consolidator may legally drain (T4, re-based onto the positional
 * coverage scan — task 0f61db18 AC 9): an observation is promotable iff its ORIGINATING
 * marker's coverage interval ends at-or-before the coverage watermark. A stronger form of
 * the task-6090069b derivation-chain guarantee — contiguity is built in: everything at-or-
 * before the watermark is covered (marker intervals ∪ terminal gaps), everything past it
 * rides verbatim and its conclusions are not yet in the buffer. Terminal gaps jump the
 * watermark without gating promotion (they are honest accounting — the durable gap record,
 * VR ruling f). No in-flight term: an in-flight run has committed nothing, so its region
 * stays uncovered and the watermark cannot pass it.
 *
 * Attribution mirrors foldLedger exactly: FIRST-VALID-RECORD-WINS by timestamp — an attempt-
 * duplicate of an older timestamp in a LATER marker never re-attributes the observation. A
 * marker's origin end is its coverage interval's end ordinal. GRANDFATHERED shapes that
 * contribute no coverage (non-unit-end legacy markers, stale/foreign ids) attribute
 * display-only with an unbounded origin end, which never satisfies the gate. Tombstones
 * subtract at timestamp level exactly as foldLedger drops them (position-independently —
 * drops never figure in coverage semantics). Drain order is coverage order: ascending
 * origin end, first-valid (branch) order on ties.
 */
export function promotableObservations(branch: Entry[]): PromotableObservations {
	const scan = scanCoverage(branch);
	const ordinals = new Map<string, number>();
	for (let ord = 0; ord < scan.sourceIds.length; ord++) ordinals.set(scan.sourceIds[ord], ord);

	// Attribution walk — branch order, first-valid-record-wins. The originating marker of the
	// first valid record carrying a timestamp IS that observation's origin for the gate test.
	const attributed = new Map<string, { observation: Observation; endOrd: number; order: number }>();
	let walk = 0;
	for (const entry of branch) {
		walk++;
		if (!isObservationsRecordedEntry(entry)) continue;
		// endOrd stays +Infinity when the marker contributes no coverage (legacy shape,
		// unresolvable or degenerate interval) — display-only, never promotable.
		const endOrd = scan.endOrdByCoversId.get(entry.data.coversUpToId) ?? Number.POSITIVE_INFINITY;
		for (const observation of entry.data.observations) {
			if (attributed.has(observation.timestamp)) continue;
			attributed.set(observation.timestamp, { observation, endOrd, order: walk });
		}
	}

	// Tombstone subtraction at timestamp level, exactly as foldLedger does (all valid drop
	// entries subtract, regardless of their anchor — drops never figure in coverage semantics).
	const dropped = new Set<string>();
	for (const entry of branch) {
		if (!isObservationsDroppedEntry(entry)) continue;
		for (const timestamp of entry.data.observationTimestamps) dropped.add(timestamp);
	}

	const promoted = [...attributed.values()].filter(
		(item) => item.endOrd <= scan.watermark && !dropped.has(item.observation.timestamp),
	);
	promoted.sort((a, b) => a.endOrd - b.endOrd || a.order - b.order);

	const observations: Observation[] = [];
	let tokens = 0;
	for (const { observation } of promoted) {
		observations.push(observation);
		tokens += observation.tokenCount;
	}
	return { observations, tokens };
}
/**
 * Pacing helper — the attempt builder behind durable failure markers. Returns the next
 * pending-marker state after committing one more attempt on `tier`, or undefined when that
 * tier already sits at its cap (undefined IS the per-tier terminal condition: no further
 * spawns on this unit — the hunter stops selecting it, exhaustion is honest accounting).
 *
 * Attempt counters are SHARED across outcomes: an empty pass consumes the same per-unit,
 * per-tier attempt slot as a hard failure. `outcome` is honest-accounting metadata carried
 * on the marker (/om:status consumers), not a pacing rule.
 *
 * On `prev === undefined` (first attempt on this region) pass the region's end id; the
 * marker starts with count 1 on the named tier, 0 on the other. With `prev` defined the
 * marker RE-KEYS to the passed `coversUpToId` when one is supplied — region growth inherits
 * the overlapping chain's counters and moves the chain's anchor to the new region end (AC 8:
 * repeated failures on a GROWING open-span delta reach terminal instead of resetting at
 * every tip move); with no `coversUpToId` the prev anchor is preserved (unit-keyed callers).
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
		const anchor = isNonEmptyString(coversUpToId) ? coversUpToId : prev.coversUpToId;
		return buildObservationsPendingData(anchor, outcome, primaryAttempts, fallbackAttempts);
	}
	if (!isNonEmptyString(coversUpToId)) return undefined;
	return buildObservationsPendingData(
		coversUpToId,
		outcome,
		tier === "primary" ? 1 : 0,
		tier === "fallback" ? 1 : 0,
	);
}
