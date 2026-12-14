import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CompactOptions, ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

// consolidator-trigger spawns a worker subprocess; the command handler's contract is only that
// it calls the trigger after lowering the threshold, so swap it for a spy.
vi.mock("../src/hooks/consolidator-trigger.js", () => ({
	evaluateConsolidatorTrigger: vi.fn(),
}));

// reconnect-providers' scan hits the real pi resolver and the real agent dir — swap the
// IMPURE pieces of the scan module for stubs, but keep the pure path-math helpers REAL:
// the command's dedupe/no-op branches are exactly where the QA regression lived, so they
// must run against the real merge/filter logic, not a mock of it.
vi.mock("../src/providers/scan.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/providers/scan.js")>();
	return {
		...actual,
		scanProviderCandidates: vi.fn(),
		readGlobalWorkerExtensions: vi.fn((): string[] => []),
		readProjectWorkerExtensions: vi.fn((): string[] => []),
		writeGlobalWorkerExtensions: vi.fn(
			(_agentDir: string, additions: readonly string[]): { existing: string[]; merged: string[] } => ({
				existing: [],
				merged: [...additions],
			}),
		),
		mergeWorkerExtensions: vi.fn(actual.mergeWorkerExtensions),
		filterUnseenEntries: vi.fn(actual.filterUnseenEntries),
		describeCandidate: vi.fn(actual.describeCandidate),
		formatHitFiles: vi.fn(() => "hits"),
	};
});

import { registerCompactCommand } from "../src/commands/compact.js";
import { registerConsolidateCommand } from "../src/commands/consolidate.js";
import { registerReconnectProvidersCommand } from "../src/commands/reconnect-providers.js";
import { registerStatusCommand } from "../src/commands/status.js";
import { evaluateConsolidatorTrigger } from "../src/hooks/consolidator-trigger.js";
import { scanProviderCandidates, writeGlobalWorkerExtensions, readGlobalWorkerExtensions, readProjectWorkerExtensions, type ProviderCandidate } from "../src/providers/scan.js";
import { Runtime } from "../src/runtime.js";
import { assistantToolCallMessage, observation, observationsCliffEntry, observationsPendingEntry, observationsRecordedEntry, rawMessage, contextEditEntry, toolResultMessage, type TestEntry } from "./fixtures/session.js";

type Notification = { message: string; level?: "info" | "warning" | "error" };
type UIStub = {
	notify: (message: string, level?: "info" | "warning" | "error") => void;
	setStatus: () => void;
	setWidget: () => void;
	theme: { fg: (_color: string, text: string) => string };
};
type CtxStub = {
	hasUI: boolean;
	cwd: string;
	ui: UIStub;
	sessionManager: { getBranch: () => unknown[]; getEntries: () => unknown[]; getSessionId: () => string };
	getContextUsage?: () => { tokens: number | null } | undefined;
	compact?: (options?: CompactOptions) => void;
};
type CommandOpts = { description?: string; handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> };

function makePi(): { pi: ExtensionAPI; commands: Map<string, CommandOpts> } {
	const commands = new Map<string, CommandOpts>();
	const pi = {
		registerCommand: (name: string, options: CommandOpts) => {
			commands.set(name, options);
		},
	} as unknown as ExtensionAPI;
	return { pi, commands };
}

function makeCtx(overrides: Partial<CtxStub> = {}): { ctx: CtxStub; notifications: Notification[] } {
	const notifications: Notification[] = [];
	const base: CtxStub = {
		hasUI: true,
		cwd: "/proj",
		ui: {
			notify: (message, level) => notifications.push({ message, level }),
			setStatus: () => {},
			setWidget: () => {},
			theme: { fg: (_color, text) => text },
		},
		sessionManager: {
			getBranch: () => [],
			getEntries: () => [],
			getSessionId: () => "sess-1",
		},
	};
	return { ctx: { ...base, ...overrides }, notifications };
}

function commandHandler(commands: Map<string, CommandOpts>, name: string): CommandOpts {
	const entry = commands.get(name);
	if (!entry) throw new Error(`command ${name} was not registered`);
	return entry;
}

