import { describe, expect, it } from "vitest";

import {
	FALLBACK_ATTEMPT_CAP,
	PRIMARY_ATTEMPT_CAP,
	buildObservationsPendingData,
	coveredPrefix,
	declaredPendingBounds,
	dispatchTierFor,
	earliestBlockingPendingBeyond,
	entryIndexById,
	latestPendingAttemptFor,
	nextPendingAttempt,
	isObservationsCliffData,
	isObservationsCliffEntry,
	isObservationsPendingData,
	isObservationsPendingEntry,
	unresolvedCliffs,
	unresolvedPendingBounds,
	type PendingOutcome,
} from "../src/ledger/index.js";
import {
	costEntry,
	contextEditEntry,
	observation,
	observationsCliffEntry,
	observationsPendingEntry,
	observationsRecordedEntry,
	unknownCustomEntry,
	rawMessage,
	textCustomMessage,
	toolResultMessage,
} from "./fixtures/session.js";

const obs = (id: string) => [observation(`2026-05-02T10:00:${id}`)];

describe("coveredPrefix — contiguous chains", () => {
	it("walks a contiguous 1–5 chain to the tip at end-of-5", () => {
		const branch = [
			rawMessage("raw-1", "a"),
			rawMessage("raw-2", "b"),
			observationsRecordedEntry("om-1", { observations: obs("01"), coversUpToId: "raw-2" }),
			rawMessage("raw-3", "c"),
			rawMessage("raw-4", "d"),
			observationsRecordedEntry("om-2", { observations: obs("02"), coversUpToId: "raw-4" }),
			rawMessage("raw-5", "e"),
			observationsRecordedEntry("om-3", { observations: obs("03"), coversUpToId: "raw-5" }),
		];
		expect(coveredPrefix(branch)).toEqual({ tipId: "raw-5", tipIndex: 6 });
	});

	it("returns tipIndex −1 / undefined tipId on an empty or uncovered branch", () => {
		expect(coveredPrefix([])).toEqual({ tipId: undefined, tipIndex: -1 });
		expect(coveredPrefix([rawMessage("raw-1", "a")])).toEqual({ tipId: undefined, tipIndex: -1 });
	});

	it("does not let a stale marker pull the tip backwards (position beats ledger order)", () => {
		const branch = [
			textCustomMessage("raw-1", "a"),
			textCustomMessage("raw-2", "b"),
			observationsRecordedEntry("om-late", { observations: obs("01"), coversUpToId: "raw-2" }),
			observationsRecordedEntry("om-early", { observations: obs("02"), coversUpToId: "raw-1" }),
		];
		expect(coveredPrefix(branch)).toEqual({ tipId: "raw-2", tipIndex: 1 });
	});

	it("ignores markers whose coversUpToId does not resolve on the branch", () => {
		const branch = [
			textCustomMessage("raw-1", "a"),
			observationsRecordedEntry("om-ghost", { observations: obs("01"), coversUpToId: "ghost" }),
			textCustomMessage("raw-2", "b"),
			observationsRecordedEntry("om-1", { observations: obs("02"), coversUpToId: "raw-2" }),
		];
		expect(coveredPrefix(branch)).toEqual({ tipId: "raw-2", tipIndex: 2 });
	});
});

