/**
 * Resolution of the `om.workerExtensions` whitelist into argv-ready `-e` entries.
 *
 * Resolution happens in the MASTER process, against the master cwd: pi's documented
 * resource-path semantics resolve relative `-e` values from the current working directory,
 * but a worker's cwd is the `.memory/<sessionId>/` root — so a relative entry passed as-is
 * would misresolve inside the worker. Never hand pi an unresolved `npm:<pkg>` string either:
 * pi parses `-e npm:<pkg>` as a TEMPORARY-scope npm source, which installs into a hashed
 * temp dir under `getExtensionTempFolder(agentDir)` (NOT the user-scope
 * `<agentDir>/npm/node_modules/`) and, for unpinned specs, runs a network update-probe on
 * every spawn. The sugar is therefore resolved OM-side to the user-scope install dir where
 * `pi install` puts packages.
 */
import { isAbsolute, join, resolve } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

const NPM_SUGAR = "npm:";
const BUILTIN_PREFIX = "builtin:";

/**
 * Turn config entries into absolute (or pass-through) `-e` values:
 *
 * - `builtin:<name>` passes through verbatim (pi's `-e` parsing handles it).
 * - `npm:<pkg>` resolves to `<agentDir>/npm/node_modules/<pkg>` — the user-scope install
 *   dir. If that path is absent (e.g. a legacy/pnpm-global install), pi surfaces a
 *   non-fatal `Extension path does not exist` error and the provider stays missing; a raw
 *   absolute path is the escape hatch.
 * - Absolute paths / package-root directories pass through verbatim (pi reads a
 *   directory's pi manifest).
 * - Relative paths resolve against `masterCwd`.
 * - Empty / non-string entries are skipped (config normalization already filters junk;
 *   this is the fail-quiet second line).
 *
 * Pure aside from the fs-free path math — no existence checks: a missing path is pi's
 * diagnosable non-fatal error, not a spawn blocker.
 */
export function resolveWorkerExtensionEntries(
	entries: readonly string[] | undefined,
	masterCwd: string,
	agentDir: string = getAgentDir(),
): string[] {
	if (!entries || entries.length === 0) return [];
	const resolved: string[] = [];
	for (const entry of entries) {
		if (typeof entry !== "string" || entry.length === 0) continue;
		if (entry.startsWith(BUILTIN_PREFIX)) {
			resolved.push(entry);
			continue;
		}
		if (entry.startsWith(NPM_SUGAR)) {
			const pkg = entry.slice(NPM_SUGAR.length);
			if (pkg.length > 0) resolved.push(join(agentDir, "npm", "node_modules", pkg));
			continue;
		}
		resolved.push(isAbsolute(entry) ? entry : resolve(masterCwd, entry));
	}
	return resolved;
}
