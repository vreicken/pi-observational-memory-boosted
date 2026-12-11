import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { Runtime } from "../src/runtime.js";
import { resolveWorkerExtensionEntries } from "../src/spawn/extensions.js";

/**
 * `Runtime.ensureConfig` is the ONLY place `masterCwd` is captured, and relative
 * `workerExtensions` entries resolve against it (the worker's cwd is the memory root, so a
 * relative entry must never reach pi as-is). The trigger suites inject `masterCwd` directly,
 * which leaves the production wiring — session_start → ensureConfig → masterCwd → resolution —
 * unpinned: deleting the capture inside ensureConfig would leave every one of them green.
 */

const AGENT_DIR_ENV = "PI_CODING_AGENT_DIR";

let cwd: string;
let agentDir: string;
let savedAgentDir: string | undefined;
const extraRoots: string[] = [];

beforeEach(() => {
	// The global settings layer is redirected at a temp dir so the assertions depend only on
	// what each test writes (see config.test.ts for the same isolation).
	savedAgentDir = process.env[AGENT_DIR_ENV];
	agentDir = mkdtempSync(join(tmpdir(), "om-runtime-agent-"));
	process.env[AGENT_DIR_ENV] = agentDir;
	cwd = mkdtempSync(join(tmpdir(), "om-runtime-"));
	mkdirSync(join(cwd, ".pi"), { recursive: true });
});

afterEach(() => {
	if (savedAgentDir === undefined) delete process.env[AGENT_DIR_ENV];
	else process.env[AGENT_DIR_ENV] = savedAgentDir;
	rmSync(cwd, { recursive: true, force: true });
	rmSync(agentDir, { recursive: true, force: true });
	for (const root of extraRoots) rmSync(root, { recursive: true, force: true });
	extraRoots.length = 0;
});

function writeSettings(namespace: Record<string, unknown>): void {
	writeFileSync(join(cwd, ".pi", "settings.json"), JSON.stringify({ "observational-memory": namespace }), "utf-8");
}

describe("Runtime.ensureConfig — the master cwd workerExtensions resolution depends on", () => {
	it("captures the master cwd and loads the config from it on the first call", () => {
		writeSettings({ workerExtensions: ["./vendor/provider-ext", "npm:pi-commandcode-provider"] });
		const runtime = new Runtime();
		expect(runtime.masterCwd).toBe("");

		runtime.ensureConfig(cwd);

		expect(runtime.configLoaded).toBe(true);
		expect(runtime.masterCwd).toBe(cwd);
		expect(runtime.config.workerExtensions).toEqual(["./vendor/provider-ext", "npm:pi-commandcode-provider"]);
	});

	it("feeds the resolution so a relative entry lands under the master cwd, not the worker root", () => {
		writeSettings({ workerExtensions: ["./vendor/provider-ext", "npm:pi-commandcode-provider"] });
		const runtime = new Runtime();
		runtime.ensureConfig(cwd);

		const resolved = resolveWorkerExtensionEntries(runtime.config.workerExtensions, runtime.masterCwd, agentDir);

		expect(resolved).toEqual([
			resolve(cwd, "./vendor/provider-ext"),
			join(agentDir, "npm", "node_modules", "pi-commandcode-provider"),
		]);
		// The raw relative entry never survives into argv.
		expect(resolved).not.toContain("./vendor/provider-ext");
	});

	it("is first-call-cached: a later cwd neither reloads the config nor moves the resolution base", () => {
		writeSettings({ workerExtensions: ["./vendor/provider-ext"] });
		const runtime = new Runtime();
		runtime.ensureConfig(cwd);

		const other = mkdtempSync(join(tmpdir(), "om-runtime-other-"));
		extraRoots.push(other);
		mkdirSync(join(other, ".pi"), { recursive: true });
		writeFileSync(
			join(other, ".pi", "settings.json"),
			JSON.stringify({ "observational-memory": { workerExtensions: ["/other/ext.ts"] } }),
			"utf-8",
		);

		runtime.ensureConfig(other);

		// Same config object contents and same base — the cache is the documented behaviour.
		expect(runtime.masterCwd).toBe(cwd);
		expect(runtime.config.workerExtensions).toEqual(["./vendor/provider-ext"]);
	});

	it("reloadConfig replaces the cached config (the /om:reconnect-providers path)", () => {
		// ensureConfig caches, so an external writer's new whitelist would only apply next
		// session without this path — and every existing test-side use of reloadConfig is a spy,
		// which pins the CALL rather than the reload.
		writeSettings({ workerExtensions: ["./before-ext"] });
		const runtime = new Runtime();
		runtime.ensureConfig(cwd);
		expect(runtime.config.workerExtensions).toEqual(["./before-ext"]);

		// The props the trigger suites inject directly are not involved: reloadConfig re-reads
		// the settings layer, so the new whitelist is what the next spawn resolves.
		writeSettings({ workerExtensions: ["./after-ext"] });
		runtime.reloadConfig(cwd);

		expect(runtime.configLoaded).toBe(true);
		expect(runtime.masterCwd).toBe(cwd);
		expect(runtime.config.workerExtensions).toEqual(["./after-ext"]);
	});
});

describe("Runtime.abortAllWorkers — session shutdown aborts every observer registration", () => {
	it("aborts each in-flight run's controller and clears the map, whatever its unit list", () => {
		// A dispatch batch registers ONE entry whose `intervals` cover several regions (task
		// 0f61db18 AC 4). abortAllWorkers reads only the controller, so the reshaped value must
		// not lose an abort — every registered run is cancelled, batch or solo.
		const runtime = new Runtime();
		const solo = new AbortController();
		const batch = new AbortController();
		runtime.observersInFlight.set("obs-solo", { controller: solo, intervals: [{ fromId: "u1", toId: "t1" }], tier: "primary" });
		runtime.observersInFlight.set("obs-batch", {
			controller: batch,
			intervals: [
				{ fromId: "u2", toId: "t2" },
				{ fromId: "u3", toId: "t3" },
				{ fromId: "u4", toId: "t4" },
			],
			tier: "fallback",
		});

		runtime.abortAllWorkers();

		expect(solo.signal.aborted).toBe(true);
		expect(batch.signal.aborted).toBe(true);
		expect(runtime.observersInFlight.size).toBe(0);
		expect(runtime.inFlightIntervals()).toEqual([]);
	});
	it("also aborts and clears the consolidator run", () => {
		const runtime = new Runtime();
		const controller = new AbortController();
		runtime.consolidatorController = controller;
		runtime.consolidatorInFlight = true;

		runtime.abortAllWorkers();

		expect(controller.signal.aborted).toBe(true);
		expect(runtime.consolidatorController).toBeUndefined();
		expect(runtime.consolidatorInFlight).toBe(false);
	});
});