describe("coveredPrefix — pending failure markers block the prefix", () => {
	it("pins the 6-dies/7-commits shape: tip stays at end-of-5 while the hole is pending", () => {
		const branch = [
			textCustomMessage("raw-1", "a"),
			textCustomMessage("raw-2", "b"),
			textCustomMessage("raw-3", "c"),
			textCustomMessage("raw-4", "d"),
			textCustomMessage("raw-5", "e"),
			observationsRecordedEntry("om-5", { observations: obs("01"), coversUpToId: "raw-5" }),
			textCustomMessage("raw-6", "f"),
			observationsPendingEntry("pending-6", { coversUpToId: "raw-6", outcome: "failed", primaryAttempts: 1, fallbackAttempts: 0 }),
			textCustomMessage("raw-7", "g"),
			observationsRecordedEntry("om-7", { observations: obs("02"), coversUpToId: "raw-7" }),
			textCustomMessage("raw-8", "h"),
			observationsRecordedEntry("om-8", { observations: obs("03"), coversUpToId: "raw-8" }),
		];
		// The latest marker (end-of-8) must NOT jump the hole: chunk 6 was dispatched and died.
		expect(coveredPrefix(branch)).toEqual({ tipId: "raw-5", tipIndex: 4 });
	});

	it("ignores a pending marker whose coversUpToId does not resolve (it cannot block a region it cannot locate)", () => {
		const branch = [
			textCustomMessage("raw-1", "a"),
			observationsPendingEntry("pending-ghost", { coversUpToId: "ghost", outcome: "failed", primaryAttempts: 1, fallbackAttempts: 0 }),
			textCustomMessage("raw-2", "b"),
			observationsRecordedEntry("om-2", { observations: obs("01"), coversUpToId: "raw-2" }),
		];
		expect(coveredPrefix(branch)).toEqual({ tipId: "raw-2", tipIndex: 2 });
	});

	it("does not block on a pending marker at or behind the tip (already-covered region)", () => {
		// pending-1's boundary is resolved by a recorded marker ending exactly there (the
		// successful re-attempt), so once the tip reaches raw-1 the pending can block nothing.
		const branch = [
			textCustomMessage("raw-1", "a"),
			observationsPendingEntry("pending-1", { coversUpToId: "raw-1", outcome: "failed", primaryAttempts: 1, fallbackAttempts: 0 }),
			observationsRecordedEntry("om-1", { observations: obs("01"), coversUpToId: "raw-1" }),
			textCustomMessage("raw-2", "b"),
			textCustomMessage("raw-3", "c"),
			observationsRecordedEntry("om-3", { observations: obs("02"), coversUpToId: "raw-3" }),
		];
		expect(coveredPrefix(branch)).toEqual({ tipId: "raw-3", tipIndex: 4 });
	});

	it("blocks positionally, not branch-order: a stale retry losing the race still blocks", () => {
		// pending-6 committed AFTER recorded-7/8 (a late retry that failed again).
		const branch = [
			textCustomMessage("raw-1", "a"),
			textCustomMessage("raw-2", "b"),
			textCustomMessage("raw-3", "c"),
			textCustomMessage("raw-4", "d"),
			textCustomMessage("raw-5", "e"),
			observationsRecordedEntry("om-5", { observations: obs("01"), coversUpToId: "raw-5" }),
			textCustomMessage("raw-6", "f"),
			textCustomMessage("raw-7", "g"),
			observationsRecordedEntry("om-7", { observations: obs("02"), coversUpToId: "raw-7" }),
			textCustomMessage("raw-8", "h"),
			observationsRecordedEntry("om-8", { observations: obs("03"), coversUpToId: "raw-8" }),
			observationsPendingEntry("pending-6-late", { coversUpToId: "raw-6", outcome: "failed", primaryAttempts: 2, fallbackAttempts: 1 }),
		];
		expect(coveredPrefix(branch)).toEqual({ tipId: "raw-5", tipIndex: 4 });
	});

	it("releases the walk-order under-claim: a late successful retry unblocks markers committed before it", () => {
		// Same skeleton as the stale-retry shape above, but the late marker RESOLVES the hole
		// (om-retry covers exactly the pending-6 boundary). om-7/om-8 were committed after the
		// hole but before the retry; once the retry supersedes the pending, the prefix walks
		// past them — they are no longer stranded.
		const branch = [
			textCustomMessage("raw-1", "a"),
			textCustomMessage("raw-2", "b"),
			textCustomMessage("raw-3", "c"),
			textCustomMessage("raw-4", "d"),
			textCustomMessage("raw-5", "e"),
			observationsRecordedEntry("om-5", { observations: obs("01"), coversUpToId: "raw-5" }),
			textCustomMessage("raw-6", "f"),
			observationsPendingEntry("pending-6", { coversUpToId: "raw-6", outcome: "failed", primaryAttempts: 2, fallbackAttempts: 1 }),
			textCustomMessage("raw-7", "g"),
			observationsRecordedEntry("om-7", { observations: obs("02"), coversUpToId: "raw-7" }),
			textCustomMessage("raw-8", "h"),
			observationsRecordedEntry("om-8", { observations: obs("03"), coversUpToId: "raw-8" }),
			// Late successful retry appended after the later markers — latest in branch order.
			observationsRecordedEntry("om-retry", { observations: obs("04"), coversUpToId: "raw-6" }),
		];
		expect(coveredPrefix(branch)).toEqual({ tipId: "raw-8", tipIndex: 10 });
	});

	it("resolves an EMPTY pending by exact cover too (a recorded marker at C == P means the region is covered now)", () => {
		// Empty attempts commit pending (never recorded), so a recorded marker ending exactly on
		// that boundary is always a later successful run — outcome-independent resolution.
		const branch = [
			textCustomMessage("raw-1", "a"),
			textCustomMessage("raw-2", "b"),
			observationsRecordedEntry("om-2", { observations: obs("01"), coversUpToId: "raw-2" }),
			textCustomMessage("raw-3", "c"),
			observationsPendingEntry("pending-3", { coversUpToId: "raw-3", outcome: "empty", primaryAttempts: 1, fallbackAttempts: 0 }),
			textCustomMessage("raw-4", "d"),
			observationsRecordedEntry("om-4", { observations: obs("02"), coversUpToId: "raw-4" }),
			observationsRecordedEntry("om-retry", { observations: obs("03"), coversUpToId: "raw-3" }),
		];
		expect(coveredPrefix(branch)).toEqual({ tipId: "raw-4", tipIndex: 5 });
	});

	it("blocks when the hole sits at the tip (the failure is the last attempt)", () => {
		const branch = [
			textCustomMessage("raw-1", "a"),
			observationsRecordedEntry("om-1", { observations: obs("01"), coversUpToId: "raw-1" }),
			textCustomMessage("raw-2", "b"),
			observationsPendingEntry("pending-2", { coversUpToId: "raw-2", outcome: "failed", primaryAttempts: 1, fallbackAttempts: 0 }),
		];
		expect(coveredPrefix(branch)).toEqual({ tipId: "raw-1", tipIndex: 0 });
	});

	it("blocks on an empty-outcome pending too (empty is not coverage — VR consensus 08/11)", () => {
		const branch = [
			textCustomMessage("raw-1", "a"),
			textCustomMessage("raw-2", "b"),
			observationsRecordedEntry("om-2", { observations: obs("01"), coversUpToId: "raw-2" }),
			textCustomMessage("raw-3", "c"),
			observationsPendingEntry("pending-3", { coversUpToId: "raw-3", outcome: "empty", primaryAttempts: 1, fallbackAttempts: 0 }),
			textCustomMessage("raw-4", "d"),
			observationsRecordedEntry("om-4", { observations: obs("02"), coversUpToId: "raw-4" }),
		];
		expect(coveredPrefix(branch)).toEqual({ tipId: "raw-2", tipIndex: 1 });
	});

	it("lets a successful re-attempt supersede the pending marker without mutation", () => {
		// pending-6 failed once; the re-dispatch commits a recorded marker covering exactly
		// the failed boundary (coversIndex == pending coversIndex) → open interval, no block.
		const branch = [
			textCustomMessage("raw-1", "a"),
			textCustomMessage("raw-2", "b"),
			observationsRecordedEntry("om-2", { observations: obs("01"), coversUpToId: "raw-2" }),
			textCustomMessage("raw-3", "c"),
			observationsPendingEntry("pending-3", { coversUpToId: "raw-3", outcome: "failed", primaryAttempts: 1, fallbackAttempts: 0 }),
			textCustomMessage("raw-4", "d"),
			observationsRecordedEntry("om-retry", { observations: obs("02"), coversUpToId: "raw-3" }),
			textCustomMessage("raw-5", "e"),
			observationsRecordedEntry("om-5", { observations: obs("03"), coversUpToId: "raw-5" }),
		];
		expect(coveredPrefix(branch)).toEqual({ tipId: "raw-5", tipIndex: 7 });
	});

	it("ignores an unusable (malformed-data) pending marker — the walk must skip it", () => {
		const badPending = observationsPendingEntry(
			"om-bad",
			{ coversUpToId: "raw-1", outcome: "failed", primaryAttempts: 1, fallbackAttempts: 0 },
			{ data: { coversUpToId: "raw-1", outcome: "banana", primaryAttempts: 1, fallbackAttempts: 0 } },
		);
		expect(isObservationsPendingData(badPending.data)).toBe(false);
		const branch = [
			textCustomMessage("raw-1", "a"),
			observationsRecordedEntry("om-1", { observations: obs("01"), coversUpToId: "raw-1" }),
			badPending,
			textCustomMessage("raw-2", "b"),
			observationsRecordedEntry("om-2", { observations: obs("02"), coversUpToId: "raw-2" }),
		];
		expect(coveredPrefix(branch)).toEqual({ tipId: "raw-2", tipIndex: 3 });
	});
});

