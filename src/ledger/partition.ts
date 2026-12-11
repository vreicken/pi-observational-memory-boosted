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

/**
 * The latest pending marker (branch order) whose `coversUpToId` sits inside the source-id
 * span `[fromId, toId]` — the chain a dispatch of that region INHERITS (task 0f61db18 AC 8:
 * pending chains are position-keyed, and a region that grew over a previous failure inherits
 * its counters instead of resetting them; the old exact-end-id match re-keyed at every tip
 * move and reset the caps — the anti-storm mechanism fixes exactly that). Both ids resolve
 * against the branch's source-entry ordinals; an unresolvable boundary reads as unbounded on
 * that side (a grown tip's id not yet on the caller's snapshot still finds interior chains).
 */
export function latestPendingAttemptInSpan(
	branch: Entry[],
	fromId: string,
	toId: string,
): ObservationsPendingEntryData | undefined {
	const ordinals = new Map<string, number>();
	let ord = 0;
	for (const entry of branch) {
		if (!isSourceEntry(entry)) continue;
		ordinals.set(entry.id, ord++);
	}
	const fromOrd = ordinals.get(fromId) ?? -1;
	const toOrd = ordinals.get(toId) ?? Number.MAX_SAFE_INTEGER;
	if (fromOrd > toOrd) return undefined;
	let latest: ObservationsPendingEntryData | undefined;
	for (const entry of branch) {
		if (!isObservationsPendingEntry(entry)) continue;
		const pendingOrd = ordinals.get(entry.data.coversUpToId);
		if (pendingOrd === undefined || pendingOrd < fromOrd || pendingOrd > toOrd) continue;
		latest = entry.data;
	}
	return latest;
}

/** Raw-token estimate of one unit (dispatch-layer only — never a combinator input). */
export function unitTokens(unit: CanonicalUnit): number {
	let total = 0;
	for (const entry of unit.entries) total += estimateEntryTokens(entry);
	return total;
}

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
 * Tier bookkeeping decision for a dispatch region, from the chain of pending markers it
 * inherits (AC 8 — the region inherits overlapping pending chains' counters). Exhausting
 * primary (2 attempts) moves the chain to the fallback tier (the session model, 3 attempts);
 * exhausting both is the terminal condition — the hunter never selects the region and the
 * chain's region becomes a durable gap record (the coverage scan derives it; rescue is
 * manual only, /om:retry-obs).
 */
export function dispatchTierFor(pending: ObservationsPendingEntryData | undefined): "primary" | "fallback" | "terminal" {
	if (!pending || pending.primaryAttempts < PRIMARY_ATTEMPT_CAP) return "primary";
	if (pending.fallbackAttempts < FALLBACK_ATTEMPT_CAP) return "fallback";
	return "terminal";
}

/*
 * The unit-end `observed` flag scan (scanUnitFlags) is RETIRED (task 0f61db18): it was exact
 * in the whole-unit-dispatch era and incoherent once tip lanes create interior markers — the
 * dual-determinism artifact the owner ruled out (2026-12-11). Every coverage consumer routes
 * through `scanCoverage` (coverage-scan.ts) instead; the partition stays a pure, kind-derived
 * FRAMING helper (payload chunk boundaries, batch grouping, eviction spans, timestamp
 * anchoring) plus the attempt-pacing helpers below.
 */
