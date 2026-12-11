import { describe, expect, it, vi, beforeEach } from "vitest";

// The observer trigger spawns subprocesses; stubbed like the dispatch suite — no real runs.
vi.mock("../src/spawn/launch.js", () => ({
	spawnWorker: vi.fn(),
	buildWorkerArgv: vi.fn((opts: { model: { provider: string; id: string }; kickoffPrompt: string }) => [
		"--model",
		`${opts.model.provider}/${opts.model.id}`,
		"-p",
		opts.kickoffPrompt,
	]),
	buildWorkerEnv: vi.fn((role: string, opts: { tier?: string }) => ({ OM_WORKER: role, OM_TIER: opts.tier })),
}));
vi.mock("../src/spawn/runs.js", () => ({
	readObserverResult: vi.fn(),
	readWorkerCost: vi.fn(),
	runCostPath: vi.fn(() => "cost"),
	runResultPath: vi.fn(() => "result"),
}));

import { spawnWorker } from "../src/spawn/launch.js";
import { readObserverResult, readWorkerCost } from "../src/spawn/runs.js";
import {
	dispatchTipDeltaOnTurnEnd,
	evaluateObserverTriggers,
	tipDeltaRegion,
} from "../src/hooks/observer-trigger.js";
import { buildCompactionProjection } from "../src/ledger/index.js";
import { snapCutoff } from "../src/hooks/compaction-hook.js";
import { renderSummary } from "../src/ledger/render.js";
import { Runtime } from "../src/runtime.js";
import type { TestEntry } from "./fixtures/session.js";
import {
	observation,
	observationsDroppedEntry,
	observationsRecordedEntry,
	rawMessage,
	toolResultMessage,
} from "./fixtures/session.js";

/**
 * SYNTHETIC incident-replay fixture (task 0f61db18 AC 12 — owner ruling 2026-12-11 c): the
 * incident geometry of session 01a257d1 at ~1/100 scale, mechanics identical, numbers
 * recalibrated. The real session was a 200k window with tokensBefore rising 150,067 →
 * 185,872, ~2,000 active observations and NINETY-EIGHT observer runs in 17 minutes — one per
 * boundary event, each serializing the ENTIRE open span (262 entries), while a consolidator
 * stayed arithmetically silent and the compaction render ignored tip-keyed drops (553,618-char
 * blocks). The fixture rebuilds that loop's anatomy small: a growing open span, deep cutoffs,
 * a tip-keyed drop after a deep boundary, and a sub-floor residual — and pins the four
 * behaviors that kill the loop:
 *
 *   1. the storm is dead: one run per ≥budget delta (O(delta/floor) over the storm window),
 *      not one per boundary event — the in-flight overlay claims the span while it works;
 *   2. no sub-floor dispatches in the pressured turn_end tail (pressure overrides the WAIT,
 *      never the MINIMUM — AC 5 quadrant 3);
 *   3. the closed span's residual waits and blocks NO cut (AC 7 — the legal region reaches
 *      the coverage watermark);
 *   4. the deep-cutoff render is drop-aware (AC 1 — tip-keyed drops subtract at every
 *      boundary, so the loop's fuel is gone).
 */

/** ~350 serialized tokens per unit: 1300 chars of payload + the tool-result label. */
function stormUnit(n: number): TestEntry[] {
	return [rawMessage(`u${n}`, `turn ${n}: ${"y".repeat(1300)}`), toolResultMessage(`t${n}`, `result ${n}`)];
}

const STORM_WINDOW = 200_000; // the incident's window class

