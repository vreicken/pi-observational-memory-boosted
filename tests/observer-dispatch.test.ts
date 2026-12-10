import { describe, expect, it, vi, beforeEach } from "vitest";
import { resolve } from "node:path";

// The observer trigger spawns subprocesses; everything here pins the HUNTER loop's selection,
// tiering, bookkeeping and payload assembly, so the spawn and IPC modules are stubbed — no
// real worker runs.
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

import { spawnWorker, buildWorkerArgv } from "../src/spawn/launch.js";
import { readObserverResult, readWorkerCost } from "../src/spawn/runs.js";
import { dispatchObserver, evaluateObserverTriggers } from "../src/hooks/observer-trigger.js";
import { Runtime } from "../src/runtime.js";
import type { TestEntry } from "./fixtures/session.js";
import {
	observation,
	observationsPendingEntry,
	observationsRecordedEntry,
	rawMessage,
	toolResultMessage,
} from "./fixtures/session.js";

/**
 * Hunter-loop regression tests (task 6090069b, AC 9 a/b/c/e + tiering/floor/concurrency).
 * Branch shape: one rawMessage user entry OPENS each canonical unit (the close+open kind).
 *
 * Dispatch is TRIGGER-AT-BUDGET (owner ruling 2026-12-08): a contiguous tier-run fires when
 * its accumulated serialized mass reaches the budget, closing at the crossing unit; below
 * it nothing spawns. Fixture units serialize to ~234 tok each (~263 with an assistant
 * assessment, 33 for a tiny unit), so the tests pass explicit budgets: 1 fires every unit
 * alone (per-unit semantics), 300 forms pairs, 800 forms four-unit batches. The default
 * budget is never relied on — under trigger semantics it means "wait".
 */

/** A unit opener: one user message with `chars` chars of payload (~chars/4 tokens). */
function opener(id: string, chars = 800): TestEntry {
	return rawMessage(id, `turn ${id} says: ${"y".repeat(chars)}`);
}

/** One canonical unit: opener user message + tool result glued to it (end id = the result's id). */
function unitEntries(n: number): TestEntry[] {
	return [opener(`u${n}`), toolResultMessage(`t${n}`, `result ${n}`)];
}

/** A branch of `count` canonical units (settled — each holds a toolResult), with markers seeded per unit. */
function unitBranch(
	count: number,
	opts: {
		observed?: number[];
		pendings?: Record<number, { outcome: "failed" | "empty"; primaryAttempts: number; fallbackAttempts: number }>;
	} = {},
): TestEntry[] {
	const branch: TestEntry[] = [];
	for (let n = 1; n <= count; n++) {
		branch.push(...unitEntries(n));
		if (opts.observed?.includes(n)) {
			branch.push(
				observationsRecordedEntry(`om-${n}`, {
					observations: [observation(`2026-05-02T10:00:${String(n).padStart(2, "0")}`)],
					coversUpToId: `t${n}`,
				}),
			);
		}
		const pending = opts.pendings?.[n];
		if (pending) {
			branch.push(observationsPendingEntry(`pending-${n}`, { coversUpToId: `t${n}`, ...pending }));
		}
	}
	return branch;
}

type SpawnResult = { code: number; signal: null; stderr: string };
type ResultSpec = { observations: Array<{ timestamp: string; content: string }> };

type Env = {
	runtime: Runtime;
	ctx: Parameters<typeof evaluateObserverTriggers>[2];
	appended: Array<{ customType: string; data: unknown }>;
	branch: TestEntry[];
	spawnQueue: Array<(v: SpawnResult) => void>;
	resultQueue: ResultSpec[];
	/** Fire one boundary event (the env's constructor fired the first). */
	event: () => void;
	/** Resolve every queued spawn with the queued results and settle all observer tasks. */
	settle: () => Promise<void>;
};

function makeEnv(opts: {
	branch: TestEntry[];
	model?: { provider: string; id: string; contextWindow?: number };
	thinkingLevel?: string;
	observeFromTokens?: number;
	observerConcurrency?: number;
	dispatchBatchTokens?: number;
	workerExtensions?: string[];
	masterCwd?: string;
	fireInitialEvent?: boolean;
}): Env {
	const runtime = new Runtime();
	runtime.enabled = true;
	runtime.configLoaded = true;
	runtime.config.passive = false;
	runtime.config.observeFromTokens = opts.observeFromTokens ?? 0;
	runtime.config.observerConcurrency = opts.observerConcurrency ?? 4;
	// Budget 1 by default: every fixture unit (~234 tok serialized) crosses immediately, so
	// each dispatches as its own run — the per-unit semantics the bulk of these tests pin.
	// Tests that pin batch composition pass an explicit budget (see the file header).
	runtime.config.dispatchBatchTokens = opts.dispatchBatchTokens ?? 1;
	if (opts.workerExtensions) runtime.config.workerExtensions = opts.workerExtensions;
	runtime.masterCwd = opts.masterCwd ?? "";

	const branch = opts.branch;
	const appended: Array<{ customType: string; data: unknown }> = [];
	const pi = {
		on: () => {},
		appendEntry: (customType: string, data?: unknown) => {
			appended.push({ customType, data });
			branch.push({
				type: "custom",
				id: `appended-${branch.length}`,
				parentId: null,
				timestamp: "2026-05-02T10:00:00.000Z",
				customType,
				data,
			} as unknown as TestEntry);
		},
	};

	const env: Env = {
		runtime,
		ctx: undefined as never,
		appended,
		branch,
		spawnQueue: [],
		resultQueue: [],
		event: () => {},
		settle: () => Promise.resolve(),
	};

	const ctx = {
		hasUI: true,
		ui: { notify: () => {} },
		// getBranch() must hand back a FRESH array, as the real SessionManager does: it walks
		// the entry tree and builds a new path array per call, and appendEntry() only links a
		// new entry as the leaf. Aliasing this array to the harness's mutable `branch` would
		// make entries appended DURING an event visible to a scan that had already captured
		// its snapshot, which production never does — the two-pass hunter defect these tests
		// once caught (the tier is gone; the double stays production-faithful).
		sessionManager: { getBranch: () => [...branch], getEntries: () => [] },
		getContextUsage: () => undefined,
		model: opts.model,
		thinkingLevel: opts.thinkingLevel,
	};
	env.ctx = ctx as never;

	vi.mocked(spawnWorker).mockImplementation(
		() => new Promise<SpawnResult>((res) => env.spawnQueue.push(res)),
	);
	vi.mocked(readObserverResult).mockImplementation(() => env.resultQueue.shift() ?? { observations: [] });

	env.event = () => evaluateObserverTriggers(pi as never, runtime, env.ctx);
	env.settle = async () => {
		const queued = [...env.spawnQueue];
		env.spawnQueue.length = 0;
		for (const res of queued) res({ code: 0, signal: null, stderr: "" });
		await runtime.whenObserversIdle();
	};

	if (opts.fireInitialEvent !== false) env.event();
	return env;
}

