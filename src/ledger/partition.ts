/**
 * The canonical unit partition (task 6090069b) — one pure, kind-based partition function
 * over the append-only branch, derived from SOURCE entry kinds only. No token arithmetic
 * anywhere in the combinator: identical branch → identical unit chain, re-derivable at any
 * time by dispatch, compaction, consolidation and /om:status without consulting any cursor.
 *
 * Combinator rules (owner-decided, on the verified real pi entry shapes — thinking, text and
 * toolCall blocks are fused into ONE assistant message entry; tool results are separate
 * consecutive message entries):
 *
 *  1. A `toolResult` message never opens a unit — it glues to the open unit (a result is
 *     never split from the call that produced it, nor from the interpretation that reads it).
 *  2. A `user` message always closes the current unit and opens a new one (consecutive user
 *     messages get separate units — mid-turn steering handled for free).
 *  3. An `assistant` message glues to the currently open unit — tool-calling and text-only
 *     alike. AC 1's original rule 3 ("an assistant message carrying ≥1 toolCall block closes
 *     and opens") is realized as GLUE here: applied literally to the VERIFIED real shapes
 *     (thinking+text+toolCall fused into ONE assistant entry) it would split the owner's
 *     pinned AC 9(f) sequence into 5 units, contradicting AC 9(f)'s pinned parse of exactly
 *     3 (unit 1 = user+deliberation+2 calls+results+interpretation as ONE unit; unit 3 =
 *     steering+reaction+call+result as one frontier). The owner's described unit contents
 *     govern: a unit is one turn's complete exchange, and the user's request is never split
 *     from the work done for it. Rule 3's stated goal — a result is never split from the
 *     interpretation — holds trivially under glue.
 *  4. Non-message source kinds (ruled by eviction.ts precedent; wild data: zero occurrences
 *     in every recorded session):
 *     - `branch_summary` closes and opens (isTurnStarter precedent — it terminates spans but
 *       never joins them, and is itself un-evictable/static content, safe to observe).
 *     - `custom_message` glues to the open unit (annotation-class content).
 *     - A glue kind with no open unit (branch head) opens a unit.
 *
 * Canonical identity: unit id = its END entry id. Stable forever — appending never moves old
 * boundaries; the frontier unit stays open until the next boundary entry or the settled tip.
 * A unit's "settled" state is branch-derived (no event-context probe): closed units are
 * settled by construction; the FRONTIER unit is unsettled iff every entry it holds is a user
 * message (no assistant/toolResult content yet) — turn_end dispatches the finished turn's
 * frontier immediately, while agent_start's lone-user frontier stays guarded.
 */

import { estimateEntryTokens } from "../tokens.js";
import { isSourceEntry } from "./progress.js";
import {
	PRIMARY_ATTEMPT_CAP,
	FALLBACK_ATTEMPT_CAP,
	isObservationsPendingEntry,
	isObservationsRecordedEntry,
	type Entry,
	type ObservationsPendingEntryData,
} from "./types.js";

export type CanonicalUnit = {
	/** Zero-based ordinal in the partition; stable for a given branch. */
	index: number;
	/** The unit's source entries, in branch order. */
	entries: Entry[];
	/** Branch index of the unit's first source entry. */
	startIndex: number;
	/** Branch index of the unit's last source entry — the canonical boundary. */
	endIndex: number;
	/** Canonical unit id = the END entry's id. Stable forever under append-only growth. */
	endId: string;
	/** True when the unit is dispatchable: closed by a later boundary, or the frontier holds non-user content. */
	settled: boolean;
	/** True when every entry the unit holds is a user message — the frontier's unsettled condition. */
	onlyUserEntries: boolean;
};

function messageRole(entry: Entry): string | undefined {
	if (entry.type !== "message") return undefined;
	return (entry.message as { role?: string } | undefined)?.role;
}

/** A user message — the only message role that closes and opens a unit. */
function isUserMessageEntry(entry: Entry): boolean {
	return messageRole(entry) === "user";
}

/**
 * Partition the branch's source entries into canonical units. Pure: reads the branch,
 * writes nothing, consults no cursor and no marker. Non-source entries (ledger records,
 * compaction, context edits) are skipped cleanly — they neither open, close nor join units.
 */
export function partitionBranch(branch: Entry[]): CanonicalUnit[] {
	const units: CanonicalUnit[] = [];
	let open: { entries: Entry[]; startIndex: number; endIndex: number; onlyUser: boolean } | undefined;

	const close = () => {
		if (!open) return;
		const last = open.entries[open.entries.length - 1];
		units.push({
			index: units.length,
			entries: open.entries,
			startIndex: open.startIndex,
			endIndex: open.endIndex,
			endId: last.id,
			settled: true,
			onlyUserEntries: open.onlyUser,
		});
		open = undefined;
	};

	for (let i = 0; i < branch.length; i++) {
		const entry = branch[i];
		if (!isSourceEntry(entry)) continue;
		const role = messageRole(entry);
		const closesAndOpens = entry.type === "branch_summary" || role === "user";
		if (closesAndOpens) {
			close();
			open = { entries: [entry], startIndex: i, endIndex: i, onlyUser: isUserMessageEntry(entry) };
			continue;
		}
		// Glue kind (any assistant message / toolResult / custom_message); no open unit → opens one.
		if (!open) open = { entries: [], startIndex: i, endIndex: i, onlyUser: true };
		open.entries.push(entry);
		open.endIndex = i;
		if (!isUserMessageEntry(entry)) open.onlyUser = false;
	}
	close();

	// The frontier unit (last on the branch) is unsettled iff it holds only user entries.
	const frontier = units[units.length - 1];
	if (frontier) frontier.settled = !frontier.onlyUserEntries;
	return units;
}

