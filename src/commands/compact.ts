import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { couldCompactionRenderEmpty, emptyBlockWarning } from "../hooks/compaction-hook.js";
import { sessionContextWindow } from "../config.js";
import type { Runtime } from "../runtime.js";
import type { Entry } from "../ledger/index.js";

export function registerCompactCommand(pi: ExtensionAPI, runtime: Runtime): void {
	pi.registerCommand("om:compact", {
		description: "Force an observational-memory compaction now (ignores threshold)",
		handler: async (_args, ctx) => {
			if (!runtime.enabled) {
				if (ctx.hasUI) ctx.ui.notify("om is off (use /om on to enable)", "info");
				return;
			}
			if (runtime.compactInFlight) {
				if (ctx.hasUI) ctx.ui.notify("om: compaction already in progress", "warning");
				return;
			}
			// Emptiness pre-check (manual command → manual compaction by definition, so the hook's
			// veto would fire after the observer wait): refuse WITHOUT invoking ctx.compact() when
			// the block would render empty — no covered chunk boundary, no unresolved cliff, no
			// journey, no memory map. Approximate by design (an in-flight observer might commit
			// soon; the user can retry); the hook's veto on the prepared draft stays the backstop.
			// Refusing here keeps the command cheap and honest instead of returning
			// "Compaction cancelled" with no explanation.
			const branch = ctx.sessionManager.getBranch() as Entry[];
			if (couldCompactionRenderEmpty(runtime, branch)) {
				if (ctx.hasUI) {
					ctx.ui.notify(emptyBlockWarning(ctx.getContextUsage?.()?.tokens, sessionContextWindow(ctx)), "warning");
				}
				return;
			}
			runtime.compactInFlight = true;
			// The before-compact hook waits for in-flight observers before folding (design R5),
			// so we trigger compaction straight away here too.
			if (ctx.hasUI) ctx.ui.notify("om: compacting (waiting for in-flight observers)…", "info");
			ctx.compact({
				onComplete: () => {
					runtime.compactInFlight = false;
					if (ctx.hasUI) ctx.ui.notify("om: compaction complete", "info");
				},
				onError: (error: { message: string }) => {
					runtime.compactInFlight = false;
					if (error.message === "Compaction cancelled") return;
					if (ctx.hasUI) ctx.ui.notify(`om: ${error.message}`, "error");
				},
			});
		},
	});
}
