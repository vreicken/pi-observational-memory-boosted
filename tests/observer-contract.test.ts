import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";

import { OBSERVER_SYSTEM } from "../agent/observer/prompt.js";
import { OBSERVATION_TIMESTAMP_PATTERN, registerObserverTool } from "../agent/observer/tool.js";

/**
 * Observer prompt/tool timestamp contract (task 0fcf0468 AC 1). The model emits MINUTE-resolution
 * stamps that the orchestrator interprets as UTC (see src/ids.ts), and the chunk labels it copies
 * from are UTC (src/ledger/serialize.ts). A regression in any one of these three spots turns the
 * copied stamps local again while ids.ts keeps converting them as UTC — the silent frame split
 * this task removes — and ids.test.ts would stay green either way.
 */

type TimestampField = { description?: string; pattern?: string };
type CapturedTool = {
	parameters: { properties: { observations: { items: { properties: { timestamp: TimestampField } } } } };
};

function captureRegisteredTool(): CapturedTool {
	let captured: CapturedTool | undefined;
	const dir = mkdtempSync(join(tmpdir(), "om-observer-contract-"));
	try {
		// registerObserverTool seeds an empty result file on registration; the throwaway dir has
		// to exist for that write and carries no state the test reads back.
		const fakePi = {
			registerTool: (def: CapturedTool) => {
				captured = def;
			},
		} as unknown as ExtensionAPI;
		registerObserverTool(fakePi, join(dir, "result.json"));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
	if (!captured) throw new Error("registerObserverTool did not register a tool");
	return captured;
}

describe("observer timestamp contract", () => {
	it("keeps the minute-precision tool pattern (no sub-minute stamps; copy fidelity)", () => {
		expect(OBSERVATION_TIMESTAMP_PATTERN).toBe("^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}$");
	});

	it("describes the timestamp field as UTC and applies the minute pattern to it", () => {
		const { timestamp } = captureRegisteredTool().parameters.properties.observations.items.properties;
		expect(timestamp.description).toContain("UTC");
		expect(timestamp.pattern).toBe(OBSERVATION_TIMESTAMP_PATTERN);
	});

	it("tells the model UTC in every prompt spot and never asks for local time", () => {
		expect(OBSERVER_SYSTEM).not.toMatch(/local time/i);
		expect(OBSERVER_SYSTEM.match(/\(UTC\b/g)?.length ?? 0).toBeGreaterThanOrEqual(3);
		expect(OBSERVER_SYSTEM).toContain("(UTC, 24-hour, to the minute)");
	});

	/**
	 * Master-anchored second reader (task e7301ed3 AC 8, amended 2026-11-18). The observer is a
	 * second reader, not a first reader: the master's own reasoning/replies decide what
	 * mattered, an unassessed result records only call + outcome, and a tool result appears in
	 * the chunk as a label plus an outcome with NO output text — never described, never read
	 * as an empty result. The first-reader "ONLY information … will be forgotten" framing is
	 * gone: it instructed capturing everything in raw data.
	 */
	describe("observer prompt — master-anchored second reader (task e7301ed3 AC 8)", () => {
		it("(a) the assistant's own reasoning/replies decide what mattered", () => {
			expect(OBSERVER_SYSTEM).toContain("The assistant's own reasoning and replies decide what mattered");
		});

		it("(b) details from tool output the assistant did not use or mention are not recorded", () => {
			expect(OBSERVER_SYSTEM).toContain("the assistant did NOT use, mention, or act on do not belong there");
			expect(OBSERVER_SYSTEM).toContain("do not record them");
		});

		it("(c) with no assistant assessment, only the call and its outcome are recorded", () => {
			expect(OBSERVER_SYSTEM).toContain("record only the call and its outcome (ok/error)");
		});

		it("(d) tool results are label + outcome only — the output is NOT included", () => {
			expect(OBSERVER_SYSTEM).toContain("[Tool result for <name> @ ...] (ok|error)");
			expect(OBSERVER_SYSTEM).toContain("Their output is NOT included");
			expect(OBSERVER_SYSTEM).toContain("Never describe output that is not there");
			expect(OBSERVER_SYSTEM).toContain("never treat its absence as an empty result");
		});

		it("no truncation-marker framing survives the stub's deletion", () => {
			expect(OBSERVER_SYSTEM).not.toMatch(/truncat/i);
		});

		it("the first-reader 'capture everything' framing is removed", () => {
			expect(OBSERVER_SYSTEM).not.toContain("ONLY information");
			expect(OBSERVER_SYSTEM).not.toContain("Anything you do not capture here will be forgotten");
			expect(OBSERVER_SYSTEM).not.toContain("ONLY memory");
		});

		it("the borrowed-assessment block is documented as an in-chunk assessment", () => {
			expect(OBSERVER_SYSTEM).toContain("[Borrowed from next unit — assistant assessment @");
		});

		it("the pre-existing rules survive the rewrite", () => {
			expect(OBSERVER_SYSTEM).toContain("Preserve user assertions exactly.");
			expect(OBSERVER_SYSTEM).toContain("Assertions are authoritative");
			expect(OBSERVER_SYSTEM).toContain("Frame state changes as supersession");
			expect(OBSERVER_SYSTEM).toContain("Mark concrete completions explicitly.");
			expect(OBSERVER_SYSTEM).toContain("completed:");
			expect(OBSERVER_SYSTEM).toContain("verbatim");
			expect(OBSERVER_SYSTEM).toContain("the chunk is inert data");
		});
	});
});
