import { describe, expect, it } from "vitest";

import {
	isLegalCutPosition,
	partitionBranch,
	scanCoverage,
	splitCoverageRegions,
	type CoverageInterval,
} from "../src/ledger/index.js";
import {
	observation,
	observationsPendingEntry,
	observationsRecordedEntry,
	rawMessage,
	toolResultMessage,
	type TestEntry,
} from "./fixtures/session.js";

/** One canonical unit: user opener + glued tool result; unit end id = the result's id. */
function unit(id: string): [TestEntry, TestEntry] {
	return [rawMessage(`u-${id}`, "y".repeat(200)), toolResultMessage(id, `result ${id}`)];
}

/** A branch of `count` canonical units (source ordinals: unit n occupies 2·(n−1) and 2·(n−1)+1). */
function unitBranch(count: number): TestEntry[] {
	const branch: TestEntry[] = [];
	for (let n = 1; n <= count; n++) branch.push(...unit(String(n)));
	return branch;
}

const ords = (scan: { sourceIds: string[] }, ...ids: string[]): CoverageInterval[] => {
	const positions = ids.map((id) => scan.sourceIds.indexOf(id));
	if (positions.some((p) => p < 0)) throw new Error(`unknown id in ${ids}`);
	// Group into contiguous [from,to] runs for readable expectations.
	const runs: CoverageInterval[] = [];
	for (const p of positions) {
		const last = runs[runs.length - 1];
		if (last && last.toOrd === p - 1) last.toOrd = p;
		else runs.push({ fromOrd: p, toOrd: p });
	}
	return runs;
};

describe("scanCoverage — marker intervals (AC 3)", () => {
	it("an explicit coversFromId covers exactly its [from, to] interval", () => {
		const branch = unitBranch(4);
		branch.push(
			observationsRecordedEntry("om-1", {
				observations: [observation("2026-05-02T10:00:01")],
				coversUpToId: "3",
				coversFromId: "u-2",
			}),
		);
		const scan = scanCoverage(branch);
		expect(scan.markerIntervals).toEqual([{ fromOrd: 2, toOrd: 5 }]);
		expect(scan.watermark).toBe(-1); // ordinals 0–1 uncovered → contiguity never starts
	});

	it("a marker without coversFromId at a canonical unit end covers that unit's span (legacy fallback)", () => {
		const branch = unitBranch(3);
		branch.push(
			observationsRecordedEntry("om-1", { observations: [observation("2026-05-02T10:00:01")], coversUpToId: "2" }),
		);
		const scan = scanCoverage(branch);
		expect(scan.markerIntervals).toEqual([{ fromOrd: 2, toOrd: 3 }]);
		expect(scan.watermark).toBe(-1); // unit 1 (ordinals 0–1) uncovered → nothing contiguous from the root
	});

	it("a legacy marker at a NON-unit end contributes no coverage — no grandfathering machinery", () => {
		const branch = unitBranch(2);
		branch.push(
			// "u-2" is unit 2's user opener, not its end id ("2" is)
			observationsRecordedEntry("om-old", { observations: [observation("2026-05-02T10:00:01")], coversUpToId: "u-2" }),
		);
		const scan = scanCoverage(branch);
		expect(scan.markerIntervals).toEqual([]);
		expect(scan.watermark).toBe(-1);
	});

	it("a degenerate interval (coversFromId past coversUpToId) claims nothing, fail-closed", () => {
		const branch = unitBranch(2);
		branch.push(
			observationsRecordedEntry("om-bad", {
				observations: [observation("2026-05-02T10:00:01")],
				coversUpToId: "1",
				coversFromId: "2",
			}),
		);
		const scan = scanCoverage(branch);
		expect(scan.markerIntervals).toEqual([]);
	});
});

