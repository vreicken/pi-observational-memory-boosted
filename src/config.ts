import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

export interface ConfiguredModel {
	provider: string;
	id: string;
	thinking?: ModelThinkingLevel;
}

export interface Config {
	/**
	 * LEGACY display/margin knob (task 6090069b AC 5 — demoted, NOT deleted): the canonical
	 * unit partition is kind-derived and config-immune, so no partition or dispatch path ever
	 * reads this. Remaining uses are cosmetic/margin only: footer gauge max, timeline cell
	 * width. Kept so existing settings files and gauge layouts keep working; a future
	 * cleanup may remove it once the gauges are redesigned.
	 */
	chunkTokens: number;
	/**
	 * Engagement floor for the observer clock: raw-history token total at which the clock engages.
	 * While the branch's total raw tokens sit below this floor the clock is fully disengaged — no
	 * dispatch, no worker spawns, no spend. Crossing the floor engages it and the whole pre-floor
	 * backlog is observed from the first unobserved slice, exactly as the ungated clock would have.
	 * Stateless per boundary (raw totals only grow — pi never deletes raw entries), so no durable
	 * state; a /tree rewind that drops the total below the floor disengages again. 0 disables the
	 * floor (observe from the first chunk). Keep well below compactAtContextTokens so observers
	 * drain the backlog before the first compaction.
	 */
	observeFromTokens: number;
	/** Target size of the active observation pool; the buffer drains back toward this after consolidation. */
	poolTargetTokens: number;
	/** Active-pool token count that triggers a consolidation (200% of target). */
	consolidateAtPoolTokens: number;
	/** Live context-window usage that triggers compaction (the user-intent side of the min() chain). */
	compactAtContextTokens: number;
	/**
	 * Compact limit as a percent OF THE CURRENT SESSION MODEL'S context window (independent dial,
	 * NOT chained through the compact limit — owner decision 2026-11-12). The effective compact
	 * limit is min(compactAtContextTokens, this% × window), so the knob family survives models
	 * from 8k-class locals to 1M frontier. Percent in (0, 100]; divided by 100 at resolve time.
	 */
	compactWindowPercent: number;
	/**
	 * Observer-floor percent OF THE CURRENT SESSION MODEL'S context window (independent dial).
	 * The effective floor is min(observeFromTokens, this% × window, compactLimit) — the clamp
	 * against the compact limit is what preserves observeFloor ≤ compactLimit under independent
	 * dials (a user CAN set engage% ≥ compact%; the floor silently clamps; see README). Default
	 * 30 keeps engagement before pi's emergency line (window − reserveTokens, default 16 384)
	 * down to ~23k windows.
	 */
	engageObserverPercent: number;
	/** Verbatim raw tail kept after the cutoff; snaps to a unit boundary. Absolute side of the
	 * tail's min() chain — see `tailPercent`. */
	tailTokens: number;
	/**
	 * Verbatim-tail percent OF THE CURRENT SESSION MODEL'S context window (independent dial,
	 * same 0–100 metric as every other percent). The effective tail is
	 * min(tailTokens, this% × window, compactLimit) — the clamp preserves tail ≤ compactLimit
	 * for every config+window combination. EQUALITY is reachable (tail% ≥ compact% and
	 * tailTokens ≥ compactLimit): a deliberately inverted config may target the whole
	 * compactable budget — accepted, no adversarial-config protection (documented in
	 * resolveLimits too). Default 10 lands exactly on today's 20 000 tail at the 200k
	 * reference window. Percent in (0, 100]; divided by 100 at resolve time.
	 */
	tailPercent: number;
	/**
	 * Batch-dispatch budget, absolute side of the batch budget's min() chain — see
	 * `dispatchBatchPercent`. A dispatch batch (task 59dcd1f8: one observer run over several
	 * contiguous canonical units) accumulates units oldest-first until the batch's serialized
	 * payload estimate crosses this budget. Sizing is on the SERIALIZED payload estimate
	 * (estimateStringTokens = chars/4), never on raw unitTokens.
	 */
	dispatchBatchTokens: number;
	/**
	 * Batch-dispatch budget percent OF THE CURRENT SESSION MODEL'S context window (independent
	 * dial, 0–100 metric). The effective batch budget is
	 * min(dispatchBatchTokens, this% × window) — the same survival-from-8k-locals-to-1M-frontier
	 * rationale as every other percent dial. It is a PAYLOAD-SIZE dial, not a context limit:
	 * unlike the tail it takes NO compactLimit clamp, and no ordering invariant vs the other
	 * limits is required. Unknown window → the absolute `dispatchBatchTokens` alone.
	 */
	dispatchBatchPercent: number;
	/**
	 * Compaction-imminence margin percent OF THE CURRENT SESSION MODEL'S context window
	 * (independent dial). The effective margin is min(scanReserve, this% × window), where
	 * scanReserve is the branch-measured reservation: raw tokens from the oldest blocking
	 * unit's start to the branch tip (the region the next compaction cannot legally fold);
	 * when nothing blocks, the resolved tail region. Default 10 lands exactly on today's
	 * 20 000 margin at the 200k reference window with no backlog. Percent in (0, 100].
	 */
	imminenceMarginPercent: number;
	/**
	 * Tip-dispatch floor (task 0f61db18 AC 5/AC 6; owner ruling 2026-12-12): the NEVER-waived
	 * minimum for ALL tip lanes — agent_end, the turn_end forced (gauge-threshold) lane, and
	 * the optional freshness lane. Every tip lane dispatches the open tip's uncovered delta
	 * only once its SERIALIZED estimate (estimateStringTokens, the batch-sizing metric)
	 * reaches this floor; pressure overrides the WAIT, never the MINIMUM (owner rulings
	 * 2026-12-09 and 2026-12-12: sub-floor dispatch banned with no carve-outs — observing
	 * removes nothing from ctx, and waiting is lossless under positional semantics because
	 * the residual rides verbatim and blocks no cut).
	 */
	tipDispatchFloorTokens: number;
	/**
	 * The freshness lane (task 0f61db18 AC 6), default OFF — respect the spin. Enabled: turn_end
	 * dispatches the open tip's uncovered delta once it reaches `tipDispatchFloorTokens`, with no
	 * gauge condition. Disabled: turn_end dispatches only through the FORCED lane — the live
	 * context gauge at-or-past the eviction-imminence line AND the delta at-or-past the floor.
	 */
	tipDispatchFreshnessLane: boolean;
	/**
	 * Target size of `.memory/JOURNEY.md`, the running descriptive project history the
	 * consolidator appends to and pushes into every compaction block. When the file grows past
	 * this, the consolidator compresses its oldest entries (recent history stays detailed).
	 */
	journeyTargetTokens: number;
	/** Max simultaneous in-flight observer subprocesses. */
	observerConcurrency: number;
	models: {
		observer: ConfiguredModel;
		consolidator: ConfiguredModel;
	};
	/**
	 * Resume the agent automatically after a compaction that fired mid-run (a `turn_end` with
	 * pending tool work). A `turn_end` that is also the run's terminal turn never auto-resumes —
	 * it stops as if nothing happened. Default true.
	 */
	resumeAfterMidRunCompaction: boolean;
	/**
	 * The gate's default state for sessions with no `om.enabled` ledger entry. An explicit
	 * `/om on`/`/om off` (persisted in the ledger) always wins over this. Default true — the
	 * extension is stable, so om runs unless a session opts out.
	 */
	enabledByDefault: boolean;
	/** Power-user setting: disable all triggers (distinct from the on/off gate). */
	passive: boolean;
	/** Emit the NDJSON debug log. */
	debugLog: boolean;
	/**
	 * Mid-cycle eviction: omit fully-observed, oversized, shallow turn-spans from future provider
	 * context via `context_edit` omissions (appended at the next actionable boundary). Off by
	 * default. Requires om enabled AND not passive AND this flag on.
	 */
	evictObservedEntries: boolean;
	/** Span raw-token total below which eviction is skipped (the one-time cache re-read must pay for itself). */
	evictionMinTokens: number;
	/** Shallow-guard: spans whose end is farther than this many raw tokens from the branch tip are skipped. */
	evictionWindowTokens: number;
	/**
	 * Extension paths the worker MUST load on top of `--no-extensions` — the provider-bearing
	 * package extensions. pi has no separate "provider" resource class: `registerProvider()`
	 * lives on the extension API, so `-ne` hides package-registered models from workers
	 * (resource-loader.js:424 — under noExtensions only CLI `-e` paths load). Default `[]`, which
	 * is byte-identical worker argv for static-provider setups. Entry forms: absolute file
	 * paths, absolute package-root DIRECTORIES (pi reads the package's pi manifest),
	 * `builtin:<name>` pass-through, and `npm:<pkg>` sugar — resolved OM-side to
	 * `<agentDir>/npm/node_modules/<pkg>`; never handed to pi as `npm:` (pi parses that as a
	 * temporary-scope source: hashed temp-dir install + per-spawn network probe). Relative
	 * entries resolve against the MASTER cwd. One shared list for observers, the consolidator
	 * and the tier-2 fallback chain. Footgun: listing om's own package here re-loads it in the
	 * worker (normally excluded under `-ne`) — don't.
	 */
	workerExtensions: string[];
}

