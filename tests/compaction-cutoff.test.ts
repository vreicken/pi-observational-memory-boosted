import { describe, expect, it } from "vitest";

import { buildCompactionProjection, isSourceEntry, renderSummary } from "../src/ledger/index.js";
import { boundaryTailProposal, canSkipObserverWait, snapCutoff, snapFirstKeptEntryId } from "../src/hooks/compaction-hook.js";
import {
	contextEditEntry,
	observation,
	observationsCliffEntry,
	observationsPendingEntry,
	observationsRecordedEntry,
	rawMessage,
	toolResultMessage,
	type TestEntry,
} from "./fixtures/session.js";

// 40 chars ⇒ 10 estimated tokens per source message.
const body = "x".repeat(40);

describe("snapFirstKeptEntryId", () => {
	it("snaps to the chunk boundary whose tail is closest to tailTokens", () => {
		const branch = [
			rawMessage("raw-1", body),
			rawMessage("raw-2", body),
			observationsRecordedEntry("om-1", { observations: [observation("2026-05-02T10:00:01")], coversUpToId: "raw-2" }),
			rawMessage("raw-3", body),
			rawMessage("raw-4", body),
			observationsRecordedEntry("om-2", { observations: [observation("2026-05-02T10:05:00")], coversUpToId: "raw-4" }),
			rawMessage("raw-5", body),
			rawMessage("raw-6", body),
		];

		// Boundaries: raw-2 (tail 40), raw-4 (tail 20). tailTokens 25 → raw-4 boundary → keep raw-5.
		expect(snapFirstKeptEntryId(branch, "raw-6", 25)).toBe("raw-5");
		// Larger tailTokens favors the earlier boundary.
		expect(snapFirstKeptEntryId(branch, "raw-6", 40)).toBe("raw-3");
	});

	it("skips a boundary whose next entry is not a valid cut point (tool result)", () => {
		const branch = [
			rawMessage("raw-1", body),
			rawMessage("raw-2", body),
			observationsRecordedEntry("om-1", { observations: [observation("2026-05-02T10:00:01")], coversUpToId: "raw-2" }),
			toolResultMessage("tr-1", body), // would-be firstKept after raw-2 → invalid
			rawMessage("raw-3", body),
			observationsRecordedEntry("om-2", { observations: [observation("2026-05-02T10:05:00")], coversUpToId: "raw-3" }),
			rawMessage("raw-4", body),
		];

		// raw-2 boundary disqualified (next entry tr-1 is a tool result); raw-3 boundary keeps raw-4.
		expect(snapFirstKeptEntryId(branch, "raw-4", 5)).toBe("raw-4");
	});

	it("falls back to pi's proposed firstKeptEntryId when no boundary qualifies", () => {
		const branch = [rawMessage("raw-1", body), rawMessage("raw-2", body)];
		expect(snapFirstKeptEntryId(branch, "raw-2", 5)).toBe("raw-2");
	});

	// The "no boundary qualifies" fallback above has no boundaries at all, so the path where a
	// boundary EXISTS but nothing source follows it is untested. A recorded entry is non-source,
	// so a chunk boundary that is the last source entry on the branch qualifies as a boundary yet
	// yields no kept start — the snap must fall back to pi's proposal.
	it("falls back to pi's proposal when a boundary exists but no source entry follows it", () => {
		const branch = [
			rawMessage("raw-1", body),
			rawMessage("raw-2", body),
			observationsRecordedEntry("om-1", { observations: [observation("2026-05-02T10:00:01")], coversUpToId: "raw-2" }),
		];
		const snap = snapCutoff(branch, "raw-2", 25);
		expect(snap.firstKeptId).toBe("raw-2");
		expect(snap.tail).toBeUndefined();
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
		const plain = [
			rawMessage("raw-1", body),
			rawMessage("raw-2", body),
			observationsRecordedEntry("om-1", { observations: [observation("2026-05-02T10:00:01")], coversUpToId: "raw-2" }),
			rawMessage("raw-3", body),
			rawMessage("raw-4", body),
			observationsRecordedEntry("om-2", { observations: [observation("2026-05-02T10:05:00")], coversUpToId: "raw-4" }),
			rawMessage("raw-5", body),
		];
		// The same branch with an omission appended (raw-1 was evicted by the flusher).
		const evicted = [...plain, contextEditEntry("ce-1", { targetId: "raw-1", replacement: null })];

		// A context_edit is not a source entry, so it is never a boundary or a cut point.
		expect(isSourceEntry(contextEditEntry("ce-1", { targetId: "raw-1", replacement: null }))).toBe(false);
		// Same snap with or without the omission: the edit sits after every boundary and changes
		// no boundary's tail, so the snap is identical.
		expect(snapFirstKeptEntryId(evicted, "raw-5", 10)).toBe(snapFirstKeptEntryId(plain, "raw-5", 10));
	});
});