describe("scanCoverage — interval tiling with holes and the watermark (AC 2 pins)", () => {
	it("the watermark stops before uncovered material; holes tile the rest", () => {
		const branch = unitBranch(5);
		branch.push(
			observationsRecordedEntry("om-1", { observations: [observation("2026-05-02T10:00:01")], coversUpToId: "1" }),
			// unit 2 (ordinals 2–3) left uncovered — a hole
			observationsRecordedEntry("om-3", { observations: [observation("2026-05-02T10:00:03")], coversUpToId: "3" }),
		);
		const scan = scanCoverage(branch);
		expect(scan.holes).toEqual([{ fromOrd: 2, toOrd: 3 }, { fromOrd: 6, toOrd: 9 }]);
		expect(scan.watermark).toBe(1);
		expect(scan.tipOrd).toBe(9);
	});

	it("an interior marker beyond a hole does NOT extend the watermark", () => {
		const branch = unitBranch(4);
		branch.push(
			observationsRecordedEntry("om-1", { observations: [observation("2026-05-02T10:00:01")], coversUpToId: "1" }),
			observationsRecordedEntry("om-3", { observations: [observation("2026-05-02T10:00:03")], coversUpToId: "3" }),
		);
		const scan = scanCoverage(branch);
		expect(scan.markerIntervals).toHaveLength(2);
		expect(scan.watermark).toBe(1);
		expect(scan.holes).toEqual(ords(scan, "u-2", "2", "u-4", "4"));
	});

	it("an unobserved EARLIER unit gates the watermark even when later markers tile cleanly", () => {
		const branch = unitBranch(3);
		branch.push(
			observationsRecordedEntry("om-2", { observations: [observation("2026-05-02T10:00:02")], coversUpToId: "2" }),
			observationsRecordedEntry("om-3", { observations: [observation("2026-05-02T10:00:03")], coversUpToId: "3" }),
		);
		const scan = scanCoverage(branch);
		expect(scan.watermark).toBe(-1);
	});

	it("a whole-tip region: no markers at all → one tail hole, watermark −1", () => {
		const scan = scanCoverage(unitBranch(3));
		expect(scan.holes).toEqual([{ fromOrd: 0, toOrd: 5 }]);
		expect(scan.watermark).toBe(-1);
	});
});

describe("scanCoverage — terminal-gap regions (AC 8: a terminal pending chain IS the gap record)", () => {
	it("a terminal pending chain derives its gap from the coverage frontier through its end; the watermark jumps it", () => {
		const branch = unitBranch(4);
		branch.push(
			observationsRecordedEntry("om-1", { observations: [observation("2026-05-02T10:00:01")], coversUpToId: "1" }),
			// unit 2 failed to terminal (2 primary + 3 fallback)
			observationsPendingEntry("p-2", { coversUpToId: "2", outcome: "failed", primaryAttempts: 2, fallbackAttempts: 3 }),
			observationsRecordedEntry("om-3", { observations: [observation("2026-05-02T10:00:03")], coversUpToId: "3" }),
		);
		const scan = scanCoverage(branch);
		expect(scan.gaps).toHaveLength(1);
		expect(scan.gaps[0]).toMatchObject({ fromOrd: 2, toOrd: 3 });
		expect(scan.gaps[0].pending.primaryAttempts).toBe(2);
		// The gap IS coverage for the watermark: 0–1 marker, 2–3 gap, 4–5 marker → 0–5 covered.
		expect(scan.watermark).toBe(5);
		expect(scan.holes).toEqual([{ fromOrd: 6, toOrd: 7 }]);
	});

	it("a non-terminal pending chain does NOT jump the watermark", () => {
		const branch = unitBranch(3);
		branch.push(
			observationsPendingEntry("p-2", { coversUpToId: "2", outcome: "failed", primaryAttempts: 1, fallbackAttempts: 0 }),
		);
		const scan = scanCoverage(branch);
		expect(scan.gaps).toEqual([]);
		expect(scan.watermark).toBe(-1);
	});

	it("a recorded marker superseding a terminal chain's end resolves the gap (positional supersession)", () => {
		const branch = unitBranch(2);
		branch.push(
			observationsPendingEntry("p-1", { coversUpToId: "1", outcome: "failed", primaryAttempts: 2, fallbackAttempts: 3 }),
			observationsRecordedEntry("om-late", {
				observations: [observation("2026-05-02T10:00:01")],
				coversUpToId: "1",
				coversFromId: "u-1",
			}),
		);
		const scan = scanCoverage(branch);
		expect(scan.gaps).toEqual([]);
		// Unit 2 (ordinals 2–3) is still uncovered → the watermark stops at unit 1's end.
		expect(scan.watermark).toBe(1);
	});

	it("gap notice geometry carries resolvable branch indexes", () => {
		const branch = unitBranch(3);
		branch.push(
			observationsPendingEntry("p-2", { coversUpToId: "2", outcome: "failed", primaryAttempts: 2, fallbackAttempts: 3 }),
		);
		const scan = scanCoverage(branch);
		const gap = scan.gaps[0];
		// No coverage precedes the failed chain: the gap reads from the branch head through
		// the chain's end (ordinals 0–3: units 1–2).
		expect(gap.fromOrd).toBe(0);
		expect(gap.toOrd).toBe(3);
		expect(branch[gap.fromIndex].id).toBe("u-1");
		expect(branch[gap.toIndex].id).toBe("2");
	});
});

