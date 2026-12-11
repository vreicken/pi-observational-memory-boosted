import { describe, expect, it } from "vitest";

import {
	FALLBACK_ATTEMPT_CAP,
	PRIMARY_ATTEMPT_CAP,
	buildObservationsPendingData,
	dispatchTierFor,
	entryIndexById,
	latestPendingAttemptFor,
	nextPendingAttempt,
	partitionBranch,
	promotableObservations,
	scanCoverage,
	isObservationsCliffData,
	isObservationsCliffEntry,
	isObservationsPendingData,
	isObservationsPendingEntry,
	unresolvedCliffs,
	type PendingOutcome,
} from "../src/ledger/index.js";
import {
	observation,
	observationsCliffEntry,
	observationsDroppedEntry,
	observationsPendingEntry,
	observationsRecordedEntry,
	rawMessage,
	toolResultMessage,
} from "./fixtures/session.js";

const obs = (id: string) => [observation(`2026-05-02T10:00:${id}`)];

/** One canonical unit: user opener + glued tool result; unit end id = the result's id. */
function unit(id: string, chars = 200): [ReturnType<typeof rawMessage>, ReturnType<typeof toolResultMessage>] {
	return [rawMessage(`u-${id}`, "y".repeat(chars)), toolResultMessage(id, `result ${id}`)];
}

describe("dispatchTierFor / latestPendingAttemptFor — canonical unit keying (AC 2)", () => {
	it("the latest pending marker per unit end id wins (append-only supersession)", () => {
		const branch = [
			...unit("raw-6"),
			observationsPendingEntry("p1", { coversUpToId: "raw-6", outcome: "failed", primaryAttempts: 1, fallbackAttempts: 0 }),
			observationsPendingEntry("p2", { coversUpToId: "raw-6", outcome: "empty", primaryAttempts: 2, fallbackAttempts: 0 }),
		];
		expect(latestPendingAttemptFor(branch, "raw-6")).toEqual({
			coversUpToId: "raw-6",
			outcome: "empty",
			primaryAttempts: 2,
			fallbackAttempts: 0,
		});
		expect(latestPendingAttemptFor(branch, "raw-1")).toBeUndefined();
	});

	it("tier follows the counters: primary → fallback at the cap → terminal at both caps", () => {
		expect(dispatchTierFor(undefined)).toBe("primary");
		expect(dispatchTierFor({ coversUpToId: "x", outcome: "failed", primaryAttempts: 1, fallbackAttempts: 0 })).toBe("primary");
		expect(dispatchTierFor({ coversUpToId: "x", outcome: "failed", primaryAttempts: 2, fallbackAttempts: 0 })).toBe("fallback");
		expect(dispatchTierFor({ coversUpToId: "x", outcome: "failed", primaryAttempts: 2, fallbackAttempts: 2 })).toBe("fallback");
		expect(dispatchTierFor({ coversUpToId: "x", outcome: "failed", primaryAttempts: 2, fallbackAttempts: 3 })).toBe("terminal");
	});
});

describe("nextPendingAttempt — pacing serialization (unchanged)", () => {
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
		const first = nextPendingAttempt(undefined, "primary", "raw-6");
		const second = nextPendingAttempt(first, "primary");
		expect(second).toMatchObject({ coversUpToId: "raw-6", primaryAttempts: 2, fallbackAttempts: 0 });
		expect(nextPendingAttempt(second, "primary")).toBeUndefined();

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
		expect(nextPendingAttempt(f3, "fallback")).toBeUndefined(); // both tiers exhausted → terminal
	});

	it("shares the attempt slot across outcomes: empty passes increment the same counters", () => {
		const p1 = nextPendingAttempt(undefined, "primary", "raw-6", "empty");
		expect(p1).toEqual({ coversUpToId: "raw-6", outcome: "empty", primaryAttempts: 1, fallbackAttempts: 0 });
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
		expect(nextPendingAttempt(b1, "primary")).toMatchObject({ coversUpToId: "raw-12", primaryAttempts: 2 });
		expect(nextPendingAttempt(nextPendingAttempt(a1, "primary"), "primary")).toBeUndefined();
	});

	it("is undefined-safe: no boundary id and no prev means no marker", () => {
		expect(nextPendingAttempt(undefined, "primary")).toBeUndefined();
		expect(nextPendingAttempt(undefined, "primary", "")).toBeUndefined();
	});
});

