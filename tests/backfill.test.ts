import { describe, expect, it, vi, beforeEach } from "vitest";

// The backfill command spawns subprocesses; everything here pins the MANUAL dispatch and its
// no-durable-write-on-failure contract, so the spawn and IPC modules are stubbed.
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
import { evaluateBackfill, registerBackfillCommand } from "../src/commands/backfill.js";
import { DEFAULTS } from "../src/config.js";
import { coveredPrefix, unresolvedCliffs } from "../src/ledger/index.js";
import { Runtime } from "../src/runtime.js";
import type { TestEntry } from "./fixtures/session.js";
import {
	observation,
	observationsCliffEntry,
	observationsPendingEntry,
	observationsRecordedEntry,
	textCustomMessage,
} from "./fixtures/session.js";

/** One ~10-token source entry (default) or `chars/4`-token chunk. */
function chunk(id: string, chars = 40): TestEntry {
	return textCustomMessage(id, id.repeat(Math.round(chars / id.length)));
}

/** The T3 pinned shape: hole at chunk 6 declared terminal + cliffed, later chunks committed. */
function cliffBranch(): TestEntry[] {
	return [
		chunk("raw-1...", 400), chunk("raw-2...", 400), chunk("raw-3...", 400), chunk("raw-4...", 400), chunk("raw-5...", 400),
		observationsRecordedEntry("om-5", { observations: [observation("2026-05-02T10:00:01")], coversUpToId: "raw-5..." }),
		// Era-distinct timestamp on the hole's last source entry, for the anchoring pin below.
		textCustomMessage("raw-6...", "raw-6...".repeat(6), { timestamp: "2026-05-02T11:30:00.000Z" }),
		observationsPendingEntry("pending-6", { coversUpToId: "raw-6...", outcome: "failed", primaryAttempts: 2, fallbackAttempts: 3 }),
		chunk("raw-7...", 40),
		observationsRecordedEntry("om-7", { observations: [observation("2026-05-02T10:00:02")], coversUpToId: "raw-7..." }),
		chunk("raw-8...", 40),
		observationsRecordedEntry("om-8", { observations: [observation("2026-05-02T10:00:03")], coversUpToId: "raw-8..." }),
		observationsCliffEntry("cliff-6", { coversUpToId: "raw-6...", fromId: "raw-5..." }),
	];
}

type Env = {
	runtime: Runtime;
	pi: { appendEntry: (customType: string, data?: unknown) => void } & Record<string, unknown>;
	ctx: {
		hasUI: boolean;
		ui: { notify: (message: string, level?: "info" | "warning" | "error") => void };
		sessionManager: { getBranch: () => TestEntry[]; getEntries: () => TestEntry[] };
		getContextUsage: () => undefined;
	};
	appended: Array<{ customType: string; data?: unknown }>;
};

function makeEnv(overrides: { branch?: TestEntry[] } = {}): Env {
	const runtime = new Runtime();
	runtime.enabled = true;
	runtime.configLoaded = true;
	runtime.config.chunkTokens = 100;

	const branch = overrides.branch ?? cliffBranch();
	const appended: Array<{ customType: string; data?: unknown }> = [];
	const pi = {
		appendEntry: (customType: string, data?: unknown) => {
			appended.push({ customType, data });
			branch.push({
				type: "custom",
				id: `appended-${branch.length}`,
				parentId: null,
				timestamp: "2026-05-02T10:00:00.000Z",
				customType,
				data,
			} as TestEntry);
		},
	};
	const ctx = {
		hasUI: true,
		ui: { notify: () => {} },
		sessionManager: { getBranch: () => branch, getEntries: () => [] },
		getContextUsage: () => undefined,
	};

	evaluateBackfill(pi as never, runtime, ctx as never);

	return { runtime, pi: pi as never, ctx: ctx as never, appended };
}

/** Local-formatted base of raw-6...'s timestamp (mirrors ids.ts formatAnchorBase). */
const ERA_BASE = (() => {
	const d = new Date("2026-05-02T11:30:00.000Z");
	const pad = (n: number) => n.toString().padStart(2, "0");
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
})();

beforeEach(() => {
	vi.clearAllMocks();
	vi.mocked(readWorkerCost).mockReturnValue(undefined);
});

type HandlerOpts = { description?: string; handler: (args: string, ctx: unknown) => Promise<void> };

/** Register the command and return its handler — the user-facing entry point of AC4. */
function registeredHandler(runtime: Runtime): { handler: HandlerOpts["handler"]; pi: Record<string, unknown> } {
	const commands = new Map<string, HandlerOpts>();
	const pi = { registerCommand: (name: string, options: HandlerOpts) => commands.set(name, options) };
	registerBackfillCommand(pi as never, runtime);
	const entry = commands.get("om:backfill");
	if (!entry) throw new Error("om:backfill was not registered");
	return { handler: entry.handler, pi };
}