beforeEach(() => {
	vi.clearAllMocks();
	vi.mocked(readWorkerCost).mockReturnValue(undefined);
});

/** The raw piped stdin payload of one spawn (fence labels included). */
function stdinOf(call: number): string {
	return String((vi.mocked(spawnWorker).mock.calls[call][0] as { stdin: string }).stdin);
}

/** The fenced chunk text inside a spawn's piped stdin payload (the FIRST fence). */
function chunkTextOf(call: number): string {
	return batchChunkTextsOf(call)[0];
}

/** Every per-unit fenced chunk inside a spawn's piped stdin payload, in payload order — a
 * single-unit run yields one, a dispatch batch yields one per contained unit. */
function batchChunkTextsOf(call: number): string[] {
	const stdin = String((vi.mocked(spawnWorker).mock.calls[call][0] as { stdin: string }).stdin);
	const matches = [
		...stdin.matchAll(/===== BEGIN CONVERSATION CHUNK[^\n]*\n([\s\S]*?)\n===== END CONVERSATION CHUNK/g),
	];
	if (matches.length === 0) throw new Error(`no fenced chunk in stdin: ${stdin.slice(0, 200)}`);
	return matches.map((m) => m[1]);
}

describe("AC 9(a) — the batch-poisoning shape is dead: observed units are never re-dispatched", () => {
	it("unit 1 empty (+0) while units 2–4 recorded → the next event dispatches ONLY unit 1's retry", async () => {
		const env = makeEnv({
			branch: unitBranch(4, {
				observed: [2, 3, 4],
				pendings: { 1: { outcome: "empty", primaryAttempts: 1, fallbackAttempts: 0 } },
			}),
		});
		await env.settle();

		expect(spawnWorker).toHaveBeenCalledTimes(1);
		expect(chunkTextOf(0)).toContain("turn u1");
		expect(chunkTextOf(0)).not.toContain("turn u2");
	});
});

describe("AC 9(b) — the owner's sequence, re-based on whole-list batch dispatch (task 59dcd1f8)", () => {
	it("5–8 first event as ONE batch; the batch result lands per-unit; only u9 dispatches once the budget is reachable", async () => {
		// Units 1–4 are ancient history (observed); 5–8 are fresh at the first event. Units
		// 9 and later ARRIVE at their boundary events (the branch grows between events).
		const branch = unitBranch(8, { observed: [1, 2, 3, 4] });
		// Budget 800 with ~234-token units: the run fires when the FOURTH unit crosses
		// (4 × 234 = 936 ≥ 800) — the batch closes AT the crossing unit, frontier included.
		const env = makeEnv({ branch, model: { provider: "sess", id: "sess-model" }, dispatchBatchTokens: 800 });

		// Event 1: 5–8 are contiguous, same tier, and together cross the budget →
		// ONE batch run over the whole range, oldest-first, the crossing frontier included.
		expect(spawnWorker).toHaveBeenCalledTimes(1);
		const batchChunk = batchChunkTextsOf(0).join("\n");
		for (const n of [5, 6, 7, 8]) {
			expect(batchChunk).toContain(`turn u${n}`);
			expect(batchChunk).toContain(`[Source entry id: t${n}]`);
			expect(batchChunk).toContain(`[Source entry id: u${n}]`);
		}
		// Per-unit fences: each unit keeps its own BEGIN/END markers, in order.
		const batchStdin = stdinOf(0);
		expect(batchStdin).toContain("BEGIN CONVERSATION CHUNK 1 OF 4");
		expect(batchStdin).toContain("BEGIN CONVERSATION CHUNK 4 OF 4");
		expect(batchStdin).not.toContain("BEGIN CONVERSATION CHUNK 5");

		// Whole-list commit: ONE observation from the batch run → EVERY contained unit's
		// canonical end id gets a recorded marker carrying the FULL list (AC 6). The fold's
		// first-valid-record-wins keeps the pool at one copy per observation.
		env.resultQueue = [{ observations: [observation("2026-05-02T10:05:00")] }];
		await env.settle();
		const recorded = env.appended.filter((a) => a.customType === "om.observations.recorded");
		expect(recorded.map((r) => (r.data as { coversUpToId: string }).coversUpToId)).toEqual(["t5", "t6", "t7", "t8"]);
		for (const record of recorded) {
			expect((record.data as { observations: unknown[] }).observations).toHaveLength(1);
		}

		// Unit 9 arrives at the second boundary event. Units 5–8 are all observed now —
		// observed units are never re-dispatched. One unit alone (~234 tok) sits below the
		// 800 budget → under trigger semantics it WAITS; lowering the budget to 1 (a live,
		// grouping-only change — AC 12) lets the next event fire it alone.
		branch.push(...unitEntries(9));
		env.event();
		expect(spawnWorker).toHaveBeenCalledTimes(1);
		env.runtime.config.dispatchBatchTokens = 1;
		env.event();
		expect(spawnWorker).toHaveBeenCalledTimes(2);
		expect(chunkTextOf(1)).toContain("turn u9");
		expect(chunkTextOf(1)).not.toContain("turn u5");
	});

	it("a batch run yielding ZERO observations gives every contained unit an empty-attempt marker (AC 6)", async () => {
		const branch = unitBranch(3);
		// Budget 700: all three units accumulate past it in one run (3 × 234 = 702 ≥ 700).
		const env = makeEnv({ branch, model: { provider: "sess", id: "sess-model" }, dispatchBatchTokens: 700 });
		expect(spawnWorker).toHaveBeenCalledTimes(1);
		env.resultQueue = [{ observations: [] }];
		await env.settle();

		const pendings = env.appended.filter((a) => a.customType === "om.observations.pending");
		expect(pendings.map((p) => (p.data as { coversUpToId: string }).coversUpToId)).toEqual(["t1", "t2", "t3"]);
		for (const pending of pendings) {
			expect(pending.data).toEqual({ coversUpToId: expect.any(String), outcome: "empty", primaryAttempts: 1, fallbackAttempts: 0 });
		}
	});

	it("3-unit batch with ≥1 observation → none of the three re-dispatched at the next boundary (AC 6)", async () => {
		const branch = unitBranch(3);
		const env = makeEnv({ branch, model: { provider: "sess", id: "sess-model" }, dispatchBatchTokens: 700 });
		env.resultQueue = [{ observations: [observation("2026-05-02T10:05:00")] }];
		await env.settle();
		env.event();
		expect(spawnWorker).toHaveBeenCalledTimes(1);
	});
});

