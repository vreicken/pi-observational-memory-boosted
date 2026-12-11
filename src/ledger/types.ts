/**
 * Ledger custom-type vocabulary for observational memory (v1, minimal schema).
 *
 * Trimmed from OM V3: the reflections tier, the `relevance` field, `sourceEntryIds`,
 * content-hash ids, and the usage tier are all gone. An observation is the minimal
 * `{ timestamp, content, tokenCount }`; the precise event-`timestamp` doubles as the id
 * (the orchestrator guarantees uniqueness at commit — see ../ids.ts).
 *
 * Format change (decision 2026-11-13): id-timestamps are now UTC-qualified
 * ("YYYY-MM-DDTHH:MM:SSZ", disambiguated as "…SS.NNZ"). Pre-swap ledgers carried local,
 * offset-less ids; none are assumed to exist, so there is no migration or mixed-ledger handling.
 */

/** Observer output committed by the orchestrator; the buffer tier. */
export const OM_OBSERVATIONS_RECORDED = "om.observations.recorded";
/** Promotion tombstones written by the orchestrator after a consolidator run (Phase B). */
export const OM_OBSERVATIONS_DROPPED = "om.observations.dropped";
/** Compaction details type stamped into the compaction entry's `details`. */
export const OM_FOLDED = "om.folded";
/** Per-session on/off gate state. Explicit `/om` entries win; no entry → `enabledByDefault`. */
export const OM_ENABLED = "om.enabled";
/**
 * Per-worker cost record (one per finished worker run). The orchestrator appends these from
 * pi's built-in `usage.cost.total`, reported back by the worker extension via the cost file.
 * Summed across the WHOLE session (every branch), so spend never rolls back under /tree.
 */
export const OM_COST = "om.cost";
/**
 * Durable failure/empty-attempt marker for an observation slice. Appended by the dispatch
 * consumer (T2) when an observer run over a slice fails or returns zero observations;
 * ONE attempt per boundary per tier (counters shared across outcomes — an empty pass
 * consumes the same attempt slot as a hard failure). Blocks coveredPrefix — ALWAYS, for
 * both outcomes: never-attempted (no marker) / attempted-and-failed ("failed") /
 * attempted-and-empty ("empty") are three distinct durable states, and only the first one
 * lets a later marker claim the boundary as covered. The latest pending marker per
 * coversUpToId (branch order) is the authoritative attempt state (append-only supersession).
 */
export const OM_OBSERVATIONS_PENDING = "om.observations.pending";
/**
 * Coverage cliff (T1 anticipates the contract; T3 owns the fuller record shape). A cliff is
 * the declaration that every pending marker within its declared region — from the
 * covered-prefix tip through its coversUpToId — is resolved-with-accounting, so
 * coveredPrefix extends past those pendings to the cliff's coversUpToId.
 */
export const OM_OBSERVATIONS_CLIFF = "om.observations.cliff";

/**
 * One session-tree entry, as stored in the session JSONL.
 */
export type Entry = {
	type: string;
	id: string;
	timestamp?: string;
	message?: unknown;
	content?: unknown;
	customType?: string;
	summary?: unknown;
	fromId?: string;
	data?: unknown;
	details?: unknown;
	firstKeptEntryId?: string;
};

/**
 * Minimal observation unit (decision 9 / L5).
 * - `timestamp`: the orchestrator-assigned precise, unique id-timestamp
 *   (UTC "YYYY-MM-DDTHH:MM:SSZ" with an optional ".NN" disambiguator before the trailing
 *   "Z" — "…:00Z", "…:00.01Z", …). Doubles as the id.
 * - `content`: single-line plain prose.
 * - `tokenCount`: computed in code (never by the model).
 */
export type Observation = {
	timestamp: string;
	content: string;
	tokenCount: number;
};

export type ObservationsRecordedEntryData = {
	observations: Observation[];
	coversUpToId: string;
	/**
	 * Positional coverage (task 0f61db18): the payload's FIRST source entry id — the marker
	 * covers the interval `[coversFromId, coversUpToId]`. Optional for LEGACY shapes only:
	 * absent → the uniform fallback rule applies (the coverage scan decides, no migration
	 * machinery — owner ruling 2026-12-11): a `coversUpToId` resolving to a canonical unit
	 * end covers that unit's span; any other legacy shape contributes no coverage.
	 * Tip-lane and region dispatches always commit it.
	 */
	coversFromId?: string;
};

export type ObservationsDroppedEntryData = {
	observationTimestamps: string[];
	coversUpToId: string;
};

/** Outcome of an attempted observation slice — honest-accounting metadata on a pending marker.
 * It does NOT branch the covered-prefix rule (all pending markers block); consumers like T3's
 * cliff record and /om:status use it to tell "worker died / extraction failed" apart from
 * "worked but found nothing".
 */