/** The unit whose entry range contains branch `index`, or undefined. */
export function unitContainingIndex(units: readonly CanonicalUnit[], index: number): CanonicalUnit | undefined {
	return units.find((unit) => unit.startIndex <= index && index <= unit.endIndex);
}

/** Raw-token estimate of one unit (dispatch-layer only — never a combinator input). */
export function unitTokens(unit: CanonicalUnit): number {
	let total = 0;
	for (const entry of unit.entries) total += estimateEntryTokens(entry);
	return total;
}

/**
 * Tiny-unit verbatim threshold (owner band ~100–150 tok): a unit under this mechanical
 * dispatch-layer constant is recorded as a verbatim observation WITHOUT launching an
 * observer — zero LLM cost, zero attempt slots, deterministic content. The band stays tight
 * because verbatim of larger units is pool bloat (the ledger's distilled observations
 * average ~74 tok); tiny units are the exception because their verbatim is observation-sized
 * anyway and the ledger's smallest observations are decision-critical one-liners.
 */
export const VERBATIM_UNIT_TOKEN_THRESHOLD = 130;

/** The latest valid pending marker (append-only supersession — branch order wins) for one
 * canonical unit end id. `undefined` means never attempted. Moved here from coverage.ts with
 * the unit scan (the pre-spawn tiering reads it); re-exported through the ledger index. */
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
 * Tier bookkeeping decision for one canonical unit, from its latest pending marker's
 * counters. Exhausting primary (2 attempts) moves the chain to the fallback tier (the
 * session model, 3 attempts); exhausting both is the terminal condition — the hunter never
 * selects the unit and exhaustion is honest accounting (rescue is manual only, /om:retry-obs).
 */
export function dispatchTierFor(pending: ObservationsPendingEntryData | undefined): "primary" | "fallback" | "terminal" {
	if (!pending || pending.primaryAttempts < PRIMARY_ATTEMPT_CAP) return "primary";
	if (pending.fallbackAttempts < FALLBACK_ATTEMPT_CAP) return "fallback";
	return "terminal";
}

/**
 * The one flag scan over the canonical partition — the fold that replaces the cursor.
 * Per unit, derived purely from the branch (+ the caller's in-flight overlay):
 *
 *  - observed: any recorded marker (observer commit or verbatim-tier record) exists at the
 *    unit's canonical end id.
 *  - pending / tier: the unit's latest attempt state (counters per unit id; empty passes
 *    consume the same slot as failures).
 *  - exhausted: attempt caps hit with no recorded marker — terminal, never re-dispatched.
 *  - inFlight: the caller's overlay (an observer spawn is working this unit right now).
 *  - blocking (compaction-cut sense): content whose raw form must not be dropped while
 *    unaccounted — not observed AND (not exhausted OR in-flight). Exhausted units before a
 *    compaction cut render durable gap notices instead of blocking it.
 *
 * Serves exactly four consumers (mirroring the old coveredPrefix's four): hunter selection,
 * compaction cut, promotion gating, gap-notice/fee-note rendering.
 */
export type UnitFlag = {
	unit: CanonicalUnit;
	observed: boolean;
	exhausted: boolean;
	inFlight: boolean;
	pending: ObservationsPendingEntryData | undefined;
	tier: "primary" | "fallback" | "terminal";
	blocking: boolean;
};

export function scanUnitFlags(branch: Entry[], inFlightUnitIds?: ReadonlySet<string>): UnitFlag[] {
	const recordedEnds = new Set<string>();
	for (const entry of branch) {
		if (!isObservationsRecordedEntry(entry)) continue;
		recordedEnds.add(entry.data.coversUpToId);
	}
	const pendingByEnd = new Map<string, ObservationsPendingEntryData>();
	for (const entry of branch) {
		if (!isObservationsPendingEntry(entry)) continue;
		// Branch order walk: the latest marker per end id wins (append-only supersession).
		pendingByEnd.set(entry.data.coversUpToId, entry.data);
	}

	return partitionBranch(branch).map((unit) => {
		const pending = pendingByEnd.get(unit.endId);
		const tier = dispatchTierFor(pending);
		const observed = recordedEnds.has(unit.endId);
		const exhausted = !observed && tier === "terminal";
		const inFlight = inFlightUnitIds?.has(unit.endId) ?? false;
		const blocking = !observed && (!exhausted || inFlight);
		return { unit, observed, exhausted, inFlight, pending, tier, blocking };
	});
}

/**
 * Ids of the units currently being observed in-flight (the scan's overlay input). One in-flight
 * run may cover SEVERAL units (a dispatch batch, task 59dcd1f8): every run's `unitIds` list is
 * flattened, so the overlay covers the batch's whole unit range and the compaction cut scan
 * never cuts into a batch that is still working.
 */
export function inFlightUnitIdsOf(
	observersInFlight: Iterable<{ unitIds: readonly string[] }>,
): Set<string> {
	const ids = new Set<string>();
	for (const { unitIds } of observersInFlight) {
		for (const unitId of unitIds) ids.add(unitId);
	}
	return ids;
}
