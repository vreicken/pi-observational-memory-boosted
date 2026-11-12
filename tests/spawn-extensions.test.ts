import { describe, expect, it } from "vitest";
import { resolve } from "node:path";
import { join } from "node:path";

import { AGENT_EXTENSION_PATH, buildWorkerArgv } from "../src/spawn/launch.js";
import { resolveWorkerExtensionEntries } from "../src/spawn/extensions.js";

const model = { provider: "commandcode" as const, id: "deepseek/deepseek-v4.1-flash" };

describe("resolveWorkerExtensionEntries — config entries → argv-ready -e values", () => {
	it("resolves npm: sugar to the user-scope install dir, never an unresolved npm: string", () => {
		const resolved = resolveWorkerExtensionEntries(["npm:pi-commandcode-provider"], "/proj", join("agent", "dir"));
		// pi parses `-e npm:<pkg>` as a TEMPORARY-scope source (hashed temp dir + per-spawn
		// network probe); OM must hand it the resolved user-scope path instead.
		expect(resolved).toEqual([join("agent", "dir", "npm", "node_modules", "pi-commandcode-provider")]);
		expect(resolved.join(" ")).not.toContain("npm:");
	});

	it("passes absolute paths, package-root directories and builtin: values through verbatim", () => {
		const entries = ["/abs/ext.ts", "/abs/pkg-root", "builtin:mcp"];
		expect(resolveWorkerExtensionEntries(entries, "/proj")).toEqual(entries);
	});

	it("resolves relative entries against the MASTER cwd (the worker cwd is the memory root)", () => {
		expect(resolveWorkerExtensionEntries(["./ext/entry.ts"], "/proj")).toEqual([
			resolve("/proj", "./ext/entry.ts"),
		]);
		// Relative never reaches pi as-is.
		expect(resolveWorkerExtensionEntries(["./ext/entry.ts"], "/proj")).not.toContain("./ext/entry.ts");
	});

	it("skips empty entries and resolves nothing for an empty/undefined list", () => {
		expect(resolveWorkerExtensionEntries([], "/proj")).toEqual([]);
		expect(resolveWorkerExtensionEntries(undefined, "/proj")).toEqual([]);
		expect(resolveWorkerExtensionEntries([""], "/proj")).toEqual([]);
	});

	it("skips a bare npm: with no package name instead of resolving to the node_modules dir itself", () => {
		expect(resolveWorkerExtensionEntries(["npm:"], "/proj", join("agent", "dir"))).toEqual([]);
	});

	it("keeps the sugar form inside a package name only after the npm: prefix", () => {
		// A bare path that merely contains "npm:" is not sugar — it resolves as a relative path.
		expect(resolveWorkerExtensionEntries(["some/npm:/thing"], "/proj")).toEqual([resolve("/proj", "some/npm:/thing")]);
	});
});

describe("buildWorkerArgv — the workerExtensions whitelist", () => {
	it("adds no extra -e pairs when the whitelist is empty or absent (byte-identical argv)", () => {
		for (const workerExtensions of [undefined, []]) {
			const argv = buildWorkerArgv({ model, sessionName: "n", kickoffPrompt: "p", workerExtensions });
			const eCount = argv.filter((a) => a === "-e").length;
			expect(eCount).toBe(1);
			expect(argv[argv.indexOf("-e") + 1]).toBe(AGENT_EXTENSION_PATH);
		}
	});

	it("appends one -e pair per whitelisted entry BEFORE the agent extension, keeping -ne", () => {
		const argv = buildWorkerArgv({
			model,
			sessionName: "n",
			kickoffPrompt: "p",
			workerExtensions: ["/abs/pkg-root", "builtin:mcp", join("agent", "npm", "node_modules", "pi-commandcode-provider")],
		});
		expect(argv).toContain("--no-extensions");
		const ePositions: number[] = [];
		for (const [i, arg] of argv.entries()) if (arg === "-e") ePositions.push(i);
		expect(ePositions).toHaveLength(4);
		// Whitelisted entries first, in order, then the agent extension last.
		expect(argv[ePositions[0] + 1]).toBe("/abs/pkg-root");
		expect(argv[ePositions[1] + 1]).toBe("builtin:mcp");
		expect(argv[ePositions[2] + 1]).toBe(join("agent", "npm", "node_modules", "pi-commandcode-provider"));
		expect(argv[ePositions[3] + 1]).toBe(AGENT_EXTENSION_PATH);
		// The session/prompt args follow the extension entries.
		expect(argv[argv.indexOf("-n") + 1]).toBe("n");
		expect(argv[argv.indexOf("-p") + 1]).toBe("p");
	});
});
