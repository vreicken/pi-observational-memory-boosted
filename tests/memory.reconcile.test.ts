/**
 * The reconciliation backstop (task bfbbffd2 AC 4/AC 5). When a consolidator child resolves
 * `.memory/…` paths one level too deep (pre-fix builds, or a model-invented path no static
 * test can reach), the durable files strand in `<memoryRoot>/.memory/`: JOURNEY.md unread by
 * compaction, topics invisible to listTopics/INDEX.md, duplicates at two levels. After every
 * consolidator exit the parent reconciles: migrate every `*.md` except the generated
 * INDEX.md, converge duplicates (newer mtime wins, proven needed in BOTH directions by live
 * sessions 01a2658b and 01a22d7f), remove the nested dir, and never crash dispatch over a
 * backstop failure.
 */
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { reconcileNestedMemoryDir } from "../src/memory/reconcile.js";
import { listTopics, readJourney } from "../src/memory/paths.js";

let memoryRoot: string;

const TOPIC_FRONT = "---\nid: auth\ntitle: Auth\nsummary: a\nupdated: 2026-05-02\n---\n";

function writeNested(rel: string, content: string): void {
	const path = join(memoryRoot, ".memory", rel);
	mkdirSync(join(path, ".."), { recursive: true });
	writeFileSync(path, content, "utf-8");
}

function writeRoot(rel: string, content: string): void {
	const path = join(memoryRoot, rel);
	mkdirSync(join(path, ".."), { recursive: true });
	writeFileSync(path, content, "utf-8");
}

/** Force deterministic mtimes: newer mtime wins, so the tests must control the clock. */
function setMtime(path: string, ms: number): void {
	utimesSync(path, new Date(ms), new Date(ms));
}

beforeEach(() => {
	memoryRoot = mkdtempSync(join(tmpdir(), "om-reconcile-"));
});

afterEach(() => {
	rmSync(memoryRoot, { recursive: true, force: true });
});