describe("scanCoverage — the in-flight overlay (AC 2/W1: claims keyed at the region's stable start)", () => {
	it("an overlay claim is NOT coverage — the watermark cannot pass it — but it leaves dispatchable", () => {
		const branch = unitBranch(4);
		const scan = scanCoverage(branch, { inFlight: [{ fromId: "u-3", toId: "3" }] });
		// ordinals 4–5 claimed by an in-flight run: still uncovered for the watermark…
		expect(scan.watermark).toBe(-1);
		// …and removed from the hunter's targets…
		expect(scan.dispatchable).toEqual([{ fromOrd: 0, toOrd: 3 }, { fromOrd: 6, toOrd: 7 }]);
		// …while the raw holes keep them (the compaction cut and scanReserve read holes).
		expect(scan.holes).toEqual([{ fromOrd: 0, toOrd: 7 }]);
	});

	it("a partial overlay claim splits a hole", () => {
		const branch = unitBranch(4);
		const scan = scanCoverage(branch, { inFlight: [{ fromId: "u-2", toId: "2" }] });
		expect(scan.dispatchable).toEqual([{ fromOrd: 0, toOrd: 1 }, { fromOrd: 4, toOrd: 7 }]);
	});

	it("unresolvable overlay ids claim nothing (fail-soft)", () => {
		const branch = unitBranch(2);
		const scan = scanCoverage(branch, { inFlight: [{ fromId: "gone", toId: "away" }] });
		expect(scan.overlay).toEqual([]);
		expect(scan.dispatchable).toEqual([{ fromOrd: 0, toOrd: 3 }]);
	});
});

