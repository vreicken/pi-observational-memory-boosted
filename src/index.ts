/**
 * Observational memory — ORCHESTRATOR (master-side, in-process).
 *
 * The conductor: owns the clocks/triggers, spawns subprocess workers, commits their output to
 * the ledger (observations) or files (long-term, Phase B), renders compaction, and drives the
 * TUI. Event-driven only — no daemon.
 *
 * Loaded globally via `pi install` (package manifest `pi.extensions`). Per session it is
 * enabled BY DEFAULT (`enabledByDefault`, default true): a session with no `om.enabled`
 * ledger entry runs om; `/om on`/`/om off` persists an explicit override in the ledger and
 * wins over the default. When the gate is off, every handler returns at its first line and
 * the extension is completely invisible.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { registerCompactCommand } from "./commands/compact.js";
import { registerBackfillCommand } from "./commands/backfill.js";
import { registerRetryObsCommand } from "./commands/retry-obs.js";
import { registerConsolidateCommand } from "./commands/consolidate.js";
import { registerStatusCommand } from "./commands/status.js";
import { registerReconnectProvidersCommand } from "./commands/reconnect-providers.js";
import { registerCompactionHook } from "./hooks/compaction-hook.js";
import { registerCompactionTrigger } from "./hooks/compaction-trigger.js";
import { registerConsolidatorTrigger } from "./hooks/consolidator-trigger.js";
import { registerEvictionFlush } from "./hooks/eviction-flush.js";
import { registerObserverTrigger } from "./hooks/observer-trigger.js";
import { OM_ENABLED, type Entry } from "./ledger/index.js";
import { assertCompatibleEngine } from "./engine-version.js";
import { registerTranscriptStyling } from "./ui/transcript-style.js";
import { ensureSessionMemory } from "./memory/session.js";
import { Runtime } from "./runtime.js";

function readGateFromLedger(branch: Entry[]): boolean | undefined {
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (entry.type === "custom" && entry.customType === OM_ENABLED) {
			return (entry.data as { enabled?: boolean } | undefined)?.enabled ?? false;
		}
	}
	return undefined;
}

export default function observationalMemory(pi: ExtensionAPI): void {
	assertCompatibleEngine();
	const runtime = new Runtime();

	// Display-only transcript styling: one marker-gated markdown transformer (summary/custom
	// surfaces) + the five OM entry renderers. Registration is gate-independent — the
	// transformer is a byte-identical no-op on anything obs-mem did not write, and entry
	// renderers only fire on custom types obs-mem itself appends.
	registerTranscriptStyling(pi);

	function attachIfEnabled(ctx: ExtensionContext): void {
		if (runtime.enabled && ctx.mode === "tui" && ctx.hasUI && ctx.ui) {
			runtime.status.attach(ctx.ui);
		} else {
			runtime.status.detach();
		}
	}

	pi.on("session_start", (_event, ctx) => {
		runtime.ensureConfig(ctx.cwd);
		const branch = ctx.sessionManager.getBranch() as Entry[];
		// Explicit ledger entry (from `/om on|off`) wins; no entry → the configured default.
		runtime.enabled = readGateFromLedger(branch) ?? runtime.config.enabledByDefault;
		if (runtime.enabled) runtime.memoryRoot = ensureSessionMemory(ctx);
		attachIfEnabled(ctx);
		runtime.refreshFooterGauges(branch, ctx.getContextUsage?.()?.tokens ?? null, ctx);
		runtime.refreshCost(ctx.sessionManager.getEntries() as Entry[]);
	});

	pi.on("session_shutdown", () => {
		runtime.status.detach();
		runtime.abortAllWorkers();
	});

	pi.registerCommand("om", {
		description: "Toggle observational memory for this session (/om on, /om off)",
		handler: async (args, ctx) => {
			const arg = (args ?? "").trim().toLowerCase();
			const next = arg === "on" ? true : arg === "off" ? false : !runtime.enabled;
			if (next === runtime.enabled) {
				if (ctx.hasUI) ctx.ui.notify(`om already ${next ? "on" : "off"}`, "info");
				return;
			}
			runtime.enabled = next;
			pi.appendEntry(OM_ENABLED, { enabled: next });
			if (next) {
				runtime.memoryRoot = ensureSessionMemory(ctx);
				attachIfEnabled(ctx);
				runtime.refreshFooterGauges(ctx.sessionManager.getBranch() as Entry[], ctx.getContextUsage?.()?.tokens ?? null, ctx);
				runtime.refreshCost(ctx.sessionManager.getEntries() as Entry[]);
			} else {
				runtime.abortAllWorkers();
				runtime.status.detach();
			}
			if (ctx.hasUI) ctx.ui.notify(`om ${next ? "enabled" : "disabled"}`, "info");
		},
	});

	// Triggers + hook self-gate on runtime.enabled / passive at their first line.
	registerObserverTrigger(pi, runtime);
	registerConsolidatorTrigger(pi, runtime);
	// Eviction flush registers before the compaction trigger so, when both fire on the same
	// boundary, eviction drafts chain ahead of the compaction draft (runner hands each handler
	// the accumulated entries; both survive, order kept).
	registerEvictionFlush(pi, runtime);
	registerCompactionTrigger(pi, runtime);
	registerCompactionHook(pi, runtime);

	registerStatusCommand(pi, runtime);
	registerReconnectProvidersCommand(pi, runtime);
	registerCompactCommand(pi, runtime);
	registerBackfillCommand(pi, runtime);
	registerRetryObsCommand(pi, runtime);
	registerConsolidateCommand(pi, runtime);
}
