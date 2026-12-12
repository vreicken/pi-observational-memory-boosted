import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import omWorker from "../agent/index.js";
import { trackWorkerCost } from "../agent/cost.js";
import { CONSOLIDATOR_SYSTEM } from "../agent/consolidator/prompt.js";
import { OBSERVER_SYSTEM } from "../agent/observer/prompt.js";
import { readJourney, listTopics } from "../src/memory/paths.js";
import { readWorkerCost } from "../src/spawn/runs.js";

/**
 * The worker extension (`agent/index.ts`) is loaded into a subprocess `pi` via `-e` and never
 * imported by the master, so nothing in the suite exercised its role dispatch before this file:
 * it was at 0% coverage while every worker-side behaviour below (which tools a role gets, which
 * system prompt replaces pi's, which env var is mandatory) was proven only in a live run.
 */

type Handler = (event: unknown, ctx?: unknown) => unknown;
type ToolDef = {
	name: string;
	execute?: (id: string, params: never) => Promise<{ content: { type: string; text: string }[]; details: unknown }>;
};

/** The env vars the worker extension reads; restored after every case. */
const WORKER_ENV = ["OM_WORKER", "OM_RESULT_PATH", "OM_MEMORY_DIR", "OM_COST_PATH"] as const;

type Harness = {
	pi: ExtensionAPI;
	handlers: Map<string, Handler[]>;
	tools: Map<string, ToolDef>;
};

function makePi(): Harness {
	const handlers = new Map<string, Handler[]>();
	const tools = new Map<string, ToolDef>();
	const pi = {
		on: (event: string, handler: Handler) => {
			handlers.set(event, [...(handlers.get(event) ?? []), handler]);
		},
		registerTool: (def: ToolDef) => {
			tools.set(def.name, def);
		},
	} as unknown as ExtensionAPI;
	return { pi, handlers, tools };
}

function handlerFor(harness: Harness, event: string): Handler {
	const list = harness.handlers.get(event) ?? [];
	if (list.length === 0) throw new Error(`no handler registered for ${event}`);
	return list[0];
}

describe("worker extension role dispatch", () => {
	const roots: string[] = [];
	let savedEnv: Record<string, string | undefined>;

	beforeEach(() => {
		savedEnv = {};
		for (const key of WORKER_ENV) {
			savedEnv[key] = process.env[key];
			delete process.env[key];
		}
	});

	afterEach(() => {
		for (const key of WORKER_ENV) {
			if (savedEnv[key] === undefined) delete process.env[key];
			else process.env[key] = savedEnv[key];
		}
		for (const root of roots) rmSync(root, { recursive: true, force: true });
		roots.length = 0;
	});

	function tempRoot(): string {
		const root = mkdtempSync(join(tmpdir(), "om-worker-"));
		roots.push(root);
		return root;
	}

	it("boots the observer role: scoped tool, role prompt, shutdown on agent_end", async () => {
		const harness = makePi();
		process.env.OM_WORKER = "observer";
		process.env.OM_RESULT_PATH = join(tempRoot(), "r.result.json");

		omWorker(harness.pi);

		expect([...harness.tools.keys()]).toEqual(["record_observations"]);
		// No result file read happens here: registration seeds an empty one for the tool to grow.
		expect(readWorkerCost(process.env.OM_RESULT_PATH)).toBeUndefined();

		const start = await handlerFor(harness, "before_agent_start")({}, {});
		expect(start).toEqual({ systemPrompt: OBSERVER_SYSTEM });

		let shutdowns = 0;
		await handlerFor(harness, "agent_end")({}, { shutdown: () => (shutdowns += 1) });
		expect(shutdowns).toBe(1);
	});

	it("boots the consolidator role against the .memory sandbox", async () => {
		const harness = makePi();
		process.env.OM_WORKER = "consolidator";
		process.env.OM_MEMORY_DIR = join(tempRoot(), ".memory", "sess-1");

		omWorker(harness.pi);

		// No terminal/report tool: the consolidator's output is its .memory/ edits.
		expect([...harness.tools.keys()].sort()).toEqual(["edit", "grep", "ls", "read", "write"]);

		const start = await handlerFor(harness, "before_agent_start")({}, {});
		expect(start).toEqual({ systemPrompt: CONSOLIDATOR_SYSTEM });

		let shutdowns = 0;
		await handlerFor(harness, "agent_end")({}, { shutdown: () => (shutdowns += 1) });
		expect(shutdowns).toBe(1);
	});

	it("refuses an observer launch with no result path", () => {
		process.env.OM_WORKER = "observer";
		expect(() => omWorker(makePi().pi)).toThrow("OM_RESULT_PATH not set for observer worker");
	});

	it("refuses a consolidator launch with no memory dir", () => {
		process.env.OM_WORKER = "consolidator";
		expect(() => omWorker(makePi().pi)).toThrow("OM_MEMORY_DIR not set for consolidator worker");
	});

	it("registers nothing for an unknown role (the master owns role selection)", () => {
		const harness = makePi();
		process.env.OM_WORKER = "mystery";
		omWorker(harness.pi);
		expect(harness.handlers.size).toBe(0);
		expect(harness.tools.size).toBe(0);
	});
});