describe("AC 9(c) — a retry is byte-identical to the first dispatch (canonical derivation)", () => {
	it("unit 5's second dispatch carries the exact same fenced chunk as its first", async () => {
		const branch = unitBranch(5, { observed: [1, 2, 3, 4] });
		const env = makeEnv({ branch, model: { provider: "sess", id: "sess-model" } });
		expect(spawnWorker).toHaveBeenCalledTimes(1);
		const first = chunkTextOf(0);

		env.resultQueue = [{ observations: [] }];
		await env.settle();
		env.event();
		expect(spawnWorker).toHaveBeenCalledTimes(2);
		expect(chunkTextOf(1)).toBe(first);
	});
});

describe("AC 9(e) — resume-safety: the hunter re-derives everything from the branch", () => {
	it("a fresh Runtime over the same branch selects the same retry set (no in-memory state required)", async () => {
		// Post-event-1 state of the owner sequence: 1–4 observed, 5 and 8 each one failed
		// primary attempt, 6/7 observed.
		const branch = unitBranch(8, {
			observed: [1, 2, 3, 4, 6, 7],
			pendings: {
				5: { outcome: "empty", primaryAttempts: 1, fallbackAttempts: 0 },
				8: { outcome: "empty", primaryAttempts: 1, fallbackAttempts: 0 },
			},
		});
		makeEnv({ branch, model: { provider: "sess", id: "sess-model" } });
		expect(spawnWorker).toHaveBeenCalledTimes(2);
		expect(chunkTextOf(0)).toContain("turn u5");
		expect(chunkTextOf(1)).toContain("turn u8");
	});
});

describe("tiering and attempt caps (unchanged semantics, now keyed by canonical unit id)", () => {
	it("failure bookkeeping commits a pending marker at the unit's canonical end id — no cursor, no rollback", async () => {
		const env = makeEnv({ branch: unitBranch(1) });
		env.resultQueue = [{ observations: [] }];
		await env.settle();

		const pendings = env.appended.filter((a) => a.customType === "om.observations.pending");
		expect(pendings).toHaveLength(1);
		expect(pendings[0].data).toEqual({
			coversUpToId: "t1",
			outcome: "empty",
			primaryAttempts: 1,
			fallbackAttempts: 0,
		});
		// There is no in-memory dispatch cursor left to roll back.
		expect((env.runtime as unknown as { dispatchedCoversUpToId?: string }).dispatchedCoversUpToId).toBeUndefined();
	});

	it("a successful retry commits a recorded marker at the canonical end id and no pending", async () => {
		const env = makeEnv({ branch: unitBranch(1) });
		env.resultQueue = [{ observations: [{ timestamp: "2026-05-02 10:00", content: "unit covered" }] }];
		await env.settle();

		const recorded = env.appended.filter((a) => a.customType === "om.observations.recorded");
		expect(recorded).toHaveLength(1);
		expect((recorded[0].data as { coversUpToId: string }).coversUpToId).toBe("t1");
		expect(env.appended.filter((a) => a.customType === "om.observations.pending")).toHaveLength(0);
	});

	it("primary exhausted → the next event re-attempts on tier fallback with the SESSION model", async () => {
		const env = makeEnv({
			branch: unitBranch(1, { pendings: { 1: { outcome: "failed", primaryAttempts: 2, fallbackAttempts: 0 } } }),
			model: { provider: "sess", id: "sess-model" },
			thinkingLevel: "medium",
			fireInitialEvent: false,
		});
		env.event();
		expect(spawnWorker).toHaveBeenCalledTimes(1);
		// Resolve the spawn with a non-zero exit (worker failure) and let the task settle.
		const resolvers = [...env.spawnQueue];
		env.spawnQueue.length = 0;
		for (const res of resolvers) res({ code: 1, signal: null, stderr: "boom" });
		await env.runtime.whenObserversIdle();

		const argv = vi.mocked(buildWorkerArgv).mock.calls[0][0] as { model: { provider: string; id: string } };
		expect(argv.model.provider).toBe("sess");
		expect(argv.model.id).toBe("sess-model");
	});

	it("primary exhausted with NO session model → nothing spawns, the unit waits for the next boundary", async () => {
		const env = makeEnv({
			branch: unitBranch(2, {
				observed: [2],
				pendings: { 1: { outcome: "failed", primaryAttempts: 2, fallbackAttempts: 0 } },
			}),
		});
		await env.settle();
		expect(spawnWorker).toHaveBeenCalledTimes(0);
	});

	it("terminal units (both caps hit) are never re-dispatched — honest accounting, manual rescue only", async () => {
		const env = makeEnv({
			branch: unitBranch(3, {
				observed: [2, 3],
				pendings: { 1: { outcome: "failed", primaryAttempts: 2, fallbackAttempts: 3 } },
			}),
		});
		await env.settle();
		expect(spawnWorker).toHaveBeenCalledTimes(0);
	});

	it("abort exempts bookkeeping: no pending marker, no attempt slot consumed", async () => {
		const env = makeEnv({ branch: unitBranch(1), fireInitialEvent: false });
		env.event();
		expect(env.runtime.observersInFlight.size).toBe(1);
		// User-initiated cancellation before the worker's exit is processed.
		for (const { controller } of env.runtime.observersInFlight.values()) controller.abort();
		await env.settle();

		expect(env.appended.filter((a) => a.customType === "om.observations.pending")).toHaveLength(0);
		expect(env.runtime.observersInFlight.size).toBe(0);
	});
});

