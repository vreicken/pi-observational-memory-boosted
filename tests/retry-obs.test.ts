import { describe, expect, it, vi, beforeEach } from "vitest";

// The retry command spawns subprocesses; everything here pins the MANUAL dispatch and its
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
// Spy on the real selectSourceSlice (everything else in the ledger stays real) to pin the
// chunkTokens slice budget still being passed through (AC6 — only the attempt cap is bypassed).
vi.mock("../src/ledger/index.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/ledger/index.js")>();
	return { ...actual, selectSourceSlice: vi.fn(actual.selectSourceSlice) };
});

import { spawnWorker, buildWorkerArgv, buildWorkerEnv } from "../src/spawn/launch.js";
import { readObserverResult, readWorkerCost } from "../src/spawn/runs.js";
import { selectSourceSlice } from "../src/ledger/index.js";
import { evaluateRetryObs, registerRetryObsCommand } from "../src/commands/retry-obs.js";
import { DEFAULTS } from "../src/config.js";
import { coveredPrefix } from "../src/ledger/index.js";
import { Runtime } from "../src/runtime.js";
import type { TestEntry } from "./fixtures/session.js";
import {
	observation,
	observationsPendingEntry,
	observationsRecordedEntry,
	textCustomMessage,
} from "./fixtures/session.js";

/** One ~10-token source entry (default) or `chars/4`-token chunk. */
function chunk(id: string, chars = 40): TestEntry {
	return textCustomMessage(id, id.repeat(Math.round(chars / id.length)));
}

function failedPending(id: string, coversUpToId: string): TestEntry {
	return observationsPendingEntry(id, { coversUpToId, outcome: "failed", primaryAttempts: 2, fallbackAttempts: 3 });
}

function emptyPending(id: string, coversUpToId: string): TestEntry {
	return observationsPendingEntry(id, { coversUpToId, outcome: "empty", primaryAttempts: 2, fallbackAttempts: 3 });
}

/** One failed boundary (raw-1), one all-empty boundary (raw-2), one failed boundary (raw-3). */
function mixedOutcomeBranch(): TestEntry[] {
	return [
		chunk("raw-1...", 40),
		failedPending("pending-1", "raw-1..."),
		chunk("raw-2...", 40),
		emptyPending("pending-2", "raw-2..."),
		chunk("raw-3...", 40),
		failedPending("pending-3", "raw-3..."),
	];
}

/** AC7's pinned catch-22 shape: failed boundary at the branch HEAD + recorded markers behind it. */
function headHoleBranch(): TestEntry[] {
	return [
		chunk("raw-1...", 40),
		failedPending("pending-1", "raw-1..."),
		chunk("raw-2...", 40),
		observationsRecordedEntry("om-2", { observations: [observation("2026-05-02T10:00:02")], coversUpToId: "raw-2..." }),
		chunk("raw-3...", 40),
		observationsRecordedEntry("om-3", { observations: [observation("2026-05-02T10:00:03")], coversUpToId: "raw-3..." }),
	];
}

/** Two failed boundaries (raw-5, raw-7) with an already-covered recorded marker between them. */
function twoFailedBranch(): TestEntry[] {
	return [
		chunk("raw-1...", 400), chunk("raw-2...", 400), chunk("raw-3...", 400), chunk("raw-4...", 400),
		observationsRecordedEntry("om-4", { observations: [observation("2026-05-02T10:00:01")], coversUpToId: "raw-4..." }),
		chunk("raw-5...", 40),
		failedPending("pending-5", "raw-5..."),
		chunk("raw-6...", 40),
		observationsRecordedEntry("om-6", { observations: [observation("2026-05-02T10:00:02")], coversUpToId: "raw-6..." }),
		chunk("raw-7...", 40),
		failedPending("pending-7", "raw-7..."),
		chunk("raw-8...", 40),
	];
}

/** One boundary attempted three times across both tiers — several pending markers, one covers id. */
function multiAttemptBranch(): TestEntry[] {
	return [
		chunk("raw-1...", 40),
		observationsPendingEntry("pending-1a", {
			coversUpToId: "raw-1...",
			outcome: "failed",
			primaryAttempts: 1,
			fallbackAttempts: 0,
		}),
		observationsPendingEntry("pending-1b", {
			coversUpToId: "raw-1...",
			outcome: "failed",
			primaryAttempts: 2,
			fallbackAttempts: 1,
		}),
		observationsPendingEntry("pending-1c", {
			coversUpToId: "raw-1...",
			outcome: "failed",
			primaryAttempts: 2,
			fallbackAttempts: 3,
		}),
		chunk("raw-2...", 40),
	];
}