describe("coveredPrefix — coverage cliff", () => {
	it("advances the prefix past the declared region, over the pendings it declares", () => {
		const branch = [
			textCustomMessage("raw-1", "a"),
			observationsRecordedEntry("om-1", { observations: obs("01"), coversUpToId: "raw-1" }),
			textCustomMessage("raw-2", "b"),
			textCustomMessage("raw-3", "c"),
			observationsPendingEntry("pending-3", { coversUpToId: "raw-3", outcome: "failed", primaryAttempts: 2, fallbackAttempts: 3 }),
			observationsCliffEntry("cliff-1", { coversUpToId: "raw-3" }),
			textCustomMessage("raw-4", "d"),
		];
		expect(coveredPrefix(branch)).toEqual({ tipId: "raw-3", tipIndex: 3 });
	});

	it("advances over a pending strictly INSIDE its declared span (the cliff, not the recorded rule, does the work)", () => {
		// The pending boundary sits strictly between the tip and the declaration. A recorded
		// marker claiming the same span would be blocked; the cliff declares it resolved.
		const prefix = [
			textCustomMessage("raw-1", "a"),
			observationsRecordedEntry("om-1", { observations: obs("01"), coversUpToId: "raw-1" }),
			textCustomMessage("raw-2", "b"),
			observationsPendingEntry("pending-2", { coversUpToId: "raw-2", outcome: "failed", primaryAttempts: 2, fallbackAttempts: 3 }),
			textCustomMessage("raw-3", "c"),
			textCustomMessage("raw-4", "d"),
		];
		const asRecorded = [...prefix, observationsRecordedEntry("om-4", { observations: obs("02"), coversUpToId: "raw-4" })];
		const asCliff = [...prefix, observationsCliffEntry("cliff-4", { coversUpToId: "raw-4" })];
		expect(coveredPrefix(asRecorded)).toEqual({ tipId: "raw-1", tipIndex: 0 });
		expect(coveredPrefix(asCliff)).toEqual({ tipId: "raw-4", tipIndex: 5 });
	});

	it("does not let pendings beyond the declared region ride along", () => {
		const branch = [
			textCustomMessage("raw-1", "a"),
			observationsRecordedEntry("om-1", { observations: obs("01"), coversUpToId: "raw-1" }),
			textCustomMessage("raw-2", "b"),
			textCustomMessage("raw-3", "c"),
			textCustomMessage("raw-4", "d"),
			observationsCliffEntry("cliff-1", { coversUpToId: "raw-3" }),
			textCustomMessage("raw-5", "e"),
			observationsPendingEntry("pending-5", { coversUpToId: "raw-5", outcome: "failed", primaryAttempts: 1, fallbackAttempts: 0 }),
			textCustomMessage("raw-6", "f"),
			observationsRecordedEntry("om-6", { observations: obs("02"), coversUpToId: "raw-6" }),
		];
		// Tip reaches the cliff's declared boundary (raw-3); pending-5 blocks om-6 after it.
		expect(coveredPrefix(branch)).toEqual({ tipId: "raw-3", tipIndex: 3 });
	});

	it("ignores a cliff whose coversUpToId does not resolve on the branch", () => {
		const branch = [
			textCustomMessage("raw-1", "a"),
			observationsCliffEntry("cliff-ghost", { coversUpToId: "ghost" }),
			textCustomMessage("raw-2", "b"),
			observationsRecordedEntry("om-2", { observations: obs("01"), coversUpToId: "raw-2" }),
		];
		expect(coveredPrefix(branch)).toEqual({ tipId: "raw-2", tipIndex: 2 });
	});
});