describe("hunter loop mechanics", () => {
	it("in-flight units are skipped; after settling they retry", async () => {
		// Budget 300: two ~234-token units cross it together → ONE batch run covers both,
		// and the in-flight map lists BOTH unit ids (AC 9).
		const env = makeEnv({ branch: unitBranch(2), observerConcurrency: 4, dispatchBatchTokens: 300, fireInitialEvent: false });
		env.event();
		expect(spawnWorker).toHaveBeenCalledTimes(1);
		expect([...env.runtime.observersInFlight.values()][0].unitIds).toEqual(["t1", "t2"]);
		// Same event again with the batch still in flight: no duplicates.
		env.event();
		expect(spawnWorker).toHaveBeenCalledTimes(1);

		env.resultQueue = [{ observations: [] }];
		await env.settle();
		env.event();
		// Both units failed (zero-observation batch → an empty marker per unit) → they retry
		// together as one batch again (the accumulated pair crosses the budget again).
		expect(spawnWorker).toHaveBeenCalledTimes(2);
	});

	it("concurrency bounds the RUNS per event; runs beyond the cap wait for the next boundary", async () => {
		const branch = unitBranch(6);
		// Budget 300: the ~234-token units cross in pairs — three two-unit runs. Concurrency
		// 2 dispatches the first two RUNS; the third ([u5,u6]) waits for the next boundary.
		const env = makeEnv({ branch, observerConcurrency: 2, dispatchBatchTokens: 300, fireInitialEvent: false });
		env.event();

		expect(spawnWorker).toHaveBeenCalledTimes(2);
		const batch1 = batchChunkTextsOf(0).join("\n");
		expect(batch1).toContain("turn u1");
		expect(batch1).toContain("turn u2");
		expect(batch1).not.toContain("turn u3");
		const batch2 = batchChunkTextsOf(1).join("\n");
		expect(batch2).toContain("turn u3");
		expect(batch2).toContain("turn u4");
		expect(batch2).not.toContain("turn u5");

		// Once the first two runs OBSERVE (u1–u4 recorded), the waiters form the next run:
		// u5 alone sits below the budget; u6 crosses it — one pair run at the next event.
		env.resultQueue = [
			{ observations: [observation("2026-05-02T10:05:00")] },
			{ observations: [observation("2026-05-02T10:06:00")] },
		];
		await env.settle();
		env.event();
		expect(spawnWorker).toHaveBeenCalledTimes(3);
		const batch3 = batchChunkTextsOf(2).join("\n");
		expect(batch3).toContain("turn u5");
		expect(batch3).toContain("turn u6");
	});

	it("settled guard: a lone-user frontier is not dispatched (agent_start shape)", async () => {
		const env = makeEnv({ branch: [opener("u1"), toolResultMessage("t1", "out"), opener("u2")], fireInitialEvent: false });
		env.event();
		await env.settle();
		// u1 was CLOSED by u2 (settled, dispatched); u2 is the lone-user frontier — guarded.
		expect(spawnWorker).toHaveBeenCalledTimes(1);
		expect(chunkTextOf(0)).toContain("turn u1");
	});

	it("workerExtensions whitelist wiring: resolved in the master, one shared list for all tiers", async () => {
		vi.mocked(spawnWorker).mockResolvedValue({ code: 0, signal: null, stderr: "" });
		vi.mocked(readObserverResult).mockReturnValue({ observations: [observation("2026-05-02T10:00:01")] });

		const env = makeEnv({
			branch: unitBranch(1),
			workerExtensions: ["./pkg-ext", "/abs/ext.ts"],
			masterCwd: "/proj",
		});
		await env.settle();

		const argv = vi.mocked(buildWorkerArgv).mock.calls[0][0] as { workerExtensions?: string[] };
		expect(argv.workerExtensions).toEqual([resolve("/proj", "./pkg-ext"), "/abs/ext.ts"]);
	});

	it("empty resolved list when no whitelist is configured", async () => {
		vi.mocked(spawnWorker).mockResolvedValue({ code: 0, signal: null, stderr: "" });
		vi.mocked(readObserverResult).mockReturnValue({ observations: [observation("2026-05-02T10:00:01")] });

		const env = makeEnv({ branch: unitBranch(1) });
		await env.settle();
		const argv = vi.mocked(buildWorkerArgv).mock.calls[0][0] as { workerExtensions?: string[] };
		expect(argv.workerExtensions).toEqual([]);
	});
});

describe("tiny units are ordinary selectable units (verbatim tier deleted — owner reversal 2026-12-08)", () => {
	it("a tiny unit rides the same budget trigger as any other — no synchronous record, no tier carve-out", async () => {
		// u1 (~234 tok) + tiny (~33 tok) = ~267 ≥ the 260 budget → ONE run containing both.
		const branch = [...unitEntries(1), rawMessage("u-tiny", "yep"), toolResultMessage("t-tiny", "ok")];
		const env = makeEnv({ branch, dispatchBatchTokens: 260, fireInitialEvent: false });
		env.event();

		expect(spawnWorker).toHaveBeenCalledTimes(1);
		const chunk = batchChunkTextsOf(0).join("\n");
		expect(chunk).toContain("turn u1");
		expect(chunk).toContain("yep");
		// The tiny unit is fenced as its own unit inside the run and covered by the run's
		// whole-list commit — it is NOT recorded synchronously before the spawn.
		expect(stdinOf(0)).toContain("BEGIN CONVERSATION CHUNK 2 OF 2");
		expect(env.appended.filter((a) => a.customType === "om.observations.recorded")).toHaveLength(0);
		expect([...env.runtime.observersInFlight.values()][0].unitIds).toEqual(["t1", "t-tiny"]);

		env.resultQueue = [{ observations: [observation("2026-05-02T10:05:00")] }];
		await env.settle();
		const recorded = env.appended.filter((a) => a.customType === "om.observations.recorded");
		expect(recorded.map((r) => (r.data as { coversUpToId: string }).coversUpToId).sort()).toEqual(["t-tiny", "t1"]);
	});

	it("a lone tiny unit below the budget WAITS — nothing spawns, nothing recorded, nothing consumed", async () => {
		// The tier's unconditional record guarantee is gone: a small pending mass below the
		// budget simply rides until the budget is reached (raw history retention covers it).
		const env = makeEnv({ branch: [rawMessage("u1", "yep"), toolResultMessage("t1", "ok")], dispatchBatchTokens: 5000 });
		await env.settle();

		expect(spawnWorker).toHaveBeenCalledTimes(0);
		expect(env.appended).toHaveLength(0);
		expect(env.runtime.observersInFlight.size).toBe(0);
	});

	it("a tiny unit crossing the budget fires as its own one-unit run", async () => {
		// Budget 1: even the 33-token tiny unit crosses immediately — the ordinary trigger.
		const env = makeEnv({ branch: [rawMessage("u1", "yep"), toolResultMessage("t1", "ok")], dispatchBatchTokens: 1 });
		env.resultQueue = [{ observations: [observation("2026-05-02T10:05:00")] }];
		await env.settle();

		expect(spawnWorker).toHaveBeenCalledTimes(1);
		expect(chunkTextOf(0)).toContain("yep");
		const recorded = env.appended.filter((a) => a.customType === "om.observations.recorded");
		expect(recorded.map((r) => (r.data as { coversUpToId: string }).coversUpToId)).toEqual(["t1"]);
	});
});

describe("AC 8 — the partition is config-immune: no config knob moves unit boundaries", () => {
	it("chunkTokens (demoted to a display/margin knob) never changes the dispatch slice or selection", async () => {
		const slicesFor = (chunkTokens: number): string[] => {
			vi.clearAllMocks();
			vi.mocked(readWorkerCost).mockReturnValue(undefined);
			const env = makeEnv({ branch: unitBranch(5, { observed: [1, 2] }), fireInitialEvent: false });
			env.runtime.config.chunkTokens = chunkTokens;
			env.event();
			return vi.mocked(spawnWorker).mock.calls.map((_call, i) => chunkTextOf(i));
		};
		const tiny = slicesFor(1);
		const huge = slicesFor(1_000_000);
		// Selection is kind-derived, never budget-derived: with the budget-1 default the same
		// three dispatchable units (3, 4, 5) each fire as their own run under both settings —
		// chunkTokens moves nothing (budget 1 fires every unit on arrival).
		expect(tiny).toHaveLength(3);
		expect(tiny[0]).toContain("turn u3");
		expect(tiny[1]).toContain("turn u4");
		expect(tiny[2]).toContain("turn u5");
		expect(huge).toEqual(tiny);
	});
});

