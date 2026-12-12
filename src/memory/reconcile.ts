/**
 * Post-run reconciliation backstop (task bfbbffd2 AC 4). The consolidator child is an LLM: a
 * static path-contract test pins what the prose instructs, but no test can stop the model
 * from inventing a `.memory/…` path that predates the shared resolver's normalization — or a
 * stranded dir left by an older build. When that happened, the files landed one level too
 * deep, in `<memoryRoot>/.memory/`, invisible to the child itself (its ls/grep skip
 * dot-names) and to every parent-side reader (`readJourney`, `listTopics`, INDEX.md).
 *
 * After EVERY consolidator exit — clean OR failed (a failed run strands files too) — the
 * parent calls `reconcileNestedMemoryDir`: every durable `*.md` under the nested dir (except
 * the generated INDEX.md, which the parent re-renders) migrates into the memory root,
 * root-vs-nested duplicates converge deterministically (newer mtime wins, ties keep the root
 * copy), and the nested dir is removed once nothing in it failed to migrate. Dotfiles and
 * `.runs/` (transient IPC) are ignored. Per-file failures are swallowed and reported in the
 * summary — the caller warns via the worker error channel and re-runs happen on the next
 * consolidator run; dispatch must never crash over a backstop.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { atomicWrite, INDEX_FILENAME } from "./paths.js";

export type NestedMemoryReconciliation = {
	/** Relative paths moved from the nested dir into the memory root (new copy won or root had none). */
	migrated: string[];
	/**
	 * Relative paths dropped from the nested dir without migrating: the root copy was
	 * equal-or-newer, or the file is generated (INDEX.md) / not durable (no `.md` extension).
	 */
	discarded: string[];
	/** Per-file failure messages. Non-empty means the nested dir was left in place for a retry. */
	errors: string[];
};

/** Collect every non-dot entry under `dir`, recursively, as paths relative to `dir`. */
function collectRelative(dir: string, relBase: string, out: string[]): void {
	for (const name of readdirSync(dir)) {
		if (name.startsWith(".")) continue; // .runs and temp files — transient, never migrated
		const full = join(dir, name);
		const rel = relBase === "" ? name : `${relBase}/${name}`;
		if (statSync(full).isDirectory()) collectRelative(full, rel, out);
		else out.push(rel);
	}
}

/**
 * Reconcile a nested `<memoryRoot>/.memory/` directory into `memoryRoot`. Returns undefined
 * when there is nothing to reconcile (no nested dir). Never throws: per-file failures are
 * swallowed into the summary's `errors`, and the nested dir is only removed when every file
 * in it was successfully migrated or deliberately discarded — anything that failed stays for
 * the next run's retry.
 */
export function reconcileNestedMemoryDir(memoryRoot: string): NestedMemoryReconciliation | undefined {
	const nested = join(memoryRoot, ".memory");
	if (!existsSync(nested)) return undefined;
	if (!statSync(nested).isDirectory()) return undefined; // a file named .memory is not the bug shape

	const summary: NestedMemoryReconciliation = { migrated: [], discarded: [], errors: [] };
	const relativePaths: string[] = [];
	try {
		collectRelative(nested, "", relativePaths);
	} catch (error) {
		summary.errors.push(`scan failed: ${error instanceof Error ? error.message : String(error)}`);
		return summary;
	}

	for (const rel of relativePaths) {
		const nestedPath = join(nested, rel);
		const rootPath = join(memoryRoot, rel);
		try {
			if (rel === INDEX_FILENAME) {
				// Generated; the parent re-renders it from the (now root-visible) topics. Discard.
				rmSync(nestedPath);
				summary.discarded.push(rel);
				continue;
			}
			if (!rel.endsWith(".md")) {
				// Not durable memory (e.g. a leftover atomic-write temp file). Dropped with the dir.
				rmSync(nestedPath);
				summary.discarded.push(rel);
				continue;
			}
			if (!existsSync(rootPath)) {
				mkdirSync(dirname(rootPath), { recursive: true });
				renameSync(nestedPath, rootPath); // atomic move — the only copy, keep it whole
				summary.migrated.push(rel);
				continue;
			}
			// Duplicate at both levels: converge deterministically — newer mtime wins, ties keep
			// the root copy. Both directions occur in live data: a late root rewrite over stale
			// nested copies, and an old build that nested the ONLY copies.
			const nestedMtime = statSync(nestedPath).mtimeMs;
			const rootMtime = statSync(rootPath).mtimeMs;
			if (nestedMtime > rootMtime) {
				atomicWrite(rootPath, readFileSync(nestedPath, "utf-8"));
				rmSync(nestedPath);
				summary.migrated.push(rel);
			} else {
				rmSync(nestedPath);
				summary.discarded.push(rel);
			}
		} catch (error) {
			summary.errors.push(`${rel}: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	if (summary.errors.length === 0) {
		try {
			rmSync(nested, { recursive: true, force: true });
		} catch (error) {
			summary.errors.push(`remove failed: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	return summary;
}