describe("dispatchTierFor / latestPendingAttemptFor / earliestBlockingPendingBeyond — T2 dispatch helpers", () => {
	const msg = (id: string) => textCustomMessage(id, "x");

	it("dispatchTierFor walks primary → fallback → terminal off the counters", () => {
		expect(dispatchTierFor(undefined)).toBe("primary");
		expect(dispatchTierFor({ coversUpToId: "raw-6", outcome: "failed", primaryAttempts: 0, fallbackAttempts: 0 })).toBe("primary");
		expect(dispatchTierFor({ coversUpToId: "raw-6", outcome: "failed", primaryAttempts: 1, fallbackAttempts: 0 })).toBe("primary");
		expect(dispatchTierFor({ coversUpToId: "raw-6", outcome: "failed", primaryAttempts: 2, fallbackAttempts: 0 })).toBe("fallback");
		expect(dispatchTierFor({ coversUpToId: "raw-6", outcome: "failed", primaryAttempts: 2, fallbackAttempts: 2 })).toBe("fallback");
		expect(dispatchTierFor({ coversUpToId: "raw-6", outcome: "failed", primaryAttempts: 2, fallbackAttempts: 3 })).toBe("terminal");
	});

	it("latestPendingAttemptFor returns the branch-latest valid marker per coversUpToId", () => {
		const branch = [
			msg("raw-1"),
			observationsPendingEntry("pending-1a", { coversUpToId: "raw-1", outcome: "failed", primaryAttempts: 1, fallbackAttempts: 0 }),
			observationsPendingEntry("pending-1b", { coversUpToId: "raw-1", outcome: "empty", primaryAttempts: 2, fallbackAttempts: 0 }),
			msg("raw-2"),
			observationsPendingEntry("pending-2", { coversUpToId: "raw-2", outcome: "failed", primaryAttempts: 1, fallbackAttempts: 1 }),
		];
		expect(latestPendingAttemptFor(branch, "raw-1")).toEqual({
			coversUpToId: "raw-1",
			outcome: "empty",
			primaryAttempts: 2,
			fallbackAttempts: 0,
		});
		expect(latestPendingAttemptFor(branch, "raw-2")).toMatchObject({ outcome: "failed" });
		// Never attempted: no attempt state.
		expect(latestPendingAttemptFor(branch, "raw-3")).toBeUndefined();
		expect(latestPendingAttemptFor([], "raw-1")).toBeUndefined();
	});

	it("earliestBlockingPendingBeyond finds the earliest unresolved hole, strictly beyond the watermark", () => {
		const branch = [
			msg("raw-1"),
			msg("raw-2"),
			observationsRecordedEntry("om-2", { observations: obs("01"), coversUpToId: "raw-2" }),
			msg("raw-3"),
			observationsPendingEntry("pending-3", { coversUpToId: "raw-3", outcome: "failed", primaryAttempts: 1, fallbackAttempts: 0 }),
			msg("raw-4"),
			observationsPendingEntry("pending-4", { coversUpToId: "raw-4", outcome: "failed", primaryAttempts: 2, fallbackAttempts: 3 }),
		];
		expect(earliestBlockingPendingBeyond(branch, -1)).toEqual({ coversUpToId: "raw-3", index: 3 });
		expect(earliestBlockingPendingBeyond(branch, 2)).toEqual({ coversUpToId: "raw-3", index: 3 });
		// A boundary AT the watermark is not beyond it (already dispatched — in-flight or advanced past).
		expect(earliestBlockingPendingBeyond(branch, 3)).toEqual({ coversUpToId: "raw-4", index: 5 });
		// Nothing unresolved beyond → no hole.
		expect(earliestBlockingPendingBeyond(branch, 5)).toBeUndefined();
		expect(earliestBlockingPendingBeyond(branch, 100)).toBeUndefined();
	});

	it("earliestBlockingPendingBeyond excludes exactly-covered (resolved) pendings — same rule as coveredPrefix", () => {
		const branch = [
			msg("raw-1"),
			msg("raw-2"),
			observationsPendingEntry("pending-2", { coversUpToId: "raw-2", outcome: "failed", primaryAttempts: 1, fallbackAttempts: 0 }),
			observationsRecordedEntry("om-retry", { observations: obs("01"), coversUpToId: "raw-2" }),
			msg("raw-3"),
			observationsPendingEntry("pending-3", { coversUpToId: "raw-3", outcome: "empty", primaryAttempts: 2, fallbackAttempts: 1 }),
		];
		// raw-2's pending is resolved by the retry's recorded marker (C == P); raw-3's is not.
		expect(earliestBlockingPendingBeyond(branch, -1)).toEqual({ coversUpToId: "raw-3", index: 4 });
		expect(earliestBlockingPendingBeyond(branch, 4)).toBeUndefined();
	});
});

