/**
 * `/om:reconnect-providers` — scan the pi installation for provider-registering extensions
 * (detection-only text scan, see src/providers/scan.ts) and rebuild `om.workerExtensions`
 * on confirmation. Depends on task 69c6199a: the config key + worker argv builder
 * (`resolveWorkerExtensionEntries`/`buildWorkerArgv`) and the worker-stderr hint that make
 * the whitelist legible at real spawn time.
 *
 * Print-only mode (`/om:reconnect-providers print` or `--print`) shows the candidate table
 * and writes nothing.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { Runtime } from "../runtime.js";
import {
	describeCandidate,
	filterUnseenEntries,
	formatHitFiles,
	type ProviderCandidate,
	readGlobalWorkerExtensions,
	readProjectWorkerExtensions,
	scanProviderCandidates,
	writeGlobalWorkerExtensions,
} from "../providers/scan.js";

const PRINT_ONLY_RE = /^(?:--?p(?:rint)?|print)$/i;

function renderCandidateTable(candidates: ProviderCandidate[], existing: string[], cwd: string): string[] {
	const lines = [
		`om:reconnect-providers — ${candidates.length} candidate${candidates.length === 1 ? "" : "s"} (grep-detected, UNVERIFIED — first real worker spawn is ground truth)`,
	];
	for (const candidate of candidates) {
		lines.push(`  ${describeCandidate(candidate)}`);
		lines.push(`    hits: ${formatHitFiles(candidate, cwd)}`);
	}
	if (existing.length > 0) {
		lines.push(`  already in global om.workerExtensions: ${existing.join(", ")}`);
	}
	return lines;
}

export function registerReconnectProvidersCommand(pi: ExtensionAPI, runtime: Runtime): void {
	pi.registerCommand("om:reconnect-providers", {
		description:
			"Scan the pi installation for provider-registering extensions and rebuild om.workerExtensions (append 'print' to inspect without writing)",
		handler: async (args, ctx) => {
			if (!ctx.hasUI) return;
			runtime.ensureConfig(ctx.cwd);
			const printOnly = PRINT_ONLY_RE.test((args ?? "").trim());

			let candidates: ProviderCandidate[];
			try {
				candidates = await scanProviderCandidates(ctx.cwd);
			} catch (error) {
				ctx.ui.notify(`om:reconnect-providers: scan failed — ${error instanceof Error ? error.message : String(error)}`, "error");
				return;
			}

			if (candidates.length === 0) {
				ctx.ui.notify("om:reconnect-providers: no registerProvider( candidates found — nothing to add", "info");
				return;
			}

			const agentDir = getAgentDir();
			let existingGlobal: string[];
			try {
				existingGlobal = readGlobalWorkerExtensions(agentDir);
			} catch (error) {
				// readGlobalSettingsNamespace refuses to parse a corrupt settings file — same
				// error-surfacing contract as the scan and write paths.
				ctx.ui.notify(`om:reconnect-providers: read failed — ${error instanceof Error ? error.message : String(error)}`, "error");
				return;
			}
			ctx.ui.notify(renderCandidateTable(candidates, existingGlobal, ctx.cwd).join("\n"), "info");

			// Print-only mode: inspection, no write (and no shadow-warning noise).
			if (printOnly) return;

			// A project-level list wins in loadConfig — writing global then would silently not apply.
			const projectEntries = readProjectWorkerExtensions(ctx.cwd);
			if (projectEntries.length > 0) {
				ctx.ui.notify(
					`warning: project .pi/settings.json sets om.workerExtensions (${projectEntries.join(", ")}) — the project list shadows the global one this command writes`,
					"warning",
				);
			}

			// Pending by RESOLVED-FORM MEMBERSHIP, never by list length: mergeWorkerExtensions
			// dedupes the existing list too, so a duplicate-resolved existing pair would make a
			// length-derived slice silently drop a genuinely new candidate (QA finding on the
			// first implementation, task f1442237). The write path re-merges against a fresh
			// read, so pending needs no further dedupe.
			const pending = filterUnseenEntries(
				existingGlobal,
				candidates.map((candidate) => candidate.whitelistEntry),
				ctx.cwd,
				agentDir,
			);
			if (pending.length === 0) {
				ctx.ui.notify("om:reconnect-providers: all candidates already whitelisted — nothing to add", "info");
				return;
			}

			const confirmed = await ctx.ui.confirm(
				"om:reconnect-providers",
				`Add ${pending.length} entr${pending.length === 1 ? "y" : "ies"} to om.workerExtensions in the GLOBAL settings? ${pending.join(", ")}`,
			);
			if (!confirmed) {
				ctx.ui.notify("om:reconnect-providers: cancelled — nothing written", "info");
				return;
			}

			try {
				const { merged: written } = writeGlobalWorkerExtensions(agentDir, pending, ctx.cwd);
				// ensureConfig caches — reload the live runtime config or the new whitelist
				// would only apply next session.
				runtime.reloadConfig(ctx.cwd);
				ctx.ui.notify(`om:reconnect-providers: wrote om.workerExtensions (${written.join(", ")})`, "info");
			} catch (error) {
				ctx.ui.notify(`om:reconnect-providers: write failed — ${error instanceof Error ? error.message : String(error)}`, "error");
			}
		},
	});
}