describe("canSkipObserverWait (R5 fast path)", () => {
	// Two committed chunks; cutoff snaps to raw-4 boundary (keep raw-5). Tail after raw-4 = 10.
	const branch = [
		rawMessage("raw-1", body),
		rawMessage("raw-2", body),
		observationsRecordedEntry("om-1", { observations: [observation("2026-05-02T10:00:01")], coversUpToId: "raw-2" }),
		rawMessage("raw-3", body),
		rawMessage("raw-4", body),
		observationsRecordedEntry("om-2", { observations: [observation("2026-05-02T10:05:00")], coversUpToId: "raw-4" }),
		rawMessage("raw-5", body),
		rawMessage("raw-6", body),
	];
	const snap = snapCutoff(branch, "raw-6", 20); // firstKeptId raw-5, tail 20 (raw-5 + raw-6)

	it("skips when there are no in-flight observers and the tail is at/under target", () => {
		expect(snap.firstKeptId).toBe("raw-5");
		expect(snap.tail).toBe(20);
		expect(canSkipObserverWait(branch, snap.firstKeptId, snap.tail, 20, [])).toBe(true);
	});

	it("skips when every in-flight observer covers a chunk in the verbatim tail", () => {
		// Observer working raw-6 (after the raw-5 cutoff) → excluded from the projection anyway.
		expect(canSkipObserverWait(branch, snap.firstKeptId, snap.tail, 20, [{ coversUpToId: "raw-6" }])).toBe(true);
	});

	it("waits when an in-flight observer covers a chunk at/before the cutoff", () => {
		// A slow observer still on raw-2 (before the raw-5 cutoff) would enter the projection.
		expect(canSkipObserverWait(branch, snap.firstKeptId, snap.tail, 20, [{ coversUpToId: "raw-2" }])).toBe(false);
	});

	it("waits when the in-flight observer's coversUpToId does not resolve in the branch", () => {
		expect(canSkipObserverWait(branch, snap.firstKeptId, snap.tail, 20, [{ coversUpToId: "ghost" }])).toBe(false);
	});

	it("waits when the snapped tail exceeds tailTokens (snap could still move)", () => {
		// tailTokens 5 < actual tail 10 → a just-committed tail boundary could become a better snap.
		expect(canSkipObserverWait(branch, snap.firstKeptId, snap.tail, 5, [])).toBe(false);
	});

	it("waits when snap fell back to pi's proposal (no qualifying boundary)", () => {
		const bare = [rawMessage("raw-1", body), rawMessage("raw-2", body)];
		const fallback = snapCutoff(bare, "raw-2", 5);
		expect(fallback.tail).toBeUndefined();
		expect(canSkipObserverWait(bare, fallback.firstKeptId, fallback.tail, 5, [])).toBe(false);
	});
});

