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
 * copy), and the nested dir is removed once nothing in it failed to migrate. The contract is
 * to never delete what was not scanned and accounted: dot FILES (atomic-write leftovers,
 * hidden scratch) and `.runs/` (transient IPC) are the only policy-excluded drops — any
 * OTHER dot-named directory under the nested dir is scanned, so a `.md` hidden inside one
 * (the doubled-prefix shape the old resolver produced: `<root>/.memory/.memory/x.md`) is
 * migrated or reported, never destroyed silently. Collected relative paths are normalized
 * (leading `.memory/` segments stripped — the same rule as the shared resolver) before they
 * become root-level destinations. Per-file failures are swallowed and reported in the
 * summary — the caller warns via the worker error channel and re-runs happen on the next
 * consolidator run; dispatch must never crash over a backstop.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { atomicWrite, INDEX_FILENAME, normalizeMemoryPath } from "./paths.js";

export type NestedMemoryReconciliation = {
	/**
	 * Root-level paths (normalized, deduped, sorted) that now exist in the memory root because
	 * a nested copy won (or the root had none).
	 */
	migrated: string[];
	/**
	 * Root-level paths (normalized, deduped, sorted) dropped from the nested dir without
	 * migrating: the root copy was equal-or-newer, or the file is generated (INDEX.md) / not
	 * durable (no `.md` extension).
	 */
	discarded: string[];
	/** Per-file failure messages. Non-empty means the nested dir was left in place for a retry. */
	errors: string[];
};

/**
 * Collect the files under `dir` recursively, as paths relative to `dir`. Dot-named FILES are
 * skipped (temp leftovers — dropped with the dir, sanctioned by the AC's "except dotfiles"),
 * and `.runs/` is skipped outright (transient worker IPC, never durable). Any OTHER dot-named
 * directory IS scanned: the doubled-prefix shape hides durable `*.md` under a dot-named dir,
 * and this helper's contract is never to delete what was not scanned and accounted (QA
 * finding, task bfbbffd2 repair cycle).
 */
function collectRelative(dir: string, relBase: string, out: string[]): void {
	for (const name of readdirSync(dir)) {
		if (name === ".runs") continue; // transient IPC, dropped with the dir
		const full = join(dir, name);
		const rel = relBase === "" ? name : `${relBase}/${name}`;
		const isDir = statSync(full).isDirectory();
		if (name.startsWith(".") && !isDir) continue; // dot FILES: temp leftovers, not durable
		if (isDir) collectRelative(full, rel, out);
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
	// Sets: two nested copies can converge onto one root-level name (top-level + doubled-prefix
	// shape), and the summary must account each name exactly once.
	const migrated = new Set<string>();
	const discarded = new Set<string>();
	const relativePaths: string[] = [];
	try {
		collectRelative(nested, "", relativePaths);
	} catch (error) {
		summary.errors.push(`scan failed: ${error instanceof Error ? error.message : String(error)}`);
		return summary;
	}

	// Sorted so a name that appears both top-level and under the doubled shape converges in a
	// deterministic order.
	for (const rel of relativePaths.toSorted()) {
		const nestedPath = join(nested, rel);
		// The destination gets the SAME leading-`.memory/`-strip the shared resolver applies to a
		// request — otherwise migrating the doubled shape would recreate the nested dir this
		// helper exists to remove.
		const destRel = normalizeMemoryPath(rel);
		const rootPath = join(memoryRoot, destRel);
		try {
			if (destRel === INDEX_FILENAME) {
				// Generated; the parent re-renders it from the (now root-visible) topics. Discard.
				rmSync(nestedPath);
				discarded.add(destRel);
				continue;
			}
			if (!destRel.endsWith(".md")) {
				// Not durable memory (e.g. a leftover atomic-write temp file). Dropped with the dir.
				rmSync(nestedPath);
				discarded.add(destRel);
				continue;
			}
			if (!existsSync(rootPath)) {
				mkdirSync(dirname(rootPath), { recursive: true });
				renameSync(nestedPath, rootPath); // atomic move — the only copy, keep it whole
				migrated.add(destRel);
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
				migrated.add(destRel);
			} else {
				rmSync(nestedPath);
				discarded.add(destRel);
			}
		} catch (error) {
			// The ORIGINAL rel, not the normalized one: it locates the stranded source file.
			summary.errors.push(`${rel}: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	summary.migrated = [...migrated].toSorted();
	summary.discarded = [...discarded].toSorted();

	if (summary.errors.length === 0) {
		try {
			rmSync(nested, { recursive: true, force: true });
		} catch (error) {
			summary.errors.push(`remove failed: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	return summary;
}