export const DEFAULTS: Config = {
	chunkTokens: 10_000,
	observeFromTokens: 68_000,
	poolTargetTokens: 10_000,
	consolidateAtPoolTokens: 15_000,
	compactAtContextTokens: 150_000,
	compactWindowPercent: 75,
	engageObserverPercent: 30,
	dispatchBatchTokens: 5_000,
	dispatchBatchPercent: 5,
	tipDispatchFloorTokens: 5_000,
	tipDispatchFreshnessLane: false,
	tailTokens: 20_000,
	tailPercent: 10,
	imminenceMarginPercent: 10,
	journeyTargetTokens: 1_000,
	observerConcurrency: 4,
	resumeAfterMidRunCompaction: true,
	models: {
		observer: { provider: "commandcode", id: "deepseek/deepseek-v4.1-flash", thinking: "low" },
		// v4.1 flash supports off/low/high/max (community commandcode provider catalog) — no medium.
		consolidator: { provider: "commandcode", id: "deepseek/deepseek-v4.1-flash", thinking: "high" },
	},
	enabledByDefault: true,
	passive: false,
	debugLog: false,
	evictObservedEntries: false,
	evictionMinTokens: 5_000,
	evictionWindowTokens: 40_000,
	workerExtensions: [],
};

const THINKING_LEVEL_VALUES: readonly ModelThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