describe("coveredPrefix — non-source interleaves skip cleanly", () => {
	it("is unchanged by context_edit, unknown custom, cost, and tool-result entries", () => {
		const clean = [
			textCustomMessage("raw-1", "a"),
			textCustomMessage("raw-2", "b"),
			observationsRecordedEntry("om-1", { observations: obs("01"), coversUpToId: "raw-2" }),
			textCustomMessage("raw-3", "c"),
			textCustomMessage("raw-4", "d"),
			observationsRecordedEntry("om-2", { observations: obs("02"), coversUpToId: "raw-4" }),
			textCustomMessage("raw-5", "e"),
			observationsRecordedEntry("om-3", { observations: obs("03"), coversUpToId: "raw-5" }),
		];

		// The tombstone/unknown/cost/tool-result inserts are non-marker, non-source entries:
		// the prefix walk skips them and lands on the same tip as on the clean branch.
		const interleaved = [
			clean[0],
			contextEditEntry("ce-1", { targetId: "raw-1", replacement: null }),
			unknownCustomEntry("u-1", "some.future.om.type", {}),
			clean[1],
			clean[2],
			clean[3],
			costEntry("cost-1", 0.01),
			toolResultMessage("tr-1", "r"),
			clean[4],
			clean[5],
			clean[6],
			clean[7],
		];
		// Same tip id on both branches; tipIndex differs only by the inserted non-source
		// entries (positions shift, coverage semantics do not).
		expect(coveredPrefix(interleaved).tipId).toBe(coveredPrefix(clean).tipId);
		expect(coveredPrefix(interleaved).tipIndex).toBe(10);
	});
});