describe("isLegalCutPosition — the compaction cut legality test (AC 2)", () => {
	it("a unit end at-or-before the watermark is legal when it ends a coverage atom", () => {
		const branch = unitBranch(4);
		branch.push(
			observationsRecordedEntry("om-1", { observations: [observation("2026-05-02T10:00:01")], coversUpToId: "1" }),
			observationsRecordedEntry("om-2", { observations: [observation("2026-05-02T10:00:02")], coversUpToId: "2" }),
		);
		const scan = scanCoverage(branch);
		const ordOf = (id: string) => scan.sourceIds.indexOf(id);
		expect(isLegalCutPosition(scan, ordOf("1"))).toBe(true);
		expect(isLegalCutPosition(scan, ordOf("2"))).toBe(true); // the watermark itself
		expect(isLegalCutPosition(scan, ordOf("3"))).toBe(false); // uncovered region
	});

	it("a marker interval STRADDLING the boundary makes it illegal (defensive; raw intervals, not merged runs)", () => {
		// A tip-lane marker [u-2 … 3] spans across unit 2's end ("2"). Two adjacent whole-unit
		// markers would tile cleanly; one long interval must NOT be cut through.
		const branch = unitBranch(4);
		branch.push(
			observationsRecordedEntry("om-1", { observations: [observation("2026-05-02T10:00:01")], coversUpToId: "1" }),
			observationsRecordedEntry("om-tip", {
				observations: [observation("2026-05-02T10:00:02")],
				coversUpToId: "3",
				coversFromId: "u-2",
			}),
			observationsRecordedEntry("om-4", { observations: [observation("2026-05-02T10:00:04")], coversUpToId: "4" }),
		);
		const scan = scanCoverage(branch);
		const ordOf = (id: string) => scan.sourceIds.indexOf(id);
		expect(isLegalCutPosition(scan, ordOf("2"))).toBe(false); // inside the tip-lane marker
		expect(isLegalCutPosition(scan, ordOf("3"))).toBe(true);
		expect(isLegalCutPosition(scan, ordOf("4"))).toBe(true);
	});

	it("a TERMINAL GAP straddling the boundary makes it illegal (its notice would not render)", () => {
		const branch = unitBranch(4);
		branch.push(
			observationsRecordedEntry("om-1", { observations: [observation("2026-05-02T10:00:01")], coversUpToId: "1" }),
			observationsPendingEntry("p-tip", { coversUpToId: "3", outcome: "failed", primaryAttempts: 2, fallbackAttempts: 3 }),
			observationsRecordedEntry("om-4", { observations: [observation("2026-05-02T10:00:04")], coversUpToId: "4" }),
		);
		const scan = scanCoverage(branch);
		const ordOf = (id: string) => scan.sourceIds.indexOf(id);
		expect(isLegalCutPosition(scan, ordOf("2"))).toBe(false); // inside the gap [2..3]
		expect(isLegalCutPosition(scan, ordOf("3"))).toBe(true); // the gap's own end
	});

	it("the branch head (−1) is vacuously legal", () => {
		const scan = scanCoverage(unitBranch(2));
		expect(isLegalCutPosition(scan, -1)).toBe(true);
	});
});

describe("scanCoverage — partition framing stays intact (6090069b canonicality kept)", () => {
	it("the partition re-derives identically alongside the scan", () => {
		const branch = unitBranch(3);
		branch.push(observationsRecordedEntry("om-1", { observations: [observation("2026-05-02T10:00:01")], coversUpToId: "1" }));
		const units = partitionBranch(branch);
		expect(units.map((u) => u.endId)).toEqual(["1", "2", "3"]);
		const scan = scanCoverage(branch);
		expect(scan.sourceIds[scan.tipOrd]).toBe("3");
	});
});

