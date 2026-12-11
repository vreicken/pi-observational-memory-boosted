import { describe, expect, it } from "vitest";

import { buildCompactionProjection, visibleProjection } from "../src/ledger/index.js";
import {
	compactionEntry,
	memoryDetails,
	observation,
	observationsDroppedEntry,
	observationsRecordedEntry,
	textCustomMessage,
} from "./fixtures/session.js";

describe("buildCompactionProjection", () => {
	it("includes observations covered up to the cutoff and excludes those after it", () => {
		const entries = [
			textCustomMessage("raw-1", "aaaa"),
			observationsRecordedEntry("om-1", { observations: [observation("2026-05-02T10:00:01")], coversUpToId: "raw-1" }),
			textCustomMessage("raw-2", "bbbb"),
			observationsRecordedEntry("om-2", { observations: [observation("2026-05-02T10:05:00")], coversUpToId: "raw-2" }),
			textCustomMessage("raw-3", "cccc"), // verbatim tail begins here
		];

		// Cut so raw-3 stays verbatim; observations covering raw-1..raw-2 are rendered.
		const projection = buildCompactionProjection(entries, "raw-3");
		expect(projection.observations.map((o) => o.timestamp)).toEqual([
			"2026-05-02T10:00:01",
			"2026-05-02T10:05:00",
		]);
		expect(projection.details).toEqual({
			type: "om.folded",
			version: 1,
			observations: projection.observations,
		});
	});

	it("excludes observations whose source lies inside the verbatim tail", () => {
		const entries = [
			textCustomMessage("raw-1", "aaaa"),
			observationsRecordedEntry("om-1", { observations: [observation("2026-05-02T10:00:01")], coversUpToId: "raw-1" }),
			textCustomMessage("raw-2", "bbbb"),
			observationsRecordedEntry("om-2", { observations: [observation("2026-05-02T10:05:00")], coversUpToId: "raw-2" }),
		];

		// Cut at raw-2 → raw-2's observation is in the kept tail, so not rendered.
		const projection = buildCompactionProjection(entries, "raw-2");
		expect(projection.observations.map((o) => o.timestamp)).toEqual(["2026-05-02T10:00:01"]);
	});

	it("applies promotion tombstones within the cutoff (Phase B drops)", () => {
		const entries = [
			textCustomMessage("raw-1", "aaaa"),
			observationsRecordedEntry("om-1", {
				observations: [observation("2026-05-02T10:00:01"), observation("2026-05-02T10:00:02")],
				coversUpToId: "raw-1",
			}),
			observationsDroppedEntry("om-drop-1", { observationTimestamps: ["2026-05-02T10:00:01"], coversUpToId: "raw-1" }),
			textCustomMessage("raw-2", "bbbb"),
		];

		const projection = buildCompactionProjection(entries, "raw-2");
		expect(projection.observations.map((o) => o.timestamp)).toEqual(["2026-05-02T10:00:02"]);
	});

	it("subtracts drop tombstones POSITION-INDEPENDENTLY — a drop keyed at the tip removes its timestamps at every deep boundary (AC 1, Fix B)", () => {
		// Incident 01a257d1 shape: the consolidator keys its drop at the branch TIP while the
		// compaction cutoff sits deep. The position-gated fold ignored the drop at that
		// boundary and rendered the dropped observations back into context — the loop's fuel.
		const entries = [
			textCustomMessage("raw-1", "aaaa"),
			observationsRecordedEntry("om-1", {
				observations: [observation("2026-05-02T10:00:01"), observation("2026-05-02T10:00:02")],
				coversUpToId: "raw-1",
			}),
			textCustomMessage("raw-2", "bbbb"),
			// Deep boundary cuts here (raw-2 verbatim). The drop lands AFTER the boundary,
			// keyed at the tip:
			textCustomMessage("raw-3", "cccc"),
			observationsDroppedEntry("om-drop-tip", { observationTimestamps: ["2026-05-02T10:00:01"], coversUpToId: "raw-3" }),
			textCustomMessage("raw-4", "dddd"),
		];

		const projection = buildCompactionProjection(entries, "raw-2");
		// The drop's coversUpToId (raw-3) sits AFTER the boundary — under the old
		// position-gated rule the tombstone was invisible here and 10:00:01 rendered.
		expect(projection.observations.map((o) => o.timestamp)).toEqual(["2026-05-02T10:00:02"]);
	});
});

describe("visibleProjection", () => {
	it("reads observations back from the latest compaction details when at the tip", () => {
		const entries = [
			compactionEntry("cmp-1", {
				firstKeptEntryId: "raw-2",
				details: memoryDetails({ observations: [observation("2026-05-02T10:00:01")] }),
			}),
			textCustomMessage("raw-2", "bbbb"),
		];
		expect(visibleProjection(entries).observations.map((o) => o.timestamp)).toEqual(["2026-05-02T10:00:01"]);
	});

	it("returns empty when there is no compaction", () => {
		expect(visibleProjection([textCustomMessage("raw-1", "aaaa")]).observations).toEqual([]);
	});
});