describe("nextPendingAttempt — pacing serialization", () => {
	it("starts a boundary's first attempt at count 1 on the named tier", () => {
		expect(nextPendingAttempt(undefined, "primary", "raw-6")).toEqual({
			coversUpToId: "raw-6",
			outcome: "failed",
			primaryAttempts: 1,
			fallbackAttempts: 0,
		});
		expect(nextPendingAttempt(undefined, "fallback", "raw-6")).toEqual({
			coversUpToId: "raw-6",
			outcome: "failed",
			primaryAttempts: 0,
			fallbackAttempts: 1,
		});
	});

	it(`stops spawning on a tier at its cap (${PRIMARY_ATTEMPT_CAP} primary / ${FALLBACK_ATTEMPT_CAP} fallback)`, () => {
		// Primary: 2 attempts allowed, the 3rd returns undefined — the per-tier terminal condition.
		const first = nextPendingAttempt(undefined, "primary", "raw-6");
		const second = nextPendingAttempt(first, "primary");
		expect(second).toMatchObject({ coversUpToId: "raw-6", primaryAttempts: 2, fallbackAttempts: 0 });
		expect(nextPendingAttempt(second, "primary")).toBeUndefined();

		// Fallback: 3 attempts allowed, the 4th returns undefined.
		const f1 = nextPendingAttempt(undefined, "fallback", "raw-6");
		const f2 = nextPendingAttempt(f1, "fallback");
		const f3 = nextPendingAttempt(f2, "fallback");
		expect(f3).toMatchObject({ coversUpToId: "raw-6", primaryAttempts: 0, fallbackAttempts: 3 });
		expect(nextPendingAttempt(f3, "fallback")).toBeUndefined();
	});

	it("serializes a mixed-tier chain without losing the primary count (retry → escalate)", () => {
		const p1 = nextPendingAttempt(undefined, "primary", "raw-6");
		const p2 = nextPendingAttempt(p1, "primary");
		expect(nextPendingAttempt(p2, "primary")).toBeUndefined(); // primary exhausted → escalate
		const f1 = nextPendingAttempt(p2, "fallback");
		const f2 = nextPendingAttempt(f1, "fallback");
		const f3 = nextPendingAttempt(f2, "fallback");
		expect(f3).toEqual({ coversUpToId: "raw-6", outcome: "failed", primaryAttempts: 2, fallbackAttempts: 3 });
		expect(nextPendingAttempt(f3, "fallback")).toBeUndefined(); // both tiers exhausted → cliff (T3)
	});

	it("shares the attempt slot across outcomes: empty passes increment the same counters", () => {
		const p1 = nextPendingAttempt(undefined, "primary", "raw-6", "empty");
		expect(p1).toEqual({ coversUpToId: "raw-6", outcome: "empty", primaryAttempts: 1, fallbackAttempts: 0 });
		// The empty pass consumed the primary slot; the second primary failure is terminal for the tier.
		const p2 = nextPendingAttempt(p1, "primary", undefined, "failed");
		expect(p2).toEqual({ coversUpToId: "raw-6", outcome: "failed", primaryAttempts: 2, fallbackAttempts: 0 });
		expect(nextPendingAttempt(p2, "primary", undefined, "empty")).toBeUndefined();
		const f1 = nextPendingAttempt(p2, "fallback", undefined, "empty");
		expect(f1).toEqual({ coversUpToId: "raw-6", outcome: "empty", primaryAttempts: 2, fallbackAttempts: 1 });
	});

	it("keeps different boundaries' attempt chains independent", () => {
		const a1 = nextPendingAttempt(undefined, "primary", "raw-6");
		const b1 = nextPendingAttempt(undefined, "primary", "raw-12");
		expect(a1).toMatchObject({ coversUpToId: "raw-6", primaryAttempts: 1 });
		expect(b1).toMatchObject({ coversUpToId: "raw-12", primaryAttempts: 1 });
		// Advancing one boundary does not consume the other's slots.
		expect(nextPendingAttempt(b1, "primary")).toMatchObject({ coversUpToId: "raw-12", primaryAttempts: 2 });
		expect(nextPendingAttempt(nextPendingAttempt(a1, "primary"), "primary")).toBeUndefined();
	});

	it("is undefined-safe: no boundary id and no prev means no marker", () => {
		expect(nextPendingAttempt(undefined, "primary")).toBeUndefined();
		expect(nextPendingAttempt(undefined, "primary", "")).toBeUndefined();
	});
});

describe("pending/cliff validators and builders", () => {
	it("isObservationsPendingData gatekeeps the full shape, including caps", () => {
		const good = { coversUpToId: "raw-6", outcome: "failed", primaryAttempts: 1, fallbackAttempts: 0 };
		expect(isObservationsPendingData(good)).toBe(true);
		expect(isObservationsPendingData({ ...good, outcome: "empty" })).toBe(true);
		expect(isObservationsPendingData({ ...good, outcome: "banana" })).toBe(false);
		expect(isObservationsPendingData({ ...good, coversUpToId: "" })).toBe(false);
		expect(isObservationsPendingData({ ...good, coversUpToId: 6 })).toBe(false);
		expect(isObservationsPendingData({ ...good, primaryAttempts: -1 })).toBe(false);
		expect(isObservationsPendingData({ ...good, fallbackAttempts: 1.5 })).toBe(false);
		// Caps enforced at validation: a beyond-cap marker can never validate (fails closed).
		expect(isObservationsPendingData({ ...good, primaryAttempts: PRIMARY_ATTEMPT_CAP + 1 })).toBe(false);
		expect(isObservationsPendingData({ ...good, fallbackAttempts: FALLBACK_ATTEMPT_CAP + 1 })).toBe(false);
		expect(isObservationsPendingData(null)).toBe(false);
		expect(isObservationsPendingData("failed")).toBe(false);
	});

	it("buildObservationsPendingData mirrors the validator, caps included", () => {
		expect(buildObservationsPendingData("raw-6", "empty", 0, 1)).toEqual({
			coversUpToId: "raw-6",
			outcome: "empty",
			primaryAttempts: 0,
			fallbackAttempts: 1,
		});
		expect(buildObservationsPendingData("", "failed", 0, 0)).toBeUndefined();
		expect(buildObservationsPendingData("raw-6", "banana" as unknown as PendingOutcome, 0, 0)).toBeUndefined();
		expect(buildObservationsPendingData("raw-6", "failed", -1, 0)).toBeUndefined();
		expect(buildObservationsPendingData("raw-6", "failed", 3, 0)).toBeUndefined();
		expect(buildObservationsPendingData("raw-6", "failed", 0, 4)).toBeUndefined();
	});

	it("isObservationsPendingEntry / isObservationsCliffEntry shape the custom entries", () => {
		const pending = observationsPendingEntry("pending-1", { coversUpToId: "raw-6", outcome: "failed", primaryAttempts: 1, fallbackAttempts: 0 });
		expect(isObservationsPendingEntry(pending)).toBe(true);
		expect(isObservationsPendingEntry(observationsRecordedEntry("om-1", { observations: obs("01"), coversUpToId: "raw-1" }))).toBe(false);
		expect(isObservationsPendingEntry({ ...pending, data: { coversUpToId: "raw-6" } })).toBe(false);

		// Minimal cliff anchor; pass-through extras accepted (T3 owns the fuller shape).
		const cliff = observationsCliffEntry("cliff-1", { coversUpToId: "raw-8", attempts: 5, somethingUnknown: "kept" });
		expect(isObservationsCliffEntry(cliff)).toBe(true);
		if (isObservationsCliffEntry(cliff)) {
			expect(cliff.data.coversUpToId).toBe("raw-8");
		}
		expect(isObservationsCliffEntry(observationsCliffEntry("cliff-2", { coversUpToId: "raw-8" }))).toBe(true);
		expect(isObservationsCliffEntry({ type: "custom", customType: "om.observations.cliff", id: "cliff-x", data: {} })).toBe(false);
		expect(isObservationsCliffEntry({ type: "custom", customType: "om.cost", id: "cost-x", data: { coversUpToId: "raw-8" } })).toBe(false);
	});

	it("isObservationsCliffData is the minimal anchor validator", () => {
		expect(isObservationsCliffData({ coversUpToId: "raw-8" })).toBe(true);
		expect(isObservationsCliffData({})).toBe(false);
		expect(isObservationsCliffData({ coversUpToId: 8 })).toBe(false);
		expect(isObservationsCliffData(undefined)).toBe(false);
	});
});

