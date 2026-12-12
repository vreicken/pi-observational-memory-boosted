import { type Config, DEFAULTS, loadConfig, resolveLimits, sessionContextWindow, type WindowSource } from "./config.js";
import {
	poolTokens,
	promotableObservations,
	rawTokensAfterIndex,
	scanCoverage,
	sumSessionCost,
	type Entry,
	type InFlightInterval,
} from "./ledger/index.js";
import type { EvictionSpan } from "./ledger/eviction.js";
import { StatusController } from "./ui/status-controller.js";

/**
 * In-process orchestrator state. Event-driven only — no daemon/timer beyond the status
 * spinner. Ephemeral: rebuilt on session_start, cleared on session_shutdown.
 */
export class Runtime {
	config: Config = { ...DEFAULTS };
	configLoaded = false;

	/** The per-session on/off gate. Outermost guard in every handler; defaults to `config.enabledByDefault` when no `om.enabled` ledger entry exists. */
	enabled = false;

	/**
	 * Absolute `.memory/<sessionId>/` root for this session's durable + transient memory. Set
	 * whenever the gate is enabled (session_start / `/om on`) via `ensureSessionMemory`; empty
	 * while disabled. All path helpers (listTopics/indexPath/readJourney/run*Path) take this root.
	 */
	memoryRoot = "";

	/**
	 * In-flight observer subprocesses, keyed by runId. `intervals` lists EVERY claimed region
	 * the run covers, by its stable [fromId, toId] id pair (task 0f61db18 — the overlay the
	 * coverage scan takes; keyed at the region's START, immune to the moving tip that defeated
	 * end-id registration). A single-region run lists one interval, a multi-region batch lists
	 * one per region. The tier seen at spawn rides along.
	 */
	readonly observersInFlight = new Map<
		string,
		{ controller: AbortController; intervals: InFlightInterval[]; tier?: "primary" | "fallback" }
	>();

	/** In-flight observer async tasks, so compaction can wait for settled memory state (design R5). */
	readonly observerTasks = new Set<Promise<void>>();

	/**
	 * Strictly one consolidator at a time (design risk 4). The flag is held from dispatch through
	 * tombstone-commit so the pool clock cannot fire a second overlapping run. Runs in the
	 * background — compaction does NOT wait for it (R5).
	 */
	consolidatorInFlight = false;
	consolidatorController: AbortController | undefined;

	/**
	 * The claimed regions of every in-flight observer run — the coverage scan's overlay input
	 * (hunter skip, R5 wait). Derived from observersInFlight; no separate state to keep in sync.
	 */
	inFlightIntervals(): InFlightInterval[] {
		const intervals: InFlightInterval[] = [];
		for (const run of this.observersInFlight.values()) intervals.push(...run.intervals);
		return intervals;
	}

	/**
	 * Mid-cycle eviction candidates (evictObservedEntries), selected from the EXACT committed
	 * observer slice at commit time and emptied by the next boundary flush. In-process only:
	 * parallel commits make ledger-watermark coverage inference unsafe, and this knowledge is
	 * lost on resume — which degrades eviction conservatively to a no-op there (never unsafe:
	 * un-evicted content rides verbatim until compaction).
	 */
	readonly pendingEvictions: EvictionSpan[] = [];

	/**
	 * Omission record: spans THIS process emitted as context_edit drafts at a boundary flush.
	 * /om:status counts ONLY these — pi's own recovery path appends `context_edit` omissions
	 * too and they are indistinguishable from OM's on the branch, so a branch-derived tally
	 * would report evictions OM never performed. In-process like everything else eviction:
	 * gone on resume, where the tally resets rather than inventing credit.
	 */
	readonly evictionRecords: EvictionSpan[] = [];

	/** Guards so compaction trigger + hook never re-enter. */
	compactInFlight = false;
	compactHookInFlight = false;

	/** Last worker error message, surfaced by /om:status. */
	lastWorkerError: string | undefined;

	/**
	 * Composition of the most recent multi-unit observer run ("units 3-7 as one batch"),
	 * surfaced by /om:status (task 59dcd1f8 AC 13). Ephemeral in-process state, like the
	 * in-flight map: gone on resume, where the composition re-derives on the next dispatch.
	 */
	lastObserverBatch: string | undefined;

	/**
	 * The MASTER session's cwd (ctx.cwd), captured together with the config load in
	 * ensureConfig. Relative `workerExtensions` entries resolve against it — the worker's cwd
	 * is the memory root, so relative entries must never reach pi as-is.
	 */
	masterCwd = "";