/** One boundary whose EARLIER marker is `"failed"` and whose LATEST marker is `"empty"`. */
function failedThenEmptyBranch(): TestEntry[] {
	return [
		chunk("raw-1...", 40),
		observationsPendingEntry("pending-1a", {
			coversUpToId: "raw-1...",
			outcome: "failed",
			primaryAttempts: 2,
			fallbackAttempts: 1,
		}),
		observationsPendingEntry("pending-1b", {
			coversUpToId: "raw-1...",
			outcome: "empty",
			primaryAttempts: 2,
			fallbackAttempts: 2,
		}),
		chunk("raw-2...", 40),
	];
}

/** The same shape the other way round: latest `"failed"`, earlier `"empty"`. */
function emptyThenFailedBranch(): TestEntry[] {
	return [
		chunk("raw-1...", 40),
		observationsPendingEntry("pending-1a", {
			coversUpToId: "raw-1...",
			outcome: "empty",
			primaryAttempts: 2,
			fallbackAttempts: 1,
		}),
		observationsPendingEntry("pending-1b", {
			coversUpToId: "raw-1...",
			outcome: "failed",
			primaryAttempts: 2,
			fallbackAttempts: 2,
		}),
		chunk("raw-2...", 40),
	];
}

type Env = {
	runtime: Runtime;
	pi: { appendEntry: (customType: string, data?: unknown) => void } & Record<string, unknown>;
	ctx: {
		hasUI: boolean;
		ui: { notify: (message: string, level?: "info" | "warning" | "error") => void };
		sessionManager: { getBranch: () => TestEntry[]; getEntries: () => TestEntry[] };
	};
	appended: Array<{ customType: string; data?: unknown }>;
	notifications: Array<{ message: string; level?: string }>;
};

function makeEnv(
	overrides: { branch?: TestEntry[]; options?: { includeEmpty?: boolean; targetId?: string } } = {},
): Env {
	const runtime = new Runtime();
	runtime.enabled = true;
	runtime.configLoaded = true;
	runtime.config.chunkTokens = 100;

	const branch = overrides.branch ?? twoFailedBranch();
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
	const notifications: Array<{ message: string; level?: string }> = [];
	const ctx = {
		hasUI: true,
		ui: { notify: (message: string, level?: string) => notifications.push({ message, level }) },
		sessionManager: { getBranch: () => branch, getEntries: () => [] },
	};

	evaluateRetryObs(pi as never, runtime, ctx as never, { includeEmpty: false, ...overrides.options });

	return { runtime, pi: pi as never, ctx: ctx as never, appended, notifications };
}

beforeEach(() => {
	vi.clearAllMocks(); // mockClear — keeps the real selectSourceSlice implementation wired by the factory
	vi.mocked(readWorkerCost).mockReturnValue(undefined);
});

type HandlerOpts = { description?: string; handler: (args: string, ctx: unknown) => Promise<void> };

/** Register the command and return its handler — the user-facing entry point. */
function registeredHandler(
	runtime: Runtime,
): { handler: HandlerOpts["handler"]; pi: Record<string, unknown> } {
	const commands = new Map<string, HandlerOpts>();
	const pi = { registerCommand: (name: string, options: HandlerOpts) => commands.set(name, options) };
	registerRetryObsCommand(pi as never, runtime);
	const entry = commands.get("om:retry-obs");
	if (!entry) throw new Error("om:retry-obs was not registered");
	return { handler: entry.handler, pi };
}

