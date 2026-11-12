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
import { scanUnitFlags, unitContainingIndex, type CanonicalUnit } from "./partition.js";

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

/** The promotable observation pool: consolidation's drain set (T4, re-based onto the unit scan). */
export type PromotableObservations = {
	/** Active (non-tombstoned) observations whose originating unit is promotable, in fold (first-valid-record-wins) order. */
	observations: Observation[];
	/** Token total of `observations`. */
	tokens: number;
};

/**
 * The promotion batches a consolidator may legally drain (T4, task 2a95360e — owner's
 * determinism rule, re-based from coveredPrefix onto the canonical unit scan, task
 * 6090069b AC 7): an observation is promotable iff its ORIGINATING canonical unit is
 * observed AND every EARLIER unit is observed-or-exhausted. Consolidating conclusions
 * delivered by a unit while an earlier unit is still unobserved-and-live severs the durable
 * tier's derivation chains: the memory would present x+1 conclusions as standing facts
 * while x is missing. Exhausted units no longer gate promotion (they are honest accounting —
 * the old coveredPrefix rule stranded every later observation behind a terminal boundary
 * until a cliff was declared; the scan releases them), and coveredPrefix no longer gates
 * anything: the scan IS the gate.
 *
 * Attribution mirrors foldLedger exactly: FIRST-VALID-RECORD-WINS by timestamp — an attempt-
 * duplicate of an older timestamp in a LATER marker never re-attributes the observation.
 * Canonical markers (keyed at a unit's end id) attribute to that unit; GRANDFATHERED
 * cursor-era markers (coversUpToId not a canonical unit end) attribute to the unit
 * CONTAINING their covers index for display/accounting only — they do NOT satisfy the
 * scan's observed flag, so their unit stays unobserved and gates promotion until the
 * hunter re-observes it at its canonical end id (task 6090069b AC 8's hunter-ignores-them
 * rule makes that re-observation inevitable — self-healing; see
 * tests/ledger.coverage.test.ts's grandfathered-marker pin). Tombstones subtract at
 * timestamp level exactly as foldLedger drops them.
 */
export function promotableObservations(branch: Entry[]): PromotableObservations {
	const flags = scanUnitFlags(branch);
	const units = flags.map((flag) => flag.unit);

	// Promotion cutoff: the FIRST unit that is neither observed nor exhausted. Everything
	// strictly before it is promotable (when observed); it and everything after waits.
	let cutoffOrdinal = units.length;
	for (const flag of flags) {
		if (!flag.observed && !flag.exhausted) {
			cutoffOrdinal = flag.unit.index;
			break;
		}
	}

	const idToIndex = entryIndexById(branch);
	const unitByEndId = new Map<string, CanonicalUnit>();
	for (const unit of units) unitByEndId.set(unit.endId, unit);

	// Attribution walk — branch order, first-valid-record-wins. The originating unit of the
	// first valid marker carrying a timestamp IS that observation's origin for the scan test.
	const attributed = new Map<string, { observation: Observation; unitIndex: number }>();
	for (const entry of branch) {
		if (!isObservationsRecordedEntry(entry)) continue;
		const coversIndex = idToIndex.get(entry.data.coversUpToId);
		if (coversIndex === undefined) continue; // stale/foreign marker — no attribution
		const origin = unitByEndId.get(entry.data.coversUpToId) ?? unitContainingIndex(units, coversIndex);
		if (!origin) continue; // unresolvable against the partition (defensive)
		for (const observation of entry.data.observations) {
			if (attributed.has(observation.timestamp)) continue;
			attributed.set(observation.timestamp, { observation, unitIndex: origin.index });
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
	for (const { observation, unitIndex } of attributed.values()) {
		if (unitIndex >= cutoffOrdinal) continue;
		if (dropped.has(observation.timestamp)) continue;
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
 * On `prev === undefined` (first attempt on this unit) pass the unit's canonical end id;
 * the marker starts with count 1 on the named tier, 0 on the other. With `prev` defined the
 * unit id is preserved from prev and `coversUpToId` is ignored.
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
