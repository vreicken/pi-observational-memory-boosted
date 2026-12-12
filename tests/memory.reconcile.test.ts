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

	// Repair-cycle regression (QA finding, bfbbffd2): the blanket rmSync must never destroy a
	// file the scan did not visit. The doubled-prefix shape hides durable .md under a
	// dot-named DIRECTORY inside the nested dir — scanned, not skipped.
	it("scans into dot-named directories: a doubled-prefix .md migrates, nothing is unreported", () => {
		// The exact probe shape QA used to prove the silent delete.
		writeNested(".memory/only-copy.md", "PREMIUM CONTENT");
		writeNested("auth.md", `${TOPIC_FRONT}body`);

		const summary = reconcileNestedMemoryDir(memoryRoot)!;
		// Accounted for in exactly one list, by name.
		expect(summary.migrated).toEqual(["auth.md", "only-copy.md"]);
		expect(summary.discarded).toEqual([]);
		expect(summary.errors).toEqual([]);
		expect(readFileSync(join(memoryRoot, "only-copy.md"), "utf-8")).toBe("PREMIUM CONTENT");
		expect(readFileSync(join(memoryRoot, "auth.md"), "utf-8")).toContain("body");
		// The nested dir is gone — INCLUDING the doubled copy of it (stripped by the
		// destination normalization; migrating the shape must not recreate the dir).
		expect(existsSync(join(memoryRoot, ".memory"))).toBe(false);
	});

	it("normalizes a doubled-prefix .md to its root-level destination (no recreated nesting)", () => {
		writeNested(".memory/.memory/auth.md", `${TOPIC_FRONT}doubled body`);

		const summary = reconcileNestedMemoryDir(memoryRoot)!;
		expect(summary.migrated).toEqual(["auth.md"]);
		expect(existsSync(join(memoryRoot, "auth.md"))).toBe(true);
		expect(existsSync(join(memoryRoot, ".memory"))).toBe(false);
	});

	it("reports a non-.md leftover under a dot-named directory in discarded, then removes the dir", () => {
		writeNested(".memory/notes.txt", "scratch");

		const summary = reconcileNestedMemoryDir(memoryRoot)!;
		expect(summary.migrated).toEqual([]);
		expect(summary.discarded).toEqual(["notes.txt"]);
		expect(summary.errors).toEqual([]);
		expect(existsSync(join(memoryRoot, ".memory"))).toBe(false);
	});

	it("discards a doubled-prefix INDEX.md as generated and does not render it at the root", () => {
		writeNested(".memory/INDEX.md", "# stale generated copy");

		const summary = reconcileNestedMemoryDir(memoryRoot)!;
		expect(summary.discarded).toEqual(["INDEX.md"]);
		expect(summary.migrated).toEqual([]);
		expect(existsSync(join(memoryRoot, "INDEX.md"))).toBe(false);
	});

	it("accounts a doubled-prefix copy exactly once when it converges with a newer root copy", () => {
		writeNested(".memory/auth.md", `${TOPIC_FRONT}older doubled body`);
		writeRoot("auth.md", `${TOPIC_FRONT}newer root body`);
		setMtime(join(memoryRoot, ".memory", ".memory", "auth.md"), 1000);
		setMtime(join(memoryRoot, "auth.md"), 2000);

		const summary = reconcileNestedMemoryDir(memoryRoot)!;
		expect(summary.migrated).toEqual([]);
		expect(summary.discarded).toEqual(["auth.md"]);
		expect(readFileSync(join(memoryRoot, "auth.md"), "utf-8")).toContain("newer root body");
		expect(existsSync(join(memoryRoot, ".memory"))).toBe(false);
	});

	it("converges two nested copies of one file (top-level + doubled prefix) by mtime when the root has neither", () => {
		// Both copies stranded INSIDE the nested dir: `<root>/.memory/auth.md` and
		// `<root>/.memory/.memory/auth.md`, one durable file two levels down. The destination
		// normalization collapses them onto one root path, so whichever copy is newer must win
		// regardless of which the sorted scan reaches first — otherwise the doubled-prefix shape
		// would silently decide the outcome by scan order instead of by mtime.
		writeNested(".memory/auth.md", `${TOPIC_FRONT}doubled older body`);
		writeNested("auth.md", `${TOPIC_FRONT}top-level newer body`);
		setMtime(join(memoryRoot, ".memory", ".memory", "auth.md"), 1000);
		setMtime(join(memoryRoot, ".memory", "auth.md"), 2000);

		const summary = reconcileNestedMemoryDir(memoryRoot)!;
		expect(readFileSync(join(memoryRoot, "auth.md"), "utf-8")).toContain("top-level newer body");
		expect(readFileSync(join(memoryRoot, "auth.md"), "utf-8")).not.toContain("doubled older body");
		expect(summary.migrated).toContain("auth.md");
		expect(summary.errors).toEqual([]);
		expect(existsSync(join(memoryRoot, ".memory"))).toBe(false);
	});

	it("lets the doubled-prefix copy win when IT is the newer of two nested copies", () => {
		// The mirror image of the case above: the copy the sorted scan reaches FIRST is the newer
		// one, so it migrates before the top-level copy is even looked at. Content convergence is
		// asserted; the summary lists are deliberately not (a name reachable through both shapes
		// may be recorded once per copy that was examined — bookkeeping, no data effect).
		writeNested(".memory/auth.md", `${TOPIC_FRONT}doubled newer body`);
		writeNested("auth.md", `${TOPIC_FRONT}top-level older body`);
		setMtime(join(memoryRoot, ".memory", ".memory", "auth.md"), 2000);
		setMtime(join(memoryRoot, ".memory", "auth.md"), 1000);

		const summary = reconcileNestedMemoryDir(memoryRoot)!;
		expect(readFileSync(join(memoryRoot, "auth.md"), "utf-8")).toContain("doubled newer body");
		expect(readFileSync(join(memoryRoot, "auth.md"), "utf-8")).not.toContain("top-level older body");
		expect(summary.errors).toEqual([]);
		expect(existsSync(join(memoryRoot, ".memory"))).toBe(false);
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