describe("registerCompactCommand", () => {
	// A non-empty block precondition: the emptiness pre-check (no covered boundary, no cliff,
	// no journey, no map → refuse) must not fire on the ordinary compaction-path tests, so each
	// runtime gets a temp memory root holding a JOURNEY.md. Refusal itself has its own tests.
	function memoryRootWithJourney(runtime: Runtime): void {
		const root = mkdtempSync(join(tmpdir(), "om-compact-"));
		createdCompactRoots.push(root);
		runtime.memoryRoot = join(root, ".memory", "sess-1");
		mkdirSync(runtime.memoryRoot, { recursive: true });
		writeFileSync(join(runtime.memoryRoot, "JOURNEY.md"), "project journey placeholder", "utf-8");
	}
	const createdCompactRoots: string[] = [];
	afterEach(() => {
		for (const root of createdCompactRoots) rmSync(root, { recursive: true, force: true });
		createdCompactRoots.length = 0;
	});

	it("notifies and returns when om is disabled", async () => {
		const { pi, commands } = makePi();
		const runtime = new Runtime();
		registerCompactCommand(pi, runtime);
		const { ctx, notifications } = makeCtx();

		await commandHandler(commands, "om:compact").handler("", ctx as unknown as ExtensionCommandContext);

		expect(notifications).toEqual([{ message: "om is off (use /om on to enable)", level: "info" }]);
		expect(runtime.compactInFlight).toBe(false);
	});

	it("notifies and returns without compacting when one is already in flight", async () => {
		const { pi, commands } = makePi();
		const runtime = new Runtime();
		runtime.enabled = true;
		memoryRootWithJourney(runtime);
		runtime.compactInFlight = true;
		registerCompactCommand(pi, runtime);
		let compacted = false;
		const { ctx, notifications } = makeCtx({ compact: () => (compacted = true) });

		await commandHandler(commands, "om:compact").handler("", ctx as unknown as ExtensionCommandContext);

		expect(notifications).toEqual([{ message: "om: compaction already in progress", level: "warning" }]);
		expect(compacted).toBe(false);
	});

	it("raises the in-flight guard, notifies, and clears it on completion", async () => {
		const { pi, commands } = makePi();
		const runtime = new Runtime();
		runtime.enabled = true;
		memoryRootWithJourney(runtime);
		registerCompactCommand(pi, runtime);
		let options: CompactOptions | undefined;
		const { ctx, notifications } = makeCtx({ compact: (o) => (options = o) });

		await commandHandler(commands, "om:compact").handler("", ctx as unknown as ExtensionCommandContext);

		expect(runtime.compactInFlight).toBe(true);
		expect(notifications).toEqual([{ message: "om: compacting (waiting for in-flight observers)…", level: "info" }]);
		expect(options).toBeDefined();

		options!.onComplete?.({} as never);
		expect(runtime.compactInFlight).toBe(false);
		expect(notifications.at(-1)).toEqual({ message: "om: compaction complete", level: "info" });
	});

	it("clears the guard and surfaces a non-cancel error", async () => {
		const { pi, commands } = makePi();
		const runtime = new Runtime();
		runtime.enabled = true;
		memoryRootWithJourney(runtime);
		registerCompactCommand(pi, runtime);
		let options: CompactOptions | undefined;
		const { ctx, notifications } = makeCtx({ compact: (o) => (options = o) });

		await commandHandler(commands, "om:compact").handler("", ctx as unknown as ExtensionCommandContext);
		options!.onError?.(new Error("boom"));

		expect(runtime.compactInFlight).toBe(false);
		expect(notifications.at(-1)).toEqual({ message: "om: boom", level: "error" });
	});

	it("treats a cancelled compaction as silent", async () => {
		const { pi, commands } = makePi();
		const runtime = new Runtime();
		runtime.enabled = true;
		memoryRootWithJourney(runtime);
		registerCompactCommand(pi, runtime);
		let options: CompactOptions | undefined;
		const { ctx, notifications } = makeCtx({ compact: (o) => (options = o) });

		await commandHandler(commands, "om:compact").handler("", ctx as unknown as ExtensionCommandContext);
		const before = notifications.length;
		options!.onError?.(new Error("Compaction cancelled"));

		expect(runtime.compactInFlight).toBe(false);
		expect(notifications.length).toBe(before);
	});

	it("does NOT refuse when a canonical unit is already observed — the scan's coverage proxy is live", async () => {
		// The re-based pre-check (AC 6): a recorded marker at a canonical unit end means the
		// projection WOULD hold observations — even with an empty memory root (no journey, no map).
		const { pi, commands } = makePi();
		const runtime = new Runtime();
		runtime.enabled = true;
		const root = mkdtempSync(join(tmpdir(), "om-compact-observed-"));
		createdCompactRoots.push(root);
		runtime.memoryRoot = join(root, ".memory", "sess-1");
		registerCompactCommand(pi, runtime);
		let compacted = false;
		const branch: TestEntry[] = [
			rawMessage("u1", "a turn"),
			toolResultMessage("t1", "done"),
			observationsRecordedEntry("om-1", { observations: [observation("2026-05-02T10:00:00")], coversUpToId: "t1" }),
			rawMessage("u2", "another turn"),
			toolResultMessage("t2", "also done"),
			observationsRecordedEntry("om-2", { observations: [observation("2026-05-02T10:01:00")], coversUpToId: "t2" }),
		];
		const { ctx, notifications } = makeCtx({
			compact: () => (compacted = true),
			sessionManager: { getBranch: () => branch, getEntries: () => branch, getSessionId: () => "sess-1" },
			getContextUsage: () => ({ tokens: 40_000 }),
			model: { contextWindow: 128_000 },
		} as Partial<CtxStub>);

		await commandHandler(commands, "om:compact").handler("", ctx as unknown as ExtensionCommandContext);

		expect(compacted).toBe(true);
		expect(notifications.filter((n) => n.level === "warning")).toEqual([]);
	});

	it("refuses without invoking ctx.compact when the block would render empty", async () => {
		// No covered boundary, no cliff, no journey, no map → the hook would veto after the
		// observer wait; the command pre-checks (cheap, approximate) and refuses outright.
		const { pi, commands } = makePi();
		const runtime = new Runtime();
		runtime.enabled = true;
		const root = mkdtempSync(join(tmpdir(), "om-compact-refuse-"));
		createdCompactRoots.push(root);
		runtime.memoryRoot = join(root, ".memory", "sess-1"); // empty — no journey
		registerCompactCommand(pi, runtime);
		let compacted = false;
		const { ctx, notifications } = makeCtx({
			compact: () => (compacted = true),
			getContextUsage: () => ({ tokens: 40_000 }),
			model: { contextWindow: 128_000 },
		} as Partial<CtxStub>);

		await commandHandler(commands, "om:compact").handler("", ctx as unknown as ExtensionCommandContext);

		expect(compacted).toBe(false);
		expect(runtime.compactInFlight).toBe(false);
		expect(notifications).toEqual([
			{
				message:
					"om: compaction blocked — no observations committed yet (context 40,000 tok / window 128,000 tok): " +
					"lower observeFromTokens/engageObserverPercent or raise compactAtContextTokens/compactWindowPercent",
				level: "warning",
			},
		]);
	});
});

describe("registerConsolidateCommand", () => {
	const body = "x".repeat(40);

	it("notifies and returns when om is disabled", async () => {
		const { pi, commands } = makePi();
		const runtime = new Runtime();
		registerConsolidateCommand(pi, runtime);
		const { ctx, notifications } = makeCtx();

		await commandHandler(commands, "om:consolidate").handler("", ctx as unknown as ExtensionCommandContext);

		expect(notifications).toEqual([{ message: "om is off (use /om on to enable)", level: "info" }]);
	});

	it("notifies and returns when a consolidation is already in flight", async () => {
		const { pi, commands } = makePi();
		const runtime = new Runtime();
		runtime.enabled = true;
		runtime.consolidatorInFlight = true;
		registerConsolidateCommand(pi, runtime);
		const { ctx, notifications } = makeCtx();

		await commandHandler(commands, "om:consolidate").handler("", ctx as unknown as ExtensionCommandContext);

		expect(notifications).toEqual([{ message: "om: consolidation already in progress", level: "warning" }]);
	});

	it("reports nothing to consolidate when the pool is at or under target", async () => {
		const { pi, commands } = makePi();
		const runtime = new Runtime();
		runtime.enabled = true;
		runtime.configLoaded = true;
		registerConsolidateCommand(pi, runtime);
		const { ctx, notifications } = makeCtx();

		await commandHandler(commands, "om:consolidate").handler("", ctx as unknown as ExtensionCommandContext);

		expect(notifications).toHaveLength(1);
		expect(notifications[0].message).toContain("nothing to consolidate");
		expect(evaluateConsolidatorTrigger).not.toHaveBeenCalled();
	});

	it("lowers the threshold, fires the trigger, and restores the threshold afterwards", async () => {
		const { pi, commands } = makePi();
		const runtime = new Runtime();
		runtime.enabled = true;
		runtime.configLoaded = true;
		runtime.config.poolTargetTokens = 10;
		runtime.config.consolidateAtPoolTokens = 15_000;
		registerConsolidateCommand(pi, runtime);
		const branch: TestEntry[] = [
			rawMessage("s1", body),
			observationsRecordedEntry("om-1", {
				observations: [observation("2026-05-02T10:00:01"), observation("2026-05-02T10:00:02"), observation("2026-05-02T10:00:03")],
				coversUpToId: "s1",
			}),
		];
		const { ctx, notifications } = makeCtx({ sessionManager: { getBranch: () => branch, getEntries: () => [], getSessionId: () => "sess-1" } });

		await commandHandler(commands, "om:consolidate").handler("", ctx as unknown as ExtensionCommandContext);

		expect(evaluateConsolidatorTrigger).toHaveBeenCalledTimes(1);
		const [calledPi, calledRuntime, calledCtx] = vi.mocked(evaluateConsolidatorTrigger).mock.calls[0];
		expect(calledPi).toBe(pi);
		expect(calledRuntime).toBe(runtime);
		expect(calledCtx).toBe(ctx);
		expect(runtime.config.consolidateAtPoolTokens).toBe(15_000);
		expect(notifications).toHaveLength(0);
	});
});