// Path-contract, tool layer (task bfbbffd2 AC 2): real end-to-end child runs need a live
// model, so the normalization contract is pinned through the real role boot + registered
// tools against a temp memory root instead. Both path FORMS the prose teaches must land at
// the same root-level file the parent-side readers look at; escape rejection must survive
// the normalization untouched.
describe("consolidator tool path normalization (AC 2)", () => {
	const roots: string[] = [];
	let savedWorker: string | undefined;
	let savedMemoryDir: string | undefined;

	beforeEach(() => {
		savedWorker = process.env.OM_WORKER;
		savedMemoryDir = process.env.OM_MEMORY_DIR;
	});

	afterEach(() => {
		if (savedWorker === undefined) delete process.env.OM_WORKER;
		else process.env.OM_WORKER = savedWorker;
		if (savedMemoryDir === undefined) delete process.env.OM_MEMORY_DIR;
		else process.env.OM_MEMORY_DIR = savedMemoryDir;
		for (const root of roots) rmSync(root, { recursive: true, force: true });
		roots.length = 0;
	});

	function tempRoot(): string {
		const root = mkdtempSync(join(tmpdir(), "om-pathnorm-"));
		roots.push(root);
		return root;
	}

	function bootConsolidator(memoryRoot: string): Map<string, ToolDef> {
		const harness = makePi();
		process.env.OM_WORKER = "consolidator";
		process.env.OM_MEMORY_DIR = memoryRoot;
		omWorker(harness.pi);
		return harness.tools as unknown as Map<string, ToolDef>;
	}

	async function writeWith(tools: Map<string, ToolDef>, path: string, content: string): Promise<string> {
		const write = tools.get("write");
		if (!write?.execute) throw new Error("consolidator write tool not registered");
		const result = await write.execute("t1", { path, content } as never);
		return result.content[0].text;
	}

	it("lands .memory/JOURNEY.md and bare JOURNEY.md at the same root-level journey file", async () => {
		const memoryRoot = join(tempRoot(), ".memory", "sess-1");
		const tools = bootConsolidator(memoryRoot);

		await writeWith(tools, ".memory/JOURNEY.md", "## 2026-05-02\nNested-path form.");
		expect(readJourney(memoryRoot)).toContain("Nested-path form.");
		expect(existsSync(join(memoryRoot, ".memory", "JOURNEY.md"))).toBe(false);

		await writeWith(tools, "JOURNEY.md", "## 2026-05-02\nBare form.");
		expect(readJourney(memoryRoot)).toContain("Bare form.");
	});

	it("lands .memory/<topic>.md and bare <topic>.md where listTopics sees them", async () => {
		const memoryRoot = join(tempRoot(), ".memory", "sess-1");
		const tools = bootConsolidator(memoryRoot);
		const front = "---\nid: auth\ntitle: Auth\nsummary: a\nupdated: 2026-05-02\n---\nbody\n";

		await writeWith(tools, ".memory/auth.md", front);
		expect(listTopics(memoryRoot).map((t) => t.filename)).toContain("auth.md");
		expect(existsSync(join(memoryRoot, ".memory", "auth.md"))).toBe(false);

		await writeWith(tools, "auth.md", front);
		expect(listTopics(memoryRoot).map((t) => t.filename)).toEqual(["auth.md"]);
	});

	it("still rejects escape attempts in both forms (normalization is not an escape hatch)", async () => {
		const memoryRoot = join(tempRoot(), ".memory", "sess-1");
		const tools = bootConsolidator(memoryRoot);

		expect(await writeWith(tools, "../escape.md", "nope")).toMatch(/^Error: path escapes/);
		expect(await writeWith(tools, ".memory/../escape.md", "nope")).toMatch(/^Error: path escapes/);
		// Absolute out-of-scope path, built portably (win32 drive-letter and POSIX forms differ).
		const outside = join(memoryRoot, "..", "outside.md");
		expect(await writeWith(tools, outside, "nope")).toMatch(/^Error: path escapes/);
		// And the generated-index guard keeps working on the prefixed form too.
		expect(await writeWith(tools, ".memory/INDEX.md", "nope")).toMatch(/^Error:/);
	});
});