const SETTINGS_KEY = "observational-memory";
/** Settings namespace OM owns in global/project `settings.json` — shared with the reconnect-providers writer. */
export { SETTINGS_KEY as OM_SETTINGS_NAMESPACE };
const PASSIVE_ENV = "PI_OM_PASSIVE";

function positiveIntegerOrUndefined(value: unknown): number | undefined {
	return Number.isInteger(value) && typeof value === "number" && value > 0 ? value : undefined;
}

function isThinkingLevel(value: unknown): value is ModelThinkingLevel {
	return typeof value === "string" && (THINKING_LEVEL_VALUES as readonly string[]).includes(value);
}

/**
 * Percent validator for the window-relative dials: a finite number in (0, 100], stored as-is
 * (divided by 100 only at resolve time — one operation per resolve). The integer validator
 * rejects legitimate fractional percents (e.g. 37.5), so this is its own check. Junk,
 * out-of-range or negative values fall back to DEFAULTS (the key is simply not normalized).
 */
function percentOrUndefined(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value > 0 && value <= 100 ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function nonEmptyString(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

/**
 * Whitelist validator for the `workerExtensions` list: a non-array falls back to DEFAULTS
 * (the key is simply not normalized); a valid array keeps only its non-empty string entries
 * (an explicit empty array stays an explicit empty array).
 */
function stringListOrUndefined(value: unknown): string[] | undefined {
	if (!Array.isArray(value)) return undefined;
	return value.filter((entry): entry is string => typeof entry === "string" && entry.length > 0);
}

function normalizeModel(value: unknown, fallback: ConfiguredModel): ConfiguredModel {
	if (!isRecord(value)) return fallback;
	const provider = nonEmptyString(value.provider) ?? fallback.provider;
	const id = nonEmptyString(value.id) ?? fallback.id;
	const model: ConfiguredModel = { provider, id };
	const thinking = isThinkingLevel(value.thinking) ? value.thinking : fallback.thinking;
	if (thinking) model.thinking = thinking;
	return model;
}

function normalizeSettingsConfig(value: Record<string, unknown>, base: Config): Partial<Config> {
	const normalized: Partial<Config> = {};
	const numberKeys = [
		"chunkTokens",
		"observeFromTokens",
		"poolTargetTokens",
		"consolidateAtPoolTokens",
		"compactAtContextTokens",
		"dispatchBatchTokens",
		"tipDispatchFloorTokens",
		"tailTokens",
		"journeyTargetTokens",
		"observerConcurrency",
		"evictionMinTokens",
		"evictionWindowTokens",
	] as const;
	for (const key of numberKeys) {
		const normalizedValue = positiveIntegerOrUndefined(value[key]);
		if (normalizedValue !== undefined) normalized[key] = normalizedValue;
	}
	// observeFromTokens may legitimately be 0 — the floor disabled (observe from the first chunk).
	if (value.observeFromTokens === 0) normalized.observeFromTokens = 0;
	if (typeof value.resumeAfterMidRunCompaction === "boolean")
		normalized.resumeAfterMidRunCompaction = value.resumeAfterMidRunCompaction;
	const compactWindowPercent = percentOrUndefined(value.compactWindowPercent);
	if (compactWindowPercent !== undefined) normalized.compactWindowPercent = compactWindowPercent;
	const engageObserverPercent = percentOrUndefined(value.engageObserverPercent);
	if (engageObserverPercent !== undefined) normalized.engageObserverPercent = engageObserverPercent;
	const dispatchBatchPercent = percentOrUndefined(value.dispatchBatchPercent);
	if (dispatchBatchPercent !== undefined) normalized.dispatchBatchPercent = dispatchBatchPercent;
	const tailPercent = percentOrUndefined(value.tailPercent);
	if (tailPercent !== undefined) normalized.tailPercent = tailPercent;
	const imminenceMarginPercent = percentOrUndefined(value.imminenceMarginPercent);
	if (imminenceMarginPercent !== undefined) normalized.imminenceMarginPercent = imminenceMarginPercent;
	if (typeof value.enabledByDefault === "boolean") normalized.enabledByDefault = value.enabledByDefault;
	if (typeof value.passive === "boolean") normalized.passive = value.passive;
	if (typeof value.debugLog === "boolean") normalized.debugLog = value.debugLog;
	if (typeof value.evictObservedEntries === "boolean") normalized.evictObservedEntries = value.evictObservedEntries;
	if (typeof value.tipDispatchFreshnessLane === "boolean") normalized.tipDispatchFreshnessLane = value.tipDispatchFreshnessLane;
	const workerExtensions = stringListOrUndefined(value.workerExtensions);
	if (workerExtensions !== undefined) normalized.workerExtensions = workerExtensions;
	if (isRecord(value.models)) {
		normalized.models = {
			observer: normalizeModel(value.models.observer, base.models.observer),
			consolidator: normalizeModel(value.models.consolidator, base.models.consolidator),
		};
	}
	return normalized;
}

export function readEnvConfig(env: NodeJS.ProcessEnv = process.env): Partial<Config> {
	const rawPassive = env[PASSIVE_ENV];
	if (rawPassive === undefined) return {};
	const passive = rawPassive.trim().toLowerCase();
	if (["1", "true", "yes", "on"].includes(passive)) return { passive: true };
	if (["0", "false", "no", "off"].includes(passive)) return { passive: false };
	return {};
}

function readNamespacedConfig(path: string, base: Config): Partial<Config> {
	if (!existsSync(path)) return {};
	try {
		const raw = JSON.parse(readFileSync(path, "utf-8")) as Record<string, unknown>;
		const nested = raw[SETTINGS_KEY];
		return isRecord(nested) ? normalizeSettingsConfig(nested, base) : {};
	} catch {
		return {};
	}
}

export function loadConfig(cwd: string, env: NodeJS.ProcessEnv = process.env): Config {
	const globalPath = join(getAgentDir(), "settings.json");
	const projectPath = join(cwd, ".pi", "settings.json");
	const globalConfig = readNamespacedConfig(globalPath, DEFAULTS);
	const projectConfig = readNamespacedConfig(projectPath, DEFAULTS);
	const envConfig = readEnvConfig(env);
	return {
		...DEFAULTS,
		...globalConfig,
		...projectConfig,
		...envConfig,
		models: {
			...DEFAULTS.models,
			...globalConfig.models,
			...projectConfig.models,
		},
	};
}

/**
 * The runtime model chain for one worker role — the two-tier fallback shape (T2, owner decision
 * 2026-11-07, unconditional by design):
 *
 * - Tier 1 (`preferred`): the configured model from settings — always present, config file shape
 *   stays a single `ConfiguredModel` per role (the session tier is runtime-derived, never
 *   configurable).
 * - Tier 2 (`fallback`): the MASTER session's current model, mapped structurally
 *   (`{ provider, id }` → `ConfiguredModel`) with the session's thinking level inherited as-is —
 *   the session-wide user choice already governs it; no remapping. Unconditional because OM's
 *   privacy floor can never exceed the session's — the fallback model IS the model generating
 *   the very chunks being observed, so no new privacy tier is introduced.
 *
 * Pure: the caller snapshots the session model/thinking level at the boundary event and passes
 * it in, so the chain is a value, not a live read.
 */
export function modelChainFor(
	role: "observer" | "consolidator",
	config: Config,
	session: { model?: { provider: string; id: string }; thinkingLevel?: ModelThinkingLevel },
): { preferred: ConfiguredModel; fallback: ConfiguredModel | undefined } {
	const preferred = config.models[role];
	if (!session.model) return { preferred, fallback: undefined };
	const fallback: ConfiguredModel = { provider: session.model.provider, id: session.model.id };
	if (session.thinkingLevel) fallback.thinking = session.thinkingLevel;
	return { preferred, fallback };
}

// ── Window-aware limits (semi-dynamic, per-model dials) ─────────────────────────────────

/**
 * Anything that can name the CURRENT session model's context window. Every use site passes its
 * own event `ctx`: the extension context carries the full pi-ai model (`ctx.model.contextWindow`)
 * and `ctx.getContextUsage()?.contextWindow` as a fallback. Structural — test stubs satisfy it
 * with plain objects, and a real `ExtensionContext` satisfies it wholesale.
 */
export type WindowSource = {
	model?: { contextWindow?: number } | undefined;
	getContextUsage?: () => { contextWindow?: number } | undefined;
};

/**
 * The current session model's context window, or `undefined` when unknown. Guarded
 * `Number.isFinite(w) && w > 0` (virtual-model safety: a placeholder window like 0 or NaN must
 * not clamp the dials to a degenerate limit). Falls back from the session model to the live
 * usage report, then to `undefined` — the caller resolves absolute-only (no clamp; ordering
 * then relies on user config, same as before the percent dials existed).
 */
export function sessionContextWindow(source: WindowSource | undefined | null): number | undefined {
	const fromModel = source?.model?.contextWindow;
	if (typeof fromModel === "number" && Number.isFinite(fromModel) && fromModel > 0) return fromModel;
	const fromUsage = source?.getContextUsage?.()?.contextWindow;
	if (typeof fromUsage === "number" && Number.isFinite(fromUsage) && fromUsage > 0) return fromUsage;
	return undefined;
}

export type ResolvedLimits = {
	/** The effective compaction threshold for the CURRENT session model. */
	compactLimit: number;
	/** The effective observer engagement floor for the CURRENT session model. */
	observeFloor: number;
	/** The effective verbatim-tail target for the CURRENT session model. */
	tail: number;
	/**
	 * The effective batch-dispatch budget for the CURRENT session model (task 59dcd1f8):
	 * min(dispatchBatchTokens, dispatchBatchPercent/100 × window). A payload-SIZE dial, not a
	 * context limit — NO compactLimit clamp, no ordering invariant vs the other members.
	 */
	batchBudget: number;
};

/**
 * Semi-dynamic limit resolution: the two user-intent absolutes (`compactAtContextTokens`,
 * `observeFromTokens`) meet two percents OF THE CURRENT SESSION MODEL's window
 * (`compactWindowPercent`, `engageObserverPercent` — independent dials, owner decision
 * 2026-11-12; NOT chained through the compact limit):
 *
 *   compactLimit  = min( compactAtContextTokens,  compactWindowPercent/100 × window )
 *   observeFloor = min( observeFromTokens,       engageObserverPercent/100 × window,
 *                        compactLimit )   ← clamp, ONLY because the dials are independent
 *   tail         = min( tailTokens,             tailPercent/100 × window,
 *                        compactLimit )   ← clamp, same independent-dials cost
 *   batchBudget  = min( dispatchBatchTokens,   dispatchBatchPercent/100 × window )
 *                        — NO clamp: a payload-SIZE dial (task 59dcd1f8), not a context
 *                        limit; no ordering invariant vs the other members is required.
 *
 * The clamps are the honest cost of independence: a user CAN set engage% ≥ compact% (floor
 * silently clamps to the compact limit) or tail% ≥ compact% with tailTokens ≥ compactLimit
 * (tail EQUALS the compact limit — the tail target then spans the whole compactable budget).
 * The structural ordering guarantee
 *
 *   observeFloor ≤ compactLimit ≤ compactAtContextTokens   ∧   tail ≤ compactLimit
 *
 * holds for EVERY config+model combination. No tail-vs-observeFloor ordering is required
 * (the floor governs engagement, the tail governs the cut; their mutual order is free).
 * The tail equality case is ACCEPTED (owner ruling 2026-11-18, uniform 0–100 metric:
 * "we can't fix a stupid" — deliberately inverted dials are the user's own responsibility;
 * documented at the `tailPercent` dial too). (compactLimit ≤ compactWindowPercent/100 ×
 * window ≤ window always holds; every percent is validated in (0, 100].)
 *
 * The batch budget joins as the FOURTH member (task 59dcd1f8): it sizes one dispatch batch's
 * serialized payload, so it is NOT a context limit — no compactLimit clamp (unlike the tail)
 * and no ordering invariant vs the other limits; an inverted batch dial is the user's own
 * geometry, same accepted shape as the tail's equality case.
 *
 * Pure and stateless: evaluated against the CURRENT session model at each use site (a few float
 * ops on paths that already run ledger folds), so a mid-session model change is reflected at
 * the next boundary for free — no `model_select` subscription needed. Unknown model/window →
 * the configured absolutes only (tail falls back to `tailTokens`; batchBudget falls back to
 * `dispatchBatchTokens` alone; no clamp in that case; ordering then relies on user config,
 * same as today).
 */
export function resolveLimits(config: Config, sessionModel?: { contextWindow?: number } | undefined): ResolvedLimits {
	const window = sessionModel?.contextWindow;
	if (typeof window !== "number" || !Number.isFinite(window) || window <= 0) {
		return {
			compactLimit: config.compactAtContextTokens,
			observeFloor: config.observeFromTokens,
			tail: config.tailTokens,
			batchBudget: config.dispatchBatchTokens,
		};
	}
	const compactLimit = Math.min(config.compactAtContextTokens, (config.compactWindowPercent / 100) * window);
	const observeFloor = Math.min(
		config.observeFromTokens,
		(config.engageObserverPercent / 100) * window,
		compactLimit,
	);
	const tail = Math.min(config.tailTokens, (config.tailPercent / 100) * window, compactLimit);
	const batchBudget = Math.min(config.dispatchBatchTokens, (config.dispatchBatchPercent / 100) * window);
	return { compactLimit, observeFloor, tail, batchBudget };
}
