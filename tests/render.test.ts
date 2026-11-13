import { describe, expect, it } from "vitest";

import { observationToLine, renderSummary, sortObservations } from "../src/ledger/index.js";
import { observation } from "./fixtures/session.js";

describe("renderSummary (Phase A — observations only)", () => {
	it("renders a chronological observations section", () => {
		const observations = [
			observation("2026-05-02T10:05:00", { content: "second event" }),
			observation("2026-05-02T10:00:01", { content: "first event" }),
		];

		const block = renderSummary(undefined, undefined, observations);
		expect(block).toContain("## Observations");
		const obsSection = block.split("## Observations\n")[1];
		expect(obsSection).toBe("2026-05-02T10:00:01  first event\n2026-05-02T10:05:00  second event");
	});

	it("returns an empty string when there is nothing to render", () => {
		expect(renderSummary(undefined, undefined, [])).toBe("");
	});

	it("includes the map section when provided", () => {
		const block = renderSummary(undefined, "## Memory map\nauth.md · auth stuff", [observation("2026-05-02T10:00:01")]);
		expect(block).toContain("## Memory map");
		expect(block.indexOf("## Memory map")).toBeLessThan(block.indexOf("## Observations"));
	});

	it("renders the journey first, before map and observations", () => {
		const block = renderSummary("## 2026-05-01\nStarted the project.", "## Memory map\nauth.md · auth", [
			observation("2026-05-02T10:00:01"),
		]);
		expect(block).toContain("## Journey");
		expect(block.indexOf("## Journey")).toBeLessThan(block.indexOf("## Memory map"));
		expect(block.indexOf("## Memory map")).toBeLessThan(block.indexOf("## Observations"));
	});

	it("renders a journey-only block when there are no observations or map", () => {
		const block = renderSummary("## 2026-05-01\nStarted the project.", undefined, []);
		expect(block).toContain("## Journey");
		expect(block).toContain("Started the project.");
	});

	it("formats a single observation line as 'timestamp  content'", () => {
		expect(observationToLine(observation("2026-05-02T10:00:01", { content: "hi" }))).toBe("2026-05-02T10:00:01  hi");
	});

	it("sorts UTC ids chronologically across seconds, with the accepted within-second inversion", () => {
		const sorted = sortObservations([
			observation("2026-05-02T10:00:01.01Z"),
			observation("2026-05-02T10:00:00Z"),
			observation("2026-05-02T10:00:00.02Z"),
			observation("2026-05-02T10:00:01Z"),
		]);
		// Across seconds the string order is chronological. WITHIN one second it inverts: a
		// disambiguated id ("…:00.02Z") sorts before its plain base ("…:00Z") because '.' < 'Z'.
		// Accepted misorder (task 0fcf0468, VR decision 2026-11-13 option b) — pinned so the
		// documented trade-off cannot drift silently in either direction.
		expect(sorted.map((o) => o.timestamp)).toEqual([
			"2026-05-02T10:00:00.02Z",
			"2026-05-02T10:00:00Z",
			"2026-05-02T10:00:01.01Z",
			"2026-05-02T10:00:01Z",
		]);
	});
});