describe("trackWorkerCost", () => {
	const roots: string[] = [];
	let savedCostPath: string | undefined;
	let savedTier: string | undefined;

	beforeEach(() => {
		savedCostPath = process.env.OM_COST_PATH;
		delete process.env.OM_COST_PATH;
		savedTier = process.env.OM_TIER;
		delete process.env.OM_TIER;
	});

	afterEach(() => {
		if (savedCostPath === undefined) delete process.env.OM_COST_PATH;
		else process.env.OM_COST_PATH = savedCostPath;
		if (savedTier === undefined) delete process.env.OM_TIER;
		else process.env.OM_TIER = savedTier;
		for (const root of roots) rmSync(root, { recursive: true, force: true });
		roots.length = 0;
	});

	function tempRoot(): string {
		const root = mkdtempSync(join(tmpdir(), "om-cost-"));
		roots.push(root);
		return root;
	}

	it("is a no-op when the orchestrator set no cost path (standalone worker run)", () => {
		const harness = makePi();
		trackWorkerCost(harness.pi);
		expect(harness.handlers.size).toBe(0);
	});

	it("accumulates assistant-message cost and hands it back on agent_end", async () => {
		const harness = makePi();
		const costPath = join(tempRoot(), "r.cost.json");
		process.env.OM_COST_PATH = costPath;
		trackWorkerCost(harness.pi);

		const messageEnd = handlerFor(harness, "message_end");
		await messageEnd({ message: { role: "assistant", usage: { cost: { total: 0.5 } } } });
		await messageEnd({ message: { role: "assistant", usage: { cost: { total: 0.25 } } } });
		// Non-assistant messages and unusable totals contribute nothing.
		await messageEnd({ message: { role: "user", usage: { cost: { total: 9 } } } });
		await messageEnd({ message: { role: "assistant", usage: { cost: { total: "free" } } } });
		await messageEnd({ message: { role: "assistant" } });
		await messageEnd({});

		await handlerFor(harness, "agent_end")({}, {});
		expect(readWorkerCost(costPath)).toEqual({ costUsd: 0.75 });
	});

	it("carries the run's model tier (OM_TIER) into the cost file", async () => {
		// The worker-side half of the cost-tier chain: the orchestrator stamps OM_TIER at spawn
		// (buildWorkerEnv) and this handoff is what puts the tier on the om.cost record. The
		// master reads the tier back with readWorkerCost in recordWorkerCost.
		const harness = makePi();
		const costPath = join(tempRoot(), "r.cost.json");
		process.env.OM_COST_PATH = costPath;
		process.env.OM_TIER = "fallback";
		trackWorkerCost(harness.pi);

		await handlerFor(harness, "message_end")({ message: { role: "assistant", usage: { cost: { total: 0.5 } } } });
		await handlerFor(harness, "agent_end")({}, {});
		expect(readWorkerCost(costPath)).toEqual({ costUsd: 0.5, tier: "fallback" });
	});

	it("drops an unrecognised OM_TIER instead of stamping it", async () => {
		const harness = makePi();
		const costPath = join(tempRoot(), "r.cost.json");
		process.env.OM_COST_PATH = costPath;
		process.env.OM_TIER = "tier2";
		trackWorkerCost(harness.pi);

		await handlerFor(harness, "message_end")({ message: { role: "assistant", usage: { cost: { total: 0.25 } } } });
		await handlerFor(harness, "agent_end")({}, {});
		expect(readWorkerCost(costPath)).toEqual({ costUsd: 0.25 });
	});

	it("swallows a cost-write failure so telemetry never crashes the worker", async () => {
		const harness = makePi();
		const blocked = join(tempRoot(), "blocked");
		writeFileSync(blocked, "not a directory");
		process.env.OM_COST_PATH = join(blocked, "r.cost.json");
		trackWorkerCost(harness.pi);

		await handlerFor(harness, "message_end")({ message: { role: "assistant", usage: { cost: { total: 1 } } } });
		// The path's parent is a regular file, so the atomic write cannot create it.
		await expect(handlerFor(harness, "agent_end")({}, {})).resolves.toBeUndefined();
		expect(readFileSync(blocked, "utf-8")).toBe("not a directory");
	});
});