describe("/om:retry-obs — target selection", () => {
	it("registers on the pipeline", () => {
		const { handler } = registeredHandler(new Runtime());
		expect(typeof handler).toBe("function");
	});

	it("the command handler refuses while om is off and spawns nothing", async () => {
		vi.mocked(spawnWorker).mockResolvedValue({ code: 1, signal: null, stderr: "boom" });
		vi.mocked(readObserverResult).mockReturnValue({ observations: [] });
		const notifications: Array<{ message: string; level?: string }> = [];
		const branch = twoFailedBranch();
		const { handler } = registeredHandler(new Runtime()); // enabled defaults to false

		await handler("", {
			hasUI: true,
			ui: { notify: (message: string, level?: string) => notifications.push({ message, level }) },
			sessionManager: { getBranch: () => branch, getEntries: () => [] },
		});

		expect(notifications).toEqual([{ message: "om is off (use /om on to enable)", level: "info" }]);
		expect(spawnWorker).not.toHaveBeenCalled();
	});

	it("retries EVERY failed boundary in branch order when invoked with no args", async () => {
		vi.mocked(spawnWorker).mockResolvedValue({ code: 1, signal: null, stderr: "boom" });
		vi.mocked(readObserverResult).mockReturnValue({ observations: [] });

		const env = makeEnv();
		await env.runtime.whenObserversIdle();

		expect(spawnWorker).toHaveBeenCalledTimes(2);
		// Preferred observer model (tier "primary"), via T2's spawn machinery.
		const argv = vi.mocked(buildWorkerArgv).mock.calls[0][0] as { model: { provider: string; id: string } };
		expect(argv.model).toEqual(DEFAULTS.models.observer);
		expect(vi.mocked(buildWorkerEnv).mock.calls[0][1]).toMatchObject({ tier: "primary" });
	});

	it("does nothing when there is no failed boundary", async () => {
		vi.mocked(spawnWorker).mockResolvedValue({ code: 0, signal: null, stderr: "" });
		vi.mocked(readObserverResult).mockReturnValue({ observations: [{ timestamp: "2026-05-02 10:00", content: "x" }] });

		// Recorded-only branch: nothing pending at all.
		const noPendings = headHoleBranch().filter((e) => e.id !== "pending-1");
		expect(makeEnv({ branch: noPendings }).appended).toEqual([]);

		// All-empty boundaries: latest outcome "empty" — excluded by default.
		const emptyOnly: TestEntry[] = [
			chunk("raw-1...", 40),
			emptyPending("pending-1", "raw-1..."),
		];
		expect(makeEnv({ branch: emptyOnly }).appended).toEqual([]);

		expect(spawnWorker).not.toHaveBeenCalled();
	});
});

describe("/om:retry-obs — span anchoring (no cliff prerequisite)", () => {
	it("anchors each region at the previous selected boundary (head for the first) and truncates at its own boundary", async () => {
		vi.mocked(spawnWorker).mockResolvedValue({ code: 1, signal: null, stderr: "boom" });
		vi.mocked(readObserverResult).mockReturnValue({ observations: [] });

		const env = makeEnv();
		await env.runtime.whenObserversIdle();

		expect(spawnWorker).toHaveBeenCalledTimes(2);
		// Region 1 starts at the branch head and ends at raw-5... (the anchor range spans the
		// already-covered raw-1..4 too — accepted waste per the approved design).
		const stdinOf = (call: number) => String((vi.mocked(spawnWorker).mock.calls[call][0] as { stdin: string }).stdin);
		expect(stdinOf(0)).toContain("raw-5...".repeat(4));
		expect(stdinOf(0)).not.toContain("raw-7...".repeat(4));
		expect(stdinOf(0)).not.toContain("raw-8...".repeat(4));
		// Region 2 starts just after raw-5... and ends at raw-7....
		expect(stdinOf(1)).toContain("raw-6...".repeat(4));
		expect(stdinOf(1)).toContain("raw-7...".repeat(4));
		expect(stdinOf(1)).not.toContain("raw-5...".repeat(4));
		expect(stdinOf(1)).not.toContain("raw-8...".repeat(4));
		// Chunk text rides the piped stdin payload, never argv (a29adc56).
		const argvOf = (call: number) => (vi.mocked(spawnWorker).mock.calls[call][0] as { argv: string[] }).argv;
		expect(argvOf(0).join(" ")).not.toContain("raw-5...");
	});

	it("the chunkTokens slice budget is still passed through to selectSourceSlice (only the attempt cap is bypassed)", async () => {
		vi.mocked(spawnWorker).mockResolvedValue({ code: 1, signal: null, stderr: "boom" });
		vi.mocked(readObserverResult).mockReturnValue({ observations: [] });

		const env = makeEnv({ options: { targetId: "raw-7..." } });
		await env.runtime.whenObserversIdle();

		expect(selectSourceSlice).toHaveBeenCalled();
		for (const call of vi.mocked(selectSourceSlice).mock.calls) {
			// (branch, startId, chunkTokens, endAnchorId) — the configured budget, never ∞.
			expect(call[2]).toBe(env.runtime.config.chunkTokens);
		}
	});
});

