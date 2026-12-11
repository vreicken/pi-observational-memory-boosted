import { describe, expect, it, vi } from "vitest";

import { rawTokensAfterIndex } from "../src/ledger/index.js";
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

function enabledRuntime(chunkTokens = 20, observeFromTokens = 0): Runtime {
	const runtime = new Runtime();
	runtime.enabled = true;
	runtime.configLoaded = true;
	runtime.config.chunkTokens = chunkTokens;
	// Floor off by default: the suites below pin the ungated gauge; the floor has its own describe.
	runtime.config.observeFromTokens = observeFromTokens;
	return runtime;
}

/** The `nextValue` the footer would render for this branch (captured off the gauge setter). */
function gaugeFor(runtime: Runtime, branch: TestEntry[], windowSource?: { model?: { contextWindow?: number } }): number {
	const spy = vi.spyOn(runtime.status, "setGauges");
	runtime.refreshFooterGauges(branch, null, windowSource);
	const gauges = spy.mock.calls.at(-1)?.[0];
	spy.mockRestore();
	if (!gauges) throw new Error("refreshFooterGauges did not set gauges");
	return gauges.nextValue;
}

/**
 * The "next observer" gauge is a display placeholder (positional re-base, task 0f61db18 AC 2):
 * its value counts raw tokens past the COVERAGE WATERMARK — the uncovered material the
 * observer clock still owes observations on — and the max stays `chunkTokens` as a cosmetic
 * constant. Partition and dispatch never read it. An uncovered PREFIX breaks contiguity from
 * the root, so the watermark reads −1 and the whole raw tail counts (honest: all of it is
 * owed).
 */
describe("refreshFooterGauges — next-observer gauge (positional: raw tokens past the watermark)", () => {
	it("counts the raw tail past the watermark, max stays chunkTokens", () => {
		const branch: TestEntry[] = [
			rawMessage("raw-1", body),
			observationsRecordedEntry("om-1", { observations: [observation("2026-05-02T10:00:01")], coversUpToId: "raw-1" }),
				rawMessage("raw-2", body),
			rawMessage("raw-3", body),
			rawMessage("raw-4", body),
			observationsRecordedEntry("om-2", { observations: [observation("2026-05-02T10:00:02")], coversUpToId: "raw-2" }),
			observationsRecordedEntry("om-3", { observations: [observation("2026-05-02T10:00:03")], coversUpToId: "raw-3" }),
			observationsRecordedEntry("om-4", { observations: [observation("2026-05-02T10:00:04")], coversUpToId: "raw-4" }),
			rawMessage("raw-5", body),
			rawMessage("raw-6", body),
		];
		// Coverage runs root..raw-4 (units raw-1..raw-4), so the watermark ends at raw-4 and
		// the gauge counts raw-5 + raw-6 only.
		expect(gaugeFor(enabledRuntime(), branch)).toBe(rawTokensAfterIndex(branch, 7));
		expect(gaugeFor(enabledRuntime(), branch)).toBe(20); // raw-5 + raw-6
	});

	it("a pending (unobserved) unit does not anchor the gauge — only covered material does", () => {
		// A failed attempt marker is not coverage; the gauge counts everything past the
		// watermark, and the pending's interior only counts if coverage is contiguous to it.
		const branch: TestEntry[] = [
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
		];
		// The unobserved prefix (raw-1..raw-4) breaks contiguity → watermark −1 → the whole
		// raw tail counts (all of it is owed).
		expect(gaugeFor(enabledRuntime(), branch)).toBe(rawTokensAfterIndex(branch, -1));
		expect(gaugeFor(enabledRuntime(), branch)).toBe(70); // raw-1..raw-7
	});

	it("reads zero once every unit is observed", () => {
		const branch: TestEntry[] = [
			rawMessage("raw-1", body),
			rawMessage("raw-2", body),
			observationsRecordedEntry("om-1", { observations: [observation("2026-05-02T10:00:01")], coversUpToId: "raw-1" }),
			observationsRecordedEntry("om-2", { observations: [observation("2026-05-02T10:00:02")], coversUpToId: "raw-2" }),
		];
		expect(gaugeFor(enabledRuntime(), branch)).toBe(0);
	});

	it("reads the whole raw tail on a fresh frontier (nothing observed yet)", () => {
		const branch = [rawMessage("raw-1", body), rawMessage("raw-2", body)];
		expect(gaugeFor(enabledRuntime(), branch)).toBe(rawTokensAfterIndex(branch, -1));
	});

	it("leaves the footer alone while om is off", () => {
		const runtime = new Runtime();
		const spy = vi.spyOn(runtime.status, "setGauges");
		runtime.refreshFooterGauges(
			[rawMessage("raw-1", body), rawMessage("raw-2", body)],
			null,
		);
		expect(spy).not.toHaveBeenCalled();
		spy.mockRestore();
	});
});

