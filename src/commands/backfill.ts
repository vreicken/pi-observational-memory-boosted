import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	entryIndexById,
	isObservationsPendingEntry,
	latestPendingAttemptFor,
	selectSourceSlice,
	unresolvedCliffs,
	type Entry,
	type UnresolvedCliff,
} from "../ledger/index.js";
import type { Runtime } from "../runtime.js";
import { dispatchObserver } from "../hooks/observer-trigger.js";

/**
 * MANUAL backfill of cliff-declared regions (T3, owner decision 2026-11-09, Option A).
 *
 * `/om:backfill` re-dispatches ONE observer attempt over each unresolved cliff's declared
 * span, straight from the raw branch entries (they are never deleted by compaction —
 * "the raw selected entries are not modified" — so the failed slice's deterministic ids
 * survive and `selectSourceSlice` can re-anchor on them). One attempt per invocation; on a
 * failure NOTHING durable is committed (the region's pending markers already sit at the
 * validator caps of 2 primary + 3 fallback, so a sixth attempt is unrepresentable under the
 * unchanged schema — honestly documented, see the bookkeep notes in observer-trigger.ts).
 * On a success the recorded marker covers exactly the cliff's boundary (C == P), the cliff
 * leaves the unresolved set by derivation (the durable record is never mutated), the
 * covered prefix extends, and the compaction-block notice + `/om:status` lines flip.
 *
 * Target filter: only regions whose unreconciled pendings include at least one outcome
 * `"failed"`. All-`empty` regions are never re-observed — a pass that already read the
 * chunk 5× would only waste a 6th identical read.
 *
 * Automatic retry is rejected on principle, not just by the pending-cap arithmetic:
 * persistent-failure classes are exactly where a human turning the crank is right
 * (harness breakage healed by a restart, route-resolution fixes, post-outage recovery),
 * and toxic/refusal-blocked windows must NEVER be re-sent to models on a schedule — a
 * manual command is explicit consent. There is NO automatic trigger in any path: the
 * ordinary dispatch loop never re-dispatches a declared (terminal) region, and this
 * command is the only entry point.
 *
 * Documented limitations:
 * (i) oversized-slice cliffs — the anchor-range re-dispatch is budget-free BY DESIGN (T2),
 *     so backfill re-selects the identical unbounded slice; a region exceeding BOTH
 *     models' context cannot be rescued and stays cliffed (the notice stays).
 * (ii) toxic/refusal-blocked windows are the user's call and are never auto-processed.
 */
type BackfillCtx = {
	hasUI: boolean;
	ui?: { notify: (message: string, level?: "info" | "warning" | "error") => void };
	sessionManager: { getBranch: () => Entry[]; getEntries: () => Entry[] };
};

/**
 * Does the declared span hold at least one UNRECONCILED pending whose latest outcome is
 * `"failed"`? All-`empty` spans (and marker-free ones — a region declared without any
 * attempt marker must never spin a worker blind) do not qualify.
 */
function spanHasFailedPending(branch: Entry[], cliff: UnresolvedCliff): boolean {
	const indexes = entryIndexById(branch);
	const boundaryIds = new Set<string>();
	for (const entry of branch) {
		if (!isObservationsPendingEntry(entry)) continue;
		const bound = indexes.get(entry.data.coversUpToId);
		if (bound === undefined) continue;
		if (bound > cliff.fromIndex && bound <= cliff.coversIndex) boundaryIds.add(entry.data.coversUpToId);
	}
	for (const coversUpToId of boundaryIds) {
		if (latestPendingAttemptFor(branch, coversUpToId)?.outcome === "failed") return true;
	}
	return false;
}

/**
 * Start one backfill attempt for every qualifying unresolved cliff, in branch order, and
 * return immediately (the runs are tracked like ordinary observers — compaction waits for
 * them per R5). Pure bookkeeping over the branch; no durable write happens HERE.
 */
export function evaluateBackfill(pi: ExtensionAPI, runtime: Runtime, ctx: BackfillCtx): void {
	const branch = ctx.sessionManager.getBranch();
	const qualifying = unresolvedCliffs(branch).filter(
		(cliff) =>
			// The slice must start strictly inside the declared span: fromId present AND
			// resolvable BEFORE the declared end. A pre-shape cliff without fromId declares
			// from the branch head (start id undefined ⇒ selectSourceSlice starts at index 0).
			(cliff.fromId === undefined || (cliff.fromIndex >= 0 && cliff.fromIndex < cliff.coversIndex)) &&
			spanHasFailedPending(branch, cliff),
	);

	if (qualifying.length === 0) {
		if (ctx.hasUI) {
			ctx.ui?.notify("om: nothing to backfill — no unresolved cliff with a failed attempt", "info");
		}
		return;
	}

	for (const cliff of qualifying) {
		const startId = cliff.fromId !== undefined && cliff.fromIndex >= 0 ? cliff.fromId : undefined;
		// Truncate at the cliff boundary: a success commits its recorded marker covering
		// exactly C == the cliff boundary → exact cover → the cliff resolves by derivation.
		const slice = selectSourceSlice(branch, startId, runtime.config.chunkTokens, cliff.coversUpToId);
		if (slice.entries.length === 0 || !slice.coversUpToId) {
			if (ctx.hasUI) {
				ctx.ui?.notify(`om: backfill skipped for ${cliff.coversUpToId} — no selectable raw slice`, "warning");
			}
			continue;
		}
		if (ctx.hasUI) {
			ctx.ui?.notify(
				`om: backfill starting over the cliffed region ending at ${cliff.coversUpToId} (one attempt — failed attempts commit nothing)`,
				"info",
			);
		}
		// Tier "primary": a manual backfill runs on the preferred observer model. The two-tier
		// retry pacing does not apply — the region's attempt state is already terminal, and
		// backfill is by definition a human decision, not another tier in the chain.
		runtime.trackObserverTask(dispatchObserver(pi, runtime, ctx, slice, "primary", startId, { bookkeep: false }));
	}
}

export function registerBackfillCommand(pi: ExtensionAPI, runtime: Runtime): void {
	pi.registerCommand("om:backfill", {
		description:
			"Manually re-observe cliff-declared regions (one attempt per region; failed attempts commit nothing)",
		handler: async (_args, ctx) => {
			if (!runtime.enabled) {
				if (ctx.hasUI) ctx.ui.notify("om is off (use /om on to enable)", "info");
				return;
			}
			evaluateBackfill(
				pi,
				runtime,
				ctx as unknown as {
					hasUI: boolean;
					ui?: { notify: (message: string, level?: "info" | "warning" | "error") => void };
					sessionManager: { getBranch: () => Entry[]; getEntries: () => Entry[] };
				},
			);
		},
	});
}
