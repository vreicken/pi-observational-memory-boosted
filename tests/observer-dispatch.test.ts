import { describe, expect, it, vi, beforeEach } from "vitest";
import { resolve } from "node:path";

// The observer trigger spawns subprocesses; everything here pins the DISPATCH bookkeeping and
// tier selection, so the spawn and IPC modules are stubbed — no real worker runs.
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

import { spawnWorker, buildWorkerArgv, buildWorkerEnv } from "../src/spawn/launch.js";
import { readObserverResult, readWorkerCost } from "../src/spawn/runs.js";
import { evaluateObserverTriggers } from "../src/hooks/observer-trigger.js";
import { DEFAULTS } from "../src/config.js";
import { Runtime } from "../src/runtime.js";
import type { TestEntry } from "./fixtures/session.js";
import {
	observation,
	observationsPendingEntry,
	observationsCliffEntry,
	observationsRecordedEntry,
	textCustomMessage,
} from "./fixtures/session.js";

/** One ~10-token source entry (default) or `chars/4`-token chunk. */
function chunk(id: string, chars = 40): TestEntry {
	return textCustomMessage(id, id.repeat(Math.round(chars / id.length)));
}

/** Post-resume branch: a committed hole at raw-6 (pending since before the resume), later markers 7–8 committed. */
function holeBranch(): TestEntry[] {
	return [
		chunk("raw-1...", 400), chunk("raw-2...", 400), chunk("raw-3...", 400), chunk("raw-4...", 400), chunk("raw-5...", 400),
		observationsRecordedEntry("om-5", { observations: [observation("2026-05-02T10:00:01")], coversUpToId: "raw-5..." }),
		chunk("raw-6...", 40),
		observationsPendingEntry("pending-6", { coversUpToId: "raw-6...", outcome: "failed", primaryAttempts: 1, fallbackAttempts: 0 }),
		chunk("raw-7...", 40),
		observationsRecordedEntry("om-7", { observations: [observation("2026-05-02T10:00:02")], coversUpToId: "raw-7..." }),
		chunk("raw-8...", 40),
		observationsRecordedEntry("om-8", { observations: [observation("2026-05-02T10:00:03")], coversUpToId: "raw-8..." }),
	];
}

type Env = {
	runtime: Runtime;
	pi: Parameters<typeof evaluateObserverTriggers>[0];
	ctx: Parameters<typeof evaluateObserverTriggers>[2];
	appended: Array<{ customType: string; data: unknown }>;
};

function makeEnv(opts: { branch: TestEntry[]; model?: { provider: string; id: string; contextWindow?: number }; thinkingLevel?: string; observeFromTokens?: number; workerExtensions?: string[]; masterCwd?: string }): Env {
	const runtime = new Runtime();
	runtime.enabled = true;
	runtime.configLoaded = true;
	runtime.config.passive = false;
	// Small budget so "below one chunkTokens" backlog shapes are trivial to build; the tail
	// entries of holeBranch stay far below one chunk on purpose.
	runtime.config.chunkTokens = 100;
	// Floor off by default: the suites below pin the ungated clock; the engagement floor has
	// its own describe (opts.observeFromTokens opts into it).
	runtime.config.observeFromTokens = opts.observeFromTokens ?? 0;
	if (opts.workerExtensions) runtime.config.workerExtensions = opts.workerExtensions;
	runtime.masterCwd = opts.masterCwd ?? "";

	const branch = opts.branch;
	const appended: Array<{ customType: string; data: unknown }> = [];
	// Like the real master, appendEntry grows the branch so the failure bookkeeping (which
	// reads the branch fresh) sees its own commits.
	const pi = {
		on: () => {},
		appendEntry: (customType: string, data?: unknown) => {
			appended.push({ customType, data });
			(branch as TestEntry[]).push({
				type: "custom",
				id: `appended-${branch.length}`,
				parentId: null,
				timestamp: "2026-05-02T10:00:00.000Z",
				customType,
				data,
			});
		},
	};

	const ctx = {
		hasUI: true,
		ui: { notify: () => {} },
		sessionManager: { getBranch: () => branch, getEntries: () => [] },
		getContextUsage: () => undefined,
		model: opts.model,
		thinkingLevel: opts.thinkingLevel,
	};

	evaluateObserverTriggers(pi as never, runtime, ctx as never);

	return { runtime, pi: pi as never, ctx: ctx as never, appended };
}

