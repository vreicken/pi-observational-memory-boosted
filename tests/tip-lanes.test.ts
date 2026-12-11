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
import { readWorkerCost } from "../src/spawn/runs.js";
import { dispatchTipDeltaOnAgentEnd, dispatchTipDeltaOnTurnEnd } from "../src/hooks/observer-trigger.js";
import { DEFAULTS, type Config } from "../src/config.js";
import { Runtime } from "../src/runtime.js";
import type { TestEntry } from "./fixtures/session.js";
import { rawMessage, toolResultMessage } from "./fixtures/session.js";

/**
 * The two-moment tip dispatch pins (task 0f61db18 AC 5/AC 6): agent_end's trivial minimum +
 * in-flight skip, and the turn_end lanes' FOUR-QUADRANT grid (gauge × delta):
 *
 *   quadrant 1: gauge below the imminence line ∧ delta below the floor → no dispatch;
 *   quadrant 2: gauge below ∧ delta at/above the floor → dispatch ONLY with the freshness
 *               lane on (off by default — respect the spin);
 *   quadrant 3: gauge at/above the line ∧ delta below the floor → NO dispatch (pressure
 *               overrides the WAIT, never the MINIMUM — owner ruling 2026-12-09);
 *   quadrant 4: gauge at/above ∧ delta at/above → dispatch.
 *
 * Threshold = the eviction-imminence line: gauge ≥ compactLimit − min(scanReserve,
 * imminenceMarginPercent% × window). With nothing blocking the branch, the scanReserve term
 * is substituted by the tail measurement, so on this fixture the line sits at
 * 150k − ~20k = 130k of the 200k window.
 */

/** One unit of ~3k serialized tokens (12000 chars) — above agent_end's 2k trivial minimum. */
function bigUnit(id: string): TestEntry[] {
	return [rawMessage(`u-${id}`, "y".repeat(12_000)), toolResultMessage(`t-${id}`, "out")];
}

const WINDOW = 200_000;

function makeEnv(branch: TestEntry[], overrides: Partial<Config> = {}, gauge?: number | null) {
	const runtime = new Runtime();
	runtime.enabled = true;
	runtime.configLoaded = true;
	runtime.config.passive = false;
	runtime.config = { ...DEFAULTS, ...runtime.config, observeFromTokens: 0, ...overrides } as Config;
	const ctx = {
		hasUI: false,
		sessionManager: { getBranch: () => [...branch], getEntries: () => [] },
		getContextUsage: () => (gauge === undefined ? undefined : { tokens: gauge, contextWindow: WINDOW }),
		model: { provider: "sess", id: "sess-model", contextWindow: WINDOW },
	};
	const pi = { appendEntry: vi.fn(), on: vi.fn() };
	return { runtime, ctx, pi };
}

beforeEach(() => {
	vi.clearAllMocks();
	vi.mocked(readWorkerCost).mockReturnValue(undefined);
});

const spawns = () => vi.mocked(spawnWorker).mock.calls.length;

describe("agent_end — moment 1 (trivial minimum, in-flight skip)", () => {
	it("dispatches the open tip's uncovered delta at/above the trivial minimum", async () => {
		const branch = bigUnit("a");
		const { runtime, ctx, pi } = makeEnv(branch);
		vi.mocked(spawnWorker).mockResolvedValue({ code: 0, signal: null, stderr: "" });
		await dispatchTipDeltaOnAgentEnd(pi as never, runtime, ctx as never);
		await runtime.whenObserversIdle();
		expect(spawns()).toBe(1);
		// The marker claims the delta's interval.
		expect(runtime.inFlightIntervals()).toEqual([]);
	});

	it("skips a NEAR-EMPTY delta (below the trivial minimum) — the residual waits, blocks nothing", async () => {
		const branch = [rawMessage("u-small", "y".repeat(100)), toolResultMessage("t-small", "out")];
		const { runtime, ctx, pi } = makeEnv(branch);
		await dispatchTipDeltaOnAgentEnd(pi as never, runtime, ctx as never);
		await runtime.whenObserversIdle();
		expect(spawns()).toBe(0);
	});

	it("skips while a tip run is in flight — the residual waits for the next boundary", async () => {
		const branch = bigUnit("a");
		const { runtime, ctx, pi } = makeEnv(branch);
		// An in-flight run claims the tip region: agent_end must not double-dispatch it.
		runtime.observersInFlight.set("obs-1", { controller: new AbortController(), intervals: [{ fromId: "u-a", toId: "t-a" }], tier: "primary" });
		await dispatchTipDeltaOnAgentEnd(pi as never, runtime, ctx as never);
		await runtime.whenObserversIdle();
		expect(spawns()).toBe(0);
	});
});