describe("/om:retry-obs — latest-attempt selection, repeated markers, stale boundaries", () => {
	it("collapses a boundary's repeated attempt markers into ONE region", async () => {
		vi.mocked(spawnWorker).mockResolvedValue({ code: 1, signal: null, stderr: "boom" });
		vi.mocked(readObserverResult).mockReturnValue({ observations: [] });

		// Three pending markers share covers id raw-1... (one per attempt, both tiers). The
		// boundary is still ONE hole — a region per marker would spawn three workers.
		const env = makeEnv({ branch: multiAttemptBranch() });
		await env.runtime.whenObserversIdle();

		expect(spawnWorker).toHaveBeenCalledTimes(1);
		const anchors = vi.mocked(selectSourceSlice).mock.calls.map((call) => [call[1], call[3]]);
		expect(anchors).toEqual([[undefined, "raw-1..."]]);
	});

	it("the LATEST marker decides eligibility, in both directions", async () => {
		vi.mocked(spawnWorker).mockResolvedValue({ code: 1, signal: null, stderr: "boom" });
		vi.mocked(readObserverResult).mockReturnValue({ observations: [] });

		// failed → empty: the boundary's latest outcome is "empty", so the default filter
		// excludes it. A `some(failed)` selection would dispatch anyway.
		expect(makeEnv({ branch: failedThenEmptyBranch() }).appended).toEqual([]);
		expect(spawnWorker).not.toHaveBeenCalled();

		// empty → failed: the latest outcome is "failed", so it IS retried. A `some(empty)`
		// exclusion would skip it.
		const retried = makeEnv({ branch: emptyThenFailedBranch() });
		await retried.runtime.whenObserversIdle();
		expect(spawnWorker).toHaveBeenCalledTimes(1);
		expect(vi.mocked(selectSourceSlice).mock.calls.at(-1)?.[3]).toBe("raw-1...");
	});

	it("skips a stale/foreign boundary whose covers id is not on the branch, without disturbing the next region's anchor", async () => {
		vi.mocked(spawnWorker).mockResolvedValue({ code: 1, signal: null, stderr: "boom" });
		vi.mocked(readObserverResult).mockReturnValue({ observations: [] });

		const staleBranch: TestEntry[] = [
			chunk("raw-1...", 40),
			failedPending("pending-gone", "gone-1..."), // covers id unresolvable — nothing to anchor on
			failedPending("pending-1", "raw-1..."),
		];
		const env = makeEnv({ branch: staleBranch });
		await env.runtime.whenObserversIdle();

		expect(spawnWorker).toHaveBeenCalledTimes(1);
		// The skipped boundary never becomes an anchor: the live region still starts at the
		// branch head (undefined), not at the unresolvable id.
		expect(vi.mocked(selectSourceSlice).mock.calls.map((call) => [call[1], call[3]])).toEqual([[undefined, "raw-1..."]]);
		expect(env.notifications.map((n) => n.message).join(" ")).not.toContain("gone-1...");
	});

	it("warns and dispatches nothing for a boundary with no selectable raw slice", async () => {
		vi.mocked(spawnWorker).mockResolvedValue({ code: 1, signal: null, stderr: "boom" });
		vi.mocked(readObserverResult).mockReturnValue({ observations: [] });

		// A pending whose boundary is a LEDGER entry (not a source entry) and whose branch holds
		// no source entries at all: the anchored slice comes back empty. Nothing to re-observe.
		const degenerate: TestEntry[] = [
			observationsRecordedEntry("om-x", { observations: [observation("2026-05-02T10:00:01")], coversUpToId: "raw-0..." }),
			failedPending("pending-x", "om-x"),
		];
		const env = makeEnv({ branch: degenerate });
		await env.runtime.whenObserversIdle();

		expect(spawnWorker).not.toHaveBeenCalled();
		expect(env.appended).toEqual([]);
		expect(env.notifications).toEqual([
			{ message: "om: retry skipped for om-x — no selectable raw slice", level: "warning" },
		]);
	});
});