describe("registerStatusCommand", () => {
	let root: string;

	afterEach(() => {
		if (root) rmSync(root, { recursive: true, force: true });
	});

	it("returns silently without UI", async () => {
		const { pi, commands } = makePi();
		const runtime = new Runtime();
		registerStatusCommand(pi, runtime);
		const { ctx, notifications } = makeCtx({ hasUI: false });

		await commandHandler(commands, "om:status").handler("", ctx as unknown as ExtensionCommandContext);

		expect(notifications).toHaveLength(0);
	});

	it("notifies when om is disabled", async () => {
		const { pi, commands } = makePi();
		const runtime = new Runtime();
		registerStatusCommand(pi, runtime);
		const { ctx, notifications } = makeCtx();

		await commandHandler(commands, "om:status").handler("", ctx as unknown as ExtensionCommandContext);

		expect(notifications).toEqual([{ message: "om is off (use /om on to enable)", level: "info" }]);
	});

	it("renders the status block from config, topics, journey, cost and a null context usage", async () => {
		root = mkdtempSync(join(tmpdir(), "om-status-"));
		const memoryRoot = join(root, ".memory", "sess-1");
		mkdirSync(memoryRoot, { recursive: true });
		writeFileSync(join(memoryRoot, "auth.md"), "---\nid: auth\ntitle: Auth\nsummary: a\n---\nbody");
		writeFileSync(join(memoryRoot, "JOURNEY.md"), "Started the project.");

		const { pi, commands } = makePi();
		const runtime = new Runtime();
		runtime.enabled = true;
		runtime.configLoaded = true;
		runtime.memoryRoot = memoryRoot;
		runtime.lastCompactionObserverWait = "waited";
		runtime.lastWorkerError = "worker blew up";
		registerStatusCommand(pi, runtime);
		const { ctx, notifications } = makeCtx({ getContextUsage: () => undefined });

		await commandHandler(commands, "om:status").handler("", ctx as unknown as ExtensionCommandContext);

		expect(notifications).toHaveLength(1);
		const report = notifications[0].message;
		expect(report).toContain("om status");
		expect(report).toContain("topic files: 1");
		expect(report).toContain("journey: ~");
		expect(report).toContain("context: ? /");
		expect(report).toContain("last compaction wait: waited");
		expect(report).toContain("last error: worker blew up");
		expect(report).toContain("session cost: $0.0000 (0 runs)");
	});

	it("reports only OM-appended evictions, never pi's own recovery omissions", async () => {
		const { pi, commands } = makePi();
		const runtime = new Runtime();
		runtime.enabled = true;
		runtime.configLoaded = true;
		registerStatusCommand(pi, runtime);
		// The branch carries TWO confirmed omissions (the record's target ids both landed) plus
		// one omission in pi's recovery-path shape (_omitRecoveryAttempt targets an assistant
		// message) whose target is NOT in the record set — it must contribute nothing to the tally.
		const branch = [
			rawMessage("u1", "x".repeat(40000)), // omitted, ~10k tokens
			rawMessage("r1", "y".repeat(4000)), // omitted, ~1k tokens
			contextEditEntry("ce1", { targetId: "u1", replacement: null }),
			contextEditEntry("ce2", { targetId: "r1", replacement: null }),
			assistantToolCallMessage("a9"),
			contextEditEntry("ce-recovery", { targetId: "a9", replacement: null }),
		];
		runtime.evictionRecords.push({ entryIds: ["u1", "r1"], coversUpToId: "r1", tokens: 11_000 });
		const { ctx, notifications } = makeCtx({
			sessionManager: {
				getBranch: () => branch,
				getEntries: () => [],
				getSessionId: () => "sess-1",
			},
		});

		await commandHandler(commands, "om:status").handler("", ctx as unknown as ExtensionCommandContext);

		const report = notifications[0].message;
		expect(report).toContain("evictions: 2 entries omitted");
		expect(report).toContain("~11,000 tok projected-context freed");
	});

	it("de-credits records from a failed boundary dispatch (pi dropped the drafts wholesale)", async () => {
		const { pi, commands } = makePi();
		const runtime = new Runtime();
		runtime.enabled = true;
		runtime.configLoaded = true;
		registerStatusCommand(pi, runtime);
		// A record exists, but the branch holds NO omission for its target: the dispatch that
		// carried OM's draft failed validation elsewhere, so pi dropped everything — crediting
		// it would report an eviction that never landed.
		const branch = [rawMessage("u1", "x".repeat(40000)), rawMessage("u2", "next turn")];
		runtime.evictionRecords.push({ entryIds: ["u1"], coversUpToId: "u1", tokens: 10_000 });
		const { ctx, notifications } = makeCtx({
			sessionManager: {
				getBranch: () => branch,
				getEntries: () => [],
				getSessionId: () => "sess-1",
			},
		});

		await commandHandler(commands, "om:status").handler("", ctx as unknown as ExtensionCommandContext);

		expect(notifications[0].message).toContain("evictions: 0 entries omitted (~0 tok projected-context freed)");
	});

	it("resets the eviction tally when nothing was recorded (e.g. right after a resume)", async () => {
		const { pi, commands } = makePi();
		const runtime = new Runtime();
		runtime.enabled = true;
		runtime.configLoaded = true;
		registerStatusCommand(pi, runtime);
		// Even with omissions ON the branch (pre-resume OM work or pi recovery edits), the
		// in-process record is empty — the tally must show zeros, not borrowed credit.
		const branch = [
			rawMessage("u1", "x".repeat(40000)),
			contextEditEntry("ce1", { targetId: "u1", replacement: null }),
		];
		const { ctx, notifications } = makeCtx({
			sessionManager: {
				getBranch: () => branch,
				getEntries: () => [],
				getSessionId: () => "sess-1",
			},
		});

		await commandHandler(commands, "om:status").handler("", ctx as unknown as ExtensionCommandContext);

		const report = notifications[0].message;
		expect(report).toContain("evictions: 0 entries omitted (~0 tok projected-context freed)");
	});

	it("falls back to the 'none yet' journey and n/a wait, and reports a live context usage", async () => {
		root = mkdtempSync(join(tmpdir(), "om-status-"));
		const { pi, commands } = makePi();
		const runtime = new Runtime();
		runtime.enabled = true;
		runtime.configLoaded = true;
		runtime.memoryRoot = join(root, ".memory", "missing");
		registerStatusCommand(pi, runtime);
		const { ctx, notifications } = makeCtx({ getContextUsage: () => ({ tokens: 1234 }) });

		await commandHandler(commands, "om:status").handler("", ctx as unknown as ExtensionCommandContext);

		const report = notifications[0].message;
		expect(report).toContain("journey: none yet");
		expect(report).toContain("last compaction wait: n/a");
		expect(report).toContain("last error: none");
		expect(report).toContain("context: 1,234 /");
	});
});