describe("cutoff ↔ projection integration (no double representation)", () => {
	it("renders exactly the observations whose source precedes the snapped cutoff", () => {
		const branch = [
			rawMessage("raw-1", body),
			rawMessage("raw-2", body),
			observationsRecordedEntry("om-1", { observations: [observation("2026-05-02T10:00:01", { content: "early" })], coversUpToId: "raw-2" }),
			rawMessage("raw-3", body),
			rawMessage("raw-4", body),
			observationsRecordedEntry("om-2", { observations: [observation("2026-05-02T10:05:00", { content: "late" })], coversUpToId: "raw-4" }),
			rawMessage("raw-5", body),
		];

		const snapped = snapFirstKeptEntryId(branch, "raw-5", 10); // tail after raw-4 = 10 → keep raw-5
		expect(snapped).toBe("raw-5");

		const projection = buildCompactionProjection(branch, snapped);
		// Both chunks precede the cutoff (raw-5); both render, nothing in the verbatim tail.
		expect(projection.observations.map((o) => o.content)).toEqual(["early", "late"]);

		const summary = renderSummary(undefined, undefined, projection.observations);
		expect(summary).toContain("2026-05-02T10:00:01  early");
		expect(summary).toContain("2026-05-02T10:05:00  late");
	});

	it("folds only ledger custom entries: an omitted source contributes nothing to the block", () => {
		const branch = [
			rawMessage("raw-1", body),
			observationsRecordedEntry("om-1", { observations: [observation("2026-05-02T10:00:01", { content: "early" })], coversUpToId: "raw-1" }),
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

describe("hole-aware snap (T3 AC1): the covered prefix bounds the candidates", () => {
	// The pinned reproducing scenario (AC1, machine-verified numbers): recorded end-of-5 (tail
	// 50), failed pending-6 (terminal, 2+3), recorded end-of-7 (tail 30), recorded end-of-8
	// (tail 20). 40-char bodies ⇒ 10 tok/source entry.
	function holeBranch(): TestEntry[] {
		return [
			rawMessage("raw-1", body),
			rawMessage("raw-2", body),
			rawMessage("raw-3", body),
			rawMessage("raw-4", body),
			rawMessage("raw-5", body),
			observationsRecordedEntry("om-5", { observations: [observation("2026-05-02T10:00:01")], coversUpToId: "raw-5" }),
			rawMessage("raw-6", body),
			observationsPendingEntry("pending-6", { coversUpToId: "raw-6", outcome: "failed", primaryAttempts: 2, fallbackAttempts: 3 }),
			rawMessage("raw-7", body),
			observationsRecordedEntry("om-7", { observations: [observation("2026-05-02T10:00:02")], coversUpToId: "raw-7" }),
			rawMessage("raw-8", body),
			observationsRecordedEntry("om-8", { observations: [observation("2026-05-02T10:00:03")], coversUpToId: "raw-8" }),
			rawMessage("raw-9", body),
			rawMessage("raw-10", body),
		];
	}

	it("cuts at the covered-prefix tip for BOTH tailTokens 30 and 20 — the hole rides verbatim", () => {
		// Today's hole-blind pick would land at end-of-7 (30 → firstKept raw-8) or end-of-8
		// (20 → firstKept raw-9), silently folding chunk 6 with zero observations representing
		// it. Hole-aware: the ONLY candidate inside the prefix is end-of-5, and the over-budget
		// 50-tok tail is the accepted safety margin — never a blocker.
		const branch = holeBranch();
		expect(snapCutoff(branch, "raw-10", 30)).toEqual({ firstKeptId: "raw-6", tail: 50 });
		expect(snapCutoff(branch, "raw-10", 20)).toEqual({ firstKeptId: "raw-6", tail: 50 });
	});

	it("stays byte-identical on the hole-free chain (the tip IS the latest marker)", () => {
		// Identical skeleton minus the pending: candidate filter only removes hole-behind
		// boundaries; every boundary here sits inside the tip, so the old picks return.
		const branch = holeBranch().filter((entry) => entry.id !== "pending-6");
		expect(snapCutoff(branch, "raw-10", 30)).toEqual({ firstKeptId: "raw-8", tail: 30 });
		expect(snapCutoff(branch, "raw-10", 20)).toEqual({ firstKeptId: "raw-9", tail: 20 });
	});

	it("falls back to pi's proposal on a fresh frontier (tip undefined — nothing covered yet)", () => {
		// A pending-only branch has no committed cover marker: the tip is −1 and every
		// boundary would be outside the (empty) covered prefix.
		const branch = [
			rawMessage("raw-1", body),
			observationsPendingEntry("pending-1", { coversUpToId: "raw-1", outcome: "failed", primaryAttempts: 1, fallbackAttempts: 0 }),
			rawMessage("raw-2", body),
		];
		expect(snapCutoff(branch, "raw-2", 5)).toEqual({ firstKeptId: "raw-2", tail: undefined });
	});

	it("a declared cliff's coversIndex joins the candidate set and can advance the cut", () => {
		// After the cliff declaration the region is NO LONGER a hole: the prefix extends past
		// it and the cliff boundary becomes a legitimate snap target again.
		const branch = [...holeBranch(), observationsCliffEntry("cliff-6", { coversUpToId: "raw-6", fromId: "raw-5" })];
		// Candidates {4, 6, 8, 10} — tails {50, 40, 30, 20}. 30 is exact at end-of-7, 20 exact
		// at end-of-8: both now land past the declared region.
		expect(snapCutoff(branch, "raw-10", 30)).toEqual({ firstKeptId: "raw-8", tail: 30 });
		expect(snapCutoff(branch, "raw-10", 20)).toEqual({ firstKeptId: "raw-9", tail: 20 });
	});
});

describe("canSkipObserverWait — the T3 hole clause (conservative R5 amendment)", () => {
	// Tip end-of-1 (tail 40 ≤ target 50); an unresolved pending at raw-3 sits beyond the
	// cutoff — its in-flight resolution can extend the prefix tip and move the snap.
	const branch = [
		rawMessage("raw-1", body),
		observationsRecordedEntry("om-1", { observations: [observation("2026-05-02T10:00:01")], coversUpToId: "raw-1" }),
		rawMessage("raw-2", body),
		rawMessage("raw-3", body),
		observationsPendingEntry("pending-3", { coversUpToId: "raw-3", outcome: "failed", primaryAttempts: 1, fallbackAttempts: 0 }),
		rawMessage("raw-4", body),
		rawMessage("raw-5", body),
	];

	it("waits when an UNRESOLVED pending boundary lies at-or-beyond the snapped cutoff", () => {
		const snap = snapCutoff(branch, "raw-5", 40); // boundary end-of-1 → keep raw-2, tail 40
		expect(snap).toEqual({ firstKeptId: "raw-2", tail: 40 });
		// The hole's boundary (raw-3, index 3) is at-or-beyond cutoff index 1: never skip.
		expect(canSkipObserverWait(branch, snap.firstKeptId, snap.tail, 40, [])).toBe(false);
	});

	it("a declared (accounted-for) pending never blocks the skip", () => {
		// The cliff resolves the pending as a branch property: no unresolved boundary remains
		// at-or-beyond the cutoff, so the same shape skips as if the hole were absent.
		const declared = [...branch, observationsCliffEntry("cliff-3", { coversUpToId: "raw-3", fromId: "raw-2" })];
		const snap = snapCutoff(declared, "raw-5", 40);
		expect(snap).toEqual({ firstKeptId: "raw-2", tail: 40 });
		expect(canSkipObserverWait(declared, snap.firstKeptId, snap.tail, 40, [])).toBe(true);
	});
});
