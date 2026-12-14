import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { scanCoverage, type CoverageScan, type Entry } from "../ledger/index.js";
import type { Runtime } from "../runtime.js";
import { dispatchRegions, type DispatchRegion } from "../hooks/observer-trigger.js";
import { estimateStringTokens } from "../tokens.js";
import { serializeSourceAddressedBranchEntries } from "../ledger/index.js";

/**
 * MANUAL retry of the durable gap records (re-based onto the positional coverage scan —
 * task 0f61db18 AC 8: the terminal pending chain IS the gap record, and /om:retry-obs
 * re-targets terminal-gap regions).
 *
 * `/om:retry-obs` re-dispatches ONE observer attempt (tier "primary") over every terminal-gap
 * region, in branch order — REGARDLESS of the attempt budget. This exists for the manual-
 * recovery catch-22 the automatic hunter cannot bootstrap: a terminal chain's region is a
 * durable gap record (the hunter never re-selects it — selection skips it, the watermark
 * jumps it, promotion passes it), so a human turning the crank is the only rescue path —
 * explicit consent, and the bypassed budget is the attempt cap, not anything else.
 *
 * Mechanics mirror the region dispatch (bookkeep:false):
 * - The slice is the gap's own source entries (from its coverage frontier through the
 *   terminal chain's end) — re-derived from the branch each invocation, no pinning.
 * - A FAILED retry commits NOTHING durable: no pending marker (the chain's attempt state
 *   already sits at the validator caps of 2 primary + 3 fallback — a sixth attempt is
 *   unrepresentable under the unchanged schema), no recorded entry.
 * - A SUCCESSFUL retry commits `om.observations.recorded` with `coversFromId` = the gap's
 *   first source entry and `coversUpToId` = the chain's end — the scan resolves the gap
 *   positionally (the terminal pending's end is now covered; the gap leaves the scan), and
 *   the watermark extends through it.
 * - A zero-observation success also commits nothing (an empty pass earns no durable marker
 *   on a terminal chain).
 * - Runs are tracked via `runtime.trackObserverTask`, so compaction waits for them per R5.
 *
 * Selection: every terminal-gap region whose LATEST chain outcome passes the eligibility
 * filter ("failed" always; "empty" only with `--include-empty`), in branch order.
 *
 * Targeting arg: `/om:retry-obs <gap end id>` narrows the target set to exactly one region —
 * the qualifying gap whose end id matches. An id that does not resolve to a qualifying gap
 * notifies and dispatches nothing. `--include-empty` composes: the flag widens the
 * eligibility filter, the arg narrows the targets.
 *
 * Owner decision 2026-11-12 — NO re-entrancy guard, deliberately: the guard's only protection
 * is against double-invoking a manual command, and the failure mode is benign — concurrent
 * invocations may dispatch the same gap twice and commit duplicate recorded markers over the
 * same interval, which yields a few duplicate observations in the pool (fold's
 * first-valid-record-wins keeps attribution correct) while coverage semantics are unaffected;
 * the cost is roughly one wasted worker run. Documented here instead of guarded.
 *
 * Manual-only by design: there is NO automatic trigger in any path. The hunter never
 * re-selects a terminal chain's region, and nothing here runs on a clock.
 */
type RetryObsCtx = {
	hasUI: boolean;
	ui?: { notify: (message: string, level?: "info" | "warning" | "error") => void };
	sessionManager: { getBranch: () => Entry[]; getEntries: () => Entry[] };
};

export type RetryObsOptions = {
	/** Include gaps whose terminal chain's latest outcome is `"empty"` (default: failed only). */
	includeEmpty: boolean;
	/** When set, target exactly the qualifying gap with this end id. */
	targetId?: string;
};

/** One retryable gap region: its dispatch shape plus the chain's latest outcome. */
type RetryRegion = {
	endId: string;
	outcome: "failed" | "empty";
	region: DispatchRegion;
};

/**
 * The retryable gap regions over a branch, in branch order: every terminal-gap region whose
 * terminal chain's latest outcome passes the eligibility filter. Pure; reads the branch,
 * writes nothing.
 */
