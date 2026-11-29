import { describe, expect, it } from "vitest";

import { buildCompactionProjection, isSourceEntry, renderSummary } from "../src/ledger/index.js";
import { boundaryTailProposal, canSkipObserverWait, snapCutoff, snapFirstKeptEntryId } from "../src/hooks/compaction-hook.js";
import { inFlightUnitIdsOf } from "../src/ledger/index.js";
import {
	contextEditEntry,
	observation,
	observationsPendingEntry,
	observationsRecordedEntry,
	rawMessage,
	toolResultMessage,
	type TestEntry,
} from "./fixtures/session.js";

// 40 chars ⇒ 10 estimated tokens per source message.
const body = "x".repeat(40);

/** One recorded observation marker whose covers id is the unit end `id`. */
function om(id: string, content = "note"): TestEntry {
	return observationsRecordedEntry(`om-${id}`, {
		observations: [observation(`2026-05-02T10:00:${id.slice(-2).padStart(2, "0")}`, { content })],
		coversUpToId: id,
	});
}

/** A branch of six lone-user units (each raw message closes and opens): raw-1..raw-6. */
function unitBranch(observedIds: string[]): TestEntry[] {
	const branch: TestEntry[] = [];
	for (let i = 1; i <= 6; i++) {
		branch.push(rawMessage(`raw-${i}`, body));
		const marker = observedIds.find((id) => id === `raw-${i}`);
		if (marker) branch.push(om(marker));
	}
	return branch;
}

/**
 * Units raw-1..raw-4 observed, raw-5/raw-6 fresh (blocking): the legal region holds exactly
 * the ends raw-1..raw-4, with tails {50, 40, 30, 20} after each boundary.
 */
const LEGAL_BRANCH = unitBranch(["raw-1", "raw-2", "raw-3", "raw-4"]);

describe("snapFirstKeptEntryId", () => {
	it("snaps to the unit boundary whose tail is closest to tailTokens", () => {
		// Tails {50, 40, 30, 20}: tailTokens 40 is exact at raw-2 → keep raw-3.
		expect(snapFirstKeptEntryId(LEGAL_BRANCH, "raw-6", 40)).toBe("raw-3");
		// 22 is closest to raw-4's tail 20 (delta 2 < raw-3's 8) → keep raw-5.
		expect(snapFirstKeptEntryId(LEGAL_BRANCH, "raw-6", 22)).toBe("raw-5");
	});

	it("larger tailTokens favors the earlier boundary", () => {
		// 51: |50-51|=1 at raw-1 → keep raw-2.
		expect(snapFirstKeptEntryId(LEGAL_BRANCH, "raw-6", 51)).toBe("raw-2");
	});

	it("never snaps to or past the oldest blocking unit (the legal region ends before it)", () => {
		// Units raw-5/raw-6 are fresh: no candidate exists there, so even a huge tailTokens
		// cannot cut past raw-4 — the best the legal region offers wins.
		expect(snapFirstKeptEntryId(LEGAL_BRANCH, "raw-6", 10_000)).toBe("raw-2");
	});

	it("an exhausted unit stays inside the legal region (honest accounting, no data loss)", () => {
		// Unit raw-5 holds a terminal pending (2+3): the scan does NOT bound the region at it.
		const branch: TestEntry[] = [
			...unitBranch(["raw-1", "raw-2", "raw-3", "raw-4", "raw-5"]),
			rawMessage("raw-6", body),
			observationsPendingEntry("pending-6", { coversUpToId: "raw-6", outcome: "failed", primaryAttempts: 2, fallbackAttempts: 3 }),
		];
		// Candidates now end at raw-5 (tail 10); 9 is closest → keep raw-6.
		expect(snapFirstKeptEntryId(branch, "raw-6", 9)).toBe("raw-6");
	});

	it("an in-flight unit bounds the legal region like a fresh one", () => {
		// Unit raw-3 unobserved but IN FLIGHT: its commit could extend coverage, so the cut
		// cannot pass it — candidates end at raw-2.
		const branch = unitBranch(["raw-1", "raw-2", "raw-4"]);
		const snap = snapCutoff(branch, "raw-6", 45, new Set(["raw-3"]));
		// Tails inside the region: raw-1 → 50, raw-2 → 40. 45 ties; the earlier wins.
		expect(snap).toEqual({ firstKeptId: "raw-2", tail: 50 });
	});

	it("falls back to pi's proposal when no boundary qualifies", () => {
		// A fresh branch has no markers at all: unit 0 is blocking, the legal region is empty.
		const branch = unitBranch([]);
		expect(snapFirstKeptEntryId(branch, "raw-2", 5)).toBe("raw-2");
		const snap = snapCutoff(branch, "raw-2", 5);
		expect(snap.firstKeptId).toBe("raw-2");
		expect(snap.tail).toBeUndefined();
	});

	it("falls back to pi's proposal when a boundary exists but no source entry follows it", () => {
		// Only unit raw-2 carries a marker: candidates = {raw-2}, but nothing source follows it.
		const branch = unitBranch(["raw-2"]);
		const snap = snapCutoff(branch, "raw-2", 25);
		expect(snap.firstKeptId).toBe("raw-2");
		expect(snap.tail).toBeUndefined();
	});

	it("the kept start is never a tool result (defensive cut-point guard at glue-head units)", () => {
		// A glue-head unit opens with a tool result: unit [tr-0], endId tr-0. The next source
		// entry after it is the user opener — a valid cut point, so the boundary qualifies.
		const branch: TestEntry[] = [
			toolResultMessage("tr-0", body),
			om("tr-0"),
			rawMessage("raw-1", body),
			om("raw-1"),
			rawMessage("raw-2", body),
		];
		// Tails: tr-0 → 20, raw-1 → 10. 11 → raw-1 boundary → keep raw-2.
		expect(snapFirstKeptEntryId(branch, "raw-2", 11)).toBe("raw-2");
	});

	it("keeps the first valid cut point after the entry where the accumulated tail first fits tailTokens", () => {
		const branch = [
			rawMessage("raw-1", body), // tail behind it: 10 + 10 = 20 > 5 -> cut at the next valid cut point
			toolResultMessage("raw-2", body), // a tool result is never a valid cut point
			rawMessage("raw-3", body),
		];
		expect(boundaryTailProposal(branch, 5)).toBe("raw-3");
	});

	it("keeps the last source entry when nothing on the branch exceeds the tail target", () => {
		const branch = [rawMessage("raw-1", body), rawMessage("raw-2", body)];
		expect(boundaryTailProposal(branch, 100)).toBe("raw-2");
	});

	it("is unaffected by a context_edit omission on the branch (non-source, skips cleanly)", () => {
		const plain = [...LEGAL_BRANCH, rawMessage("raw-5", body), rawMessage("raw-6", body)];
		// The same branch with an omission appended (raw-1 was evicted by the flusher).
		const evicted = [...plain, contextEditEntry("ce-1", { targetId: "raw-1", replacement: null })];

		// A context_edit is not a source entry, so it is never a boundary or a cut point.
		expect(isSourceEntry(contextEditEntry("ce-1", { targetId: "raw-1", replacement: null }))).toBe(false);
		// Same snap with or without the omission: the edit sits after every boundary and changes
		// no boundary's tail, so the snap is identical.
		expect(snapFirstKeptEntryId(evicted, "raw-6", 22)).toBe(snapFirstKeptEntryId(plain, "raw-6", 22));
	});
});