describe("registerStatusCommand — coverage cliff lines (T3 AC2c)", () => {
	const body = "x".repeat(40);

	function cliffBranch(): TestEntry[] {
		return [
			rawMessage("raw-1", body),
			rawMessage("raw-2", body),
			observationsRecordedEntry("om-2", { observations: [observation("2026-05-02T10:00:01")], coversUpToId: "raw-2" }),
			rawMessage("raw-3", body),
			observationsPendingEntry("pending-3", { coversUpToId: "raw-3", outcome: "failed", primaryAttempts: 2, fallbackAttempts: 3 }),
			observationsCliffEntry("cliff-3", { coversUpToId: "raw-3", fromId: "raw-2" }),
			rawMessage("raw-4", body),
		];
	}

	it("lists unresolved coverage cliffs, derived from branch state", async () => {
		const { pi, commands } = makePi();
		const runtime = new Runtime();
		runtime.enabled = true;
		runtime.configLoaded = true;
		registerStatusCommand(pi, runtime);
		const branch = cliffBranch();
		const { ctx, notifications } = makeCtx({
			sessionManager: { getBranch: () => branch, getEntries: () => [], getSessionId: () => "sess-1" },
		});

		await commandHandler(commands, "om:status").handler("", ctx as unknown as ExtensionCommandContext);

		const report = notifications[0].message;
		expect(report).toContain("coverage cliff: covers raw-3 (from raw-2)");
		expect(report).toContain("attempts exhausted");
		expect(report).toContain("/om:retry-obs");
	});

	it("drops the line once the declared region is observed (derived resolution — the record is never mutated)", async () => {
		const { pi, commands } = makePi();
		const runtime = new Runtime();
		runtime.enabled = true;
		runtime.configLoaded = true;
		registerStatusCommand(pi, runtime);
		const branch = [
			...cliffBranch(),
			// Backfill success: recorded marker committed at C == the cliff's coversIndex.
			observationsRecordedEntry("om-backfill", { observations: [observation("2026-05-02T10:00:05")], coversUpToId: "raw-3" }),
		];
		const { ctx, notifications } = makeCtx({
			sessionManager: { getBranch: () => branch, getEntries: () => [], getSessionId: () => "sess-1" },
		});

		await commandHandler(commands, "om:status").handler("", ctx as unknown as ExtensionCommandContext);

		expect(notifications[0].message).not.toContain("coverage cliff");
	});
});

describe("registerStatusCommand — coverage-gap lines (AC 8: a terminal pending chain IS the gap record)", () => {
	const body = "x".repeat(40);

	/** Unit 1 covered by a marker, unit 2 exhausted (terminal chain), unit 3 fresh. */
	function terminalGapBranch(): TestEntry[] {
		return [
			rawMessage("raw-1", body),
			toolResultMessage("t-1", "ok"),
			observationsRecordedEntry("om-1", { observations: [observation("2026-05-02T10:00:01")], coversUpToId: "t-1" }),
			rawMessage("raw-2", body),
			toolResultMessage("t-2", "ok"),
			observationsPendingEntry("pending-2", { coversUpToId: "t-2", outcome: "failed", primaryAttempts: 2, fallbackAttempts: 3 }),
			rawMessage("raw-3", body),
			toolResultMessage("t-3", "ok"),
		];
	}

	it("renders one coverage-gap line per terminal chain, with a retry hint", async () => {
		const { pi, commands } = makePi();
		const runtime = new Runtime();
		runtime.enabled = true;
		runtime.configLoaded = true;
		registerStatusCommand(pi, runtime);
		const { ctx, notifications } = makeCtx({
			sessionManager: { getBranch: () => terminalGapBranch(), getEntries: () => [], getSessionId: () => "sess-1" },
		});

		await commandHandler(commands, "om:status").handler("", ctx as unknown as ExtensionCommandContext);

		const report = notifications[0].message;
		const gaps = report.split("\n").filter((line) => line.includes("coverage gap:"));
		expect(gaps).toHaveLength(1);
		expect(gaps[0]).toContain("attempts exhausted; retry available via /om:retry-obs");
	});

	it("drops the line once the gap is re-observed (positional resolution, no record mutation)", async () => {
		const { pi, commands } = makePi();
		const runtime = new Runtime();
		runtime.enabled = true;
		runtime.configLoaded = true;
		registerStatusCommand(pi, runtime);
		const branch = [
			...terminalGapBranch(),
			// A manual retry (/om:retry-obs) committed a marker over the terminal region.
			observationsRecordedEntry("om-retry", {
				observations: [observation("2026-05-02T10:00:09")],
				coversUpToId: "t-2",
				coversFromId: "raw-2",
			}),
		];
		const { ctx, notifications } = makeCtx({
			sessionManager: { getBranch: () => branch, getEntries: () => [], getSessionId: () => "sess-1" },
		});

		await commandHandler(commands, "om:status").handler("", ctx as unknown as ExtensionCommandContext);

		expect(notifications[0].message).not.toContain("coverage gap:");
	});
});