describe("reconcileNestedMemoryDir", () => {
	it("is a no-op (undefined) when there is no nested .memory dir", () => {
		expect(reconcileNestedMemoryDir(memoryRoot)).toBeUndefined();
	});

	it("is a no-op when the nested path is a file, not the bug shape", () => {
		writeRoot(".memory", "not a directory");
		expect(reconcileNestedMemoryDir(memoryRoot)).toBeUndefined();
		expect(statSync(join(memoryRoot, ".memory")).isFile()).toBe(true);
	});

	it("migrates only-nested files to the root, making them visible to the parent readers", () => {
		// Session 01a22d7f shape: the ENTIRE memory nested, root empty.
		writeNested("JOURNEY.md", "## 2026-05-01\nStarted the project.");
		writeNested("auth.md", `${TOPIC_FRONT}body`);
		writeNested("zebra.md", `${TOPIC_FRONT}body`);

		const summary = reconcileNestedMemoryDir(memoryRoot)!;
		expect(summary.migrated.sort()).toEqual(["JOURNEY.md", "auth.md", "zebra.md"]);
		expect(summary.discarded).toEqual([]);
		expect(summary.errors).toEqual([]);
		expect(existsSync(join(memoryRoot, ".memory"))).toBe(false);
		expect(readJourney(memoryRoot)).toContain("Started the project.");
		expect(listTopics(memoryRoot).map((t) => t.filename)).toEqual(["auth.md", "zebra.md"]);
	});

	it("keeps the root copy when it is newer (late root rewrite over stale nested copies)", () => {
		writeNested("auth.md", `${TOPIC_FRONT}stale nested body`);
		writeRoot("auth.md", `${TOPIC_FRONT}fresh root body`);
		setMtime(join(memoryRoot, ".memory", "auth.md"), 1000);
		setMtime(join(memoryRoot, "auth.md"), 2000);

		const summary = reconcileNestedMemoryDir(memoryRoot)!;
		expect(summary.migrated).toEqual([]);
		expect(summary.discarded).toEqual(["auth.md"]);
		expect(existsSync(join(memoryRoot, ".memory"))).toBe(false);
		expect(readFileSync(join(memoryRoot, "auth.md"), "utf-8")).toContain("fresh root body");
	});

	it("replaces the root copy when the nested copy is newer (nested held the ONLY fresh copy)", () => {
		writeNested("auth.md", `${TOPIC_FRONT}fresh nested body`);
		writeRoot("auth.md", `${TOPIC_FRONT}stale root body`);
		setMtime(join(memoryRoot, ".memory", "auth.md"), 2000);
		setMtime(join(memoryRoot, "auth.md"), 1000);

		const summary = reconcileNestedMemoryDir(memoryRoot)!;
		expect(summary.migrated).toEqual(["auth.md"]);
		expect(summary.discarded).toEqual([]);
		expect(existsSync(join(memoryRoot, ".memory"))).toBe(false);
		expect(readFileSync(join(memoryRoot, "auth.md"), "utf-8")).toContain("fresh nested body");
	});

	it("keeps the root copy on an mtime tie (deterministic convergence)", () => {
		writeNested("auth.md", `${TOPIC_FRONT}nested body`);
		writeRoot("auth.md", `${TOPIC_FRONT}root body`);
		setMtime(join(memoryRoot, ".memory", "auth.md"), 1500);
		setMtime(join(memoryRoot, "auth.md"), 1500);

		const summary = reconcileNestedMemoryDir(memoryRoot)!;
		expect(summary.migrated).toEqual([]);
		expect(summary.discarded).toEqual(["auth.md"]);
		expect(readFileSync(join(memoryRoot, "auth.md"), "utf-8")).toContain("root body");
	});

	it("discards a generated INDEX.md instead of migrating it (the parent re-renders it)", () => {
		// Session 01a22d7f: a stale/empty nested INDEX.md must never win over the re-render.
		writeNested("INDEX.md", "# Memory index (stale)");
		writeNested("auth.md", `${TOPIC_FRONT}body`);

		const summary = reconcileNestedMemoryDir(memoryRoot)!;
		expect(summary.migrated).toEqual(["auth.md"]);
		expect(summary.discarded).toEqual(["INDEX.md"]);
		expect(existsSync(join(memoryRoot, "INDEX.md"))).toBe(false);
		expect(existsSync(join(memoryRoot, ".memory"))).toBe(false);
	});

	it("ignores dotfiles and .runs (transient, never migrated) and drops them with the dir", () => {
		writeNested(".runs/run.json", "{}");
		writeNested(".hidden.md", "nope");
		writeNested("auth.md", `${TOPIC_FRONT}body`);

		const summary = reconcileNestedMemoryDir(memoryRoot)!;
		expect(summary.migrated).toEqual(["auth.md"]);
		expect(existsSync(join(memoryRoot, ".hidden.md"))).toBe(false);
		expect(existsSync(join(memoryRoot, ".runs"))).toBe(false);
		expect(existsSync(join(memoryRoot, ".memory"))).toBe(false);
	});

	it("drops non-markdown leftovers with the dir and reports them as discarded", () => {
		// Only `*.md` is durable memory. An interrupted atomicWrite leaves `<file>.md.tmp-<pid>-<ms>`
		// and a model may drop any other scratch file; both are reported (never silently deleted
		// off the books) and never migrated.
		writeNested("auth.md.tmp-1234-5678", "half-written temp file");
		writeNested("notes.txt", "scratch");
		writeNested("auth.md", `${TOPIC_FRONT}body`);

		const summary = reconcileNestedMemoryDir(memoryRoot)!;
		expect(summary.migrated).toEqual(["auth.md"]);
		expect(summary.discarded.sort()).toEqual(["auth.md.tmp-1234-5678", "notes.txt"]);
		expect(summary.errors).toEqual([]);
		expect(existsSync(join(memoryRoot, "notes.txt"))).toBe(false);
		expect(existsSync(join(memoryRoot, "auth.md.tmp-1234-5678"))).toBe(false);
		expect(existsSync(join(memoryRoot, ".memory"))).toBe(false);
	});

	it("never throws when the nested dir cannot be scanned, and leaves it for a retry", () => {
		// The scan is the one step that aborts EVERYTHING (nothing migrates), so the backstop's
		// promise — report, never crash dispatch — has to hold there too. An unreadable
		// subdirectory is the portable way to make readdirSync throw; where the platform or a
		// root user does not enforce the mode, the case cannot be provoked and is skipped.
		writeNested("JOURNEY.md", "## 2026-05-01\nfine");
		const locked = join(memoryRoot, ".memory", "locked");
		mkdirSync(locked, { recursive: true });
		writeFileSync(join(locked, "inner.md"), `${TOPIC_FRONT}unreachable`);
		try {
			chmodSync(locked, 0o000);
			let unreadable = false;
			try {
				readdirSync(locked);
			} catch {
				unreadable = true;
			}
			if (!unreadable) return; // privileged filesystem: the branch is unreachable here

			const summary = reconcileNestedMemoryDir(memoryRoot)!;
			expect(summary.errors).toHaveLength(1);
			expect(summary.errors[0]).toContain("scan failed");
			// Nothing was migrated from a half-read tree, and the dir survives for the next run.
			expect(summary.migrated).toEqual([]);
			expect(existsSync(join(memoryRoot, ".memory"))).toBe(true);
			expect(existsSync(join(memoryRoot, "JOURNEY.md"))).toBe(false);
		} finally {
			chmodSync(locked, 0o755);
		}
	});

	it("leaves the nested dir in place for a retry when a migration fails, and reports it", () => {
		// Force a per-file failure portably: the destination's parent exists as a regular file.
		writeRoot("sub", "a file, not a dir");
		writeNested("sub/auth.md", `${TOPIC_FRONT}body`);
		writeNested("JOURNEY.md", "## 2026-05-01\nfine");

		const summary = reconcileNestedMemoryDir(memoryRoot)!;
		expect(summary.errors).toHaveLength(1);
		expect(summary.errors[0]).toContain("sub/auth.md");
		// The un-failed files still migrated; the dir survives for the next run's retry.
		expect(summary.migrated).toEqual(["JOURNEY.md"]);
		expect(existsSync(join(memoryRoot, ".memory"))).toBe(true);
	});
});