export type PendingOutcome = "failed" | "empty";
/** Attempt tier — the two-tier observer chain walks primary (preferred) → fallback (session model). */
export type PendingAttemptTier = "primary" | "fallback";

/**
 * Attempt pacing (agreed design): counts only, no wall clock — one attempt per boundary per
 * tier, turn cadence is the backoff. Caps are enforced where stored (the builder + the
 * pacing helper), never inferred from history. Exhausting both tiers (2 primary + 3 fallback
 * on one boundary) is T3's cliff-declaration terminal condition.
 */
export const PRIMARY_ATTEMPT_CAP = 2;
export const FALLBACK_ATTEMPT_CAP = 3;

export type ObservationsPendingEntryData = {
	/** Id of the attempted slice's LAST source entry (same anchor convention as recorded/dropped). */
	coversUpToId: string;
	outcome: PendingOutcome;
	/** Per-tier attempt counters — non-negative ints, capped; SHARED across outcomes. */
	primaryAttempts: number;
	fallbackAttempts: number;
};

/**
 * Cliff entry (T3's fuller record on T1's anchor): `{ coversUpToId, fromId }`.
 *
 * `coversUpToId` stays the T1 anchor and is the only field the coveredPrefix primitive reads
 * for validity (fail-closed on unknown data). `fromId` (optional) is T3's bounds field — the
 * covered-prefix tip id at declaration — naming where an unobserved region STARTED so the
 * declaration is a branch property: a pending whose boundary lies within a cliff's declared
 * span `(fromIndex, coversIndex]` never blocks coverage, walk order notwithstanding. Absent
 * (pre-shape entries) the span reads as starting at the branch head.
 */
export type ObservationsCliffEntryData = {
	coversUpToId: string;
	fromId?: string;
};

export type CostEntryData = {
	costUsd: number;
	role: "observer" | "consolidator";
	runId: string;
	/** Which tier of the observer model chain ran the run; absent on pre-existing entries. */
	tier?: PendingAttemptTier;
};

/** Stamped into the compaction entry's `details` so a future visible projection can read it back. */
export type MemoryDetails = {
	type: typeof OM_FOLDED;
	version: 1;
	observations: Observation[];
};

export type MemoryCustomType = typeof OM_OBSERVATIONS_RECORDED | typeof OM_OBSERVATIONS_DROPPED;

export function isNonEmptyString(value: unknown): value is string {
	return typeof value === "string" && value.length > 0;
}

export function isNonEmptyStringArray(value: unknown): value is string[] {
	return Array.isArray(value) && value.length > 0 && value.every(isNonEmptyString);
}

function isTokenCount(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object";
}

export function isObservation(value: unknown): value is Observation {
	if (!isPlainRecord(value)) return false;
	return (
		isNonEmptyString(value.timestamp) &&
		isNonEmptyString(value.content) &&
		!/\r|\n/.test(value.content) &&
		isTokenCount(value.tokenCount)
	);
}

export function isObservationsRecordedData(value: unknown): value is ObservationsRecordedEntryData {
	if (!isPlainRecord(value)) return false;
	return (
		Array.isArray(value.observations) &&
		value.observations.length > 0 &&
		value.observations.every(isObservation) &&
		isNonEmptyString(value.coversUpToId) &&
		// coversFromId is the positional coverage start (task 0f61db18 AC 3) — optional for
		// legacy shapes; when present it must be a non-empty entry id.
		(value.coversFromId === undefined || isNonEmptyString(value.coversFromId))
	);
}

export function isObservationsDroppedData(value: unknown): value is ObservationsDroppedEntryData {
	if (!isPlainRecord(value)) return false;
	return isNonEmptyStringArray(value.observationTimestamps) && isNonEmptyString(value.coversUpToId);
}