beforeEach(() => {
	vi.clearAllMocks();
	vi.mocked(readWorkerCost).mockReturnValue(undefined);
});

/** The spawn call's piped stdin payload — chunk text lives here now, never in argv (a29adc56). */
function stdinOf(call: number): string {
	return String((vi.mocked(spawnWorker).mock.calls[call][0] as { stdin: string }).stdin);
}

describe("workerExtensions whitelist wiring (spawn sites share one resolved list)", () => {
	it("resolves the whitelist in the master and passes the resolved entries to the spawn argv", async () => {
		vi.mocked(spawnWorker).mockResolvedValue({ code: 0, signal: null, stderr: "" });
		vi.mocked(readObserverResult).mockReturnValue({ observations: [observation("2026-05-02T10:00:01")] });

		const env = makeEnv({
			branch: [chunk("raw-1...", 400)],
			workerExtensions: ["./pkg-ext", "/abs/ext.ts"],
			masterCwd: "/proj",
		});
		await env.runtime.whenObserversIdle();

		const argv = vi.mocked(buildWorkerArgv).mock.calls[0][0] as { workerExtensions?: string[] };
		// Relative entries resolved against the MASTER cwd before the spawn; absolutes verbatim.
		expect(argv.workerExtensions).toEqual([resolve("/proj", "./pkg-ext"), "/abs/ext.ts"]);
	});

	it("passes an empty resolved list when no whitelist is configured (byte-identical argv shape)", async () => {
		vi.mocked(spawnWorker).mockResolvedValue({ code: 0, signal: null, stderr: "" });
		vi.mocked(readObserverResult).mockReturnValue({ observations: [observation("2026-05-02T10:00:01")] });

		const env = makeEnv({ branch: [chunk("raw-1...", 400)] });
		await env.runtime.whenObserversIdle();

		const argv = vi.mocked(buildWorkerArgv).mock.calls[0][0] as { workerExtensions?: string[] };
		expect(argv.workerExtensions).toEqual([]);
	});
});

