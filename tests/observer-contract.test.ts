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
});