	/**
	 * Whether the last compaction waited for in-flight observers or skipped the wait (fast path:
	 * no in-flight observer could affect the rendered block). Surfaced by /om:status.
	 */
	lastCompactionObserverWait: "skipped" | "waited" | undefined;

	// ── Drain-stall visibility (task 0f61db18 AC 10) ──────────────────────────
	// The deterministic stall signatures, each toasting ONCE per episode and clearing when the
	// condition clears: (a) the observation pool exceeds the consolidation threshold while the
	// promotable (drainable) mass stays below it with the consolidator idle — a coverage hole
	// is gating the drain arithmetically; (b) the tip lanes re-dispatch the SAME open-tail
	// span — repeated re-reads of one span (the storm's signature, incident 01a257d1); keyed
	// on span identity, not serialized size, so a forward-moved tail resets the streak.

	/** Signature (a): the drain-stall toast has fired for the current episode. */
	drainStallNotified = false;
	/** Signature (b): the span (fromId/toId) of the last tip-lane dispatch decision (identity probe). */
	lastTipDispatchSpan: { fromId: string; toId: string } | undefined;
	/** Signature (b): consecutive tip-lane dispatch decisions over the SAME span. */
	tipDispatchRepeatCount = 0;
	/** Signature (b): the repeated-tip-dispatch toast has fired for the current episode. */
	tipRedispatchNotified = false;

	readonly status = new StatusController();

	// ── Toast coalescer ──────────────────────────────────────────────────────────
	// Parallel observers fire finish toasts from independent async tasks. If two
	// land in the same event-loop tick, pi's showStatus() would replace the first
	// with the second. queueToast() accumulates info lines and flushes them as a
	// single multi-line notify on the next tick so both lines remain visible.

	private pendingInfoToastLines: string[] = [];
	private infoToastFlushTimer: ReturnType<typeof setTimeout> | undefined;

	/**
	 * Queue an info-level toast line for batched delivery on the next event-loop tick.
	 * Non-info levels (warning/error) bypass the queue and fire immediately so they
	 * always use their own styling and are never merged with info lines.
	 */
	queueToast(
		line: string,
		level: "info" | "warning" | "error",
		notify: (message: string, level: "info" | "warning" | "error") => void,
	): void {
		if (level !== "info") {
			notify(line, level);
			return;
		}
		this.pendingInfoToastLines.push(line);
		if (this.infoToastFlushTimer !== undefined) return;
		this.infoToastFlushTimer = setTimeout(() => {
			this.infoToastFlushTimer = undefined;
			const lines = this.pendingInfoToastLines.splice(0);
			if (lines.length > 0) notify(lines.join("\n"), "info");
		}, 0);
		this.infoToastFlushTimer.unref?.();
	}

	/** Discard any pending toast lines (called on session shutdown). */
	cancelPendingToasts(): void {
		if (this.infoToastFlushTimer !== undefined) {
			clearTimeout(this.infoToastFlushTimer);
			this.infoToastFlushTimer = undefined;
		}
		this.pendingInfoToastLines = [];
	}

	ensureConfig(cwd: string): void {
		if (this.configLoaded) return;
		this.masterCwd = cwd;
		this.config = loadConfig(cwd);
		this.configLoaded = true;
	}

	/**
	 * Reload the cached config after an external writer changed settings (e.g.
	 * /om:reconnect-providers writing om.workerExtensions): ensureConfig caches, so without
	 * this the new whitelist would only apply next session.
	 */
	reloadConfig(cwd: string): void {
		this.masterCwd = cwd;
		this.config = loadConfig(cwd);
		this.configLoaded = true;
	}