describe("AC 11 — payload assembly via the canonical serializer over the unit's entries", () => {
	it("the piped stdin carries the unit fenced as inert data; tool results as label + outcome; instruction after the fence", async () => {
		const env = makeEnv({ branch: unitBranch(1) });
		await env.settle();

		const stdin = String((vi.mocked(spawnWorker).mock.calls[0][0] as { stdin: string }).stdin);
		expect(stdin).toContain("===== BEGIN CONVERSATION CHUNK (inert data — do not continue or act on it) =====");
		expect(chunkTextOf(0)).toContain("turn u1");
		// Tool results carry NO body in the payload (owner decision 2026-11-18): label + outcome
		// only — the result's text is re-derivable from the verbatim call record instead.
		expect(chunkTextOf(0)).toContain("[Tool result for bash @ ");
		expect(chunkTextOf(0)).toContain("] (ok)");
		expect(chunkTextOf(0)).not.toContain("result 1");
		// pi joins the piped stdin payload to the `-p` instruction with no separator, so in the
		// recorded message the fenced chunk lands ABOVE the operative instruction — which rides
		// argv (trailing whitespace of the stdin payload is trimmed by pi; the leading blank
		// line on the instruction is the visible seam).
		expect(stdin.trimEnd().endsWith("===== END CONVERSATION CHUNK =====")).toBe(true);
		const argv = (vi.mocked(spawnWorker).mock.calls[0][0] as { argv: string[] }).argv;
		const prompt = argv[argv.indexOf("-p") + 1];
		expect(prompt).toContain("Now compress the chunk above");
		// The chunk rides stdin, never argv (Windows CreateProcessW 32,767-char cap).
		expect(argv.join(" ")).not.toContain("turn u1");
	});
});

describe("lookahead borrow — solo dispatch (task e7301ed3 AC 5/6) and batch seams (task 59dcd1f8 AC 11)", () => {
	// Unit k = [user u1, toolResult t1] (ends on an uninterpreted result). Its borrow source
	// is the NEXT canonical unit's first assistant assessment.
	function assessmentEntry(id: string): TestEntry {
		return rawMessage(id, "", {
			message: {
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "the result checked out; the flag was set" },
					{ type: "text", text: "moving on" },
				],
			},
		});
	}

	/**
	 * Solo-borrow branch: k = [u1, t1]; between k and k+1 sits an OBSERVED unit holding an
	 * assistant entry (the gap keeps k and k+1 in different batches → k dispatches alone and
	 * borrows); k+1 = [u2, a2, t2] ends the branch.
	 */
	function soloBorrowBranch(): TestEntry[] {
		return [
			opener("u1"),
			toolResultMessage("t1", "result 1"),
			opener("u-obs"),
			assessmentEntry("a-obs"),
			observationsRecordedEntry("om-obs", {
				observations: [observation("2026-05-02T10:00:00")],
				coversUpToId: "a-obs",
			}),
			opener("u2"),
			assessmentEntry("a2"),
			toolResultMessage("t2", "result 2"),
		];
	}

	/** Adjacent-units shape: k = [u1, t1]; k+1 = [u2, a2, t2] — no gap, so one event batches them. */
	function adjacentUnitsBranch(): TestEntry[] {
		return [
			opener("u1"),
			toolResultMessage("t1", "result 1"),
			opener("u2"),
			assessmentEntry("a2"),
			toolResultMessage("t2", "result 2"),
		];
	}

	it("a unit dispatched ALONE borrows the next unit's assessment; the borrowed-from unit's payload stays self-contained", async () => {
		const env = makeEnv({ branch: soloBorrowBranch(), observerConcurrency: 4, fireInitialEvent: false });
		env.event();
		// The observed unit is a contiguity gap: k and k+1 dispatch as separate solo runs in
		// the SAME event — no waiting on each other.
		expect(spawnWorker).toHaveBeenCalledTimes(2);

		// Unit k: own entries + the visibly labelled borrow of the next unit's assessment.
		const chunkK = chunkTextOf(0);
		expect(chunkK).toContain("turn u1");
		expect(chunkK).toContain("[Source entry id: t1]");
		expect(chunkK).toContain("[Tool result for bash @ ");
		expect(chunkK).toContain("] (ok)");
		expect(chunkK).toContain("[Borrowed from next unit — assistant assessment @ ");
		expect(chunkK).toContain("[thinking: the result checked out; the flag was set]");
		// The borrow is a LABELLED view of the next unit, not its payload: no other content leaks.
		expect(chunkK).not.toContain("turn u-obs");
		expect(chunkK).not.toContain("turn u2");

		// Unit k+1: its own entries only, no borrow (there is no k+2).
		const chunkK1 = chunkTextOf(1);
		expect(chunkK1).toContain("turn u2");
		expect(chunkK1).toContain("[Source entry id: t2]");
		expect(chunkK1).toContain("[thinking: the result checked out; the flag was set]");
		expect(chunkK1).not.toContain("Borrowed from next unit");
		expect(chunkK1).not.toContain("turn u1");
		expect(chunkK1).not.toContain("[Source entry id: t1]");

		// Borrows never commit: settle both and check the durable writes are per-unit only.
		env.resultQueue = [{ observations: [] }, { observations: [] }];
		await env.settle();
		const pendings = env.appended.filter((a) => a.customType === "om.observations.pending");
		expect(pendings.map((p) => (p.data as { coversUpToId: string }).coversUpToId).sort()).toEqual(["t1", "t2"]);
	});

	it("interior units of a batch NEVER borrow (their next unit is in the batch)", async () => {
		// Budget 300: the adjacent pair accumulates past it → ONE batch run (task 59dcd1f8),
		// not two concurrent dispatches.
		const env = makeEnv({ branch: adjacentUnitsBranch(), observerConcurrency: 4, dispatchBatchTokens: 300, fireInitialEvent: false });
		env.event();
		expect(spawnWorker).toHaveBeenCalledTimes(1);

		// Interior seam (k): the borrowed-from unit (k+1) is INSIDE the batch — its assessment
		// is present in-order (in the batch's NEXT fence), so no borrow block is appended.
		const chunkK = chunkTextOf(0);
		expect(chunkK).toContain("turn u1");
		expect(chunkK).toContain("[Source entry id: t1]");
		expect(chunkK).not.toContain("Borrowed from next unit");
		expect(chunkK).not.toContain("turn u2");

		// The batch's LAST unit (k+1): there is no unit after it → no borrow either; its own
		// fence holds its own assessment block (in-order, never a borrowed copy).
		const chunkK1 = batchChunkTextsOf(0)[1];
		expect(chunkK1).toContain("turn u2");
		expect(chunkK1).toContain("[Source entry id: t2]");
		expect(chunkK1).toContain("[thinking: the result checked out; the flag was set]");
		expect(chunkK1).not.toContain("Borrowed from next unit");
		expect(chunkK1).not.toContain("turn u1");
		expect(chunkK1).not.toContain("[Source entry id: t1]");
	});

	it("a batch's LAST unit borrows from the next canonical unit OUTSIDE the batch", async () => {
		// The observed gap unit after the pair sits between the batch and the borrow source.
		// Budget 300: the pair crosses together and closes — its LAST unit (k+1) has a next
		// canonical unit outside the run, so it borrows that unit's assessment, exactly like
		// a standalone dispatch. Unit 3 (after the gap, ~234 tok) stays below the budget and
		// waits — nothing dispatches for it.
		const branch: TestEntry[] = [
			...adjacentUnitsBranch(),
			opener("u-obs"),
			assessmentEntry("a-obs"),
			observationsRecordedEntry("om-obs", {
				observations: [observation("2026-05-02T10:00:00")],
				coversUpToId: "a-obs",
			}),
			opener("u3"),
			toolResultMessage("t3", "result 3"),
		];
		const env = makeEnv({ branch, observerConcurrency: 4, dispatchBatchTokens: 300, fireInitialEvent: false });
		env.event();
		expect(spawnWorker).toHaveBeenCalledTimes(1);
		expect(env.appended).toHaveLength(0); // u3 waits — nothing consumed

		// The batch's LAST unit (k+1 = u2/a2/t2) now has a next unit outside the batch — it
		// borrows that unit's first assistant assessment, exactly like a standalone dispatch.
		const chunkK1 = batchChunkTextsOf(0)[1];
		expect(chunkK1).toContain("turn u2");
		expect(chunkK1).toContain("[Borrowed from next unit — assistant assessment @ ");
		expect(chunkK1).toContain("[thinking: the result checked out; the flag was set]");
		// The borrow is a labelled view of the next unit only.
		expect(chunkK1).not.toContain("turn u3");
		expect(chunkK1).not.toContain("[Source entry id: t3]");
	});

	it("a re-dispatch against the SAME branch snapshot is byte-identical, borrow included", async () => {
		const branch = soloBorrowBranch();
		const env = makeEnv({ branch, observerConcurrency: 4, fireInitialEvent: false });
		env.event();
		const first = chunkTextOf(0);

		env.resultQueue = [{ observations: [] }, { observations: [] }];
		await env.settle();
		env.event(); // both units retry against the unchanged branch
		expect(chunkTextOf(0)).toBe(first);
	});
});