function isAttemptCount(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

export function isObservationsPendingData(value: unknown): value is ObservationsPendingEntryData {
	if (!isPlainRecord(value)) return false;
	if (!isNonEmptyString(value.coversUpToId)) return false;
	if (value.outcome !== "failed" && value.outcome !== "empty") return false;
	if (!isAttemptCount(value.primaryAttempts) || !isAttemptCount(value.fallbackAttempts)) return false;
	// Caps enforced at validation too: a stored marker can never sit beyond its tier's cap.
	return (
		(value.primaryAttempts as number) <= PRIMARY_ATTEMPT_CAP && (value.fallbackAttempts as number) <= FALLBACK_ATTEMPT_CAP
	);
}

export function isObservationsCliffData(value: unknown): value is ObservationsCliffEntryData {
	// Minimal anchor only — every further field is T3-owned pass-through data.
	if (!isPlainRecord(value)) return false;
	return isNonEmptyString(value.coversUpToId);
}

export function isMemoryDetails(value: unknown): value is MemoryDetails {
	if (!isPlainRecord(value)) return false;
	return (
		value.type === OM_FOLDED &&
		value.version === 1 &&
		Array.isArray(value.observations) &&
		value.observations.every(isObservation)
	);
}

export function isObservationsRecordedEntry(entry: Entry): entry is Entry & {
	type: "custom";
	customType: typeof OM_OBSERVATIONS_RECORDED;
	data: ObservationsRecordedEntryData;
} {
	return entry.type === "custom" && entry.customType === OM_OBSERVATIONS_RECORDED && isObservationsRecordedData(entry.data);
}

export function isCostEntry(entry: Entry): entry is Entry & {
	type: "custom";
	customType: typeof OM_COST;
	data: CostEntryData;
} {
	if (entry.type !== "custom" || entry.customType !== OM_COST) return false;
	const data = entry.data as Record<string, unknown> | undefined;
	// tier is optional validator-wise (absence stays valid for pre-existing entries); when
	// present it must name a real attempt tier.
	const tierValid = data?.tier === undefined || data.tier === "primary" || data.tier === "fallback";
	return (
		!!data &&
		typeof data.costUsd === "number" &&
		Number.isFinite(data.costUsd as number) &&
		(data.costUsd as number) >= 0 &&
		tierValid
	);
}

/**
 * Sum every `om.cost` entry across the WHOLE session. Callers MUST pass all entries
 * (`getEntries()`), NOT a single branch (`getBranch()`): counting every branch is what makes
 * real spend monotonic — it never decreases when /tree navigates onto another branch.
 */
export function sumSessionCost(allEntries: Entry[]): { costUsd: number; runs: number } {
	let costUsd = 0;
	let runs = 0;
	for (const entry of allEntries) {
		if (isCostEntry(entry)) {
			costUsd += (entry.data as CostEntryData).costUsd;
			runs += 1;
		}
	}
	return { costUsd, runs };
}

export function isObservationsDroppedEntry(entry: Entry): entry is Entry & {
	type: "custom";
	customType: typeof OM_OBSERVATIONS_DROPPED;
	data: ObservationsDroppedEntryData;
} {
	return entry.type === "custom" && entry.customType === OM_OBSERVATIONS_DROPPED && isObservationsDroppedData(entry.data);
}

export function isObservationsPendingEntry(entry: Entry): entry is Entry & {
	type: "custom";
	customType: typeof OM_OBSERVATIONS_PENDING;
	data: ObservationsPendingEntryData;
} {
	return entry.type === "custom" && entry.customType === OM_OBSERVATIONS_PENDING && isObservationsPendingData(entry.data);
}

export function isObservationsCliffEntry(entry: Entry): entry is Entry & {
	type: "custom";
	customType: typeof OM_OBSERVATIONS_CLIFF;
	data: ObservationsCliffEntryData;
} {
	return entry.type === "custom" && entry.customType === OM_OBSERVATIONS_CLIFF && isObservationsCliffData(entry.data);
}

export function buildObservationsRecordedData(
	observations: Observation[],
	coversUpToId: string,
	coversFromId?: string,
): ObservationsRecordedEntryData | undefined {
	if (observations.length === 0 || !isNonEmptyString(coversUpToId)) return undefined;
	return { observations, coversUpToId, ...(isNonEmptyString(coversFromId) ? { coversFromId } : {}) };
}

export function buildObservationsDroppedData(
	observationTimestamps: string[],
	coversUpToId: string,
): ObservationsDroppedEntryData | undefined {
	if (observationTimestamps.length === 0 || !isNonEmptyString(coversUpToId)) return undefined;
	return { observationTimestamps, coversUpToId };
}

/**
 * Cliff record builder (T3): `{ coversUpToId, fromId }` anchored on `coversUpToId`; `fromId`
 * carries the declaring tip when one exists (fresh-frontier all-failed declarations have no
 * tip id — the field is simply omitted, and the span reads from the branch head).
 */
export function buildObservationsCliffData(
	coversUpToId: string,
	fromId?: string,
): ObservationsCliffEntryData | undefined {
	if (!isNonEmptyString(coversUpToId)) return undefined;
	return { coversUpToId, ...(isNonEmptyString(fromId) ? { fromId } : {}) };
}

export function buildObservationsPendingData(
	coversUpToId: string,
	outcome: PendingOutcome,
	primaryAttempts: number,
	fallbackAttempts: number,
): ObservationsPendingEntryData | undefined {
	// Caps enforced in the stored state, not inferred from history: a builder that would
	// produce a beyond-cap marker fails closed instead.
	return isObservationsPendingData({ coversUpToId, outcome, primaryAttempts, fallbackAttempts })
		? { coversUpToId, outcome, primaryAttempts, fallbackAttempts }
		: undefined;
}
