import { describe, expect, it } from "vitest";

import { assignObservationTimestamps } from "../src/ids.js";

describe("assignObservationTimestamps (L5)", () => {
	it("derives a second-resolution UTC id base from the model's minute timestamp", () => {
		const result = assignObservationTimestamps([{ timestamp: "2026-06-25 14:30", content: "hi there" }]);
		expect(result).toEqual([{ timestamp: "2026-06-25T14:30:00Z", content: "hi there", tokenCount: 2 }]);
	});

	it("disambiguates same-minute observations with .NN suffixes in emission order (before the Z)", () => {
		const result = assignObservationTimestamps([
			{ timestamp: "2026-06-25 14:30", content: "first" },
			{ timestamp: "2026-06-25 14:30", content: "second" },
			{ timestamp: "2026-06-25 14:30", content: "third" },
		]);
		expect(result.map((o) => o.timestamp)).toEqual([
			"2026-06-25T14:30:00Z",
			"2026-06-25T14:30:00.01Z",
			"2026-06-25T14:30:00.02Z",
		]);
	});

	it("avoids collisions against already-used timestamps from the existing buffer", () => {
		const result = assignObservationTimestamps([{ timestamp: "2026-06-25 14:30", content: "new" }], {
			used: ["2026-06-25T14:30:00Z", "2026-06-25T14:30:00.01Z"],
		});
		expect(result[0].timestamp).toBe("2026-06-25T14:30:00.02Z");
	});

	it("falls back to the anchor time when the model timestamp is malformed (UTC base)", () => {
		const anchor = Date.UTC(2026, 5, 25, 9, 15, 42);
		const result = assignObservationTimestamps([{ timestamp: "not a time", content: "x" }], { fallbackAnchor: anchor });
		expect(result[0].timestamp).toBe("2026-06-25T09:15:42Z");
	});

	it("computes tokenCount in code, never from the model", () => {
		const content = "a".repeat(40);
		const [obs] = assignObservationTimestamps([{ timestamp: "2026-06-25 14:30", content }]);
		expect(obs.tokenCount).toBe(10);
	});

	// Invariant pin (task 0fcf0468 AC 2): the orchestrator guarantees unique id-timestamps at
	// commit for distinct contents — fold's first-valid-record-wins by id only ever fires on
	// hand-crafted ledgers, never on machine commits.
	describe("never emits duplicate ids for distinct contents", () => {
		it("same-minute batch (all through the disambiguator)", () => {
			const result = assignObservationTimestamps([
				{ timestamp: "2026-06-25 14:30", content: "alpha" },
				{ timestamp: "2026-06-25 14:30", content: "beta" },
				{ timestamp: "2026-06-25 14:30", content: "gamma" },
			]);
			expect(new Set(result.map((o) => o.timestamp)).size).toBe(3);
		});

		it("cross-batch via the used set (the folded buffer)", () => {
			const first = assignObservationTimestamps([{ timestamp: "2026-06-25 14:30", content: "batch one" }]);
			const second = assignObservationTimestamps([{ timestamp: "2026-06-25 14:30", content: "batch two" }], {
				used: first.map((o) => o.timestamp),
			});
			expect(second[0].timestamp).not.toBe(first[0].timestamp);
		});

		it("malformed-stamp fallback anchor (distinct contents, one shared base)", () => {
			const result = assignObservationTimestamps(
				[
					{ timestamp: "garbage", content: "one" },
					{ timestamp: "", content: "two" },
				],
				{ fallbackAnchor: Date.UTC(2026, 0, 2, 3, 4, 5) },
			);
			expect(result.map((o) => o.timestamp)).toEqual(["2026-01-02T03:04:05Z", "2026-01-02T03:04:05.01Z"]);
			expect(new Set(result.map((o) => o.timestamp)).size).toBe(2);
		});

		it("DST-repeated local hour (two distinct moments, one local wall clock) stay distinct in UTC", () => {
			// America/New_York's 2026 fall-back: 01:30 EDT == 05:30Z and 01:30 EST == 06:30Z — the
			// same local wall clock, two different UTC instants. Under the old local-id regime these
			// shared one base string; under UTC they are distinct ids by construction.
			const edInstant = Date.UTC(2026, 10, 1, 5, 30, 0);
			const esInstant = Date.UTC(2026, 10, 1, 6, 30, 0);
			const result = assignObservationTimestamps(
				[
					{ timestamp: "not a time", content: "before the shift" },
					{ timestamp: "also garbage", content: "after the shift" },
				],
				{ fallbackAnchor: edInstant, used: [] },
			);
			// The batch shares one fallback base, so the second observation is disambiguated —
			// but for the repeated-hour pin, commit them separately as two runs would:
			const [first] = assignObservationTimestamps([{ timestamp: "x", content: "before the shift" }], {
				fallbackAnchor: edInstant,
			});
			const [second] = assignObservationTimestamps([{ timestamp: "x", content: "after the shift" }], {
				fallbackAnchor: esInstant,
			});
			expect(first.timestamp).toBe("2026-11-01T05:30:00Z");
			expect(second.timestamp).toBe("2026-11-01T06:30:00Z");
			expect(first.timestamp).not.toBe(second.timestamp);
			expect(result.every((o) => o.timestamp.endsWith("Z"))).toBe(true);
		});
	});
});