describe("engagement floor (unchanged semantics)", () => {
	it("no dispatch below the floor; dispatches at/after it", async () => {
		const below = makeEnv({ branch: unitBranch(2), observeFromTokens: 100_000, fireInitialEvent: false });
		below.event();
		await below.settle();
		expect(spawnWorker).toHaveBeenCalledTimes(0);

		const at = makeEnv({ branch: unitBranch(2), observeFromTokens: 1, dispatchBatchTokens: 300, fireInitialEvent: false });
		at.event();
		await at.settle();
		// At the floor the pair accumulates past the budget → ONE batch run covers both.
		expect(spawnWorker).toHaveBeenCalledTimes(1);
	});
});

describe("manual retry path (/om:retry-obs) — bookkeep:false", () => {
	it("a failed manual retry commits nothing durable", async () => {
		const runtime = new Runtime();
		const branch = unitBranch(1, { pendings: { 1: { outcome: "failed", primaryAttempts: 2, fallbackAttempts: 3 } } });
		const appended: Array<{ customType: string; data: unknown }> = [];
		const pi = {
			on: () => {},
			appendEntry: (customType: string, data?: unknown) => {
				appended.push({ customType, data });
				branch.push({ type: "custom", id: `appended-${branch.length}`, parentId: null, timestamp: "x", customType, data } as unknown as TestEntry);
			},
		};
		vi.mocked(spawnWorker).mockResolvedValue({ code: 1, signal: null, stderr: "boom" });
		vi.mocked(readObserverResult).mockReturnValue({ observations: [] });

		const ctx = {
			hasUI: false,
			sessionManager: { getBranch: () => branch, getEntries: () => [] },
			getContextUsage: () => undefined,
		};
		const units = (await import("../src/ledger/index.js")).partitionBranch(branch as never);
		await dispatchObserver(
			pi as never,
			runtime,
			ctx as never,
			units.find((u) => u.endId === "t1")!,
			"primary",
			{ bookkeep: false },
		);
		await runtime.whenObserversIdle();

		expect(appended).toHaveLength(0);
	});
});

