import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	entryIndexById,
	isObservationsPendingEntry,
	latestPendingAttemptFor,
	selectSourceSlice,
	type Entry,
} from "../ledger/index.js";
import type { Runtime } from "../runtime.js";
import { dispatchObserver } from "../hooks/observer-trigger.js";

/**
 * MANUAL retry of failed observation boundaries (owner-approved design, 2026-11-12).
 *
 * `/om:retry-obs` re-dispatches ONE observer attempt (tier "primary") over every branch
 * boundary whose latest pending outcome is `"failed"`, in branch order — REGARDLESS of the
 * attempt budget and with NO cliff prerequisite. This exists for the manual-recovery catch-22
 * the ordinary path cannot bootstrap: `/om:compact`'s emptiness pre-check (commands/compact.ts,
 * `couldCompactionRenderEmpty`) refuses before `prepareCompactionDraft` runs, and cliffs are
 * only declared inside `prepareCompactionDraft` — so in the canonical failure shape (a failed
 * boundary at the branch head, successful recorded markers stranded behind it) the covered
 * prefix stays at tip −1 and the pre-check vetoes forever. `/om:backfill` cannot help either:
 * it only sees cliff-DECLARED regions, and no cliff can ever be declared here. A human turning
 * the crank is explicit consent, so the bypassed budget is the attempt cap, not anything else.
 *
 * Mechanics mirror backfill's proven shape (bookkeep:false dispatch):
 * - A FAILED retry commits NOTHING durable: no pending marker (the boundary's attempt state
 *   already sits at the validator caps of 2 primary + 3 fallback — a sixth attempt is
 *   unrepresentable under the unchanged schema, see the bookkeeping notes in
 *   observer-trigger.ts), no recorded entry, and the auto-dispatch marker is untouched.
 * - A SUCCESSFUL retry commits `om.observations.recorded` with `coversUpToId` exactly the
 *   failed boundary (C == P) — exact cover supersedes the failed pending WITHOUT incrementing
 *   any attempt counter; the covered prefix extends and the catch-22 unlocks.
 * - A zero-observation success also commits nothing (same as backfill — an empty pass earns
 *   no durable marker on a terminal boundary).
 * - Runs are tracked via `runtime.trackObserverTask`, so compaction waits for them per R5.
 * - The `chunkTokens` slice budget still applies to `selectSourceSlice` — only the attempt
 *   cap is bypassed. (Inside a bound anchor range the budget never cut — pre-existing shared
 *   behavior with backfill; retry regions are always fully inside their anchor range.)
 *
 * Selection: every pending boundary whose LATEST attempt outcome (`latestPendingAttemptFor`)
 * is `"failed"`, in branch order. Regions whose terminal state is `"empty"` (the observer
 * read the chunk and genuinely recorded nothing) are EXCLUDED by default — a further
 * identical read is waste — and included only with `--include-empty`.
 *
 * Span anchoring (what cliffs used to provide, without consulting them): each region starts
 * at the previous selected pending boundary's `coversUpToId` (branch head — start id
 * `undefined` — for the first region) and ends at its own boundary. `selectSourceSlice`
 * re-anchors on raw entries, so the region is deterministic from the branch; no new durable
 * state. NOTE: the previous-selected-boundary rule re-observes already-covered content
 * whenever a recorded marker sits between two failed boundaries — accepted waste, same class
 * as the duplicate-observation cost below (owner ruling: implement as approved, 2026-11-12).
 *
 * Targeting arg: `/om:retry-obs <coversUpToId>` narrows the target set to exactly one region
 * — the qualifying boundary with that covers id. An id that does not resolve to a qualifying
 * failed pending boundary notifies and dispatches nothing. `--include-empty` composes: the
 * flag widens the eligibility filter, the arg narrows the targets.
 *
 * Owner decision 2026-11-12 — NO re-entrancy guard, deliberately: the guard's only protection
 * is against double-invoking a manual command, and the failure mode is benign — concurrent
 * invocations may dispatch the same region twice and commit duplicate recorded markers at the
 * same C == P, which yields a few duplicate observations in the pool (fold's
 * first-valid-record-wins keeps coverage attribution correct) while attempt accounting and
 * coverage semantics are unaffected; the cost is roughly one wasted worker run. Documented
 * here instead of guarded.
 *
 * Manual-only by design: there is NO automatic trigger in any path. The ordinary dispatch
 * loop never re-dispatches a terminal (both caps exhausted) boundary, and nothing here runs
 * on a clock. Cliffs keep their compaction-accounting day job; `/om:backfill` is unchanged.
 */
type RetryObsCtx = {
	hasUI: boolean;
	ui?: { notify: (message: string, level?: "info" | "warning" | "error") => void };
	sessionManager: { getBranch: () => Entry[]; getEntries: () => Entry[] };
};