describe("refreshFooterGauges — engagement floor (observeFromTokens)", () => {
	/** Raw total = 20 tok (two 10-token messages); floor options per test. */
	function smallBranch(): TestEntry[] {
		return [rawMessage("raw-1", body), rawMessage("raw-2", body)];
	}

	it("below the floor the gauge renders the engagement countdown (rawTotal → floor), not the tail countdown", () => {
		const runtime = enabledRuntime(20, 100);
		const spy = vi.spyOn(runtime.status, "setGauges");
		runtime.refreshFooterGauges(smallBranch(), null);
		const gauges = spy.mock.calls.at(-1)?.[0];
		spy.mockRestore();
		// The engagement countdown: value is the whole raw total, max the floor — the existing
		// 8-cell bar renders "34k to go" with zero status-controller changes.
		expect(gauges).toMatchObject({ nextValue: 20, nextMax: 100 });
	});

	it("equality engages: rawTotal == floor renders the normal tail countdown", () => {
		const runtime = enabledRuntime(20, 20);
		const spy = vi.spyOn(runtime.status, "setGauges");
		runtime.refreshFooterGauges(smallBranch(), null);
		const gauges = spy.mock.calls.at(-1)?.[0];
		spy.mockRestore();
		// Gate is `<` (rawTotal < floor), so the boundary token itself is engaged territory.
		expect(gauges).toMatchObject({ nextValue: 20, nextMax: 20 });
	});

	it("above the floor the gauge is unchanged (tail countdown from the last observed unit end)", () => {
		const runtime = enabledRuntime(20, 10);
		const branch = [
			rawMessage("raw-1", body),
			observationsRecordedEntry("om-1", { observations: [observation("2026-05-02T10:00:01")], coversUpToId: "raw-1" }),
			rawMessage("raw-2", body),
		];
		const spy = vi.spyOn(runtime.status, "setGauges");
		runtime.refreshFooterGauges(branch, null);
		const gauges = spy.mock.calls.at(-1)?.[0];
		spy.mockRestore();
		// raw-2 (10 tok) sits past the last observed unit end — the engaged countdown is the
		// unobserved-tail number, not the raw total.
		expect(gauges).toMatchObject({ nextValue: 10, nextMax: 20 });
	});
});

describe("refreshFooterGauges — window-aware limits (percent dials)", () => {
	function fullGauges(
		runtime: Runtime,
		branch: TestEntry[],
		windowSource?: { model?: { contextWindow?: number } },
	): { nextValue: number; nextMax: number; ctxMax: number } {
		const spy = vi.spyOn(runtime.status, "setGauges");
		runtime.refreshFooterGauges(branch, null, windowSource);
		const gauges = spy.mock.calls.at(-1)?.[0];
		spy.mockRestore();
		if (!gauges) throw new Error("refreshFooterGauges did not set gauges");
		return { nextValue: gauges.nextValue, nextMax: gauges.nextMax, ctxMax: gauges.ctxMax };
	}

	const rawBranch = (): TestEntry[] => [rawMessage("raw-1", body), rawMessage("raw-2", body)]; // 20 tok

	it("on a 128k model the percent floor (38.4k) wins over the 68k absolute — 40k raw is ENGAGED", () => {
		const runtime = enabledRuntime(20, 68_000); // absolute floor 68k (DEFAULTS), chunk 20
		expect(fullGauges(runtime, rawBranch(), { model: { contextWindow: 128_000 } })).toMatchObject({
			nextValue: 20,
			nextMax: 38_400,
		});
		// Unknown window → the configured absolute, byte-identical to the pre-percent behavior.
		expect(fullGauges(runtime, rawBranch())).toMatchObject({ nextValue: 20, nextMax: 68_000 });
	});

	it("the context gauge max is the RESOLVED compact limit, not the raw absolute", () => {
		const runtime = enabledRuntime();
		runtime.config.compactAtContextTokens = 150_000; // absolute (DEFAULTS)
		// 128k window → compactLimit = min(150k, 75% × 128k = 96k) = 96k.
		expect(fullGauges(runtime, rawBranch(), { model: { contextWindow: 128_000 } }).ctxMax).toBe(96_000);
		// Unknown window → the absolute.
		expect(fullGauges(runtime, rawBranch()).ctxMax).toBe(150_000);
	});

	it("the engaged gauge (above the floor) is unchanged in shape — tail countdown, legacy chunkTokens max", () => {
		const runtime = enabledRuntime(20); // chunkTokens 20 — legacy cosmetic max (AC 5)
		const branch = [
			rawMessage("raw-1", body),
			observationsRecordedEntry("om-1", { observations: [observation("2026-05-02T10:00:01")], coversUpToId: "raw-1" }),
			rawMessage("raw-2", body),
		];
		// 10 tok of unobserved tail, floor 0 (disabled) — resolved floor stays 0 with a window.
		expect(gaugeFor(runtime, branch, { model: { contextWindow: 128_000 } })).toBe(10);
	});
})
