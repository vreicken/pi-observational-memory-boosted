import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Runtime } from "../runtime.js";

/**
 * DEPRECATED (task 6090069b AC 10): `/om:backfill` existed to re-observe cliff-declared
 * regions selected via unresolvedCliffs and sliced via selectSourceSlice's endAnchorId
 * machinery — both die with the cursor-era dispatch path (the canonical unit partition needs
 * no pins, and new sessions never declare cliffs). Every cliff implies terminal pendings
 * inside its span, so the re-based `/om:retry-obs` covers everything backfill did:
 * grandfathered cliff spans remain recoverable through it, and failed/empty boundaries retry
 * directly by canonical unit id. This command is a stub pointing there.
 */
export function registerBackfillCommand(pi: ExtensionAPI, runtime: Runtime): void {
	void runtime;
	pi.registerCommand("om:backfill", {
		description: "Deprecated — use /om:retry-obs (manual retries are now canonical-unit based)",
		handler: async (_args, ctx) => {
			if (!ctx.hasUI) return;
			ctx.ui.notify(
				"om: /om:backfill is deprecated — use /om:retry-obs (re-observes failed boundaries by canonical unit; --include-empty widens eligibility)",
				"info",
			);
		},
	});
}