describe("coveredPrefix — cliff declaration is a branch property (T3 AC3 amendment)", () => {
	it("extends the tip through POST-cliff recorded markers (the machine-verified under-claim fixed)", () => {
		// The classic shape: pending-6 declared by a cliff at coversEnd raw-6 (fromId raw-5);
		// om-7/om-8 were walked BEFORE the cliff in branch order and today stall the tip at
		// raw-6 forever (pending-6 blocks them from (tip, C)). With the declared-pending
		// pre-pass they extend the tip through raw-8 — declaration is a branch property.
		const branch = [
			textCustomMessage("raw-1", "a"),
			textCustomMessage("raw-2", "b"),
			textCustomMessage("raw-3", "c"),
			textCustomMessage("raw-4", "d"),
			textCustomMessage("raw-5", "e"),
			observationsRecordedEntry("om-5", { observations: obs("01"), coversUpToId: "raw-5" }),
			textCustomMessage("raw-6", "f"),
			observationsPendingEntry("pending-6", { coversUpToId: "raw-6", outcome: "failed", primaryAttempts: 2, fallbackAttempts: 3 }),
			textCustomMessage("raw-7", "g"),
			observationsRecordedEntry("om-7", { observations: obs("02"), coversUpToId: "raw-7" }),
			textCustomMessage("raw-8", "h"),
			observationsRecordedEntry("om-8", { observations: obs("03"), coversUpToId: "raw-8" }),
			observationsCliffEntry("cliff-6", { coversUpToId: "raw-6", fromId: "raw-5" }),
		];
		expect(coveredPrefix(branch)).toEqual({ tipId: "raw-8", tipIndex: 10 });
	});

	it("bounds the declared span at fromId: a pending at-or-before the declaring tip is not covered by the declaration", () => {
		const branch = [
			textCustomMessage("raw-1", "a"),
			observationsPendingEntry("pending-1", { coversUpToId: "raw-1", outcome: "failed", primaryAttempts: 1, fallbackAttempts: 0 }),
			textCustomMessage("raw-2", "b"),
			observationsCliffEntry("cliff-2", { coversUpToId: "raw-3", fromId: "raw-1" }),
			textCustomMessage("raw-3", "c"),
		];
		const indexes = entryIndexById(branch);
		// Span is bound-by-bound: (fromIndex raw-1 = 0, coversIndex raw-3 = 4] — the branch's
		// only pending boundary (raw-1, index 0) sits AT the span start, not inside it.
		expect(declaredPendingBounds(branch, indexes)).toEqual(new Set([]));
		expect(unresolvedPendingBounds(branch)).toEqual(new Set([0]));
		// The cliff's own walk still extends the tip to its declared end regardless.
		expect(coveredPrefix(branch)).toEqual({ tipId: "raw-3", tipIndex: 4 });
	});

	it("a pre-shape cliff without fromId reads its span from the branch head", () => {
		const branch = [
			textCustomMessage("raw-1", "a"),
			observationsPendingEntry("pending-1", { coversUpToId: "raw-1", outcome: "failed", primaryAttempts: 1, fallbackAttempts: 0 }),
			textCustomMessage("raw-2", "b"),
			observationsCliffEntry("cliff-2", { coversUpToId: "raw-2" }),
			textCustomMessage("raw-3", "c"),
			observationsRecordedEntry("om-3", { observations: obs("01"), coversUpToId: "raw-3" }),
		];
		// pending-1 sits inside the head-anchored span and cannot block om-3.
		expect(coveredPrefix(branch)).toEqual({ tipId: "raw-3", tipIndex: 4 });
	});

	it("pendings beyond a declared span still block later markers (declaration is bounded)", () => {
		const branch = [
			textCustomMessage("raw-1", "a"),
			observationsRecordedEntry("om-1", { observations: obs("01"), coversUpToId: "raw-1" }),
			textCustomMessage("raw-2", "b"),
			observationsCliffEntry("cliff-2", { coversUpToId: "raw-2", fromId: "raw-1" }),
			textCustomMessage("raw-3", "c"),
			observationsPendingEntry("pending-3", { coversUpToId: "raw-3", outcome: "failed", primaryAttempts: 1, fallbackAttempts: 0 }),
			textCustomMessage("raw-4", "d"),
			observationsRecordedEntry("om-4", { observations: obs("02"), coversUpToId: "raw-4" }),
		];
		expect(coveredPrefix(branch)).toEqual({ tipId: "raw-2", tipIndex: 2 });
	});
});