describe("pending/cliff validators and builders (unchanged)", () => {
	it("isObservationsPendingData gatekeeps the full shape, including caps", () => {
		const good = { coversUpToId: "raw-6", outcome: "failed", primaryAttempts: 1, fallbackAttempts: 0 };
		expect(isObservationsPendingData(good)).toBe(true);
		expect(isObservationsPendingData({ ...good, outcome: "empty" })).toBe(true);
		expect(isObservationsPendingData({ ...good, outcome: "banana" })).toBe(false);
		expect(isObservationsPendingData({ ...good, coversUpToId: "" })).toBe(false);
		expect(isObservationsPendingData({ ...good, coversUpToId: 6 })).toBe(false);
		expect(isObservationsPendingData({ ...good, primaryAttempts: -1 })).toBe(false);
		expect(isObservationsPendingData({ ...good, fallbackAttempts: 1.5 })).toBe(false);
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

describe("unresolvedCliffs — grandfathered, read-only (AC 4 retention)", () => {
	it("lists resolvable cliffs whose declared boundary has no recorded cover, in branch order", () => {
		const branch = [
			...unit("raw-1"),
			...unit("raw-2"),
			observationsPendingEntry("pending-2", { coversUpToId: "raw-2", outcome: "failed", primaryAttempts: 2, fallbackAttempts: 3 }),
			observationsCliffEntry("cliff-2", { coversUpToId: "raw-2", fromId: "raw-1" }),
			...unit("raw-3"),
			observationsCliffEntry("cliff-ghost", { coversUpToId: "ghost" }),
		];
		const cliffs = unresolvedCliffs(branch);
		expect(cliffs).toHaveLength(1);
		expect(cliffs[0].coversUpToId).toBe("raw-2");
		expect(cliffs[0].fromId).toBe("raw-1");
		// Indexes resolve against the branch (raw entries survive every cut).
		expect(entryIndexById(branch).get(cliffs[0].coversUpToId)).toBe(cliffs[0].coversIndex);
	});

	it("a cliff whose coversIndex is covered by a recorded marker leaves the unresolved set (recordedCovers supersession retained)", () => {
		const branch = [
			...unit("raw-1"),
			...unit("raw-2"),
			observationsPendingEntry("pending-2", { coversUpToId: "raw-2", outcome: "failed", primaryAttempts: 2, fallbackAttempts: 3 }),
			observationsCliffEntry("cliff-2", { coversUpToId: "raw-2", fromId: "raw-1" }),
			// Manual re-observe: a recorded marker committed at C == the cliff's coversIndex.
			observationsRecordedEntry("om-retry", { observations: obs("01"), coversUpToId: "raw-2" }),
		];
		expect(unresolvedCliffs(branch)).toEqual([]);
	});
});

describe("promotableObservations — re-based onto the unit scan (AC 7)", () => {
	it("an observation is promotable iff its originating unit is observed AND every earlier unit is observed-or-exhausted", () => {
		const branch = [
			...unit("a"), // unit 0
			...unit("b"), // unit 1
			...unit("c"), // unit 2
			...unit("d"), // unit 3
		];
		// Units 0,1 observed; unit 2 exhausted; unit 3 observed — everything is promotable.
		branch.push(
			observationsRecordedEntry("om-a", { observations: obs("01"), coversUpToId: "a" }),
			observationsRecordedEntry("om-b", { observations: obs("02"), coversUpToId: "b" }),
			observationsPendingEntry("p-c", { coversUpToId: "c", outcome: "failed", primaryAttempts: 2, fallbackAttempts: 3 }),
			observationsRecordedEntry("om-d", { observations: obs("04"), coversUpToId: "d" }),
		);
		const result = promotableObservations(branch);
		expect(result.observations.map((o) => o.timestamp)).toEqual(["2026-05-02T10:00:01", "2026-05-02T10:00:02", "2026-05-02T10:00:04"]);
	});

	it("a fresh unobserved unit earlier in the branch gates everything after it (T4 determinism)", () => {
		const branch = [
			...unit("a"),
			...unit("b"),
			...unit("c"),
		];
		branch.push(
			observationsRecordedEntry("om-a", { observations: obs("01"), coversUpToId: "a" }),
			// unit b: fresh, under cap (no marker at all)
			observationsRecordedEntry("om-c", { observations: obs("03"), coversUpToId: "c" }),
		);
		const result = promotableObservations(branch);
		expect(result.observations.map((o) => o.timestamp)).toEqual(["2026-05-02T10:00:01"]);
	});

	it("an exhausted earlier unit no longer blocks promotion (it renders a gap notice instead)", () => {
		const branch = [
			...unit("a"),
			...unit("b"),
			...unit("c"),
		];
		branch.push(
			observationsPendingEntry("p-a", { coversUpToId: "a", outcome: "failed", primaryAttempts: 2, fallbackAttempts: 3 }),
			observationsRecordedEntry("om-b", { observations: obs("02"), coversUpToId: "b" }),
			observationsRecordedEntry("om-c", { observations: obs("03"), coversUpToId: "c" }),
		);
		const result = promotableObservations(branch);
		expect(result.observations.map((o) => o.timestamp)).toEqual(["2026-05-02T10:00:02", "2026-05-02T10:00:03"]);
	});

	it("an exhausted earlier unit does NOT gate promotion, even while a manual retry may later record it", () => {
		// promotableObservations has no overlay input (AC 7's rule has no in-flight term) — this
		// test pins the REAL behavior: an exhausted unit a does not block promotion, even while
		// a manual retry may later record it. The gap-notice/compaction layer owns in-flight
		// sensitivity, not promotion.
		const branch = [...unit("a"), ...unit("b")];
		branch.push(
			observationsPendingEntry("p-a", { coversUpToId: "a", outcome: "failed", primaryAttempts: 2, fallbackAttempts: 3 }),
			observationsRecordedEntry("om-b", { observations: obs("02"), coversUpToId: "b" }),
		);
		const result = promotableObservations(branch);
		expect(result.observations.map((o) => o.timestamp)).toEqual(["2026-05-02T10:00:02"]);
	});

	it("grandfathered markers at non-unit ends attribute to the unit containing their covers index", () => {
		// Cursor-era session: a recorded marker whose coversUpToId is NOT a canonical unit end
		// (here: the user opener inside unit 0). It still counts as coverage for attribution.
		const branch = [
			...unit("a"),
			...unit("b"),
		];
		branch.push(
			observationsRecordedEntry("om-old", { observations: obs("01"), coversUpToId: "u-a" }),
			observationsRecordedEntry("om-b", { observations: obs("02"), coversUpToId: "b" }),
		);
		const result = promotableObservations(branch);
		// The marker at u-a attributes to unit 0 (contains u-a), but a grandfathered marker at a
		// non-unit end does NOT make unit 0 observed per the scan (AC 9(b)) — so the cutoff sits
		// at unit 0 and even its own observation stays behind the gate; unit 1 is gated a fortiori.
		expect(result.observations).toEqual([]);
	});

	it("drop tombstones remove observations from the promotable set (first-valid-record-wins unchanged)", () => {
		const branch = [
			...unit("a"),
			...unit("b"),
		];
		branch.push(
			observationsRecordedEntry("om-a", { observations: obs("01"), coversUpToId: "a" }),
			observationsRecordedEntry("om-b", { observations: obs("02"), coversUpToId: "b" }),
			observationsDroppedEntry("drop-1", { observationTimestamps: ["2026-05-02T10:00:01"], coversUpToId: "a" }),
		);
		const result = promotableObservations(branch);
		expect(result.observations.map((o) => o.timestamp)).toEqual(["2026-05-02T10:00:02"]);
	});
});

describe("scanCoverage — partition/scan integration shapes (the flag fold is retired, AC 2)", () => {
	it("the scan folds recorded markers, pendings and the in-flight overlay into coverage regions", () => {
		const branch = [
			...unit("a"),
			...unit("b"),
			...unit("c"),
			observationsRecordedEntry("om-a", { observations: obs("01"), coversUpToId: "a" }),
			observationsPendingEntry("p-b", { coversUpToId: "b", outcome: "failed", primaryAttempts: 1, fallbackAttempts: 0 }),
		];
		const scan = scanCoverage(branch);
		// Unit a covered ([0,1]); units b/c uncovered — one tail hole, non-terminal pending.
		expect(scan.markerIntervals).toEqual([{ fromOrd: 0, toOrd: 1 }]);
		expect(scan.watermark).toBe(1);
		expect(scan.gaps).toEqual([]);
		expect(scan.holes).toEqual([{ fromOrd: 2, toOrd: 5 }]);
	});

	it("the partition is re-derivable from any branch snapshot (identical unit chain)", () => {
		const branch = [...unit("a"), ...unit("b")];
		const first = partitionBranch(branch).map((u) => u.endId);
		const again = partitionBranch([...branch]).map((u) => u.endId);
		expect(again).toEqual(first);
	});
});