describe("registerStatusCommand — engagement floor display", () => {
	it("shows the engagement countdown on the observer-clock line while disengaged", async () => {
		const { pi, commands } = makePi();
		const runtime = new Runtime();
		runtime.enabled = true;
		runtime.configLoaded = true;
		// DEFAULTS floor (68k); the branch's 10k raw tokens sit below it → clock disengaged.
		registerStatusCommand(pi, runtime);
		const branch: TestEntry[] = [rawMessage("u1", "x".repeat(40000))];
		const { ctx, notifications } = makeCtx({
			sessionManager: { getBranch: () => branch, getEntries: () => [], getSessionId: () => "sess-1" },
			getContextUsage: () => undefined,
		});

		await commandHandler(commands, "om:status").handler("", ctx as unknown as ExtensionCommandContext);

		const report = notifications[0].message;
		expect(report).toContain("next observer: clock disengaged — engages at 68,000 tok (58,000 to go)");
	});

	it("resolves the floor against the CURRENT session model on the status line (percent of window)", async () => {
		const { pi, commands } = makePi();
		const runtime = new Runtime();
		runtime.enabled = true;
		runtime.configLoaded = true;
		// DEFAULTS (absolute 68k / engage 30%); a 128k model → floor min(68k, 38.4k, compactLimit 96k) = 38.4k.
		registerStatusCommand(pi, runtime);
		const branch: TestEntry[] = [rawMessage("u1", "x".repeat(40000))];
		const { ctx, notifications } = makeCtx({
			sessionManager: { getBranch: () => branch, getEntries: () => [], getSessionId: () => "sess-1" },
			getContextUsage: () => undefined,
			model: { contextWindow: 128_000 },
		} as Partial<CtxStub>);

		await commandHandler(commands, "om:status").handler("", ctx as unknown as ExtensionCommandContext);

		const report = notifications[0].message;
		expect(report).toContain("next observer: clock disengaged — engages at 38,400 tok (28,400 to go)");
		// The context line shows the RESOLVED compact limit (min(150k, 75% × 128k) = 96k).
		expect(report).toContain("context: ? / 96,000 tok");
		// Task f144ad12: the resolved tail and margin sit alongside them, resolved the same way
		// the flush resolves them. Unit [u1] is unobserved → blocking → the scan reserve is the
		// 10k raw mass from its start to the tip; the percent term (10% × 128k = 12.8k) does not
		// bind, so the margin shows the measured reserve. The tail's percent term (12.8k) binds
		// below the 20k absolute.
		expect(report).toContain("verbatim tail: 12,800 tok / imminence margin: 10,000 tok (resolved)");
	});
	it("shows the unobserved-tail line once engaged (floor 0 — the legacy token countdown is dead; task 74c136eb)", async () => {
		const { pi, commands } = makePi();
		const runtime = new Runtime();
		runtime.enabled = true;
		runtime.configLoaded = true;
		runtime.config.observeFromTokens = 0;
		registerStatusCommand(pi, runtime);
		// u1 is a lone-user opener; the trailing tool result settles the unit so it is dispatchable.
		const branch: TestEntry[] = [
			rawMessage("u1", "x".repeat(40000)),
			toolResultMessage("t1", "ok"),
		];
		const { ctx, notifications } = makeCtx({
			sessionManager: { getBranch: () => branch, getEntries: () => [], getSessionId: () => "sess-1" },
			getContextUsage: () => undefined,
		});

		await commandHandler(commands, "om:status").handler("", ctx as unknown as ExtensionCommandContext);

		const report = notifications[0].message;
		// The lone hole touches the tip → the non-alarming tail line (AC 1); no "hole" wording.
		expect(report).toContain("next observer: unobserved tail — ~10,030 tok (fires at the next settled turn)");
		expect(report).not.toContain("coverage hole");
	});

	it("renders interior + tail holes as separate lines (task 74c136eb AC 2)", async () => {
		const { pi, commands } = makePi();
		const runtime = new Runtime();
		runtime.enabled = true;
		runtime.configLoaded = true;
		runtime.config.observeFromTokens = 0;
		registerStatusCommand(pi, runtime);
		// Unit 2 covered → unit 1 is an interior hole (toOrd < tipOrd), unit 3 is the tail.
		const branch: TestEntry[] = [
			rawMessage("u1", "x".repeat(40000), { timestamp: "2026-05-02T10:00:00.000Z" }),
			toolResultMessage("t1", "ok", { timestamp: "2026-05-02T10:00:01.000Z" }),
			rawMessage("u2", "x".repeat(40000), { timestamp: "2026-05-02T10:00:02.000Z" }),
			toolResultMessage("t2", "ok", { timestamp: "2026-05-02T10:00:03.000Z" }),
			rawMessage("u3", "x".repeat(40000), { timestamp: "2026-05-02T10:00:04.000Z" }),
			toolResultMessage("t3", "ok", { timestamp: "2026-05-02T10:00:05.000Z" }),
			observationsRecordedEntry("om-2", { observations: [observation("2026-05-02T10:00:02")], coversUpToId: "t2" }),
		];
		const { ctx, notifications } = makeCtx({
			sessionManager: { getBranch: () => branch, getEntries: () => [], getSessionId: () => "sess-1" },
			getContextUsage: () => undefined,
		});

		await commandHandler(commands, "om:status").handler("", ctx as unknown as ExtensionCommandContext);

		const report = notifications[0].message;
		expect(report).toContain("next observer: unobserved tail — ~10,030 tok (fires at the next settled turn)");
		expect(report).toContain(
			"coverage hole: 2026-05-02T10:00:00.000Z to 2026-05-02T10:00:01.000Z (~10,030 tok) — not yet observed; gates the drain (the hunter re-attempts oldest-first)",
		);
	});

	it("renders interior holes only when the tip is covered — with the interior-dispatch next-observer line", async () => {
		const { pi, commands } = makePi();
		const runtime = new Runtime();
		runtime.enabled = true;
		runtime.configLoaded = true;
		runtime.config.observeFromTokens = 0;
		registerStatusCommand(pi, runtime);
		// Units 2–3 covered → the only hole is unit 1; the tip is covered (no tail).
		const branch: TestEntry[] = [
			rawMessage("u1", "x".repeat(40000), { timestamp: "2026-05-02T10:00:00.000Z" }),
			toolResultMessage("t1", "ok", { timestamp: "2026-05-02T10:00:01.000Z" }),
			rawMessage("u2", "x".repeat(40000)),
			toolResultMessage("t2", "ok"),
			rawMessage("u3", "x".repeat(40000)),
			toolResultMessage("t3", "ok"),
			observationsRecordedEntry("om-2", { observations: [observation("2026-05-02T10:00:02")], coversUpToId: "t2" }),
			observationsRecordedEntry("om-3", { observations: [observation("2026-05-02T10:00:03")], coversUpToId: "t3" }),
		];
		const { ctx, notifications } = makeCtx({
			sessionManager: { getBranch: () => branch, getEntries: () => [], getSessionId: () => "sess-1" },
			getContextUsage: () => undefined,
		});

		await commandHandler(commands, "om:status").handler("", ctx as unknown as ExtensionCommandContext);

		const report = notifications[0].message;
		expect(report).toContain("next observer: interior coverage hole dispatch — the hunter re-attempts oldest-first (fires at the next settled turn)");
		expect(report).toContain(
			"coverage hole: 2026-05-02T10:00:00.000Z to 2026-05-02T10:00:01.000Z (~10,030 tok) — not yet observed; gates the drain (the hunter re-attempts oldest-first)",
		);
		expect(report).not.toContain("unobserved tail");
	});

	it("renders the coverage-current line on a fully covered engaged branch (the 0-pending wording is dead)", async () => {
		const { pi, commands } = makePi();
		const runtime = new Runtime();
		runtime.enabled = true;
		runtime.configLoaded = true;
		runtime.config.observeFromTokens = 0;
		registerStatusCommand(pi, runtime);
		const branch: TestEntry[] = [
			rawMessage("u1", "x".repeat(40000)),
			toolResultMessage("t1", "ok"),
			rawMessage("u2", "x".repeat(40000)),
			toolResultMessage("t2", "ok"),
			observationsRecordedEntry("om-1", { observations: [observation("2026-05-02T10:00:01")], coversUpToId: "t1" }),
			observationsRecordedEntry("om-2", { observations: [observation("2026-05-02T10:00:02")], coversUpToId: "t2" }),
		];
		const { ctx, notifications } = makeCtx({
			sessionManager: { getBranch: () => branch, getEntries: () => [], getSessionId: () => "sess-1" },
			getContextUsage: () => undefined,
		});

		await commandHandler(commands, "om:status").handler("", ctx as unknown as ExtensionCommandContext);

		const report = notifications[0].message;
		expect(report).toContain("next observer: coverage current (the tail dispatches once new settled material reaches the floor)");
		expect(report).not.toContain("uncovered region");
		expect(report).not.toContain("unobserved tail");
		expect(report).not.toContain("coverage hole");
	});

	it("keeps the engagement countdown on the clock line while disengaged and renders no tail line, but still renders interior holes", async () => {
		const { pi, commands } = makePi();
		const runtime = new Runtime();
		runtime.enabled = true;
		runtime.configLoaded = true;
		// DEFAULTS floor (68k); ~20k raw tokens sit below it → clock disengaged.
		registerStatusCommand(pi, runtime);
		// Unit 2 covered → unit 1 is an interior hole; unit... nothing else — 2 units, the tip
		// is covered, so the ONLY hole is interior.
		const branch: TestEntry[] = [
			rawMessage("u1", "x".repeat(20000), { timestamp: "2026-05-02T10:00:00.000Z" }),
			toolResultMessage("t1", "ok", { timestamp: "2026-05-02T10:00:01.000Z" }),
			rawMessage("u2", "x".repeat(20000)),
			toolResultMessage("t2", "ok"),
			observationsRecordedEntry("om-2", { observations: [observation("2026-05-02T10:00:02")], coversUpToId: "t2" }),
		];
		const { ctx, notifications } = makeCtx({
			sessionManager: { getBranch: () => branch, getEntries: () => [], getSessionId: () => "sess-1" },
			getContextUsage: () => undefined,
		});

		await commandHandler(commands, "om:status").handler("", ctx as unknown as ExtensionCommandContext);

		const report = notifications[0].message;
		expect(report).toContain("next observer: clock disengaged — engages at 68,000 tok (57,998 to go)");
		expect(report).not.toContain("unobserved tail");
		expect(report).toContain(
			"coverage hole: 2026-05-02T10:00:00.000Z to 2026-05-02T10:00:01.000Z (~5,030 tok) — not yet observed; gates the drain (the hunter re-attempts oldest-first)",
		);
	});

	it("appends the (observer in flight) suffix when the tail is fully claimed by an in-flight run", async () => {
		const { pi, commands } = makePi();
		const runtime = new Runtime();
		runtime.enabled = true;
		runtime.configLoaded = true;
		runtime.config.observeFromTokens = 0;
		registerStatusCommand(pi, runtime);
		// Unit 1 covered → the tail is units 2–3; a live run claims exactly that span, so the
		// hole renders with its claim suffix (classification reads holes — an in-flight run has
		// committed nothing).
		const branch: TestEntry[] = [
			rawMessage("u1", "x".repeat(40000)),
			toolResultMessage("t1", "ok"),
			rawMessage("u2", "x".repeat(40000)),
			toolResultMessage("t2", "ok"),
			rawMessage("u3", "x".repeat(40000)),
			toolResultMessage("t3", "ok"),
			observationsRecordedEntry("om-1", { observations: [observation("2026-05-02T10:00:01")], coversUpToId: "t1" }),
		];
		runtime.observersInFlight.set("obs-1", {
			controller: new AbortController(),
			intervals: [{ fromId: "u2", toId: "t3" }],
			tier: "primary",
		});
		const { ctx, notifications } = makeCtx({
			sessionManager: { getBranch: () => branch, getEntries: () => [], getSessionId: () => "sess-1" },
			getContextUsage: () => undefined,
		});

		await commandHandler(commands, "om:status").handler("", ctx as unknown as ExtensionCommandContext);

		expect(notifications[0].message).toContain(
			"next observer: unobserved tail — ~20,060 tok (fires at the next settled turn) (observer in flight)",
		);
	});

	it("names the no-coverage gate on the pool line when the blocked mass sits behind a legacy marker (no hole at all)", async () => {
		const { pi, commands } = makePi();
		const runtime = new Runtime();
		runtime.enabled = true;
		runtime.configLoaded = true;
		registerStatusCommand(pi, runtime);
		// Both units covered (no holes anywhere) + a legacy marker at a NON-unit end: its mass
		// sits in the pool but attributes no coverage origin — the honest note replaces the
		// hole/tail promises (task 74c136eb's zero-hole edge).
		const branch: TestEntry[] = [
			rawMessage("u1", "x".repeat(40000)),
			toolResultMessage("t1", "ok"),
			rawMessage("u2", "x".repeat(40000)),
			toolResultMessage("t2", "ok"),
			observationsRecordedEntry("om-1", { observations: [observation("2026-05-02T10:00:01")], coversUpToId: "t1" }),
			observationsRecordedEntry("om-2", { observations: [observation("2026-05-02T10:00:02")], coversUpToId: "t2" }),
			observationsRecordedEntry("om-legacy", { observations: [observation("2026-05-02T10:00:03", { tokenCount: 100 })], coversUpToId: "u2" }),
		];
		const { ctx, notifications } = makeCtx({
			sessionManager: { getBranch: () => branch, getEntries: () => [], getSessionId: () => "sess-1" },
			getContextUsage: () => undefined,
		});

		await commandHandler(commands, "om:status").handler("", ctx as unknown as ExtensionCommandContext);

		const report = notifications[0].message;
		expect(report).toContain("waits behind a marker that contributes no coverage (legacy/grandfathered shape — no coverage-gated drain exists for it)");
		expect(report).not.toContain("waits behind the unobserved tail");
		expect(report).not.toContain("waits behind an interior coverage hole");
	});

	it("names the unobserved tail on the pool line when the tail is the drain gate (task 74c136eb AC 6)", async () => {
		const { pi, commands } = makePi();
		const runtime = new Runtime();
		runtime.enabled = true;
		runtime.configLoaded = true;
		registerStatusCommand(pi, runtime);
		// Unit 1 covered, unit 2 FRESH → the only hole is the tail (it touches the tip). The
		// blocked mass is a legacy marker at a non-unit end (the fresh tail carries no marker of
		// its own, so its span contributes no observation mass): the gate is the TAIL, and the
		// note must promise the automatic path, not a hole.
		const branch: TestEntry[] = [
			rawMessage("u1", "x".repeat(40000)),
			toolResultMessage("t1", "ok"),
			observationsRecordedEntry("om-1", { observations: [observation("2026-05-02T10:00:01")], coversUpToId: "t1" }),
			rawMessage("u2", "x".repeat(40000)),
			toolResultMessage("t2", "ok"),
			observationsRecordedEntry("om-legacy", { observations: [observation("2026-05-02T10:00:03", { tokenCount: 100 })], coversUpToId: "u2" }),
		];
		const { ctx, notifications } = makeCtx({
			sessionManager: { getBranch: () => branch, getEntries: () => [], getSessionId: () => "sess-1" },
			getContextUsage: () => undefined,
		});

		await commandHandler(commands, "om:status").handler("", ctx as unknown as ExtensionCommandContext);

		const report = notifications[0].message;
		expect(report).toContain("waits behind the unobserved tail (drains when the tail is observed or at the next cliff)");
		expect(report).not.toContain("waits behind an interior coverage hole");
		expect(report).not.toContain("marker that contributes no coverage");
	});

	it("collapses more than three interior holes into one summary line (task 74c136eb AC 2)", async () => {
		const { pi, commands } = makePi();
		const runtime = new Runtime();
		runtime.enabled = true;
		runtime.configLoaded = true;
		runtime.config.observeFromTokens = 0;
		registerStatusCommand(pi, runtime);
		// Covered and uncovered units alternate: units 1/3/5/7 carry NON-terminal pending chains
		// (under the caps) and sit apart from each other once units 2/4/6/8's markers tile the
		// coverage between them → FOUR interior holes; unit 8 covers the tip, so no tail exists.
		const branch: TestEntry[] = [];
		for (let i = 1; i <= 8; i++) {
			branch.push(rawMessage(`u${i}`, "x".repeat(40000)));
			branch.push(toolResultMessage(`t${i}`, "ok"));
			if (i % 2 === 1) {
				branch.push(
					observationsPendingEntry(`pending-${i}`, { coversUpToId: `t${i}`, outcome: "failed", primaryAttempts: 1, fallbackAttempts: 0 }),
				);
			} else {
				branch.push(observationsRecordedEntry(`om-${i}`, { observations: [observation(`2026-05-02T10:00:0${i}`)], coversUpToId: `t${i}` }));
			}
		}
		const { ctx, notifications } = makeCtx({
			sessionManager: { getBranch: () => branch, getEntries: () => [], getSessionId: () => "sess-1" },
			getContextUsage: () => undefined,
		});

		await commandHandler(commands, "om:status").handler("", ctx as unknown as ExtensionCommandContext);

		const report = notifications[0].message;
		expect(report).toContain("coverage holes: 4 interior regions");
		expect(report).toContain("tok total) — not yet observed; gating the drain (the hunter re-attempts oldest-first)");
		// The per-region form is the ≤3 shape; the summary replaces it, never accompanies it.
		expect(report).not.toContain("coverage hole: ");
		expect(report).not.toContain("unobserved tail");
	});

	it("appends the (observer in flight) suffix to a fully claimed INTERIOR hole line, leaving an unclaimed tail bare", async () => {
		const { pi, commands } = makePi();
		const runtime = new Runtime();
		runtime.enabled = true;
		runtime.configLoaded = true;
		runtime.config.observeFromTokens = 0;
		registerStatusCommand(pi, runtime);
		// Unit 2 covered → interior hole = unit 1, tail = unit 3; a live run claims ONLY unit 1.
		const branch: TestEntry[] = [
			rawMessage("u1", "x".repeat(40000), { timestamp: "2026-05-02T10:00:00.000Z" }),
			toolResultMessage("t1", "ok", { timestamp: "2026-05-02T10:00:01.000Z" }),
			rawMessage("u2", "x".repeat(40000)),
			toolResultMessage("t2", "ok"),
			rawMessage("u3", "x".repeat(40000)),
			toolResultMessage("t3", "ok"),
			observationsRecordedEntry("om-2", { observations: [observation("2026-05-02T10:00:02")], coversUpToId: "t2" }),
		];
		runtime.observersInFlight.set("obs-1", {
			controller: new AbortController(),
			intervals: [{ fromId: "u1", toId: "t1" }],
			tier: "primary",
		});
		const { ctx, notifications } = makeCtx({
			sessionManager: { getBranch: () => branch, getEntries: () => [], getSessionId: () => "sess-1" },
			getContextUsage: () => undefined,
		});

		await commandHandler(commands, "om:status").handler("", ctx as unknown as ExtensionCommandContext);

		const report = notifications[0].message;
		expect(report).toContain("gates the drain (the hunter re-attempts oldest-first) (observer in flight)");
		// The tail is UNclaimed by that run — its line carries no suffix.
		expect(report).toContain("next observer: unobserved tail — ~10,030 tok (fires at the next settled turn)");
		expect(report).not.toContain("unobserved tail — ~10,030 tok (fires at the next settled turn) (observer in flight)");
	});

	it("reports in-flight batch composition: unit range per batch, runs still counted individually (task 59dcd1f8 AC 13)", async () => {
		const { pi, commands } = makePi();
		const runtime = new Runtime();
		runtime.enabled = true;
		runtime.configLoaded = true;
		registerStatusCommand(pi, runtime);
		const branch: TestEntry[] = [
			rawMessage("u1", "x".repeat(40000)),
			toolResultMessage("t1", "ok"),
			rawMessage("u2", "x".repeat(40000)),
			toolResultMessage("t2", "ok"),
			rawMessage("u3", "x".repeat(40000)),
			toolResultMessage("t3", "ok"),
		];
		// One in-flight BATCH run over regions 1–3 (two more single-region runs would each carry
		// one interval and render no composition line).
		runtime.observersInFlight.set("obs-1", {
			controller: new AbortController(),
			intervals: [
				{ fromId: "u1", toId: "t1" },
				{ fromId: "u2", toId: "t2" },
				{ fromId: "u3", toId: "t3" },
			],
			tier: "primary",
		});
		const { ctx, notifications } = makeCtx({
			sessionManager: { getBranch: () => branch, getEntries: () => [], getSessionId: () => "sess-1" },
			getContextUsage: () => undefined,
		});

		await commandHandler(commands, "om:status").handler("", ctx as unknown as ExtensionCommandContext);

		const report = notifications[0].message;
		// The in-flight count still counts RUNS, and the composition line names the region count.
		expect(report).toContain("observers in flight: 1 / 4");
		expect(report).toContain("batch in flight: 3 regions as one batch");
	});

	it("falls back to the most recent batch's composition when nothing batched is in flight", async () => {
		const { pi, commands } = makePi();
		const runtime = new Runtime();
		runtime.enabled = true;
		runtime.configLoaded = true;
		runtime.lastObserverBatch = "3 regions as one batch";
		registerStatusCommand(pi, runtime);
		const branch: TestEntry[] = [rawMessage("u1", "x".repeat(40000)), toolResultMessage("t1", "ok")];
		const { ctx, notifications } = makeCtx({
			sessionManager: { getBranch: () => branch, getEntries: () => [], getSessionId: () => "sess-1" },
			getContextUsage: () => undefined,
		});

		await commandHandler(commands, "om:status").handler("", ctx as unknown as ExtensionCommandContext);

		expect(notifications[0].message).toContain("last batch: 3 regions as one batch");
	});
});