describe("unresolvedCliffs / declaredPendingBounds / unresolvedPendingBounds (T3 helpers)", () => {
	it("unresolvedCliffs lists resolvable cliffs whose declared boundary has no recorded cover, in branch order", () => {
		const branch = [
			textCustomMessage("raw-1", "a"),
			textCustomMessage("raw-2", "b"),
			observationsPendingEntry("pending-2", { coversUpToId: "raw-2", outcome: "failed", primaryAttempts: 2, fallbackAttempts: 3 }),
			observationsCliffEntry("cliff-2", { coversUpToId: "raw-2", fromId: "raw-1" }),
			textCustomMessage("raw-3", "c"),
			observationsCliffEntry("cliff-ghost", { coversUpToId: "ghost" }),
		];
		expect(unresolvedCliffs(branch)).toEqual([
			{ coversUpToId: "raw-2", fromId: "raw-1", coversIndex: 1, fromIndex: 0, index: 3 },
		]);
	});

	it("a cliff whose coversIndex is exactly covered by a recorded marker leaves the unresolved set (derived, never mutated)", () => {
		const branch = [
			textCustomMessage("raw-1", "a"),
			textCustomMessage("raw-2", "b"),
			observationsPendingEntry("pending-2", { coversUpToId: "raw-2", outcome: "failed", primaryAttempts: 2, fallbackAttempts: 3 }),
			observationsCliffEntry("cliff-2", { coversUpToId: "raw-2", fromId: "raw-1" }),
			// Backfill success: a recorded marker committed at C == the cliff's coversIndex.
			observationsRecordedEntry("om-backfill", { observations: obs("01"), coversUpToId: "raw-2" }),
		];
		expect(unresolvedCliffs(branch)).toEqual([]);
		expect(coveredPrefix(branch)).toEqual({ tipId: "raw-2", tipIndex: 1 });
	});

	it("unresolvedPendingBounds excludes exact-covered and declared pendings — the one unresolved-hole set", () => {
		const branch = [
			textCustomMessage("raw-1", "a"),
			textCustomMessage("raw-2", "b"),
			observationsPendingEntry("pending-declared", { coversUpToId: "raw-2", outcome: "failed", primaryAttempts: 2, fallbackAttempts: 3 }),
			observationsCliffEntry("cliff-2", { coversUpToId: "raw-2", fromId: "raw-1" }),
			textCustomMessage("raw-3", "c"),
			observationsPendingEntry("pending-resolved", { coversUpToId: "raw-3", outcome: "empty", primaryAttempts: 1, fallbackAttempts: 0 }),
			observationsRecordedEntry("om-retry", { observations: obs("01"), coversUpToId: "raw-3" }),
			textCustomMessage("raw-4", "d"),
			observationsPendingEntry("pending-open", { coversUpToId: "raw-4", outcome: "failed", primaryAttempts: 1, fallbackAttempts: 0 }),
		];
		expect(unresolvedPendingBounds(branch)).toEqual(new Set([7])); // only raw-4
	});

	it("earliestBlockingPendingBeyond shares the amendment: declared pendings are not holes", () => {
		const branch = [
			textCustomMessage("raw-1", "a"),
			textCustomMessage("raw-2", "b"),
			observationsPendingEntry("pending-2", { coversUpToId: "raw-2", outcome: "failed", primaryAttempts: 2, fallbackAttempts: 3 }),
			observationsCliffEntry("cliff-2", { coversUpToId: "raw-2", fromId: "raw-1" }),
			textCustomMessage("raw-3", "c"),
			observationsPendingEntry("pending-3", { coversUpToId: "raw-3", outcome: "failed", primaryAttempts: 2, fallbackAttempts: 3 }),
		];
		// raw-2 is declared (accounted for by cliff-2); only the later raw-3 hole remains.
		expect(earliestBlockingPendingBeyond(branch, -1)).toEqual({ coversUpToId: "raw-3", index: 4 });
	});
});