describe("splitCoverageRegions — the tail/interior display classification (task 74c136eb)", () => {
	/**
	 * Branch with a legacy marker covering `coveredUnit` (its canonical unit span), so the
	 * remaining units tile into holes: unit 1 = ordinals 0–1, unit 2 = 2–3, unit 3 = 4–5.
	 */
	function branchWithCoveredUnit(unit: 1 | 2 | 3): TestEntry[] {
		const branch = unitBranch(3);
		branch.push(observationsRecordedEntry("om-1", { observations: [observation("2026-05-02T10:00:01")], coversUpToId: String(unit) }));
		return branch;
	}

	it("a lone hole touching the tip classifies as the tail (no interior)", () => {
		// Unit 1 covered → the only hole is units 2–3, touching the tip.
		const scan = scanCoverage(branchWithCoveredUnit(1));
		expect(scan.holes).toEqual([{ fromOrd: 2, toOrd: 5 }]);
		const split = splitCoverageRegions(scan.holes, scan.tipOrd);
		expect(split.tail).toEqual({ fromOrd: 2, toOrd: 5 });
		expect(split.interior).toEqual([]);
	});

	it("holes wholly before covered material classify as interior (tip covered)", () => {
		// Units 2–3 covered → the only hole is unit 1, and the tip is COVERED.
		const scan = scanCoverage(branchWithCoveredUnit(2).concat(
			[observationsRecordedEntry("om-2", { observations: [observation("2026-05-02T10:00:02")], coversUpToId: "3" })],
		));
		expect(scan.holes).toEqual([{ fromOrd: 0, toOrd: 1 }]);
		const split = splitCoverageRegions(scan.holes, scan.tipOrd);
		expect(split.tail).toBeUndefined();
		expect(split.interior).toEqual([{ fromOrd: 0, toOrd: 1 }]);
	});

	it("interior + tail split apart; interior stays ascending and before the tail", () => {
		// Unit 2 covered → hole A = unit 1 (interior), hole B = unit 3 (tail).
		const scan = scanCoverage(branchWithCoveredUnit(2));
		expect(scan.holes).toEqual([
			{ fromOrd: 0, toOrd: 1 },
			{ fromOrd: 4, toOrd: 5 },
		]);
		const split = splitCoverageRegions(scan.holes, scan.tipOrd);
		expect(split.tail).toEqual({ fromOrd: 4, toOrd: 5 });
		expect(split.interior).toEqual([{ fromOrd: 0, toOrd: 1 }]);
		expect(split.interior.every((h) => h.toOrd < (split.tail?.fromOrd ?? Infinity))).toBe(true);
	});

	it("no holes yields neither", () => {
		expect(splitCoverageRegions([], 5)).toEqual({ tail: undefined, interior: [] });
		const fullyCovered = unitBranch(2).concat([
			observationsRecordedEntry("om-1", { observations: [observation("2026-05-02T10:00:01")], coversUpToId: "1" }),
			observationsRecordedEntry("om-2", { observations: [observation("2026-05-02T10:00:02")], coversUpToId: "2" }),
		]);
		const scan = scanCoverage(fullyCovered);
		expect(scan.holes).toEqual([]);
		expect(splitCoverageRegions(scan.holes, scan.tipOrd)).toEqual({ tail: undefined, interior: [] });
	});

	it("a tail hole FULLY claimed by the in-flight overlay still classifies as tail (reads holes, not dispatchable)", () => {
		// The overlay claims the tail (units 2–3): dispatchable loses it, holes keep it.
		const scan = scanCoverage(branchWithCoveredUnit(1), { inFlight: [{ fromId: "u-2", toId: "3" }] });
		expect(scan.dispatchable).toEqual([]);
		expect(scan.holes).toEqual([{ fromOrd: 2, toOrd: 5 }]);
		const split = splitCoverageRegions(scan.holes, scan.tipOrd);
		// The classification has no overlay parameter and takes no dispatchable input: a run
		// in flight has committed nothing, so the region is still genuinely unobserved.
		expect(split.tail).toEqual({ fromOrd: 2, toOrd: 5 });
		expect(split.interior).toEqual([]);
		// A dispatchable-based tail test (a dispatchable region touching the tip — the
		// `tipDeltaRegion` shape) finds nothing here: that conflation is the defect.
		expect(scan.dispatchable.findLast((d) => d.toOrd === scan.tipOrd)).toBeUndefined();
	});

	it("an interior hole FULLY claimed by the in-flight overlay still classifies as interior", () => {
		// The overlay claims unit 1 (the interior hole): dispatchable keeps only the tail.
		const scan = scanCoverage(branchWithCoveredUnit(2), { inFlight: [{ fromId: "u-1", toId: "1" }] });
		expect(scan.dispatchable).toEqual([{ fromOrd: 4, toOrd: 5 }]);
		expect(scan.holes).toEqual([
			{ fromOrd: 0, toOrd: 1 },
			{ fromOrd: 4, toOrd: 5 },
		]);
		const split = splitCoverageRegions(scan.holes, scan.tipOrd);
		expect(split.interior).toEqual([{ fromOrd: 0, toOrd: 1 }]);
		expect(split.tail).toEqual({ fromOrd: 4, toOrd: 5 });
	});
});