	/**
	 * Recompute the live footer gauges (next-observer + pool + context) from the current branch.
	 *
	 * `windowSource` (typically the boundary event's `ctx`) feeds the window-aware limit
	 * resolution: the disengaged countdown compares against the RESOLVED floor
	 * (min(observeFromTokens, engageObserverPercent × window, compactLimit)) and the context
	 * gauge's max is the RESOLVED compact limit, not the raw absolute. Unknown model/window →
	 * the configured absolutes, byte-identical to the pre-percent behavior.
	 */
	refreshFooterGauges(branch: Entry[], contextTokens?: number | null, windowSource?: WindowSource): void {
		if (!this.enabled) return;
		// Engagement floor (observeFromTokens × engageObserverPercent, clamped to the compact
		// limit): while the branch's TOTAL raw tokens sit below the resolved floor the observer
		// clock is disengaged — the "next observer" gauge renders the engagement countdown (raw
		// total → floor) instead of the chunk countdown from the covered-prefix tip.
		// This decision lives HERE, not in the callers: refreshFooterGauges runs from every path
		// (session_start, /om on, the trigger's idle path, a finished observer) and all of them must
		// render the disengaged countdown. Same stateless reasoning as the dispatch gate: raw totals
		// only grow (pi never deletes raw entries), so once crossed the gauge never returns to the
		// countdown; a /tree rewind that drops the total below the floor disengages the display again
		// with the branch.
		const { compactLimit, observeFloor } = resolveLimits(this.config, { contextWindow: sessionContextWindow(windowSource) });
		const rawTotal = rawTokensAfterIndex(branch, -1);
		if (rawTotal < observeFloor) {
			this.status.setGauges({
				nextValue: rawTotal,
				nextMax: observeFloor,
				// The pool gauge is the consolidator CLOCK (T4): it reflects the PROMOTABLE pool —
				// the trigger's actual input — so a raw buffer ballooning behind an unresolved hole
				// reads honestly as "not consolidating yet", not as a clock past its threshold.
				// The full raw buffer is visible via /om:status's raw/promotable split.
				poolValue: poolTokens(promotableObservations(branch).observations),
				poolMax: this.config.consolidateAtPoolTokens,
				ctxValue: contextTokens ?? 0,
				ctxMax: compactLimit,
			});
			return;
		}
		this.status.setGauges({
			// Positional display (task 0f61db18 AC 2): the value counts raw tokens past the COVERAGE
			// WATERMARK — the uncovered material the observer clock still owes observations on.
			// The max stays `chunkTokens` as a cosmetic constant; partition and dispatch never read it.
			// The pool gauge is the consolidator CLOCK (T4): it reflects the PROMOTABLE pool —
			// the trigger's actual input — so a raw buffer ballooning behind an unresolved hole
			// reads honestly as "not consolidating yet", not as a clock past its threshold.
			// The full raw buffer is visible via /om:status's raw/promotable split.
			nextValue: rawTokensAfterIndex(
				branch,
				(() => {
					const scan = scanCoverage(branch);
					return scan.watermark >= 0 ? scan.sourceIndexes[scan.watermark] : -1;
				})(),
			),
			nextMax: this.config.chunkTokens,
			// The pool gauge is the consolidator CLOCK (T4): it reflects the PROMOTABLE pool —
			// the trigger's actual input — so a raw buffer ballooning behind an unresolved hole
			// reads honestly as "not consolidating yet", not as a clock past its threshold.
			// The full raw buffer is visible via /om:status's raw/promotable split.
			poolValue: poolTokens(promotableObservations(branch).observations),
			poolMax: this.config.consolidateAtPoolTokens,
			ctxValue: contextTokens ?? 0,
			ctxMax: compactLimit,
		});
	}

	/**
	 * Recompute accumulated session cost for the footer from ALL entries (every branch), so the
	 * displayed spend never rolls back under /tree. Pass `getEntries()`, not `getBranch()`.
	 */
	refreshCost(allEntries: Entry[]): void {
		if (!this.enabled) return;
		const { costUsd, runs } = sumSessionCost(allEntries);
		this.status.setCost(costUsd, runs);
	}

	/** Abort and forget all in-flight workers (session shutdown / disable). */
	abortAllWorkers(): void {
		this.cancelPendingToasts();
		for (const { controller } of this.observersInFlight.values()) {
			controller.abort();
		}
		this.observersInFlight.clear();
		this.consolidatorController?.abort();
		this.consolidatorController = undefined;
		this.consolidatorInFlight = false;
		this.drainStallNotified = false;
		this.lastTipDispatchSpan = undefined;
		this.tipDispatchRepeatCount = 0;
		this.tipRedispatchNotified = false;
	}

	/** Track an observer task for the lifetime of its async run. */
	trackObserverTask(task: Promise<void>): void {
		this.observerTasks.add(task);
		void task.finally(() => this.observerTasks.delete(task));
	}

	/** Resolve once no observer tasks are in flight (compaction blocks on this). */
	async whenObserversIdle(): Promise<void> {
		while (this.observerTasks.size > 0) {
			await Promise.allSettled([...this.observerTasks]);
		}
	}

	get observerSlotsAvailable(): number {
		return Math.max(0, this.config.observerConcurrency - this.observersInFlight.size);
	}
}
