import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	latestPendingAttemptFor,
	partitionBranch,
	unitTokens,
	type CanonicalUnit,
	type Entry,
} from "../ledger/index.js";
import type { Runtime } from "../runtime.js";
import { dispatchObserver } from "../hooks/observer-trigger.js";

/**
 * MANUAL retry of failed observation units (re-based on the canonical unit partition —
 * task 6090069b AC 4/AC 10: "retries derive their slice from the canonical partition by unit
 * id — no pinning needed", replacing the owner-approved pre-partition design).
 *
 * `/om:retry-obs` re-dispatches ONE observer attempt (tier "primary") over every canonical
 * unit whose latest pending attempt outcome is `"failed"`, in branch order — REGARDLESS of
 * the attempt budget. This exists for the manual-recovery catch-22 the automatic hunter
 * cannot bootstrap: exhausted units are honest accounting (the hunter never re-selects them),
 * so a human turning the crank is the only rescue path — explicit consent, and the bypassed
 * budget is the attempt cap, not anything else.
 *
 * Mechanics mirror the canonical dispatch (bookkeep:false):
 * - The slice is the unit's own entries — byte-identical by construction (canonical
 *   derivation), no anchor, no pinning.
 * - A FAILED retry commits NOTHING durable: no pending marker (the unit's attempt state
 *   already sits at the validator caps of 2 primary + 3 fallback — a sixth attempt is
 *   unrepresentable under the unchanged schema), no recorded entry.
 * - A SUCCESSFUL retry commits `om.observations.recorded` with `coversUpToId` exactly the
 *   unit's canonical end id — the flag scan flips the unit to "observed"; grandfathered
 *   cliff spans whose recorded marker covers their declared boundary resolve by derivation.
 * - A zero-observation success also commits nothing (same as before — an empty pass earns
 *   no durable marker on a terminal unit).
 * - Runs are tracked via `runtime.trackObserverTask`, so compaction waits for them per R5.
 *
 * Selection: every canonical unit whose LATEST attempt outcome (`latestPendingAttemptFor`)
 * is `"failed"`, in branch order. Units whose terminal state is `"empty"` (the observer read
 * the unit and genuinely recorded nothing) are EXCLUDED by default — a further identical
 * read is waste — and included only with `--include-empty`.
 *
 * Targeting arg: `/om:retry-obs <unit end id>` narrows the target set to exactly one unit —
 * the qualifying unit with that canonical end id. An id that does not resolve to a
 * qualifying unit notifies and dispatches nothing. `--include-empty` composes: the flag
 * widens the eligibility filter, the arg narrows the targets.
 *
 * Owner decision 2026-11-12 — NO re-entrancy guard, deliberately: the guard's only protection
 * is against double-invoking a manual command, and the failure mode is benign — concurrent
 * invocations may dispatch the same unit twice and commit duplicate recorded markers at the
 * same canonical end id, which yields a few duplicate observations in the pool (fold's
 * first-valid-record-wins keeps coverage attribution correct) while attempt accounting and
 * coverage semantics are unaffected; the cost is roughly one wasted worker run. Documented
 * here instead of guarded.
 *
 * Manual-only by design: there is NO automatic trigger in any path. The hunter never
 * re-dispatches an exhausted unit, and nothing here runs on a clock.
 */
type RetryObsCtx = {
	hasUI: boolean;
	ui?: { notify: (message: string, level?: "info" | "warning" | "error") => void };
	sessionManager: { getBranch: () => Entry[]; getEntries: () => Entry[] };
};

export type RetryObsOptions = {
	/** Include units whose latest pending outcome is `"empty"` (default: failed only). */
	includeEmpty: boolean;
	/** When set, target exactly the qualifying unit with this canonical end id. */
	targetId?: string;
};

/** One retryable unit: its canonical shape plus its latest attempt outcome. */
type RetryRegion = {
	coversUpToId: string;
	outcome: "failed" | "empty";
	/** The canonical unit (its entries are the retry slice). */
	unit: CanonicalUnit;
};

/**
 * The retryable units over a branch, in branch order: every canonical unit whose latest
 * attempt outcome passes the eligibility filter ("failed" always; "empty" only when
 * `includeEmpty`). Pure; reads the branch, writes nothing.
 */
function selectRetryRegions(branch: Entry[], includeEmpty: boolean): RetryRegion[] {
	const regions: RetryRegion[] = [];
	for (const unit of partitionBranch(branch)) {
		const latest = latestPendingAttemptFor(branch, unit.endId);
		if (!latest) continue;
		if (latest.outcome === "empty" && !includeEmpty) continue;
		regions.push({ coversUpToId: unit.endId, outcome: latest.outcome, unit });
	}
	return regions;
}

/**
 * Start one retry attempt per qualifying unit, in branch order, and return immediately
 * (the runs are tracked like ordinary observers — compaction waits for them per R5).
 * Pure bookkeeping over the branch; no durable write happens HERE.
 */
export function evaluateRetryObs(pi: ExtensionAPI, runtime: Runtime, ctx: RetryObsCtx, options: RetryObsOptions): void {
	const branch = ctx.sessionManager.getBranch();
	const selected = selectRetryRegions(branch, options.includeEmpty);

	if (options.targetId !== undefined) {
		const target = selected.find((region) => region.coversUpToId === options.targetId);
		if (!target) {
			if (ctx.hasUI) {
				ctx.ui?.notify(
					`om: nothing to retry at ${options.targetId} — no canonical unit with a failed pending attempt under that end id`,
					"info",
				);
			}
			return;
		}
	}

	if (selected.length === 0) {
		if (ctx.hasUI) {
			ctx.ui?.notify("om: nothing to retry — no canonical unit with a failed pending attempt", "info");
		}
		return;
	}

	for (const region of selected) {
		if (options.targetId !== undefined && region.coversUpToId !== options.targetId) continue;
		if (ctx.hasUI) {
			ctx.ui?.notify(
				`om: retry starting over the unit ending at ${region.coversUpToId} (~${unitTokens(region.unit).toLocaleString()} tok; one attempt — failed attempts commit nothing)`,
				"info",
			);
		}
		// Tier "primary": a manual retry runs on the preferred observer model. The two-tier
		// retry pacing does not apply — the unit's attempt state is already terminal (or the
		// hunter would re-attempt it), and retry-obs is by definition a human decision, not
		// another tier in the chain.
		runtime.trackObserverTask(dispatchObserver(pi, runtime, ctx, region.unit, "primary", { bookkeep: false }));
	}
}

export function registerRetryObsCommand(pi: ExtensionAPI, runtime: Runtime): void {
	pi.registerCommand("om:retry-obs", {
		description:
			"Manually re-observe failed canonical units, ignoring attempt budgets (one attempt per unit; failed attempts commit nothing)",
		handler: async (args, ctx) => {
			if (!runtime.enabled) {
				if (ctx.hasUI) ctx.ui.notify("om is off (use /om on to enable)", "info");
				return;
			}
			// Args arrive as one string (see the `om` command in index.ts): whitespace-split
			// tokens; "--include-empty" is the eligibility flag, the remaining token (last
			// wins) is the targeting unit end id.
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
