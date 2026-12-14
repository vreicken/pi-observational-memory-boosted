import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	foldLedger,
	poolTokens,
	promotableObservations,
	scanCoverage,
	selectPromotionOverflow,
	splitCoverageRegions,
	type Entry,
} from "../ledger/index.js";
import type { Runtime } from "../runtime.js";
import { evaluateConsolidatorTrigger } from "../hooks/consolidator-trigger.js";

/**
 * Force a consolidation now, ignoring the pool threshold — never the covered-prefix rule
 * (T4): a manual keystroke bypasses the THRESHOLD on the promotable pool exactly as the
 * automatic trigger does, but still drains only observations whose originating marker lies
 * inside the covered prefix. No-op when nothing promotable is above target, the prefix
 * gates the whole pool, or one run is already in flight.
 */
export function registerConsolidateCommand(pi: ExtensionAPI, runtime: Runtime): void {
	pi.registerCommand("om:consolidate", {
		description: "Force an observational-memory consolidation now (ignores the pool threshold, never the covered-prefix rule)",
		handler: async (_args, ctx) => {
			if (!runtime.enabled) {
				if (ctx.hasUI) ctx.ui.notify("om is off (use /om on to enable)", "info");
				return;
			}
			if (runtime.consolidatorInFlight) {
				if (ctx.hasUI) ctx.ui.notify("om: consolidation already in progress", "warning");
				return;
			}
			runtime.ensureConfig(ctx.cwd);
			const branch = ctx.sessionManager.getBranch() as Entry[];
			const promotable = promotableObservations(branch);
			const { promote } = selectPromotionOverflow(promotable.observations, runtime.config.poolTargetTokens);
			if (promote.length === 0) {
				if (ctx.hasUI) {
					const rawPool = poolTokens(foldLedger(branch).activeObservations);
					// Present the pool honestly: a raw buffer sitting above the promotable one
					// means an unresolved coverage hole gates the drain — expected and correct
					// behavior under the strict-prefix rule (owner ruling 2026-11-11), never a
					// condition to work around here.
					const holeGated = rawPool > promotable.tokens;
					// Same split as /om:status's pool line (task 74c136eb): the gate is the FIRST hole,
					// interior iff any interior hole exists (holes are disjoint ascending — the interior
					// ones precede the tail). No-hole-at-all (legacy/grandfathered markers that contribute
					// no coverage) never drains through the coverage gate — the note says so instead of
					// promising a drain. The drain-path fix names AUTOMATIC DISPATCH first: a retry is
					// manual and a cliff is grandfathered-only, neither is the primary path.
					const gate = holeGated
						? (() => {
								const scan = scanCoverage(branch);
								return splitCoverageRegions(scan.holes, scan.tipOrd);
							})()
						: undefined;
					const gatedNote = !gate
						? ""
						: gate.interior.length > 0
							? `; ${(rawPool - promotable.tokens).toLocaleString()} tok of the raw buffer sits behind an unresolved coverage hole and drains when the region is covered — automatic dispatch, retry, or cliff`
							: gate.tail
								? `; ${(rawPool - promotable.tokens).toLocaleString()} tok of the raw buffer sits behind the unobserved tail and drains when the tail is observed or at the next cliff`
								: `; ${(rawPool - promotable.tokens).toLocaleString()} tok of the raw buffer sits behind a marker that contributes no coverage (legacy/grandfathered shape — no coverage-gated drain exists for it)`;
					ctx.ui.notify(
						`om: nothing to consolidate (promotable ${promotable.tokens.toLocaleString()} tok <= target ${runtime.config.poolTargetTokens.toLocaleString()} tok${gatedNote})`,
						"info",
					);
				}
				return;
			}
			// Temporarily lower the threshold to 0 for this evaluation so the trigger fires
			// regardless of the configured pool threshold.
			const saved = runtime.config.consolidateAtPoolTokens;
			runtime.config.consolidateAtPoolTokens = 0;
			try {
				evaluateConsolidatorTrigger(pi, runtime, ctx);
			} finally {
				runtime.config.consolidateAtPoolTokens = saved;
			}
		},
	});
}