describe("covered-prefix dispatch watermark (T2 core)", () => {
	it("re-dispatches a committed hole from the prefix tip even with backlog below chunkTokens", async () => {
		// Before this task, the later-of-committed-markers watermark skipped the hole forever
		// (tip end-of-5, latest marker end-of-8) AND the remaining<chunkTokens gate blocked the
		// re-attempt (the tail sits far below one chunk here). Both loopholes must be gone.
		vi.mocked(spawnWorker).mockResolvedValue({ code: 1, signal: null, stderr: "boom" });
		vi.mocked(readObserverResult).mockReturnValue({ observations: [] });

		const env = makeEnv({ branch: holeBranch() });
		await env.runtime.whenObserversIdle();

		// Exactly ONE spawn: the hole re-attempt truncates at the pending boundary.
		expect(spawnWorker).toHaveBeenCalledTimes(1);
		// The boundary's counters still leave room on primary → tier 1 model, chain preferred.
		const argv = vi.mocked(buildWorkerArgv).mock.calls[0][0] as { model: { provider: string; id: string } };
		expect(argv.model).toEqual(DEFAULTS.models.observer);
		// The chunk rides the piped stdin payload; the argv carries only the operative instruction
		// and stays far under Windows' 32,767-char CreateProcessW cap for any chunk size.
		const spawnOpts = vi.mocked(spawnWorker).mock.calls[0][0] as { argv: string[]; stdin: string };
		expect(spawnOpts.stdin).toContain("raw-6...".repeat(4));
		expect(spawnOpts.stdin).not.toContain("raw-7...".repeat(4));
		const joinedArgv = spawnOpts.argv.join(" ");
		expect(joinedArgv).not.toContain("raw-6...");
		expect(joinedArgv.length).toBeLessThan(32_767);
		expect(joinedArgv).toContain("Now compress the chunk above");
	});

	it("success on the hole closes it: recorded boundary == pending boundary (positional supersession)", async () => {
		vi.mocked(spawnWorker).mockResolvedValue({ code: 0, signal: null, stderr: "" });
		vi.mocked(readObserverResult).mockReturnValue({ observations: [{ timestamp: "2026-05-02 10:00", content: "hole closed" }] });

		const env = makeEnv({ branch: holeBranch() });
		await env.runtime.whenObserversIdle();

		expect(spawnWorker).toHaveBeenCalledTimes(1);
		const covers = (env.appended.find((a) => a.customType === "om.observations.recorded")?.data as { coversUpToId: string }).coversUpToId;
		expect(covers).toBe("raw-6...");
		// No failure bookkeeping ran for a successful hole-closing attempt.
		expect(env.appended.filter((a) => a.customType === "om.observations.pending")).toHaveLength(0);
	});

	it("failure bookkeeping: durable pending marker + dispatched-marker rollback to the selection anchor", async () => {
		vi.mocked(spawnWorker).mockResolvedValue({ code: 1, signal: null, stderr: "boom" });
		vi.mocked(readObserverResult).mockReturnValue({ observations: [] });

		const env = makeEnv({ branch: holeBranch() });
		await env.runtime.whenObserversIdle();

		// The committed marker consumed the next PRIMARY slot (1 stored → 2 now).
		expect(env.appended).toHaveLength(1);
		expect(env.appended[0].customType).toBe("om.observations.pending");
		expect(env.appended[0].data).toEqual({
			coversUpToId: "raw-6...",
			outcome: "failed",
			primaryAttempts: 2,
			fallbackAttempts: 0,
		});
		// The in-memory dispatched marker rolled back to the selection watermark — the prefix
		// tip (raw-5) — so the hole is re-selected on the next boundary event.
		expect(env.runtime.dispatchedCoversUpToId).toBe("raw-5...");
	});

	it("primary exhausted → tier 2 waits for the session model; without one nothing spawns or advances", async () => {
		// Two primary attempts must be on the branch when this event starts: one stored
		// (holeBranch's pending) plus the attempt this env's first dispatch fails.
		vi.mocked(spawnWorker).mockResolvedValue({ code: 1, signal: null, stderr: "boom" });
		vi.mocked(readObserverResult).mockReturnValue({ observations: [] });

		const branch = holeBranch();
		const env0 = makeEnv({ branch });
		await env0.runtime.whenObserversIdle();
		expect(vi.mocked(buildWorkerEnv).mock.calls[0][1]).toMatchObject({ tier: "primary" });

		// NEXT boundary event: tier 2 is required and the default ctx has no session model →
		// no spawn happened, pacing did not increment, and the dispatched marker does NOT
		// advance past the hole (it would strand the hole behind the marker).
		vi.mocked(spawnWorker).mockClear();
		evaluateObserverTriggers(env0.pi, env0.runtime, env0.ctx as never);
		await env0.runtime.whenObserversIdle();
		expect(spawnWorker).not.toHaveBeenCalled();
		expect(env0.appended.filter((a) => a.customType === "om.observations.pending")).toHaveLength(1);
		expect(env0.runtime.dispatchedCoversUpToId).toBe("raw-5...");
	});

	it("with the session model present, the exhausted boundary dispatches on tier 2", async () => {
		// Seed the boundary at two primary attempts (one stored + one failed dispatch), so the
		// second env's event walks straight to tier 2.
		const branch = holeBranch();
		vi.mocked(spawnWorker).mockResolvedValue({ code: 1, signal: null, stderr: "boom" });
		vi.mocked(readObserverResult).mockReturnValue({ observations: [] });
		const env0 = makeEnv({ branch });
		await env0.runtime.whenObserversIdle();
		expect(env0.appended.find((a) => a.customType === "om.observations.pending")?.data).toMatchObject({
			coversUpToId: "raw-6...",
			primaryAttempts: 2,
			fallbackAttempts: 0,
		});

		vi.mocked(spawnWorker).mockClear();
		vi.mocked(buildWorkerEnv).mockClear();
		vi.mocked(buildWorkerArgv).mockClear();
		const env = makeEnv({ branch, model: { provider: "sessionshine", id: "sess-model" }, thinkingLevel: "medium" });
		await env.runtime.whenObserversIdle();
		expect(spawnWorker).toHaveBeenCalledTimes(1);
		// Session model mapped structurally, thinking level inherited unchanged; the tier rides
		// the env (and provider auth rides buildWorkerEnv's process.env spread — no new plumbing).
		const argv = vi.mocked(buildWorkerArgv).mock.calls[0][0] as { model: { provider: string; id: string; thinking?: string } };
		expect(argv.model).toEqual({ provider: "sessionshine", id: "sess-model", thinking: "medium" });
		expect(vi.mocked(buildWorkerEnv)).toHaveBeenCalledWith("observer", expect.objectContaining({ tier: "fallback" }));
	});

	it("terminal boundary (both tiers exhausted): no spawn, marker advances past it, stays skipped across events", async () => {
		const branch: TestEntry[] = [
			chunk("raw-1...", 400),
			observationsRecordedEntry("om-1", { observations: [observation("2026-05-02T10:00:01")], coversUpToId: "raw-1..." }),
			chunk("raw-2...", 400),
			observationsPendingEntry("pending-2", { coversUpToId: "raw-2...", outcome: "failed", primaryAttempts: 2, fallbackAttempts: 3 }),
			chunk("raw-3...", 40),
			chunk("raw-4...", 40),
		];
		const env = makeEnv({ branch });
		await env.runtime.whenObserversIdle();

		// Nothing spawns — the boundary is skipped in-process by the durable pre-spawn check —
		// and the dispatched marker DID advance past the failed boundary; the small tail stays
		// below the chunk budget, so no fresh dispatch follows either.
		expect(spawnWorker).not.toHaveBeenCalled();
		expect(env.appended).toHaveLength(0);
		expect(env.runtime.dispatchedCoversUpToId).toBe("raw-2...");

		// Durable across events: no re-attempt, no re-advance, and the newer slices after the
		// terminal boundary never stall the mechanism.
		vi.mocked(spawnWorker).mockClear();
		evaluateObserverTriggers(env.pi, env.runtime, env.ctx as never);
		await env.runtime.whenObserversIdle();
		expect(spawnWorker).not.toHaveBeenCalled();
		expect(env.runtime.dispatchedCoversUpToId).toBe("raw-2...");
	});

	it("fresh-region dispatch after the terminal boundary continues dispatching newer slices", async () => {
		const branch: TestEntry[] = [
			chunk("raw-1...", 400),
			observationsRecordedEntry("om-1", { observations: [observation("2026-05-02T10:00:01")], coversUpToId: "raw-1..." }),
			chunk("raw-2...", 400),
			observationsPendingEntry("pending-2", { coversUpToId: "raw-2...", outcome: "failed", primaryAttempts: 2, fallbackAttempts: 3 }),
			chunk("raw-3...", 400),
			chunk("raw-4...", 40),
		];
		vi.mocked(spawnWorker).mockResolvedValue({ code: 0, signal: null, stderr: "" });
		vi.mocked(readObserverResult).mockReturnValue({ observations: [{ timestamp: "2026-05-02 10:00", content: "x" }] });

		const env = makeEnv({ branch });
		await env.runtime.whenObserversIdle();

		// One fresh spawn: the slice starts AFTER the terminated boundary (raw-3), never a
		// retry of the terminal hole nor a stall of newer regions.
		expect(spawnWorker).toHaveBeenCalledTimes(1);
		const stdin = stdinOf(0);
		expect(stdin).toContain("raw-3...".repeat(4));
		expect(stdin).not.toContain("raw-2...".repeat(4));
	});

	it("abort exempts the bookkeeping: no pending marker, no attempt slot, no rollback", async () => {
		vi.mocked(spawnWorker).mockResolvedValue({ code: 1, signal: null, stderr: "killed" });

		const env = makeEnv({ branch: holeBranch() });
		// Abort synchronously, before the failed run's bookkeeping continuation runs — the
		// /om off / session-shutdown shape.
		env.runtime.abortAllWorkers();
		await env.runtime.whenObserversIdle();

		expect(env.appended.filter((a) => a.customType === "om.observations.pending")).toHaveLength(0);
		// No rollback either: the in-memory marker stays where selection put it.
		expect(env.runtime.dispatchedCoversUpToId).toBe("raw-6...");
	});

	it("a fresh boundary event re-attempts the failed hole alongside newer slices (first slice rolls the marker fully back)", async () => {
		const branch: TestEntry[] = [chunk("raw-1...", 400), chunk("raw-2...", 400), chunk("raw-3...", 400)];
		vi.mocked(spawnWorker).mockResolvedValue({ code: 1, signal: null, stderr: "boom" });
		vi.mocked(readObserverResult).mockReturnValue({ observations: [] });

		const env = makeEnv({ branch });
		await env.runtime.whenObserversIdle();
		// Event 1 dispatched the three fresh slices; the first failure rolled the in-memory
		// marker back to its selection anchor — this process's first watermark was the branch
		// start, so it clears entirely (earliest-rollback wins).
		expect(env.appended.filter((a) => a.customType === "om.observations.pending")).toHaveLength(3);
		expect(env.appended[0].data).toMatchObject({ coversUpToId: "raw-1...", primaryAttempts: 1, fallbackAttempts: 0 });
		expect(env.runtime.dispatchedCoversUpToId).toBeUndefined();

		// NEXT boundary event: the anchored hole retry for raw-1 runs FIRST (tier 1 still has a
		// slot — a tier-2 attempt can never land on the event that recorded the failure), and
		// newer slices dispatch after it — re-dispatch happens before/alongside newer slices.
		vi.mocked(spawnWorker).mockClear();
		evaluateObserverTriggers(env.pi, env.runtime, env.ctx as never);
		await env.runtime.whenObserversIdle();
		// Raw-1's retry + the two fresh slices behind it.
		expect(spawnWorker).toHaveBeenCalledTimes(3);
		expect(vi.mocked(buildWorkerEnv).mock.calls[0][1]).toMatchObject({ tier: "primary" });
		// Raw-1 now sits at two primary attempts; it takes a further event (and a session model)
		// to reach tier 2.
		expect(env.appended.filter((a) => (a.data as { coversUpToId?: string }).coversUpToId === "raw-1...")).toHaveLength(2);
	});

	it("two committed holes are both re-dispatched, anchored in order, and both survive the rollback", async () => {
		// The multi-hole event order the implementation flagged for QA: two pendings from before
		// this process, exact-equal caps. Each retry must truncate at ITS OWN boundary (never
		// the later one) and the monotonic rollback must leave the marker below the EARLIER
		// hole, so neither hole is stranded by the other's failure.
		const branch: TestEntry[] = [
			chunk("raw-1...", 400),
			observationsRecordedEntry("om-1", { observations: [observation("2026-05-02T10:00:01")], coversUpToId: "raw-1..." }),
			chunk("raw-2...", 40),
			observationsPendingEntry("pending-2", { coversUpToId: "raw-2...", outcome: "failed", primaryAttempts: 0, fallbackAttempts: 0 }),
			chunk("raw-3...", 40),
			observationsPendingEntry("pending-3", { coversUpToId: "raw-3...", outcome: "failed", primaryAttempts: 0, fallbackAttempts: 0 }),
			chunk("raw-4...", 40),
		];
		vi.mocked(spawnWorker).mockResolvedValue({ code: 1, signal: null, stderr: "boom" });
		vi.mocked(readObserverResult).mockReturnValue({ observations: [] });

		const env = makeEnv({ branch });
		await env.runtime.whenObserversIdle();

		// Event 1: both holes retried, in boundary order, each slice ending on its own boundary.
		expect(spawnWorker).toHaveBeenCalledTimes(2);
		expect(stdinOf(0)).toContain("raw-2...".repeat(4));
		expect(stdinOf(0)).not.toContain("raw-3...".repeat(4));
		expect(stdinOf(1)).toContain("raw-3...".repeat(4));
		expect(stdinOf(1)).not.toContain("raw-4...".repeat(4));
		// Both failures consumed a primary slot on their OWN boundary.
		const pendings = env.appended.filter((a) => a.customType === "om.observations.pending").map((a) => a.data);
		expect(pendings).toEqual([
			{ coversUpToId: "raw-2...", outcome: "failed", primaryAttempts: 1, fallbackAttempts: 0 },
			{ coversUpToId: "raw-3...", outcome: "failed", primaryAttempts: 1, fallbackAttempts: 0 },
		]);
		// The EARLIER hole's rollback wins and the later one never undoes it.
		expect(env.runtime.dispatchedCoversUpToId).toBe("raw-1...");

		// Event 2: both holes are still selectable (primary slots remain) — neither is stranded
		// behind the other, and each retry still truncates at its own boundary.
		vi.mocked(spawnWorker).mockClear();
		evaluateObserverTriggers(env.pi, env.runtime, env.ctx as never);
		await env.runtime.whenObserversIdle();
		expect(spawnWorker).toHaveBeenCalledTimes(2);
		expect(stdinOf(0)).toContain("raw-2...".repeat(4));
		expect(stdinOf(1)).toContain("raw-3...".repeat(4));
		expect(vi.mocked(buildWorkerEnv).mock.calls.every((call) => (call[1] as { tier: string }).tier === "primary")).toBe(true);
	});
});