describe("/om:retry-obs — empty regions (owner decision 1)", () => {
	it("excludes all-empty regions by default", async () => {
		vi.mocked(spawnWorker).mockResolvedValue({ code: 1, signal: null, stderr: "boom" });
		vi.mocked(readObserverResult).mockReturnValue({ observations: [] });

		const env = makeEnv({ branch: mixedOutcomeBranch() });
		await env.runtime.whenObserversIdle();

		expect(spawnWorker).toHaveBeenCalledTimes(2);
		// Regions raw-1... and raw-3... — the empty boundary raw-2... is never a region end.
		const stdinOf = (call: number) => String((vi.mocked(spawnWorker).mock.calls[call][0] as { stdin: string }).stdin);
		expect(stdinOf(0)).toContain("raw-1...".repeat(4));
		expect(stdinOf(1)).toContain("raw-3...".repeat(4));
		const endAnchors = vi.mocked(selectSourceSlice).mock.calls.map((call) => call[3]);
		expect(endAnchors).toEqual(["raw-1...", "raw-3..."]);
	});

	it("includes all-empty regions only with an explicit --include-empty flag", async () => {
		vi.mocked(spawnWorker).mockResolvedValue({ code: 1, signal: null, stderr: "boom" });
		vi.mocked(readObserverResult).mockReturnValue({ observations: [] });

		const env = makeEnv({ branch: mixedOutcomeBranch(), options: { includeEmpty: true } });
		await env.runtime.whenObserversIdle();

		expect(spawnWorker).toHaveBeenCalledTimes(3);
		const stdinOf = (call: number) => String((vi.mocked(spawnWorker).mock.calls[call][0] as { stdin: string }).stdin);
		expect(stdinOf(0)).toContain("raw-1...".repeat(4));
		expect(stdinOf(1)).toContain("raw-2...".repeat(4));
		expect(stdinOf(2)).toContain("raw-3...".repeat(4));
	});
});

describe("/om:retry-obs — targeting arg (owner decision 3)", () => {
	it("targets exactly one region when given a qualifying covers id", async () => {
		vi.mocked(spawnWorker).mockResolvedValue({ code: 1, signal: null, stderr: "boom" });
		vi.mocked(readObserverResult).mockReturnValue({ observations: [] });

		const env = makeEnv({ options: { targetId: "raw-7..." } });
		await env.runtime.whenObserversIdle();

		expect(spawnWorker).toHaveBeenCalledTimes(1);
		const stdin = String((vi.mocked(spawnWorker).mock.calls[0][0] as { stdin: string }).stdin);
		expect(stdin).toContain("raw-6...".repeat(4));
		expect(stdin).toContain("raw-7...".repeat(4));
		expect(stdin).not.toContain("raw-5...".repeat(4));
	});

	it("composes the flag with the arg: --include-empty widens eligibility, the arg narrows targets", async () => {
		vi.mocked(spawnWorker).mockResolvedValue({ code: 1, signal: null, stderr: "boom" });
		vi.mocked(readObserverResult).mockReturnValue({ observations: [] });

		const env = makeEnv({ branch: mixedOutcomeBranch(), options: { includeEmpty: true, targetId: "raw-2..." } });
		await env.runtime.whenObserversIdle();

		expect(spawnWorker).toHaveBeenCalledTimes(1);
		// The targeted empty region keeps its geometry: start after the previous selected
		// boundary (raw-1...), end at its own boundary (raw-2...).
		const stdin = String((vi.mocked(spawnWorker).mock.calls[0][0] as { stdin: string }).stdin);
		expect(stdin).toContain("raw-2...".repeat(4));
		expect(stdin).not.toContain("raw-1...".repeat(4));
		expect(stdin).not.toContain("raw-3...".repeat(4));
	});

	it("parses `--include-empty` through the command handler, alone and composed with a target id", async () => {
		vi.mocked(spawnWorker).mockResolvedValue({ code: 1, signal: null, stderr: "boom" });
		vi.mocked(readObserverResult).mockReturnValue({ observations: [] });

		const branch = mixedOutcomeBranch();
		const runtime = new Runtime();
		runtime.enabled = true;
		runtime.configLoaded = true;
		runtime.config.chunkTokens = 100;
		const { handler } = registeredHandler(runtime);
		const ctxLike = {
			hasUI: true,
			ui: { notify: () => {} },
			sessionManager: { getBranch: () => branch, getEntries: () => [] },
		};

		// The raw argument string is the only user-facing surface: the flag must parse there.
		await handler("--include-empty", ctxLike);
		await runtime.whenObserversIdle();
		expect(spawnWorker).toHaveBeenCalledTimes(3);

		// Flag + arg compose: the flag widens eligibility to the empty boundary, the arg
		// narrows the target set to it.
		vi.mocked(spawnWorker).mockClear();
		vi.mocked(selectSourceSlice).mockClear();
		await handler("raw-2... --include-empty", ctxLike);
		await runtime.whenObserversIdle();
		expect(spawnWorker).toHaveBeenCalledTimes(1);
		expect(vi.mocked(selectSourceSlice).mock.calls.map((call) => call[3])).toEqual(["raw-2..."]);
	});

	it("an unknown/unresolvable id notifies and dispatches nothing", async () => {
		vi.mocked(spawnWorker).mockResolvedValue({ code: 1, signal: null, stderr: "boom" });
		vi.mocked(readObserverResult).mockReturnValue({ observations: [] });
		const notifications: Array<{ message: string; level?: string }> = [];

		const branch = twoFailedBranch();
		const runtime = new Runtime();
		runtime.enabled = true;
		runtime.configLoaded = true;
		runtime.config.chunkTokens = 100;
		const { handler } = registeredHandler(runtime);

		await handler("raw-9...", {
			hasUI: true,
			ui: { notify: (message: string, level?: string) => notifications.push({ message, level }) },
			sessionManager: { getBranch: () => branch, getEntries: () => [] },
		});
		await runtime.whenObserversIdle();

		expect(spawnWorker).not.toHaveBeenCalled();
		expect(notifications).toHaveLength(1);
		expect(notifications[0].message).toContain("raw-9...");
		expect(notifications[0].level).toBe("info");
	});
});