describe("/om:backfill — target selection (MANUAL ONLY, owner decision 09/11)", () => {
	it("registers on the pipeline", () => {
		const { handler } = registeredHandler(new Runtime());
		expect(typeof handler).toBe("function");
	});

	it("the command handler refuses while om is off and spawns nothing", async () => {
		vi.mocked(spawnWorker).mockResolvedValue({ code: 1, signal: null, stderr: "boom" });
		vi.mocked(readObserverResult).mockReturnValue({ observations: [] });
		const notifications: Array<{ message: string; level?: string }> = [];
		const branch = cliffBranch();
		const { handler } = registeredHandler(new Runtime()); // enabled defaults to false

		await handler("", {
			hasUI: true,
			ui: { notify: (message: string, level?: string) => notifications.push({ message, level }) },
			sessionManager: { getBranch: () => branch, getEntries: () => [] },
		});

		expect(notifications).toEqual([{ message: "om is off (use /om on to enable)", level: "info" }]);
		expect(spawnWorker).not.toHaveBeenCalled();
	});

	it("the command handler runs the manual pass once enabled (one attempt for the qualifying cliff)", async () => {
		vi.mocked(spawnWorker).mockResolvedValue({ code: 1, signal: null, stderr: "boom" });
		vi.mocked(readObserverResult).mockReturnValue({ observations: [] });
		const runtime = new Runtime();
		runtime.enabled = true;
		runtime.configLoaded = true;
		runtime.config.chunkTokens = 100;
		const branch = cliffBranch();
		const { handler } = registeredHandler(runtime);

		await handler("", {
			hasUI: true,
			ui: { notify: () => {} },
			sessionManager: { getBranch: () => branch, getEntries: () => [] },
		});
		await runtime.whenObserversIdle();

		expect(spawnWorker).toHaveBeenCalledTimes(1);
	});

	it("does nothing when there is no unresolved cliff (or no failed attempt behind one)", async () => {
		vi.mocked(spawnWorker).mockResolvedValue({ code: 0, signal: null, stderr: "" });
		vi.mocked(readObserverResult).mockReturnValue({ observations: [{ timestamp: "2026-05-02 10:00", content: "x" }] });

		// No cliff at all.
		expect(makeEnv({ branch: cliffBranch().filter((e) => e.id !== "cliff-6") }).appended).toEqual([]);

		// All-empty region: pendings exist but none is outcome "failed" — never re-observed.
		const emptyRegion = cliffBranch().map((e) =>
			e.id === "pending-6"
				? observationsPendingEntry("pending-6", { coversUpToId: "raw-6...", outcome: "empty", primaryAttempts: 2, fallbackAttempts: 3 })
				: e,
		);
		expect(makeEnv({ branch: emptyRegion }).appended).toEqual([]);
		// Nothing was spawned on either path.
		expect(spawnWorker).not.toHaveBeenCalled();
	});

	it("dispatches exactly ONE attempt for the qualifying cliff, sliced from the declaring tip to the cliff boundary", async () => {
		vi.mocked(spawnWorker).mockResolvedValue({ code: 1, signal: null, stderr: "boom" });
		vi.mocked(readObserverResult).mockReturnValue({ observations: [] });

		const env = makeEnv();
		await env.runtime.whenObserversIdle();

		expect(spawnWorker).toHaveBeenCalledTimes(1);
		// Preferred observer model (tier "primary"), via T2's spawn machinery.
		const argv = vi.mocked(buildWorkerArgv).mock.calls[0][0] as { model: { provider: string; id: string } };
		expect(argv.model).toEqual(DEFAULTS.models.observer);
		expect(vi.mocked(buildWorkerEnv).mock.calls[0][1]).toMatchObject({ tier: "primary" });
		// The slice covers ONLY the declared region: chunk 6 rides, chunks before raw-5... and
		// after raw-6... do not. Chunk text rides the piped stdin payload, never argv (a29adc56).
		const spawnOpts = vi.mocked(spawnWorker).mock.calls[0][0] as { argv: string[]; stdin: string };
		expect(spawnOpts.stdin).toContain("raw-6...".repeat(4));
		expect(spawnOpts.stdin).not.toContain("raw-5...".repeat(4));
		expect(spawnOpts.stdin).not.toContain("raw-7...".repeat(4));
		expect(spawnOpts.argv.join(" ")).not.toContain("raw-6...");
	});

	it("backfills EVERY qualifying cliff in branch order, one attempt each (one attempt per invocation)", async () => {
		// Two cliffed regions: hole at 6 (from tip end-of-5) and hole at 8 (from tip end-of-7),
		// both failed-outcome. Each retry truncates at ITS OWN boundary.
		const branch: TestEntry[] = [
			chunk("raw-1...", 400), chunk("raw-2...", 400), chunk("raw-3...", 400), chunk("raw-4...", 400),
			observationsRecordedEntry("om-4", { observations: [observation("2026-05-02T10:00:01")], coversUpToId: "raw-4..." }),
			chunk("raw-5...", 40),
			observationsPendingEntry("pending-5", { coversUpToId: "raw-5...", outcome: "failed", primaryAttempts: 2, fallbackAttempts: 3 }),
			chunk("raw-6...", 40),
			observationsRecordedEntry("om-6", { observations: [observation("2026-05-02T10:00:02")], coversUpToId: "raw-6..." }),
			chunk("raw-7...", 40),
			observationsPendingEntry("pending-7", { coversUpToId: "raw-7...", outcome: "failed", primaryAttempts: 2, fallbackAttempts: 3 }),
			chunk("raw-8...", 40),
			observationsCliffEntry("cliff-5", { coversUpToId: "raw-5...", fromId: "raw-4..." }),
			observationsCliffEntry("cliff-7", { coversUpToId: "raw-7...", fromId: "raw-6..." }),
		];
		vi.mocked(spawnWorker).mockResolvedValue({ code: 1, signal: null, stderr: "boom" });
		vi.mocked(readObserverResult).mockReturnValue({ observations: [] });

		const env = makeEnv({ branch });
		await env.runtime.whenObserversIdle();

		expect(spawnWorker).toHaveBeenCalledTimes(2);
		const stdinOf = (call: number) => String((vi.mocked(spawnWorker).mock.calls[call][0] as { stdin: string }).stdin);
		expect(stdinOf(0)).toContain("raw-5...".repeat(4));
		expect(stdinOf(0)).not.toContain("raw-6...".repeat(4));
		expect(stdinOf(1)).toContain("raw-7...".repeat(4));
		expect(stdinOf(1)).not.toContain("raw-8...".repeat(4));
	});
});