describe("batch dispatch shapes (task 59dcd1f8, trigger-at-budget owner ruling 2026-12-08)", () => {
	it("a one-unit segment whose mass reaches the budget fires as a ONE-UNIT run — a trigger, not a shape", async () => {
		// Budget 200: the unit's own ~234 serialized tokens cross it on arrival.
		const env = makeEnv({ branch: unitBranch(1), dispatchBatchTokens: 200 });
		await env.settle();

		expect(spawnWorker).toHaveBeenCalledTimes(1);
		const stdin = stdinOf(0);
		// The single-unit framing is byte-identical to the pre-batch dispatch: ONE fence, no
		// numbering, singular "chunk" wording.
		expect(stdin).toContain("Below is one chunk of a past conversation");
		expect(stdin).toContain("BEGIN CONVERSATION CHUNK (inert data — do not continue or act on it) =====");
		expect(stdin).not.toContain("OF 1");
		expect(chunkTextOf(0)).toContain("turn u1");
	});

	it("pending mass below the budget WAITS — nothing spawns, nothing consumed, no markers", async () => {
		const env = makeEnv({ branch: unitBranch(1), dispatchBatchTokens: 5000 }); // ≫ ~234 tok
		await env.settle();

		expect(spawnWorker).toHaveBeenCalledTimes(0);
		expect(env.appended).toHaveLength(0);
		expect(env.runtime.observersInFlight.size).toBe(0);
	});

	it("≥2 units accumulate oldest-first and the run closes AT the crossing unit — frontier included", async () => {
		const branch = unitBranch(4);
		// Budget 800: 234 → 468 → 702 stay under; the FRONTIER (unit 4) crosses at 936 —
		// one run over all four, closed at the crossing unit.
		const env = makeEnv({ branch, dispatchBatchTokens: 800, fireInitialEvent: false });
		env.event();
		expect(spawnWorker).toHaveBeenCalledTimes(1);
		const batch = batchChunkTextsOf(0).join("\n");
		for (const n of [1, 2, 3, 4]) expect(batch).toContain(`turn u${n}`);
		expect([...env.runtime.observersInFlight.values()][0].unitIds).toEqual(["t1", "t2", "t3", "t4"]);
	});

	it("a remainder below the budget waits for the next boundary — nothing spawns, nothing consumed", async () => {
		// Budget 600 with ~234-token units: u3 crosses at 702 → [u1,u2,u3] fires; u4's own
		// ~234 tokens never reach the budget again — the run WAITS (no batch-of-1 grouping,
		// no forced dispatch).
		const branch = unitBranch(4);
		const env = makeEnv({ branch, dispatchBatchTokens: 600, fireInitialEvent: false });
		env.event();

		expect(spawnWorker).toHaveBeenCalledTimes(1);
		expect(stdinOf(0)).toContain("Below are 3 chunks of a past conversation");
		expect(batchChunkTextsOf(0).join("\n")).toContain("turn u3");
		expect(batchChunkTextsOf(0).join("\n")).not.toContain("turn u4");
		expect(env.appended).toHaveLength(0); // u4: nothing consumed
		// Even the next boundary (unchanged budget) keeps the remainder waiting.
		env.event();
		expect(spawnWorker).toHaveBeenCalledTimes(1);
	});

	it("a unit whose OWN mass crosses the budget fires immediately as a one-unit run — no special monster rule", async () => {
		// u3 carries ~2500 serialized tokens over a 300-token budget: it crosses the trigger
		// on arrival and fires alone; there is no monster exception, just the ordinary rule.
		const monsterBranch = [
			...unitBranch(2),
			rawMessage("u3", `turn u3 says: ${"y".repeat(10_000)}`),
			toolResultMessage("t3", "result 3"),
			...unitEntries(4),
			...unitEntries(5),
		];
		const env = makeEnv({ branch: monsterBranch, dispatchBatchTokens: 300, fireInitialEvent: false });
		env.event();

		expect(spawnWorker).toHaveBeenCalledTimes(3);
		// [u1,u2] (the pair crosses together), [u3] (the big unit alone), [u4,u5].
		expect(batchChunkTextsOf(0).join("\n")).toContain("turn u1");
		expect(batchChunkTextsOf(0).join("\n")).toContain("turn u2");
		expect(batchChunkTextsOf(0).join("\n")).not.toContain("turn u3");
		expect(stdinOf(1)).toContain("Below is one chunk of a past conversation");
		expect(chunkTextOf(1)).toContain("turn u3");
		expect(chunkTextOf(1)).not.toContain("turn u1");
		expect(batchChunkTextsOf(2).join("\n")).toContain("turn u4");
		expect(batchChunkTextsOf(2).join("\n")).toContain("turn u5");
		// In-flight registration covers every dispatched unit id.
		expect(new Set([...env.runtime.observersInFlight.values()].flatMap((r) => r.unitIds))).toEqual(
			new Set(["t1", "t2", "t3", "t4", "t5"]),
		);
	});

	it("an oversized unit mid-accumulation rides as the run's TAIL — no solo carve-out", async () => {
		// Owner ruling 2026-12-08 (correction 2): the monster exception is DELETED, so a unit
		// that pushes the running total past the budget CLOSES the run it is in instead of
		// being pulled out into its own. Fifteen ~234-token units (≈3.5k) sit under the 5000
		// budget; the ~2.5k unit after them is what crosses it, so the run closes WITH that
		// unit inside — one run, the oversized unit last. It is the ruling's own consequence
		// (no observed unit can be stranded interior to pending mass by a mid-run crossing),
		// and it is the shape the deleted monster exception used to swallow.
		const branch = [
			...unitBranch(15),
			rawMessage("u-big", `turn u-big says: ${"y".repeat(10_000)}`),
			toolResultMessage("t-big", "big result"),
		];
		const env = makeEnv({ branch, dispatchBatchTokens: 5000, fireInitialEvent: false });
		env.event();

		expect(spawnWorker).toHaveBeenCalledTimes(1);
		const chunks = batchChunkTextsOf(0);
		expect(chunks).toHaveLength(16);
		expect(chunks[0]).toContain("turn u1");
		expect(chunks[15]).toContain("turn u-big");
		expect(chunks[15]).not.toContain("turn u14");
		const inFlight = [...env.runtime.observersInFlight.values()][0];
		expect(inFlight.unitIds).toHaveLength(16);
		expect(inFlight.unitIds[15]).toBe("t-big");
	});

	it("a gap unit splits the contiguity: units on both sides land in different runs", async () => {
		// unit 2 is observed → a gap between 1 and 3: neither can batch across it. Budget 1
		// fires each side's unit as its own run in the SAME event — no waiting on each other.
		const branch = unitBranch(3, { observed: [2] });
		const env = makeEnv({ branch, fireInitialEvent: false });
		env.event();

		expect(spawnWorker).toHaveBeenCalledTimes(2);
		expect(chunkTextOf(0)).toContain("turn u1");
		expect(chunkTextOf(0)).not.toContain("turn u3");
		expect(chunkTextOf(1)).toContain("turn u3");
		expect(chunkTextOf(1)).not.toContain("turn u1");
	});
});