describe("cost tier record (AC7)", () => {
	it("stamps the run's tier into the om.cost entry, staying valid without one", async () => {
		vi.mocked(spawnWorker).mockResolvedValue({ code: 0, signal: null, stderr: "" });
		vi.mocked(readObserverResult).mockReturnValue({ observations: [{ timestamp: "2026-05-02 10:00", content: "x" }] });

		// Primary run.
		vi.mocked(readWorkerCost).mockReturnValue({ costUsd: 0.01, tier: "primary" });
		const env = makeEnv({ branch: holeBranch() });
		await env.runtime.whenObserversIdle();
		expect(env.appended.find((a) => a.customType === "om.cost")?.data).toMatchObject({ tier: "primary", role: "observer" });

		// Fallback run: the hole boundary is already at two primary attempts.
		const branch = holeBranch();
		vi.mocked(readWorkerCost).mockReturnValue({ costUsd: 0.02, tier: "fallback" });
		vi.mocked(spawnWorker).mockClear();
		const env2 = makeEnv({ branch, model: { provider: "sessionshine", id: "sess-model" } });
		await env2.runtime.whenObserversIdle();
		expect(env2.appended.find((a) => a.customType === "om.cost")?.data).toMatchObject({ tier: "fallback" });

		// A pre-tier cost file (no tier field) records without the field — absence stays valid.
		const branch3 = holeBranch();
		vi.mocked(readWorkerCost).mockReturnValue({ costUsd: 0.03 });
		vi.mocked(spawnWorker).mockClear();
		const env3 = makeEnv({ branch: branch3 });
		await env3.runtime.whenObserversIdle();
		expect(env3.appended.find((a) => a.customType === "om.cost")?.data).not.toHaveProperty("tier");
	});
});

