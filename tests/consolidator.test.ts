import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";

/** Shoehorned: pi's ToolDefinition.execute takes 5 params; tests invoke the 2 used ones. */
type ToolExec = { execute(toolCallId: string, params: unknown): Promise<{ content: Array<{ text?: string }> }> };

import { registerConsolidatorTools } from "../agent/consolidator/tools.js";
import { buildWorkerEnv } from "../src/spawn/launch.js";

describe("buildWorkerEnv(consolidator)", () => {
	it("sets role, run id, and the .memory sandbox root", () => {
		const env = buildWorkerEnv("consolidator", { memoryRoot: "/proj/.memory/sess-1", runId: "c1" });
		expect(env.OM_WORKER).toBe("consolidator");
		expect(env.OM_RUN_ID).toBe("c1");
		expect(env.OM_MEMORY_DIR).toBe("/proj/.memory/sess-1");
	});
});

describe("registerConsolidatorTools (scoped to .memory/)", () => {
	let cwd: string;
	let memoryRoot: string;
	let tools: Map<string, ToolExec>;

	beforeEach(() => {
		cwd = mkdtempSync(join(tmpdir(), "om-cons-tools-"));
		memoryRoot = join(cwd, ".memory");
		tools = new Map();
		const fakePi = { registerTool: (def: ToolDefinition) => tools.set(def.name, def as unknown as ToolExec) } as unknown as ExtensionAPI;
		registerConsolidatorTools(fakePi, memoryRoot);
	});
	afterEach(() => {
		rmSync(cwd, { recursive: true, force: true });
	});

	it("registers the scoped tool belt (no terminal report tool)", () => {
		expect([...tools.keys()].sort()).toEqual(["edit", "grep", "ls", "read", "write"].sort());
	});

	it("write then read a topic file", async () => {
		const res = await tools.get("write")!.execute("1", { path: "auth.md", content: "---\nid: auth\n---\nbody" });
		expect(res.content[0].text).toContain("Wrote auth.md");
		expect(readFileSync(join(memoryRoot, "auth.md"), "utf-8")).toContain("body");
		const read = await tools.get("read")!.execute("2", { path: "auth.md" });
		expect(read.content[0].text).toContain("body");
	});

	it("refuses to write or edit INDEX.md", async () => {
		const w = await tools.get("write")!.execute("1", { path: "INDEX.md", content: "x" });
		expect(w.content[0].text).toContain("generated automatically");
		expect(existsSync(join(memoryRoot, "INDEX.md"))).toBe(false);
	});

	it("rejects paths that escape .memory/", async () => {
		const r = await tools.get("write")!.execute("1", { path: "../escape.md", content: "x" });
		expect(r.content[0].text).toContain("escapes .memory/");
		expect(existsSync(join(cwd, "escape.md"))).toBe(false);
	});

	it("edit replaces an exact unique substring and rejects ambiguous matches", async () => {
		await tools.get("write")!.execute("1", { path: "t.md", content: "alpha beta alpha" });
		const ambiguous = await tools.get("edit")!.execute("2", { path: "t.md", oldText: "alpha", newText: "X" });
		expect(ambiguous.content[0].text).toContain("ambiguous");
		const ok = await tools.get("edit")!.execute("3", { path: "t.md", oldText: "beta", newText: "BETA" });
		expect(ok.content[0].text).toContain("Edited");
		expect(readFileSync(join(memoryRoot, "t.md"), "utf-8")).toBe("alpha BETA alpha");
	});

	it("ls and grep operate within .memory/", async () => {
		await tools.get("write")!.execute("1", { path: "auth.md", content: "uses JWT tokens" });
		await tools.get("write")!.execute("2", { path: "deploy.md", content: "uses fly.io" });
		const ls = await tools.get("ls")!.execute("3", {});
		// Exact text, not `output.sort()`: sorting the observed value before
		// comparing made this case order-blind (see the ordering block below).
		expect(ls.content[0]?.text).toBe("auth.md\ndeploy.md");
		const grep = await tools.get("grep")!.execute("4", { pattern: "JWT" });
		expect(grep.content[0].text).toContain("auth.md:1");
	});

	it("read rejects an escaping path and reports a missing file", async () => {
		const escape = await tools.get("read")!.execute("1", { path: "../secrets.md" });
		expect(escape.content[0].text).toContain("escapes .memory/");
		const missing = await tools.get("read")!.execute("2", { path: "nope.md" });
		expect(missing.content[0].text).toContain("no such file: nope.md");
	});

	it("edit reports a missing file and an oldText that never occurs", async () => {
		const missing = await tools.get("edit")!.execute("1", { path: "nope.md", oldText: "a", newText: "b" });
		expect(missing.content[0].text).toContain("no such file: nope.md");
		await tools.get("write")!.execute("2", { path: "t.md", content: "alpha" });
		const absent = await tools.get("edit")!.execute("3", { path: "t.md", oldText: "gamma", newText: "x" });
		expect(absent.content[0].text).toContain("oldText not found");
	});

	it("grep rejects a bad regex, reports no matches, and can target a single file", async () => {
		await tools.get("write")!.execute("1", { path: "auth.md", content: "uses JWT tokens\nsecond line" });
		const bad = await tools.get("grep")!.execute("2", { pattern: "([unclosed" });
		expect(bad.content[0].text).toContain("invalid regex");
		const none = await tools.get("grep")!.execute("3", { pattern: "absent-token" });
		expect(none.content[0].text).toBe("(no matches)");
		const oneFile = await tools.get("grep")!.execute("4", { pattern: "second", path: "auth.md" });
		expect(oneFile.content[0].text).toBe("auth.md:2: second line");
		const noDir = await tools.get("grep")!.execute("5", { pattern: "x", path: "missing" });
		expect(noDir.content[0].text).toBe("(no matches)");
		const escape = await tools.get("grep")!.execute("6", { pattern: "x", path: "../" });
		expect(escape.content[0].text).toContain("escapes .memory/");
	});

	it("grep recurses into subdirectories but skips dot-prefixed runtime dirs", async () => {
		await tools.get("write")!.execute("1", { path: "topics/deep.md", content: "needle here" });
		await tools.get("write")!.execute("2", { path: ".runs/hidden.md", content: "needle here" });
		const hits = await tools.get("grep")!.execute("3", { pattern: "needle" });
		// `relPath` comes from path.relative(), so it carries the host's separator: normalise it,
		// otherwise this case only ever runs on the platform it was written on.
		expect((hits.content[0].text ?? "").replaceAll("\\", "/")).toBe("topics/deep.md:1: needle here");
	});

	it("grep's 200-hit guard bounds file traversal, not output", async () => {
		// The guard is checked after each file, so a single match-heavy file still yields all of
		// its hits and only the *next* file is skipped. Read-only about the current behaviour:
		// it means `grep` output is not actually bounded at 200 lines.
		const many = Array.from({ length: 250 }, (_, i) => `needle ${i}`).join("\n");
		await tools.get("write")!.execute("1", { path: "many.md", content: many });
		const hits = await tools.get("grep")!.execute("2", { pattern: "needle" });
		const lines = (hits.content[0].text ?? "").split("\n");
		expect(lines).toHaveLength(250);
		expect(lines[249]).toContain("many.md:250: needle 249");
	});

	it("edit refuses an escaping path and INDEX.md", async () => {
		const escape = await tools.get("edit")!.execute("1", { path: "../outside.md", oldText: "a", newText: "b" });
		expect(escape.content[0].text).toContain("escapes .memory/");
		// The `write` tool refuses to create INDEX.md, so seed it directly to reach `edit`'s own guard.
		mkdirSync(memoryRoot, { recursive: true });
		writeFileSync(join(memoryRoot, "INDEX.md"), "generated", "utf-8");
		const indexed = await tools.get("edit")!.execute("3", { path: "INDEX.md", oldText: "generated", newText: "hacked" });
		expect(indexed.content[0].text).toContain("generated automatically");
		expect(readFileSync(join(memoryRoot, "INDEX.md"), "utf-8")).toBe("generated");
	});
});