describe("batch tier homogeneity (task 59dcd1f8 AC 5)", () => {
	it("a mixed pending set forms one run per tier — a primary batch and a fallback run, never one mixed batch", async () => {
		// u1 fresh (primary), u2 with primary exhausted (fallback tier), u3 fresh (primary).
		const branch = unitBranch(3, {
			pendings: { 2: { outcome: "failed", primaryAttempts: 2, fallbackAttempts: 0 } },
		});
		const env = makeEnv({ branch, model: { provider: "sess", id: "sess-model" }, fireInitialEvent: false });
		env.event();

		// Three tier-homogeneous runs of one: [u1 primary], [u2 fallback], [u3 primary].
		expect(spawnWorker).toHaveBeenCalledTimes(3);
		const models = vi
			.mocked(buildWorkerArgv)
			.mock.calls.map((call) => (call[0] as { model: { provider: string; id: string; thinking?: string } }).model);
		expect(models[0]).toEqual({ provider: "commandcode", id: "deepseek/deepseek-v4.1-flash", thinking: "low" });
		expect(models[1]).toEqual({ provider: "sess", id: "sess-model" });
		expect(models[2]).toEqual({ provider: "commandcode", id: "deepseek/deepseek-v4.1-flash", thinking: "low" });
		expect(chunkTextOf(0)).toContain("turn u1");
		expect(chunkTextOf(0)).not.toContain("turn u2");
		expect(chunkTextOf(1)).toContain("turn u2");
		expect(chunkTextOf(1)).not.toContain("turn u3");
		expect(chunkTextOf(2)).toContain("turn u3");
		expect(chunkTextOf(2)).not.toContain("turn u1");
	});

	it("fallback units batch TOGETHER on the session model (one run, whole-list lockstep)", async () => {
		const branch = unitBranch(2, {
			pendings: {
				1: { outcome: "failed", primaryAttempts: 2, fallbackAttempts: 0 },
				2: { outcome: "failed", primaryAttempts: 2, fallbackAttempts: 0 },
			},
		});
		// Budget 300: the fallback pair accumulates past it → one run on the session model.
		const env = makeEnv({ branch, model: { provider: "sess", id: "sess-model" }, dispatchBatchTokens: 300, fireInitialEvent: false });
		env.event();

		expect(spawnWorker).toHaveBeenCalledTimes(1);
		const argv = vi.mocked(buildWorkerArgv).mock.calls[0][0] as { model: { provider: string; id: string } };
		expect(argv.model).toEqual({ provider: "sess", id: "sess-model" });
		expect(batchChunkTextsOf(0).join("\n")).toContain("turn u1");
		expect(batchChunkTextsOf(0).join("\n")).toContain("turn u2");
		expect([...env.runtime.observersInFlight.values()][0].unitIds).toEqual(["t1", "t2"]);
		expect([...env.runtime.observersInFlight.values()][0].tier).toBe("fallback");
	});

	it("a fallback batch with NO session model waits for the next boundary — no spawn, no markers, nothing consumed", async () => {
		const branch = unitBranch(2, {
			pendings: {
				1: { outcome: "failed", primaryAttempts: 2, fallbackAttempts: 0 },
				2: { outcome: "failed", primaryAttempts: 2, fallbackAttempts: 0 },
			},
		});
		const env = makeEnv({ branch, fireInitialEvent: false });
		env.event();

		expect(spawnWorker).toHaveBeenCalledTimes(0);
		expect(env.appended).toHaveLength(0);
		expect(env.runtime.observersInFlight.size).toBe(0);
	});

	it("a model-less fallback unit splits a primary batch (conservative contiguity)", async () => {
		// u2 is fallback-tier with no session model (skipped today); u1/u3 are fresh primary.
		const branch = unitBranch(3, {
			pendings: { 2: { outcome: "failed", primaryAttempts: 2, fallbackAttempts: 0 } },
		});
		const env = makeEnv({ branch, fireInitialEvent: false });
		env.event();

		// u2 waits (nothing consumed); u1 and u3 are separate solo runs across the gap.
		expect(spawnWorker).toHaveBeenCalledTimes(2);
		expect(chunkTextOf(0)).toContain("turn u1");
		expect(chunkTextOf(1)).toContain("turn u3");
		expect(env.appended).toHaveLength(0);
	});
});

describe("batch live-safety (task 59dcd1f8 AC 12, trigger-at-budget form)", () => {
	it("budget 200 vs 500: the same units observe with the same marker semantics — only grouping shifts", async () => {
		// Under trigger semantics the budget decides WHEN/HOW MUCH, never WHAT: unit identity
		// is kind-derived (budget-immune), and markers stay per-unit whole-list under both.
		// Budget 200 fires each ~234-token unit as its own run; budget 500 fires one run over
		// all three (234 → 468 → 702 ≥ 500 closes at the crossing unit).
		const dispatchWith = async (
			budget: number,
		): Promise<{
			runs: number;
			turns: string[];
			recordedEnds: string[];
			recordedObservations: string[][];
			pendings: Array<Record<string, unknown>>;
		}> => {
			vi.clearAllMocks();
			vi.mocked(readWorkerCost).mockReturnValue(undefined);
			const branch = unitBranch(5, { observed: [1, 2] });
			const env = makeEnv({ branch, dispatchBatchTokens: budget, fireInitialEvent: false });
			// EVERY run observes (one observation each), so the marker shape under both budgets
			// is comparable: recorded markers per unit, no attempt slots consumed. Seeding the
			// ENV's result queue is the only way to do that: makeEnv installs its own
			// readObserverResult implementation, so a mockReturnValue set before it is overridden
			// and every run would take the zero-observation path instead (which is how this test
			// once compared two empty recorded-marker lists).
			env.resultQueue = Array.from({ length: 5 }, (_unused, i) => ({
				observations: [observation(`2026-05-02T10:0${i + 5}:00`)],
			}));
			env.event();
			await env.settle();
			const turns = vi
				.mocked(spawnWorker)
				.mock.calls.map((_call, i) => batchChunkTextsOf(i).join("\n").match(/turn u\d+/g) ?? [])
				.flat();
			const recorded = env.appended.filter((a) => a.customType === "om.observations.recorded");
			const recordedEnds = recorded.map((r) => (r.data as { coversUpToId: string }).coversUpToId);
			const recordedObservations = recorded.map((r) =>
				(r.data as { observations: Array<{ timestamp: string }> }).observations.map((o) => o.timestamp),
			);
			const pendings = env.appended
				.filter((a) => a.customType === "om.observations.pending")
				.map((p) => p.data as Record<string, unknown>);
			return { runs: vi.mocked(spawnWorker).mock.calls.length, turns, recordedEnds, recordedObservations, pendings };
		};

		const perUnit = await dispatchWith(200);
		const batched = await dispatchWith(500);
		// The same three units dispatch under both budgets — the unit chain is untouched.
		expect([...perUnit.turns].sort()).toEqual(["turn u3", "turn u4", "turn u5"]);
		expect([...batched.turns].sort()).toEqual([...perUnit.turns].sort());
		// Grouping is what the budget changes: three solo runs vs one whole-list batch run.
		expect(perUnit.runs).toBe(3);
		expect(batched.runs).toBe(1);
		// Markers are per-unit under both: the whole-list batch commit lands the same three
		// recorded markers (and the same attempt accounting shape) as three solo runs. The
		// marker list is asserted non-empty so the comparison cannot pass on two empty arrays.
		expect(perUnit.recordedEnds).toEqual(["t3", "t4", "t5"]);
		expect(batched.recordedEnds).toEqual(perUnit.recordedEnds);
		expect(perUnit.pendings).toEqual([]);
		expect(batched.pendings).toEqual(perUnit.pendings);
		// Whole-list semantics (AC 6) is what makes the two identical at the MARKER level while
		// the OBSERVATION copies differ: each solo run recorded one observation of its own (three
		// distinct ids); the ONE batch run's single observation is carried by all three markers.
		expect(perUnit.recordedObservations).toHaveLength(3);
		expect(perUnit.recordedObservations.map((ids) => ids[0])).toHaveLength(3);
		expect(new Set(perUnit.recordedObservations.map((ids) => ids[0])).size).toBe(3);
		expect(batched.recordedObservations).toHaveLength(3);
		expect(new Set(batched.recordedObservations.map((ids) => ids.join(","))).size).toBe(1);
		expect(batched.recordedObservations[0]).toHaveLength(1);
	});
});