describe("declared (cliffed) regions are structurally invisible to automatic dispatch (T3/AC4)", () => {
	it("never re-dispatches a region whose pendings a cliff declared — /om:backfill is the only entry point", async () => {
		// The holeBranch shape cliff-declared at coversEnd raw-6 (fromId raw-5). The declared
		// pendings are resolved-with-accounting as a branch property, so a boundary event
		// selects NO hole behind them — no spawn, and dispatched-covers stays at the tip.
		const branch = [
			...holeBranch(),
			observationsCliffEntry("cliff-6", { coversUpToId: "raw-6...", fromId: "raw-5..." }),
		];
		vi.mocked(spawnWorker).mockResolvedValue({ code: 1, signal: null, stderr: "boom" });
		vi.mocked(readObserverResult).mockReturnValue({ observations: [] });

		const env = makeEnv({ branch });
		await env.runtime.whenObserversIdle();

		expect(spawnWorker).not.toHaveBeenCalled();
		expect(env.appended).toEqual([]);
		// The fresh-region tail (raw-7/raw-8 chunks, ~2 entries) sits far below the chunk
		// budget with nothing unresolved beyond the tip — dispatch does not churn.
		expect(env.runtime.dispatchedCoversUpToId).toBeUndefined();
	});

	it("a declared region cannot strand newer dispatch: the watermark advances past it via committed markers", async () => {
		// With the amendment, the prefix tip extends through om-7/om-8, so the fresh-region
		// selection starts AFTER the declared region, never re-observing it automatically.
		const branch = [
			chunk("raw-1...", 400), chunk("raw-2...", 400), chunk("raw-3...", 400), chunk("raw-4...", 400),
			observationsRecordedEntry("om-4", { observations: [observation("2026-05-02T10:00:01")], coversUpToId: "raw-4..." }),
			chunk("raw-5...", 40),
			observationsPendingEntry("pending-5", { coversUpToId: "raw-5...", outcome: "failed", primaryAttempts: 2, fallbackAttempts: 3 }),
			chunk("raw-6...", 40),
			chunk("raw-7...", 40),
			observationsCliffEntry("cliff-5", { coversUpToId: "raw-5...", fromId: "raw-4..." }),
		];
		vi.mocked(spawnWorker).mockResolvedValue({ code: 0, signal: null, stderr: "" });
		vi.mocked(readObserverResult).mockReturnValue({ observations: [{ timestamp: "2026-05-02 10:00", content: "x" }] });

		const env = makeEnv({ branch });
		await env.runtime.whenObserversIdle();

		// Nothing spawns for the declared region; the next selectable fresh region (raw-6…)
		// is below the chunk budget, so no fresh dispatch follows either.
		expect(spawnWorker).not.toHaveBeenCalled();
		expect(env.appended).toEqual([]);
	});
});