describe("/om:retry-obs — failure commits NOTHING durable", () => {
	it("a failed attempt writes no pending marker, no recorded entry, and touches no dispatched marker", async () => {
		vi.mocked(spawnWorker).mockResolvedValue({ code: 1, signal: null, stderr: "boom" });
		vi.mocked(readObserverResult).mockReturnValue({ observations: [] });

		const env = makeEnv();
		await env.runtime.whenObserversIdle();

		expect(env.appended).toEqual([]); // the honest no-write shape — the "sixth attempt" stays unrepresentable
		expect(env.runtime.dispatchedCoversUpToId).toBeUndefined(); // the auto-dispatch marker is untouched
		expect(env.runtime.lastWorkerError).toContain("boom");
	});

	it("a zero-observation success also commits nothing", async () => {
		vi.mocked(spawnWorker).mockResolvedValue({ code: 0, signal: null, stderr: "" });
		vi.mocked(readObserverResult).mockReturnValue({ observations: [] });

		const env = makeEnv();
		await env.runtime.whenObserversIdle();

		expect(env.appended).toEqual([]);
	});
});

describe("/om:retry-obs — success resolves the hole by exact cover", () => {
	it("success commits recorded at C == P: the pending resolves by derivation and the prefix extends", async () => {
		vi.mocked(spawnWorker).mockResolvedValue({ code: 0, signal: null, stderr: "" });
		vi.mocked(readObserverResult).mockReturnValue({
			observations: [{ timestamp: "not-a-timestamp", content: "retried era note" }],
		});

		const env = makeEnv({ options: { targetId: "raw-7..." } });
		await env.runtime.whenObserversIdle();

		expect(env.appended).toEqual([
			{
				customType: "om.observations.recorded",
				data: { observations: [{ timestamp: expect.any(String), content: "retried era note", tokenCount: expect.any(Number) }], coversUpToId: "raw-7..." },
			},
		]);
		expect(env.runtime.dispatchedCoversUpToId).toBeUndefined();
	});
});

describe("/om:retry-obs — the catch-22 regression (AC7)", () => {
	it("a retry success at a failed HEAD boundary chains coveredPrefix through the stranded recorded markers", async () => {
		// Before the retry: the head pending blocks everything — tip = −1 even though recorded
		// markers cover raw-2... and raw-3....
		expect(coveredPrefix(headHoleBranch() as never)).toEqual({ tipId: undefined, tipIndex: -1 });

		vi.mocked(spawnWorker).mockResolvedValue({ code: 0, signal: null, stderr: "" });
		vi.mocked(readObserverResult).mockReturnValue({
			observations: [{ timestamp: "not-a-timestamp", content: "head-hole era note" }],
		});

		const env = makeEnv({ branch: headHoleBranch() });
		await env.runtime.whenObserversIdle();

		// One attempt at the head boundary, committed at C == P.
		expect(spawnWorker).toHaveBeenCalledTimes(1);
		expect(env.appended).toHaveLength(1);
		expect((env.appended[0].data as { coversUpToId: string }).coversUpToId).toBe("raw-1...");

		// The tip now chains through BOTH stranded recorded markers — no longer tip −1.
		const branch = env.ctx.sessionManager.getBranch() as never;
		expect(coveredPrefix(branch)).toEqual({ tipId: "raw-3...", tipIndex: 4 });
	});
});