describe("canSkipObserverWait (R5 fast path)", () => {
	const branch = LEGAL_BRANCH;
	const snap = snapCutoff(branch, "raw-6", 20); // raw-4 boundary: tail 20 exact, keep raw-5

	it("an in-flight BATCH covers every contained unit id — the cut never enters its range (task 59dcd1f8 AC 9)", () => {
		// A batch run over units raw-5+raw-6 registers BOTH ids. The snap's legal region ends
		// before the batch's oldest unit (raw-5), exactly as a solo in-flight observer on it
		// would force — the cut lands at the raw-4 boundary and never into the batch's range.
		const batched = snapCutoff(branch, "raw-6", 20, inFlightUnitIdsOf([{ unitIds: ["raw-5", "raw-6"] }]));
		expect(batched).toEqual({ firstKeptId: "raw-5", tail: 20 });
		// R5: every contained unit ends at-or-after the cutoff → the wait is skippable.
		expect(canSkipObserverWait(branch, batched.firstKeptId, batched.tail, 20, [{ unitIds: ["raw-5", "raw-6"] }])).toBe(true);
		// But a batch whose OLDEST unit lies before the cutoff blocks the wait (its commits
		// could still enter the projection) — the batch is treated as covering its whole range.
		expect(canSkipObserverWait(branch, snap.firstKeptId, snap.tail, 20, [{ unitIds: ["raw-2", "raw-5"] }])).toBe(false);
	});

	it("skips when there are no in-flight observers and the tail is at/under target", () => {
		expect(snap.firstKeptId).toBe("raw-5");
		expect(snap.tail).toBe(20);
		expect(canSkipObserverWait(branch, snap.firstKeptId, snap.tail, 20, [])).toBe(true);
	});

	it("skips when every in-flight observer works a unit at/after the cutoff", () => {
		// An observer on unit raw-6 (after the raw-5 cutoff) — its commit lands in the
		// verbatim tail and cannot affect the block or move the snap deeper.
		expect(canSkipObserverWait(branch, snap.firstKeptId, snap.tail, 20, [{ unitIds: ["raw-6"] }])).toBe(true);
		// An observer on the cutoff unit itself (raw-5) does not block either.
		expect(canSkipObserverWait(branch, snap.firstKeptId, snap.tail, 20, [{ unitIds: ["raw-5"] }])).toBe(true);
	});

	it("waits when an in-flight observer works a unit before the cutoff", () => {
		// A slow observer still on raw-2 would commit a marker that enters the projection.
		expect(canSkipObserverWait(branch, snap.firstKeptId, snap.tail, 20, [{ unitIds: ["raw-2"] }])).toBe(false);
	});

	it("waits when the in-flight unit id does not resolve in the branch", () => {
		expect(canSkipObserverWait(branch, snap.firstKeptId, snap.tail, 20, [{ unitIds: ["ghost"] }])).toBe(false);
	});

	it("waits when the snapped tail exceeds tailTokens (snap could still move)", () => {
		// tailTokens 5 < actual tail 20 → a just-committed boundary could become a better snap.
		expect(canSkipObserverWait(branch, snap.firstKeptId, snap.tail, 5, [])).toBe(false);
	});

	it("waits when snap fell back to pi's proposal (no qualifying boundary)", () => {
		const bare = unitBranch([]);
		const fallback = snapCutoff(bare, "raw-2", 5);
		expect(fallback.tail).toBeUndefined();
		expect(canSkipObserverWait(bare, fallback.firstKeptId, fallback.tail, 5, [])).toBe(false);
	});
});