/**
 * The `ls` tool publishes exactly one contract: the order of the names it returns. That is the
 * contract nocka_task 832f7103 changed — Sonar S2871 asked for a `localeCompare` comparator
 * instead of the bare `sort()`'s UTF-16 code-unit order. Nothing pinned that order before this
 * block: the only case touching `ls` compared `output.sort()` against a sorted expectation, so
 * it read green for any order the tool could produce and could not tell the fix from its absence.
 */
describe("ls tool ordering and empty states (locale-aware sort, S2871)", () => {
	let cwd: string;
	let memoryRoot: string;
	let tools: Map<string, ToolExec>;

	beforeEach(() => {
		cwd = mkdtempSync(join(tmpdir(), "om-cons-ls-"));
		memoryRoot = join(cwd, ".memory");
		tools = new Map();
		const fakePi = { registerTool: (def: ToolDefinition) => tools.set(def.name, def as unknown as ToolExec) } as unknown as ExtensionAPI;
		registerConsolidatorTools(fakePi, memoryRoot);
	});
	afterEach(() => {
		rmSync(cwd, { recursive: true, force: true });
	});

	const write = (path: string, content = "x") => tools.get("write")!.execute("w", { path, content });
	const ls = (params: unknown = {}) => tools.get("ls")!.execute("l", params);
	const text = (res: { content: Array<{ text?: string }> }) => res.content[0]?.text ?? "";

	it("orders names by locale collation, not by UTF-16 code unit", async () => {
		// Code-unit order would be Beta.md, Zoo.md, apple.md ('B' < 'Z' < 'a'); a locale-aware
		// comparator ignores case at the primary level and gives apple.md, Beta.md, Zoo.md.
		await write("Zoo.md");
		await write("apple.md");
		await write("Beta.md");
		expect(text(await ls())).toBe("apple.md\nBeta.md\nZoo.md");
	});

	it("sorts an accented name beside its base letter instead of after 'z'", async () => {
		// 'ä' is U+00E4, so code-unit order parks it after 'z' (U+007A); collation does not.
		await write("z.md");
		await write("ä.md");
		await write("a.md");
		expect(text(await ls())).toBe("a.md\nä.md\nz.md");
	});

	it("hides dot-prefixed runtime entries, reporting (empty) when nothing else is present", async () => {
		await write(".runs/keep.json", "{}");
		expect(text(await ls())).toBe("(empty)");
	});

	it("lists a named subdirectory, returning bare entry names in locale order", async () => {
		await write("sub/Zeta.md");
		await write("sub/alpha.md");
		expect(text(await ls({ path: "sub" }))).toBe("alpha.md\nZeta.md");
	});

	it("reports an empty store for a path that does not exist", async () => {
		expect(text(await ls({ path: "missing" }))).toBe("(.memory/ is empty)");
	});

	it("refuses a listing path that escapes .memory/", async () => {
		expect(text(await ls({ path: "../" }))).toContain("escapes .memory/");
	});
});