function makeEnv(branch: TestEntry[], opts: { gauge?: number | null } = {}) {
	const notifications: Array<{ message: string; level?: string }> = [];
	const runtime = new Runtime();
	runtime.enabled = true;
	runtime.configLoaded = true;
	runtime.config.passive = false;
	runtime.config.observeFromTokens = 0;
	const appended: Array<{ customType: string; data: unknown }> = [];
	const pi = {
		on: () => {},
		appendEntry: (customType: string, data?: unknown) => {
			appended.push({ customType, data });
			branch.push({ type: "custom", id: `appended-${branch.length}`, parentId: null, timestamp: "x", customType, data } as unknown as TestEntry);
		},
	};
	const ctx = {
		hasUI: false,
		sessionManager: { getBranch: () => [...branch], getEntries: () => [] },
		getContextUsage: () => (opts.gauge !== undefined ? { tokens: opts.gauge, contextWindow: STORM_WINDOW } : undefined),
		model: { provider: "sess", id: "sess-model", contextWindow: STORM_WINDOW },
	};
	const event = () => evaluateObserverTriggers(pi as never, runtime, ctx as never);
	const settle = async () => {
		await runtime.whenObserversIdle();
	};
	return { runtime, ctx, pi, appended, notifications, event, settle };
}

beforeEach(() => {
	vi.clearAllMocks();
	vi.mocked(readWorkerCost).mockReturnValue(undefined);
});

describe("the storm window — O(delta/floor) runs, not one per boundary event (AC 5/AC 12)", () => {
	it("an open span crossing the budget dispatches ONCE; boundary events while in flight spawn nothing", async () => {
		// ~30 units ≈ 10k serialized tokens — the first delta crosses the 5k budget → ONE run.
		const branch: TestEntry[] = [];
		for (let n = 1; n <= 30; n++) branch.push(...stormUnit(n));
		const env = makeEnv(branch);

		env.event();
		expect(spawnWorker).toHaveBeenCalledTimes(1);
		// The run claims the WHOLE span by its stable interval — not the moving end id.
		expect(env.runtime.inFlightIntervals()).toEqual([{ fromId: "u1", toId: "t30" }]);

		// The incident's storm: the same span re-selected at EVERY boundary event. Here the
		// overlay has removed the claimed region from dispatchable — five more events, still
		// in flight, spawn NOTHING.
		for (let i = 0; i < 5; i++) env.event();
		expect(spawnWorker).toHaveBeenCalledTimes(1);
	});

	it("after the run commits, each subsequent ≥floor delta costs exactly one run — 2 runs over a 2-delta storm", async () => {
		// The run must OBSERVE for the marker to cover the span, so both stubs resolve cleanly
		// before the first event.
		vi.mocked(spawnWorker).mockResolvedValue({ code: 0, signal: null, stderr: "" });
		vi.mocked(readObserverResult).mockReturnValue({
			observations: [{ timestamp: "2026-05-02T10:00:01", content: "span covered" }],
		});
		const branch: TestEntry[] = [];
		for (let n = 1; n <= 30; n++) branch.push(...stormUnit(n));
		const env = makeEnv(branch);

		env.event();
		expect(spawnWorker).toHaveBeenCalledTimes(1);
		// The run observes: its marker covers [u1..t30]; the span is covered to its tip.
		await env.settle();
		expect(env.appended.filter((a) => a.customType === "om.observations.recorded")).toHaveLength(1);

		// The storm continues: 30 more units (~10k) arrive; ONE run for the new delta.
		for (let n = 31; n <= 60; n++) branch.push(...stormUnit(n));
		env.event();
		expect(spawnWorker).toHaveBeenCalledTimes(2);
		await env.settle();

		// Another 5 quiet boundary events over covered material: nothing re-dispatches.
		for (let i = 0; i < 5; i++) env.event();
		expect(spawnWorker).toHaveBeenCalledTimes(2);
	});
});