describe("cutoff ↔ projection integration (no double representation)", () => {
	it("renders exactly the observations whose source precedes the snapped cutoff", () => {
		const branch = [
			rawMessage("raw-1", body),
			om("raw-1", "first"),
			rawMessage("raw-2", body),
			om("raw-2", "early"),
			rawMessage("raw-3", body),
			om("raw-3", "mid"),
			rawMessage("raw-4", body),
			om("raw-4", "late"),
			rawMessage("raw-5", body),
		];

		const snapped = snapFirstKeptEntryId(branch, "raw-5", 10); // tail after raw-4 = 10 → keep raw-5
		expect(snapped).toBe("raw-5");

		const projection = buildCompactionProjection(branch, snapped);
		// All four observed units precede the cutoff (raw-5); all render, nothing in the tail.
		expect(projection.observations.map((o) => o.content)).toEqual(["first", "early", "mid", "late"]);

		const summary = renderSummary(undefined, undefined, projection.observations);
		expect(summary).toContain("early");
		expect(summary).toContain("late");
	});

	it("folds only ledger custom entries: an omitted source contributes nothing to the block", () => {
		const branch = [
			rawMessage("raw-1", body),
			om("raw-1", "early"),
			rawMessage("raw-2", body),
			contextEditEntry("ce-1", { targetId: "raw-1", replacement: null }),
		];

		const projection = buildCompactionProjection(branch, "raw-2");
		// The block is the MemoryDetails blob only — no raw source entry, omitted or otherwise,
		// can enter it.
		expect(projection.details).toEqual({ type: "om.folded", version: 1, observations: projection.observations });
		expect(projection.observations.map((o) => o.content)).toEqual(["early"]);
	});
});