function selectRetryRegions(branch: Entry[], scan: CoverageScan, includeEmpty: boolean): RetryRegion[] {
	const regions: RetryRegion[] = [];
	for (const gap of scan.gaps) {
		if (gap.pending.outcome === "empty" && !includeEmpty) continue;
		const fromIndex = scan.sourceIndexes[gap.fromOrd];
		const toIndex = scan.sourceIndexes[gap.toOrd];
		const fromId = scan.sourceIds[gap.fromOrd];
		const toId = scan.sourceIds[gap.toOrd];
		const entries = branch.slice(fromIndex, toIndex + 1);
		regions.push({
			endId: toId,
			outcome: gap.pending.outcome,
			region: {
				fromId,
				toId,
				fromIndex,
				toIndex,
				entries,
				serializedTokens: estimateStringTokens(serializeSourceAddressedBranchEntries(entries).text),
				tier: "primary",
			},
		});
	}
	return regions;
}

/**
 * Start one retry attempt per qualifying gap, in branch order, and return immediately
 * (the runs are tracked like ordinary observers — compaction waits for them per R5).
 * Pure bookkeeping over the branch; no durable write happens HERE.
 */
export function evaluateRetryObs(pi: ExtensionAPI, runtime: Runtime, ctx: RetryObsCtx, options: RetryObsOptions): void {
	const branch = ctx.sessionManager.getBranch();
	const scan = scanCoverage(branch);
	const selected = selectRetryRegions(branch, scan, options.includeEmpty);

	if (options.targetId !== undefined) {
		const target = selected.find((region) => region.endId === options.targetId);
		if (!target) {
			if (ctx.hasUI) {
				ctx.ui?.notify(
					`om: nothing to retry at ${options.targetId} — no terminal-gap region with a failed pending chain under that end id`,
					"info",
				);
			}
			return;
		}
	}

	if (selected.length === 0) {
		if (ctx.hasUI) {
			// The owner's real-case nicety (task 74c136eb): a healthy unobserved tail or an interior
			// hole pending automatic dispatch is NOT retry-obs's business — say so, and name the
			// automatic dispatch as the path that covers those regions (retry-obs targets only
			// terminal-gap regions).
			const pending = scan.dispatchable.length;
			ctx.ui?.notify(
				pending === 0
					? "om: nothing to retry — no terminal-gap region with a failed pending chain"
					: `om: nothing to retry — no terminal-gap region with a failed pending chain; ${pending} uncovered region${pending === 1 ? "" : "s"} pending are the automatic dispatch's targets`,
				"info",
			);
		}
		return;
	}

	for (const region of selected) {
		if (options.targetId !== undefined && region.endId !== options.targetId) continue;
		if (ctx.hasUI) {
			ctx.ui?.notify(
				`om: retry starting over the region ending at ${region.endId} (~${region.region.serializedTokens.toLocaleString()} tok; one attempt — failed attempts commit nothing)`,
				"info",
			);
		}
		// Tier "primary": a manual retry runs on the preferred observer model. The two-tier
		// retry pacing does not apply — the chain's attempt state is already terminal (or the
		// hunter would re-attempt it), and retry-obs is by definition a human decision, not
		// another tier in the chain.
		runtime.trackObserverTask(dispatchRegions(pi, runtime, ctx, [region.region], "primary", { bookkeep: false }));
	}
}

export function registerRetryObsCommand(pi: ExtensionAPI, runtime: Runtime): void {
	pi.registerCommand("om:retry-obs", {
		description:
			"Manually re-observe terminal-gap regions, ignoring attempt budgets (one attempt per region; failed attempts commit nothing)",
		handler: async (args, ctx) => {
			if (!runtime.enabled) {
				if (ctx.hasUI) ctx.ui.notify("om is off (use /om on to enable)", "info");
				return;
			}
			// Args arrive as one string (see the `om` command in index.ts): whitespace-split
			// tokens; "--include-empty" is the eligibility flag, the remaining token (last
			// wins) is the targeting gap end id.
			const tokens = (args ?? "").trim().split(/\s+/).filter(Boolean);
			const options: RetryObsOptions = { includeEmpty: false };
			for (const token of tokens) {
				if (token === "--include-empty") options.includeEmpty = true;
				else options.targetId = token;
			}
			evaluateRetryObs(
				pi,
				runtime,
				ctx as unknown as {
					hasUI: boolean;
					ui?: { notify: (message: string, level?: "info" | "warning" | "error") => void };
					sessionManager: { getBranch: () => Entry[]; getEntries: () => Entry[] };
				},
				options,
			);
		},
	});
}