// ── registerReconnectProvidersCommand ────────────────────────────────────────────────────

const candidate: ProviderCandidate = {
	entryPath: "/agent/extensions/router-models.ts",
	packageRoot: undefined,
	source: "auto",
	sourceKind: "discovered",
	providerNames: ["router"],
	hitFiles: ["/agent/extensions/router-models.ts"],
	whitelistEntry: "/agent/extensions/router-models.ts",
};

describe("registerReconnectProvidersCommand", () => {
	function stubCtx(overrides: { confirm?: (title: string, message: string) => Promise<boolean>; hasUI?: boolean } = {}): {
		ctx: CtxStub & { ui: UIStub & { confirm: (title: string, message: string) => Promise<boolean> } };
		notifications: Notification[];
		confirms: Array<{ title: string; message: string }>;
	} {
		const notifications: Notification[] = [];
		const confirms: Array<{ title: string; message: string }> = [];
		const { ctx } = makeCtx({
			hasUI: overrides.hasUI ?? true,
			ui: {
				notify: (message: string, level?: "info" | "warning" | "error") => notifications.push({ message, level }),
				confirm: async (title: string, message: string) => {
					confirms.push({ title, message });
					return overrides.confirm ? overrides.confirm(title, message) : true;
				},
			} as unknown as UIStub,
		});
		return { ctx: ctx as CtxStub & { ui: UIStub & { confirm: (t: string, m: string) => Promise<boolean> } }, notifications, confirms };
	}

	function freshRuntime(): Runtime {
		const runtime = new Runtime();
		runtime.configLoaded = true;
		return runtime;
	}

	function makeCommand() {
		const { pi, commands } = makePi();
		const runtime = freshRuntime();
		const reloadConfig = vi.spyOn(runtime, "reloadConfig").mockImplementation(() => {});
		registerReconnectProvidersCommand(pi, runtime);
		const handler = commandHandler(commands, "om:reconnect-providers");
		return { handler, runtime, reloadConfig };
	}

	afterEach(() => {
		vi.mocked(scanProviderCandidates).mockReset();
		vi.mocked(scanProviderCandidates).mockResolvedValue([]);
		vi.mocked(writeGlobalWorkerExtensions).mockClear();
		vi.mocked(readProjectWorkerExtensions).mockReturnValue([]);
		vi.mocked(readGlobalWorkerExtensions).mockReturnValue([]);
	});

	it("returns without scanning when there is no UI", async () => {
		const { handler } = makeCommand();
		const { ctx, notifications } = stubCtx({ hasUI: false });
		await handler.handler("", ctx as unknown as ExtensionCommandContext);
		expect(scanProviderCandidates).not.toHaveBeenCalled();
		expect(notifications).toHaveLength(0);
	});

	it("notifies when the scan finds no candidates and writes nothing", async () => {
		vi.mocked(scanProviderCandidates).mockResolvedValue([]);
		const { handler } = makeCommand();
		const { ctx, notifications } = stubCtx();
		await handler.handler("", ctx as unknown as ExtensionCommandContext);
		expect(notifications[0]?.message).toContain("no registerProvider( candidates");
		expect(writeGlobalWorkerExtensions).not.toHaveBeenCalled();
	});

	it("renders the candidate table in print-only mode without writing or confirming", async () => {
		vi.mocked(scanProviderCandidates).mockResolvedValue([candidate]);
		const { handler } = makeCommand();
		const { ctx, notifications, confirms } = stubCtx();
		await handler.handler("print", ctx as unknown as ExtensionCommandContext);
		expect(notifications[0]?.message).toContain("router");
		expect(confirms).toHaveLength(0);
		expect(writeGlobalWorkerExtensions).not.toHaveBeenCalled();
	});

	it("asks for confirmation, writes the pending entries, and reloads the runtime config", async () => {
		vi.mocked(scanProviderCandidates).mockResolvedValue([candidate]);
		const { handler, reloadConfig } = makeCommand();
		const { ctx, notifications, confirms } = stubCtx();
		await handler.handler("", ctx as unknown as ExtensionCommandContext);
		expect(confirms).toHaveLength(1);
		expect(confirms[0]?.message).toContain("GLOBAL settings");
		expect(writeGlobalWorkerExtensions).toHaveBeenCalledTimes(1);
		expect(reloadConfig).toHaveBeenCalledWith(ctx.cwd);
		expect(notifications.at(-1)?.message).toContain("wrote om.workerExtensions");
	});

	it("writes nothing when the user cancels", async () => {
		vi.mocked(scanProviderCandidates).mockResolvedValue([candidate]);
		const { handler } = makeCommand();
		const { ctx, notifications } = stubCtx({ confirm: async () => false });
		await handler.handler("", ctx as unknown as ExtensionCommandContext);
		expect(writeGlobalWorkerExtensions).not.toHaveBeenCalled();
		expect(notifications.at(-1)?.message).toContain("cancelled");
	});

	it("warns when a project-level om.workerExtensions would shadow the global write", async () => {
		vi.mocked(scanProviderCandidates).mockResolvedValue([candidate]);
		vi.mocked(readProjectWorkerExtensions).mockReturnValue(["npm:proj-pkg"]);
		const { handler } = makeCommand();
		const { ctx, notifications } = stubCtx();
		await handler.handler("", ctx as unknown as ExtensionCommandContext);
		const warning = notifications.find((n) => n.level === "warning");
		expect(warning?.message).toContain("shadows the global");
	});

	it("surfaces write failures as an error notification and leaves the runtime config alone", async () => {
		vi.mocked(scanProviderCandidates).mockResolvedValue([candidate]);
		vi.mocked(writeGlobalWorkerExtensions).mockImplementationOnce(() => {
			throw new Error("disk full");
		});
		const { handler, reloadConfig } = makeCommand();
		const { ctx, notifications } = stubCtx();
		await handler.handler("", ctx as unknown as ExtensionCommandContext);
		expect(notifications.at(-1)).toEqual({ message: "om:reconnect-providers: write failed — disk full", level: "error" });
		expect(reloadConfig).not.toHaveBeenCalled();
	});

	it("stops with a no-op notice when every candidate is already whitelisted", async () => {
		vi.mocked(scanProviderCandidates).mockResolvedValue([candidate]);
		// Real filterUnseenEntries: the candidate's resolved form is already in the global list.
		vi.mocked(readGlobalWorkerExtensions).mockReturnValue([candidate.whitelistEntry]);
		const { handler } = makeCommand();
		const { ctx, notifications, confirms } = stubCtx();
		await handler.handler("", ctx as unknown as ExtensionCommandContext);
		expect(confirms).toHaveLength(0);
		expect(writeGlobalWorkerExtensions).not.toHaveBeenCalled();
		expect(notifications.at(-1)?.message).toContain("all candidates already whitelisted");
	});

	it("writes the new candidate even when the global list holds resolved-equivalent duplicates (QA finding f1442237)", async () => {
		vi.mocked(scanProviderCandidates).mockResolvedValue([{ ...candidate, whitelistEntry: "npm:pkg-b" }]);
		// The exact QA repro shape: a hand-edited list carrying both the npm: sugar and its
		// absolute user-scope path (same resolved form). A length-derived pending would be []
		// and the command would falsely announce "nothing to add".
		const absoluteDup = join(getAgentDir(), "npm", "node_modules", "pkg-a");
		vi.mocked(readGlobalWorkerExtensions).mockReturnValue(["npm:pkg-a", absoluteDup]);
		const { handler } = makeCommand();
		const { ctx, confirms } = stubCtx();
		await handler.handler("", ctx as unknown as ExtensionCommandContext);
		expect(confirms).toHaveLength(1);
		expect(confirms[0]?.message).toContain("npm:pkg-b");
		expect(writeGlobalWorkerExtensions).toHaveBeenCalledWith(
			getAgentDir(),
			["npm:pkg-b"],
			ctx.cwd,
		);
	});

	it("surfaces a corrupt global settings.json as an error notification instead of rejecting", async () => {
		vi.mocked(scanProviderCandidates).mockResolvedValue([candidate]);
		vi.mocked(readGlobalWorkerExtensions).mockImplementation(() => {
			throw new Error("global settings.json is not valid JSON (C:/agent/settings.json): SyntaxError");
		});
		const { handler, reloadConfig } = makeCommand();
		const { ctx, notifications, confirms } = stubCtx();
		await expect(handler.handler("", ctx as unknown as ExtensionCommandContext)).resolves.toBeUndefined();
		expect(notifications.at(-1)?.level).toBe("error");
		expect(notifications.at(-1)?.message).toContain("read failed");
		expect(confirms).toHaveLength(0);
		expect(writeGlobalWorkerExtensions).not.toHaveBeenCalled();
		expect(reloadConfig).not.toHaveBeenCalled();
	});

	it("lists the existing global entries in the candidate table", async () => {
		vi.mocked(scanProviderCandidates).mockResolvedValue([candidate]);
		vi.mocked(readGlobalWorkerExtensions).mockReturnValue(["npm:already-there"]);
		const { handler } = makeCommand();
		const { ctx, notifications } = stubCtx();
		await handler.handler("print", ctx as unknown as ExtensionCommandContext);
		expect(notifications[0]?.message).toContain("already in global om.workerExtensions: npm:already-there");
	});

	it("surfaces scan failures as an error notification", async () => {
		vi.mocked(scanProviderCandidates).mockRejectedValue(new Error("boom"));
		const { handler } = makeCommand();
		const { ctx, notifications } = stubCtx();
		await handler.handler("", ctx as unknown as ExtensionCommandContext);
		expect(notifications[0]?.level).toBe("error");
		expect(notifications[0]?.message).toContain("boom");
	});
});