describe("engagement floor (observeFromTokens)", () => {
	beforeEach(() => {
		vi.mocked(spawnWorker).mockResolvedValue({ code: 1, signal: null, stderr: "boom" });
		vi.mocked(readObserverResult).mockReturnValue({ observations: [] });
	});

	it("no spawn below the floor even with a full chunkTokens backlog (clock entirely off)", async () => {
		// Two 100-token chunks = 200 raw tokens: a full fresh backlog for chunkTokens 100 that
		// the ungated clock would dispatch immediately. Below the floor nothing spawns.
		const branch = [chunk("raw-1...", 400), chunk("raw-2...", 400)];
		const env = makeEnv({ branch, observeFromTokens: 1_000 });
		await env.runtime.whenObserversIdle();

		expect(spawnWorker).not.toHaveBeenCalled();
		expect(env.appended).toEqual([]);
		expect(env.runtime.dispatchedCoversUpToId).toBeUndefined();
	});

	it("keeps refreshing the footer gauge on the engagement countdown while disengaged", async () => {
		// The early return must still call refreshFooterGauges: with the clock off, the gauge's
		// engagement countdown is the only live signal, so it must not freeze on the last
		// boundary's render. Without this pin the call could be dropped with the suite green.
		const branch = [chunk("raw-1...", 400), chunk("raw-2...", 400)];
		const env = makeEnv({ branch, observeFromTokens: 1_000 });
		const setGauges = vi.spyOn(env.runtime.status, "setGauges");

		// A second boundary event while still below the floor (~198 raw < 1,000).
		evaluateObserverTriggers(env.pi, env.runtime, env.ctx as never);
		await env.runtime.whenObserversIdle();

		const gauges = setGauges.mock.calls.at(-1)?.[0];
		setGauges.mockRestore();
		expect(spawnWorker).not.toHaveBeenCalled();
		expect(gauges?.nextMax).toBe(1_000);
		expect(gauges?.nextValue).toBeGreaterThan(0);
		expect(gauges?.nextValue).toBeLessThan(1_000);
	});

	it("a pre-floor pending hole is NOT re-dispatched while disengaged (the whole clock is off)", async () => {
		// holeBranch() carries a committed hole (raw-6) the ungated clock re-attempts on the
		// first boundary. Below the floor the clock is OFF ENTIRELY — holes included — so zero
		// spawns and no pending bookkeeping; the crossing pass covers the hole naturally.
		const env = makeEnv({ branch: holeBranch(), observeFromTokens: 1_000 });
		await env.runtime.whenObserversIdle();

		expect(spawnWorker).not.toHaveBeenCalled();
		expect(env.appended.filter((a) => a.customType === "om.observations.pending")).toHaveLength(0);
		expect(env.runtime.dispatchedCoversUpToId).toBeUndefined();
	});

	it("crossing the floor engages the clock: dispatch starts from the first unobserved slice", async () => {
		// Three 100-token chunks = 300 raw ≥ floor 150: the crossing pass observes the whole
		// pre-floor backlog, starting at the branch start — no cliff, no coverage gap.
		const branch = [chunk("raw-1...", 400), chunk("raw-2...", 400), chunk("raw-3...", 400)];
		const env = makeEnv({ branch, observeFromTokens: 150 });
		await env.runtime.whenObserversIdle();

		expect(spawnWorker).toHaveBeenCalledTimes(3);
		// First slice starts at the branch start (the pre-floor region IS observed), each
		// slice truncates at its own chunk boundary.
		expect(stdinOf(0)).toContain("raw-1...".repeat(4));
		expect(stdinOf(0)).not.toContain("raw-2...".repeat(4));
	});

	it("engaged steady-state is byte-identical to the ungated clock (floor already crossed)", async () => {
		const branch = holeBranch();
		const floored = makeEnv({ branch, observeFromTokens: 50 });
		await floored.runtime.whenObserversIdle();
		const ungated = makeEnv({ branch: holeBranch(), observeFromTokens: 0 });
		await ungated.runtime.whenObserversIdle();

		// Same spawn count and same first-slice selection as the floor-0 baseline.
		expect(vi.mocked(spawnWorker).mock.calls.length).toBeGreaterThan(0);
		expect(floored.runtime.dispatchedCoversUpToId).toBe(ungated.runtime.dispatchedCoversUpToId);
		expect(stdinOf(0)).toContain("raw-6...".repeat(4));
	});

	it("floor 0 is today's behavior: the clock engages from the very first chunk", async () => {
		const env = makeEnv({ branch: [chunk("raw-1...", 400)], observeFromTokens: 0 });
		await env.runtime.whenObserversIdle();

		// A single 100-token chunk is a full chunkTokens backlog → one fresh dispatch.
		expect(spawnWorker).toHaveBeenCalledTimes(1);
	});

	it("resolves the gate against the CURRENT session model's window (percent floor engages before the raw absolute)", async () => {
		// Four 100-token chunks ≈ 400 raw tokens. Floor with a 1,000-token window =
		// min(500 absolute, 30% × 1,000 = 300, compactLimit 750) = 300 → raw 400 is ENGAGED.
		const branch = (): TestEntry[] => [
			chunk("raw-1...", 400),
			chunk("raw-2...", 400),
			chunk("raw-3...", 400),
			chunk("raw-4...", 400),
		];
		const withWindow = makeEnv({
			branch: branch(),
			observeFromTokens: 500,
			model: { provider: "test", id: "windowed", contextWindow: 1_000 },
		});
		await withWindow.runtime.whenObserversIdle();
		expect(spawnWorker).toHaveBeenCalled();

		// Unknown window → the configured absolute 500: the same ~400 raw tokens stay DISENGAGED,
		// byte-identical to the pre-percent clock. Without this side the test would pass even if
		// the gate ignored observeFloor entirely.
		vi.mocked(spawnWorker).mockClear();
		const absoluteOnly = makeEnv({ branch: branch(), observeFromTokens: 500, model: { provider: "test", id: "windowed" } });
		await absoluteOnly.runtime.whenObserversIdle();
		expect(spawnWorker).not.toHaveBeenCalled();
	});

	it("the gate is stateless per boundary: a rewind dropping raw total below the floor disengages again", async () => {
		const branch: TestEntry[] = [chunk("raw-1...", 400), chunk("raw-2...", 400), chunk("raw-3...", 400)];
		const env = makeEnv({ branch, observeFromTokens: 150 });
		await env.runtime.whenObserversIdle();
		expect(spawnWorker).toHaveBeenCalledTimes(3);

		// /tree rewind: the branch shrinks back to a single 100-token chunk — 100 < floor 150,
		// so the recomputed total disengages the clock again (coverage/pendings rewind with the
		// branch; nothing durable to consult).
		vi.mocked(spawnWorker).mockClear();
		branch.splice(1);
		evaluateObserverTriggers(env.pi, env.runtime, env.ctx as never);
		await env.runtime.whenObserversIdle();

		// No durable engagement state to consult — the recomputed total gates the clock.
		expect(spawnWorker).not.toHaveBeenCalled();
	});
});
