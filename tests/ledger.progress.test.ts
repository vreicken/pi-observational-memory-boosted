import { describe, expect, it } from "vitest";

import {
	OM_OBSERVATIONS_DROPPED,
	OM_OBSERVATIONS_RECORDED,
	earlierCoverageMarkerId,
	entryIndexById,
	isSourceEntry,
	lastSourceEntryId,
	latestCoverageIndex,
	latestCoverageMarkerId,
	rawTokensAfterIndex,
	rawTokensSinceDropCoverage,
	rawTokensSinceLastCompaction,
	rawTokensSinceObservationCoverage,
} from "../src/ledger/index.js";
import {
	branchSummary,
	compactionEntry,
	observation,
	observationsDroppedEntry,
	observationsRecordedEntry,
	textCustomMessage,
} from "./fixtures/session.js";

describe("lastSourceEntryId", () => {
	it("returns the id of the last source entry on the branch (tombstone watermark anchor)", () => {
		const branch = [
			textCustomMessage("raw-1", "abcd"),
			textCustomMessage("raw-2", "efgh"),
			observationsRecordedEntry("om-1", { observations: [observation("2026-05-02T10:00:00")], coversUpToId: "raw-2" }),
		];
		expect(lastSourceEntryId(branch)).toBe("raw-2");
	});

	it("returns undefined when there are no source entries", () => {
		expect(lastSourceEntryId([])).toBeUndefined();
	});
});

describe("ledger progress helpers", () => {
	it("detects only source entries", () => {
		expect(isSourceEntry(textCustomMessage("raw-1", "abcd"))).toBe(true);
		expect(isSourceEntry(branchSummary("sum-1", "abcd"))).toBe(true);
		expect(
			isSourceEntry(observationsRecordedEntry("om-1", { observations: [observation("t1")], coversUpToId: "raw-1" })),
		).toBe(false);
		expect(isSourceEntry(compactionEntry("cmp-1"))).toBe(false);
	});

	it("builds an id→index map", () => {
		const entries = [textCustomMessage("raw-1", "abcd"), textCustomMessage("raw-2", "efgh")];
		expect(entryIndexById(entries).get("raw-1")).toBe(0);
		expect(entryIndexById(entries).get("raw-2")).toBe(1);
	});

	it("counts raw tokens after an index, ignoring memory/compaction entries", () => {
		const entries = [
			textCustomMessage("raw-1", "aaaa"),
			observationsRecordedEntry("om-1", { observations: [observation("t1")], coversUpToId: "raw-1" }),
			textCustomMessage("raw-2", "bbbbbbbb"),
			compactionEntry("cmp-1", { firstKeptEntryId: "raw-2" }),
			branchSummary("sum-1", "cccccccccccc"),
		];

		expect(rawTokensAfterIndex(entries, 0)).toBe(5); // raw-2: 2 + sum-1: 3
		expect(rawTokensAfterIndex(entries, 2)).toBe(3);
	});

	it("uses independent coverage clocks for observations and drops", () => {
		const entries = [
			textCustomMessage("raw-1", "aaaa"),
			observationsRecordedEntry("om-1", { observations: [observation("t1")], coversUpToId: "raw-1" }),
			textCustomMessage("raw-2", "bbbbbbbb"),
			textCustomMessage("raw-3", "cccccccccccc"),
			observationsDroppedEntry("om-drop-1", { observationTimestamps: ["t1"], coversUpToId: "raw-2" }),
			textCustomMessage("raw-4", "dddddddddddddddd"),
		];

		expect(rawTokensSinceObservationCoverage(entries)).toBe(9); // raw-2 + raw-3 + raw-4
		expect(rawTokensSinceDropCoverage(entries)).toBe(7); // raw-3 + raw-4
	});

	it("chooses the max covered branch position, not ledger order", () => {
		const entries = [
			textCustomMessage("raw-1", "aaaa"),
			textCustomMessage("raw-2", "bbbbbbbb"),
			observationsRecordedEntry("om-1", { observations: [observation("t1")], coversUpToId: "raw-2" }),
			observationsRecordedEntry("om-2", { observations: [observation("t2")], coversUpToId: "raw-1" }),
			textCustomMessage("raw-3", "cccccccccccc"),
		];

		expect(latestCoverageIndex(entries, OM_OBSERVATIONS_RECORDED)).toBe(1);
		expect(latestCoverageMarkerId(entries, OM_OBSERVATIONS_RECORDED)).toBe("raw-2");
		expect(latestCoverageIndex(entries, OM_OBSERVATIONS_DROPPED)).toBe(-1);
		expect(rawTokensSinceObservationCoverage(entries)).toBe(3);
	});

	it("compares coverage markers by branch index", () => {
		const entries = [textCustomMessage("raw-1", "a"), textCustomMessage("raw-2", "b"), textCustomMessage("raw-3", "c")];
		expect(earlierCoverageMarkerId(entries, "raw-3", "raw-2")).toBe("raw-2");
		expect(earlierCoverageMarkerId(entries, "raw-1", undefined)).toBe("raw-1");
		expect(earlierCoverageMarkerId(entries, "missing", "raw-2")).toBe("raw-2");
		expect(earlierCoverageMarkerId(entries, "missing-a", "missing-b")).toBeUndefined();
	});

	it("counts raw tokens since the last compaction's kept start, falling back to the compaction itself", () => {
		const noCompaction = [textCustomMessage("raw-1", "aaaa"), textCustomMessage("raw-2", "bbbbbbbb")];
		expect(rawTokensSinceLastCompaction(noCompaction)).toBe(3); // raw-1 + raw-2

		const resolvable = [
			textCustomMessage("raw-1", "aaaa"),
			compactionEntry("cmp-1", { firstKeptEntryId: "raw-2" }),
			textCustomMessage("raw-2", "bbbbbbbb"),
			textCustomMessage("raw-3", "cccccccccccc"),
		];
		// Resolvable kept start: only the verbatim tail after it (raw-2 + raw-3) is "since".
		expect(rawTokensSinceLastCompaction(resolvable)).toBe(5);

		const unresolvable = [
			textCustomMessage("raw-1", "aaaa"),
			compactionEntry("cmp-1", { firstKeptEntryId: "dropped-by-rewind" }),
			textCustomMessage("raw-2", "bbbbbbbb"),
		];
		// Unresolvable kept start: fail open on everything AFTER the compaction entry.
		expect(rawTokensSinceLastCompaction(unresolvable)).toBe(2);
	});
});