describe("hole-aware snap (AC 6 re-based): the legal region replaces the covered prefix", () => {
	// Pinned terminal-outage shape (owner-converged scenario): units 1-5 observed, unit 6 died
	// for good (2 primary + 3 fallback attempts, deterministic, no wall clock), units 7-8
	// observed again. 40-char bodies ⇒ 10 tok/source entry.
	function terminalBranch(): TestEntry[] {
		return [
			rawMessage("raw-1", body),
			om("raw-1"),
			rawMessage("raw-2", body),
			om("raw-2"),
			rawMessage("raw-3", body),
			om("raw-3"),
			rawMessage("raw-4", body),
			om("raw-4"),
			rawMessage("raw-5", body),
			om("raw-5"),
			rawMessage("raw-6", body),
			observationsPendingEntry("pending-6", { coversUpToId: "raw-6", outcome: "failed", primaryAttempts: 2, fallbackAttempts: 3 }),
			rawMessage("raw-7", body),
			om("raw-7"),
			rawMessage("raw-8", body),
			om("raw-8"),
			rawMessage("raw-9", body),
			rawMessage("raw-10", body),
		];
	}

	it("an exhausted unit no longer bounds the cut — the gap notice owns it instead", () => {
		// The old hole-aware snap stranded the cut at the last observed boundary (end-of-5,
		// 50-tok tail) because a hole behind it blocked every deeper candidate. Under the unit
		// scan the exhausted unit is honest accounting: candidates extend through end-of-8.
		// Tails: raw-1 → 90 … raw-8 → 20. 30 is exact at raw-7, 20 exact at raw-8.
		const branch = terminalBranch();
		expect(snapCutoff(branch, "raw-10", 30)).toEqual({ firstKeptId: "raw-8", tail: 30 });
		expect(snapCutoff(branch, "raw-10", 20)).toEqual({ firstKeptId: "raw-9", tail: 20 });
	});

	it("falls back to pi's proposal on a fresh frontier (nothing covered yet)", () => {
		// A pending-only branch has no committed cover marker: unit 0 is blocking and the
		// legal region is empty.
		const branch = [
			rawMessage("raw-1", body),
			observationsPendingEntry("pending-1", { coversUpToId: "raw-1", outcome: "failed", primaryAttempts: 1, fallbackAttempts: 0 }),
			rawMessage("raw-2", body),
		];
		expect(snapCutoff(branch, "raw-2", 5)).toEqual({ firstKeptId: "raw-2", tail: undefined });
	});

	it("a still-live hole DOES bound the cut (the pending is under its cap)", () => {
		// The same skeleton with pending-6 UNDER its caps: unit 6 is blocking — the legal
		// region ends before it and the cut lands at end-of-5 with the over-budget tail.
		const branch = terminalBranch().map((entry) =>
			entry.id === "pending-6"
				? observationsPendingEntry("pending-6", { coversUpToId: "raw-6", outcome: "failed", primaryAttempts: 1, fallbackAttempts: 0 })
				: entry,
		);
		// Tails: raw-5 → 50 (raw-6..raw-10). 30 → raw-7 is OUTSIDE the region; the best inside
		// is raw-5's 50 (delta 20 vs raw-4's 60 → delta 30).
		expect(snapCutoff(branch, "raw-10", 30)).toEqual({ firstKeptId: "raw-6", tail: 50 });
	});
});

describe("canSkipObserverWait — the hole clause re-based (only in-flight and tail stability gate the skip)", () => {
	// Units raw-1..raw-2 observed; unit raw-3 UNDER CAP (a live hole) beyond the cutoff.
	const branch = [
		rawMessage("raw-1", body),
		om("raw-1"),
		rawMessage("raw-2", body),
		om("raw-2"),
		rawMessage("raw-3", body),
		observationsPendingEntry("pending-3", { coversUpToId: "raw-3", outcome: "failed", primaryAttempts: 1, fallbackAttempts: 0 }),
		rawMessage("raw-4", body),
		rawMessage("raw-5", body),
	];

	it("a live hole beyond the cutoff no longer blocks the skip on a stable snap", () => {
		// Tails: raw-1 → 40, raw-2 → 30. tailTokens 40 is exact at raw-1 → keep raw-2.
		const snap = snapCutoff(branch, "raw-5", 40);
		expect(snap).toEqual({ firstKeptId: "raw-2", tail: 40 });
		// The old unresolved-pending clause dissolved with the cursor era (AC 6): a commit at
		// the hole can only ADD deeper candidates, whose smaller tails sit farther from an
		// at-or-below-target tail — the snap provably stays put.
		expect(canSkipObserverWait(branch, snap.firstKeptId, snap.tail, 40, [])).toBe(true);
	});

	it("an in-flight observer on the live hole at-or-after the cutoff does not block the skip", () => {
		// Its commit lands at-or-past the cutoff index; deeper candidates cannot beat an
		// at-or-below-target tail.
		expect(canSkipObserverWait(branch, "raw-2", 40, 40, [{ unitIds: ["raw-3"] }])).toBe(true);
	});

	it("an exhausted hole past the cutoff no longer blocks the skip", () => {
		// At its caps the unit is honest accounting: no commit can change the scan, the legal
		// region is final, and the stable snap can skip the wait.
		const exhausted = [
			rawMessage("raw-1", body),
			om("raw-1"),
			rawMessage("raw-2", body),
			om("raw-2"),
			rawMessage("raw-3", body),
			observationsPendingEntry("pending-3", { coversUpToId: "raw-3", outcome: "failed", primaryAttempts: 2, fallbackAttempts: 3 }),
			rawMessage("raw-4", body),
			rawMessage("raw-5", body),
		];
		const snap = snapCutoff(exhausted, "raw-5", 20); // raw-4? unit raw-4 fresh → region ends at raw-3; tail 20 → keep raw-4
		expect(snap).toEqual({ firstKeptId: "raw-4", tail: 20 });
		expect(canSkipObserverWait(exhausted, snap.firstKeptId, snap.tail, 20, [])).toBe(true);
	});
});