describe("the pressured tail — no sub-floor dispatches, the residual blocks no cut (AC 5 q3 / AC 7 / AC 12)", () => {
	/**
	 * The incident's freeze shape, small: a mid-run marker covers the span to t20; the
	 * run's final appends (1 more unit, ~360 raw tok) ride past the watermark as a residual
	 * far below the tipDispatchFloor (5k default).
	 */
	function residualBranch(): TestEntry[] {
		const branch: TestEntry[] = [];
		for (let n = 1; n <= 20; n++) branch.push(...stormUnit(n));
		branch.push(
			observationsRecordedEntry("om-run", {
				observations: [observation("2026-05-02T10:00:01")],
				coversUpToId: "t20",
				coversFromId: "u1",
			}),
			...stormUnit(21),
		);
		return branch;
	}

	it("turn_end under context pressure does NOT dispatch a sub-floor residual (minimum never waived)", async () => {
		const branch = residualBranch();
		// Gauge deep past the imminence line (75% − 10% = 65% of 200k = 130k).
		const env = makeEnv(branch, { gauge: 160_000 });
		const before = vi.mocked(spawnWorker).mock.calls.length;

		dispatchTipDeltaOnTurnEnd(env.pi as never, env.runtime, env.ctx as never);
		await env.settle();

		expect(vi.mocked(spawnWorker).mock.calls.length).toBe(before);
		// The residual IS there — it is simply below the floor and waits, losslessly.
		expect(tipDeltaRegion(branch)?.serializedTokens).toBeGreaterThan(0);
		expect(tipDeltaRegion(branch)!.serializedTokens).toBeLessThan(5_000);
	});

	it("the residual waits and blocks NO cut — the legal region reaches the watermark (AC 7)", () => {
		const branch = residualBranch();
		// The snap's legal candidates are the unit ends that are coverage-atom ends ≤ the
		// watermark: t20 is the last one. The residual (unit 21) rides verbatim past it.
		// A tail target that makes the watermark boundary the closest candidate (≈360 raw tok
		// behind t20 vs ≈690 behind t19): the snap cuts AT the watermark and keeps the
		// residual verbatim — the residual blocked nothing.
		const snap = snapCutoff(branch, "u21", 400);
		expect(snap.firstKeptId).toBe("u21");
		// And the whole residual rides inside the kept tail: nothing was dropped unobserved.
		const deep = snapCutoff(branch, "u21", 400);
		expect(deep.firstKeptId).toBe("u21");
		expect(deep.tail).toBeLessThan(5_000); // the residual is small — waiting is lossless
	});
});

describe("the deep cutoff render — drop-aware at every boundary (AC 1 / AC 12)", () => {
	it("a tip-keyed drop after a deep boundary shrinks the render to the drop-aware count", () => {
		// The loop's fuel, 1/100 scale: 100 observations committed by a marker whose coverage
		// ends well rootward of the TIP, where the consolidator keys its drop; the compaction
		// cutoff sits between them. The position-gated fold rendered all 100 back; the
		// drop-aware fold renders only the survivors.
		const branch: TestEntry[] = [];
		for (let n = 1; n <= 3; n++) branch.push(...stormUnit(n));
		// The marker covers [u1..t3] (deep — three units rootward of the tip).
		branch.push(
			observationsRecordedEntry("om-run", {
				observations: Array.from({ length: 100 }, (_v, i) => observation(`2026-05-02T10:0${String(i).padStart(2, "0")}:00`)),
				coversUpToId: "t3",
				coversFromId: "u1",
			}),
			...stormUnit(4),
			...stormUnit(5),
			// The consolidator's drop lands at the TIP (lastSourceEntryId), AFTER the deep
			// boundary, removing 95 of the 100 observations.
			observationsDroppedEntry("drop-tip", {
				observationTimestamps: Array.from({ length: 95 }, (_v, i) => `2026-05-02T10:0${String(i).padStart(2, "0")}:00`),
				coversUpToId: "t5",
			}),
		);

		// Deep cutoff: keep unit 4 verbatim — everything rootward of u4 folds.
		const projection = buildCompactionProjection(branch, "u4");
		expect(projection.observations).toHaveLength(5); // the drop-aware count, not 100
		const summary = renderSummary(undefined, undefined, projection.observations);
		expect(summary).toContain("## Observations");
		// 10 = 5 surviving ids + their fixture-content echoes ("Observation <id>").
		expect(summary.match(/2026-05-02T10:/g)).toHaveLength(10);
	});
});