export type RetryObsOptions = {
	/** Include regions whose latest pending outcome is `"empty"` (default: failed only). */
	includeEmpty: boolean;
	/** When set, target exactly the qualifying boundary with this covers id (AC5). */
	targetId?: string;
};

/** One retryable region: a pending boundary plus its latest attempt outcome. */
type RetryRegion = {
	coversUpToId: string;
	outcome: "failed" | "empty";
	/** Branch index of `coversUpToId` — the region's end anchor and its branch-order key. */
	index: number;
};

/**
 * The retryable regions over a branch, in branch order: every pending boundary whose latest
 * attempt outcome passes the eligibility filter ("failed" always; "empty" only when
 * `includeEmpty`). Stale/foreign boundaries (covers id unresolvable on the branch) are
 * skipped — there is nothing to anchor a slice on. Pure; reads the branch, writes nothing.
 */
function selectRetryRegions(branch: Entry[], includeEmpty: boolean): RetryRegion[] {
	const indexById = entryIndexById(branch);
	const boundaryIds: string[] = [];
	const seen = new Set<string>();
	for (const entry of branch) {
		if (!isObservationsPendingEntry(entry)) continue;
		if (!seen.has(entry.data.coversUpToId)) {
			seen.add(entry.data.coversUpToId);
			boundaryIds.push(entry.data.coversUpToId);
		}
	}

	const regions: RetryRegion[] = [];
	for (const coversUpToId of boundaryIds) {
		const index = indexById.get(coversUpToId);
		if (index === undefined) continue; // stale/foreign boundary — no raw slice to re-select
		const latest = latestPendingAttemptFor(branch, coversUpToId);
		if (!latest) continue;
		if (latest.outcome === "empty" && !includeEmpty) continue;
		regions.push({ coversUpToId, outcome: latest.outcome, index });
	}
	regions.sort((a, b) => a.index - b.index);
	return regions;
}

/**
 * Start one retry attempt per qualifying region, in branch order, and return immediately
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
					`om: nothing to retry at ${options.targetId} — no boundary with a failed pending attempt under that covers id`,
					"info",
				);
			}
			return;
		}
	}

	if (selected.length === 0) {
		if (ctx.hasUI) {
			ctx.ui?.notify("om: nothing to retry — no boundary with a failed pending attempt", "info");
		}
		return;
	}

	// The previous selected boundary anchors each region's start (branch head — undefined —
	// for the first); the arg narrows the target set but not the region geometry. The anchor
	// advances per selected region even when one is skipped or not targeted: the geometry is
// a branch property, not a dispatch outcome.
	let prevBoundaryId: string | undefined;
	for (const region of selected) {
		if (options.targetId !== undefined && region.coversUpToId !== options.targetId) {
			prevBoundaryId = region.coversUpToId;
			continue; // targeted run: only the matching region dispatches
		}
		const startId = prevBoundaryId;
		// Truncate at the region's own boundary: a success commits its recorded marker
		// covering exactly C == the failed boundary → exact cover resolves the pending.
		const slice = selectSourceSlice(branch, startId, runtime.config.chunkTokens, region.coversUpToId);
		if (slice.entries.length === 0 || !slice.coversUpToId) {
			if (ctx.hasUI) {
				ctx.ui?.notify(`om: retry skipped for ${region.coversUpToId} — no selectable raw slice`, "warning");
			}
			prevBoundaryId = region.coversUpToId;
			continue;
		}
		if (ctx.hasUI) {
			ctx.ui?.notify(
				`om: retry starting over the boundary at ${region.coversUpToId} (one attempt — failed attempts commit nothing)`,
				"info",
			);
		}
		// Tier "primary": a manual retry runs on the preferred observer model. The two-tier
		// retry pacing does not apply — the boundary's attempt state is already terminal (or
		// the ordinary loop would re-attempt it), and retry-obs is by definition a human
		// decision, not another tier in the chain.
		runtime.trackObserverTask(dispatchObserver(pi, runtime, ctx, slice, "primary", startId, { bookkeep: false }));
		prevBoundaryId = region.coversUpToId;
	}
}

export function registerRetryObsCommand(pi: ExtensionAPI, runtime: Runtime): void {
	pi.registerCommand("om:retry-obs", {
		description:
			"Manually re-observe failed boundaries, ignoring attempt budgets (one attempt per boundary; failed attempts commit nothing)",
		handler: async (args, ctx) => {
			if (!runtime.enabled) {
				if (ctx.hasUI) ctx.ui.notify("om is off (use /om on to enable)", "info");
				return;
			}
			// Args arrive as one string (see the `om` command in index.ts): whitespace-split
			// tokens; "--include-empty" is the eligibility flag, the remaining token (last
			// wins, documented above) is the targeting covers id.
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
