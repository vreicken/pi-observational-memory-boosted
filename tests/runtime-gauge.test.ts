import { describe, expect, it, vi } from "vitest";

import { coveredPrefix, rawTokensAfterIndex, rawTokensSinceObservationCoverage } from "../src/ledger/index.js";
import { Runtime } from "../src/runtime.js";
import {
	observation,
	observationsPendingEntry,
	observationsRecordedEntry,
	rawMessage,
	type TestEntry,
} from "./fixtures/session.js";

// 40 chars ⇒ 10 estimated tokens per source message.
const body = "x".repeat(40);

function enabledRuntime(chunkTokens = 20): Runtime {
	const runtime = new Runtime();
	runtime.enabled = true;
	runtime.configLoaded = true;
	runtime.config.chunkTokens = chunkTokens;
	return runtime;
}

/** The `nextValue` the footer would render for this branch (captured off the gauge setter). */
function gaugeFor(runtime: Runtime, branch: TestEntry[]): number {
	const spy = vi.spyOn(runtime.status, "setGauges");
	runtime.refreshFooterGauges(branch, null);
	const gauges = spy.mock.calls.at(-1)?.[0];
	spy.mockRestore();
	if (!gauges) throw new Error("refreshFooterGauges did not set gauges");
	return gauges.nextValue;
}

/**
 * The "next observer" gauge must be HOLE-HONEST (T3 AC6): it counts raw tokens past the
 * covered-prefix tip, not past the latest committed marker. A chain where chunk 7 committed
 * while chunk 6 never did has committed markers beyond an open hole — the old gauge read the
 * latest marker and reported 0, so the dispatch clock could never reach the chunk budget and
 * the hole would never be re-selected.
 */
describe("refreshFooterGauges — next-observer gauge (T3 AC6)", () => {
	function holeBranch(): TestEntry[] {
		return [
			rawMessage("raw-1", body),
			rawMessage("raw-2", body),
			rawMessage("raw-3", body),
			rawMessage("raw-4", body),
			rawMessage("raw-5", body),
			observationsRecordedEntry("om-5", { observations: [observation("2026-05-02T10:00:01")], coversUpToId: "raw-5" }),
			rawMessage("raw-6", body),
			observationsPendingEntry("pending-6", {
				coversUpToId: "raw-6",
				outcome: "failed",
				primaryAttempts: 1,
				fallbackAttempts: 0,
			}),
			rawMessage("raw-7", body),
			observationsRecordedEntry("om-7", { observations: [observation("2026-05-02T10:00:02")], coversUpToId: "raw-7" }),
		];
	}

	it("counts raw tokens from the covered-prefix tip, not the latest committed marker", () => {
		const branch = holeBranch();
		// The hole is OPEN: om-7 is blocked by pending-6, so the prefix stalls at raw-5.
		expect(coveredPrefix(branch)).toEqual({ tipId: "raw-5", tipIndex: 4 });
		// The old, hole-blind number is 0 (latest marker covers raw-7) — it never fires dispatch.
		expect(rawTokensSinceObservationCoverage(branch)).toBe(0);
		// Hole-honest: raw-6 + raw-7 (20 tok) sit behind the tip and keep counting.
		expect(gaugeFor(enabledRuntime(), branch)).toBe(rawTokensAfterIndex(branch, 4));
		expect(gaugeFor(enabledRuntime(), branch)).toBe(20);
	});

	it("is byte-identical to the latest-marker gauge on a hole-free chain", () => {
		const branch = [
			rawMessage("raw-1", body),
			rawMessage("raw-2", body),
			rawMessage("raw-3", body),
			rawMessage("raw-4", body),
			observationsRecordedEntry("om-4", { observations: [observation("2026-05-02T10:00:01")], coversUpToId: "raw-4" }),
			rawMessage("raw-5", body),
			rawMessage("raw-6", body),
		];
		expect(gaugeFor(enabledRuntime(), branch)).toBe(rawTokensSinceObservationCoverage(branch));
		expect(gaugeFor(enabledRuntime(), branch)).toBe(20); // raw-5 + raw-6
	});

	it("reads the whole raw tail on a fresh frontier (nothing committed yet)", () => {
		const branch = [rawMessage("raw-1", body), rawMessage("raw-2", body)];
		expect(gaugeFor(enabledRuntime(), branch)).toBe(rawTokensAfterIndex(branch, -1));
	});

	it("leaves the footer alone while om is off", () => {
		const runtime = new Runtime();
		const spy = vi.spyOn(runtime.status, "setGauges");
		runtime.refreshFooterGauges(holeBranch(), null);
		expect(spy).not.toHaveBeenCalled();
		spy.mockRestore();
	});
});