describe("/om:backfill — failure commits NOTHING durable (validator caps make attempt #6 unrepresentable)", () => {
	it("a failed attempt writes no pending marker, no recorded entry, and touches no dispatched marker", async () => {
		vi.mocked(spawnWorker).mockResolvedValue({ code: 1, signal: null, stderr: "boom" });
		vi.mocked(readObserverResult).mockReturnValue({ observations: [] });

		const env = makeEnv();
		await env.runtime.whenObserversIdle();

		expect(env.appended).toEqual([]); // the honest no-write shape
		// The in-memory auto-dispatch marker is untouched by a manual run.
		expect(env.runtime.dispatchedCoversUpToId).toBeUndefined();
		expect(env.runtime.lastWorkerError).toContain("boom");
	});

	it("a zero-observation success also commits nothing (an 'empty' pass is no agreement-earning content)", async () => {
		vi.mocked(spawnWorker).mockResolvedValue({ code: 0, signal: null, stderr: "" });
		vi.mocked(readObserverResult).mockReturnValue({ observations: [] });

		const env = makeEnv();
		await env.runtime.whenObserversIdle();

		expect(env.appended).toEqual([]);
		// And honestly, the region stays unresolved — the deriving state flips on NOTHING.
		expect(unresolvedCliffs(env.ctx.sessionManager.getBranch() as never)).toHaveLength(1);
	});
});

describe("/om:backfill — supersession (success flips every derived surface)", () => {
	it("success commits recorded at C == P: the cliff resolves by derivation and the prefix extends", async () => {
		vi.mocked(spawnWorker).mockResolvedValue({ code: 0, signal: null, stderr: "" });
		vi.mocked(readObserverResult).mockReturnValue({
			observations: [{ timestamp: "not-a-timestamp", content: "backfilled era note" }],
		});

		const env = makeEnv();
		await env.runtime.whenObserversIdle();

		expect(env.appended).toEqual([
			{
				customType: "om.observations.recorded",
				data: { observations: [{ timestamp: ERA_BASE, content: "backfilled era note", tokenCount: expect.any(Number) }], coversUpToId: "raw-6..." },
			},
		]);
		// Era-correct anchoring: the committed observation's timestamp is derived from the
		// hole's LAST source entry (raw-6..., 2026-05-02T11:30:00.000Z local), so it sorts in
		// its historical era — not the commit-era tip.
		const recorded = (env.appended[0].data as { observations: Array<{ timestamp: string }> }).observations;
		expect(recorded[0].timestamp).toBe(ERA_BASE);

		const branch = env.ctx.sessionManager.getBranch() as never;
		// Resolution is branch-derived: the recorded marker exact-covers the declaration.
		expect(unresolvedCliffs(branch)).toEqual([]);
		// The prefix extends past the formerly-holed region (through the later markers).
		expect(coveredPrefix(branch)).toEqual({ tipId: "raw-8...", tipIndex: 10 });
	});
});
