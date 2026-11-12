import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";

/** Shoehorned: pi's ToolDefinition.execute takes 5 params; tests invoke the 2 used ones. */
type ToolExec = { execute(toolCallId: string, params: unknown): Promise<unknown> };

import { AGENT_EXTENSION_PATH, buildWorkerArgv, buildWorkerEnv, modelArg, resolvePiBinary } from "../src/spawn/launch.js";
import { readObserverResult, runResultPath, runsDir, writeObserverResult } from "../src/spawn/runs.js";
import { registerObserverTool } from "../agent/observer/tool.js";

// OS-facing paths (argv, env, fs) keep the host's native separators — normalise at the
// assertion boundary so the expected literal stays POSIX and valid on every platform.
const posixOf = (p: string) => p.split(sep).join("/");

describe("launch argv + env", () => {
	const model = { provider: "anthropic" as const, id: "claude-sonnet-4-6", thinking: "low" as const };

	it("builds the headless yt-edit-style flag set", () => {
		const argv = buildWorkerArgv({ model, sessionName: "om-observer-x", kickoffPrompt: "go" });
		expect(argv).toContain("--no-extensions");
		expect(argv).toContain("--no-builtin-tools");
		expect(argv).toContain("--no-skills");
		expect(argv).toContain("--no-prompt-templates");
		expect(argv).toContain("--no-context-files");
		expect(argv[argv.indexOf("--model") + 1]).toBe("anthropic/claude-sonnet-4-6");
		expect(argv[argv.indexOf("--thinking") + 1]).toBe("low");
		expect(argv[argv.indexOf("-e") + 1]).toBe(AGENT_EXTENSION_PATH);
		expect(argv[argv.indexOf("-n") + 1]).toBe("om-observer-x");
		expect(argv[argv.indexOf("-p") + 1]).toBe("go");
		expect(posixOf(AGENT_EXTENSION_PATH).endsWith("/agent/index.ts")).toBe(true);
		// Guard against an accidental conversion of the OS-facing argv path to posix separators.
		expect(AGENT_EXTENSION_PATH.endsWith(join("agent", "index.ts"))).toBe(true);
	});

	it("omits --thinking when no level is configured", () => {
		const argv = buildWorkerArgv({ model: { provider: "x", id: "y" }, sessionName: "n", kickoffPrompt: "p" });
		expect(argv).not.toContain("--thinking");
	});

	it("formats the model arg as provider/id", () => {
		expect(modelArg(model)).toBe("anthropic/claude-sonnet-4-6");
	});

	it("falls back to `pi` on PATH when argv[1] is absent, missing, or not a JS entry", () => {
		// The fallback is the broken-install/launcher path: it decides whether the worker
		// runs `node <entry> ...` or bare `pi ...`. argv[1] is the only input, so drive it
		// directly and restore it even if an assertion throws.
		const saved = process.argv[1];
		try {
			// No script entry at all (e.g. `node -e`): the `if (entry)` guard fails.
			process.argv[1] = "";
			expect(resolvePiBinary()).toEqual({ command: "pi", baseArgs: [] });

			// A recorded entry that no longer exists on disk (moved or broken symlink):
			// realpathSync throws and the catch falls through to the PATH fallback.
			process.argv[1] = join(tmpdir(), "om-no-such-pi-entry-9876.js");
			expect(resolvePiBinary()).toEqual({ command: "pi", baseArgs: [] });

			// A real entry that is not a .mjs/.cjs/.js module (e.g. a wrapper script).
			process.argv[1] = fileURLToPath(import.meta.url);
			expect(resolvePiBinary()).toEqual({ command: "pi", baseArgs: [] });
		} finally {
			process.argv[1] = saved;
		}
	});

	it("sets the worker IPC env vars", () => {
		const memoryRoot = "/proj/.memory/sess-1";
		const env = buildWorkerEnv("observer", { memoryRoot, runId: "r1" });
		expect(env.OM_WORKER).toBe("observer");
		expect(env.OM_RUN_ID).toBe("r1");
		// Chunk travels via piped stdin (prepended to the `-p` message by pi), not via env/file/argv.
		expect(env.OM_CHUNK_PATH).toBeUndefined();
		expect(env.OM_RESULT_PATH).toBe(runResultPath(memoryRoot, "r1"));
		expect(env.OM_MEMORY_DIR).toBe(memoryRoot);
	});

	it("stamps the run's model tier for observer spawns only", () => {
		const memoryRoot = "/proj/.memory/sess-1";
		// Guards the spawn-side half of the cost-tier chain: the orchestrator announces the tier
		// here and the worker's cost file reports it back (agent/cost.ts). Without this stamp the
		// om.cost entry silently loses the tier even though dispatch chose one.
		const savedTier = process.env.OM_TIER;
		delete process.env.OM_TIER;
		try {
			expect(buildWorkerEnv("observer", { memoryRoot, runId: "r1", tier: "fallback" }).OM_TIER).toBe("fallback");
			expect(buildWorkerEnv("observer", { memoryRoot, runId: "r1", tier: "primary" }).OM_TIER).toBe("primary");
			// Consolidator spawns carry no tier — the model chain is an observer concern.
			expect(buildWorkerEnv("consolidator", { memoryRoot, runId: "c1" })).not.toHaveProperty("OM_TIER");
		} finally {
			if (savedTier === undefined) delete process.env.OM_TIER;
			else process.env.OM_TIER = savedTier;
		}
	});

	it("resolves run paths under the session memory root's .runs", () => {
		expect(posixOf(runsDir("/proj/.memory/sess-1"))).toBe("/proj/.memory/sess-1/.runs");
	});
});

describe("observer result IPC round-trip", () => {
	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "om-runs-"));
	});
	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	it("writes and reads back valid observations, dropping malformed ones", () => {
		const path = join(dir, "r.result.json");
		writeObserverResult(path, {
			observations: [
				{ timestamp: "2026-06-25 14:30", content: "ok" },
				{ timestamp: "2026-06-25 14:31", content: "  " }, // dropped: blank content
			],
		});
		const result = readObserverResult(path);
		expect(result.observations).toEqual([{ timestamp: "2026-06-25 14:30", content: "ok" }]);
	});

	it("throws on a result file missing the observations array", () => {
		const path = join(dir, "bad.result.json");
		writeFileSync(path, JSON.stringify({ nope: true }));
		expect(() => readObserverResult(path)).toThrow();
	});
});

describe("registerObserverTool", () => {
	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "om-tool-"));
	});
	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	it("writes an empty result file on registration and accumulates across calls", async () => {
		const path = join(dir, "r.result.json");
		let tool!: ToolExec;
		const fakePi = { registerTool: (def: ToolDefinition) => (tool = def as unknown as ToolExec) } as unknown as ExtensionAPI;

		registerObserverTool(fakePi, path);
		expect(readObserverResult(path).observations).toEqual([]);

		await tool.execute("id1", { observations: [{ timestamp: "2026-06-25 14:30", content: "first" }] });
		await tool.execute("id2", {
			observations: [
				{ timestamp: "2026-06-25 14:30", content: "first" }, // duplicate
				{ timestamp: "2026-06-25 14:31", content: "second" },
			],
		});

		expect(readObserverResult(path).observations).toEqual([
			{ timestamp: "2026-06-25 14:30", content: "first" },
			{ timestamp: "2026-06-25 14:31", content: "second" },
		]);
	});
});