describe("turn_end — the four-quadrant grid (AC 5 quadrant pin)", () => {
	it("Q1: gauge below the line ∧ delta below the floor → no dispatch", async () => {
		const branch = bigUnit("a");
		const { runtime, ctx, pi } = makeEnv(branch, {}, 10_000); // deep below the ~130k line
		await dispatchTipDeltaOnTurnEnd(pi as never, runtime, ctx as never);
		await runtime.whenObserversIdle();
		expect(spawns()).toBe(0);
	});

	it("Q2 (freshness OFF, the default): gauge below the line ∧ delta at/above the floor → no dispatch — respect the spin", async () => {
		const branch = bigUnit("a"); // ~3k serialized, below the 5k floor anyway…
		const bigger = [...bigUnit("a"), ...bigUnit("b")]; // ~6k serialized ≥ the floor
		const { runtime, ctx, pi } = makeEnv(bigger, {}, 10_000);
		await dispatchTipDeltaOnTurnEnd(pi as never, runtime, ctx as never);
		await runtime.whenObserversIdle();
		expect(spawns()).toBe(0);
		void branch;
	});

	it("Q2 (freshness ON): the same shape dispatches at ≥ the floor with no gauge condition", async () => {
		const bigger = [...bigUnit("a"), ...bigUnit("b")]; // ~6k serialized ≥ the 5k floor
		const { runtime, ctx, pi } = makeEnv(bigger, { tipDispatchFreshnessLane: true }, 10_000);
		vi.mocked(spawnWorker).mockResolvedValue({ code: 0, signal: null, stderr: "" });
		await dispatchTipDeltaOnTurnEnd(pi as never, runtime, ctx as never);
		await runtime.whenObserversIdle();
		expect(spawns()).toBe(1);
	});

	it("Q3: gauge at/above the line ∧ delta below the floor → NO dispatch — the minimum is never waived", async () => {
		const branch = [rawMessage("u-small", "y".repeat(4000)), toolResultMessage("t-small", "out")]; // ~1k serialized
		const { runtime, ctx, pi } = makeEnv(branch, {}, 160_000); // deep past the ~130k line
		await dispatchTipDeltaOnTurnEnd(pi as never, runtime, ctx as never);
		await runtime.whenObserversIdle();
		expect(spawns()).toBe(0);
	});

	it("Q4: gauge at/above the line ∧ delta at/above the floor → dispatch", async () => {
		const bigger = [...bigUnit("a"), ...bigUnit("b")]; // ~6k serialized ≥ the floor
		const { runtime, ctx, pi } = makeEnv(bigger, {}, 160_000);
		vi.mocked(spawnWorker).mockResolvedValue({ code: 0, signal: null, stderr: "" });
		await dispatchTipDeltaOnTurnEnd(pi as never, runtime, ctx as never);
		await runtime.whenObserversIdle();
		expect(spawns()).toBe(1);
	});

	it("a null gauge turns the forced lane OFF (never churn-derived, no raw-token fallback — W8)", async () => {
		const bigger = [...bigUnit("a"), ...bigUnit("b")];
		const { runtime, ctx, pi } = makeEnv(bigger, {}, null); // gauge null → lane off
		await dispatchTipDeltaOnTurnEnd(pi as never, runtime, ctx as never);
		await runtime.whenObserversIdle();
		expect(spawns()).toBe(0);
	});
});
