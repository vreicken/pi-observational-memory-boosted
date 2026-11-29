import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { DEFAULTS, loadConfig, modelChainFor, readEnvConfig, resolveLimits, sessionContextWindow } from "../src/config.js";

const AGENT_DIR_ENV = "PI_CODING_AGENT_DIR";

let cwd: string;
let agentDir: string;
let savedAgentDir: string | undefined;

beforeEach(() => {
	cwd = mkdtempSync(join(tmpdir(), "om-config-"));
	mkdirSync(join(cwd, ".pi"), { recursive: true });
	// `loadConfig` merges `<agent dir>/settings.json` into every result, so point the global layer
	// at an empty temp dir: otherwise the assertions below silently depend on the machine's real
	// global settings — and a user who sets `workerExtensions` globally (exactly how the worker
	// whitelist is meant to be used) would turn this suite red.
	savedAgentDir = process.env[AGENT_DIR_ENV];
	agentDir = mkdtempSync(join(tmpdir(), "om-config-agent-"));
	process.env[AGENT_DIR_ENV] = agentDir;
});

afterEach(() => {
	if (savedAgentDir === undefined) delete process.env[AGENT_DIR_ENV];
	else process.env[AGENT_DIR_ENV] = savedAgentDir;
	rmSync(cwd, { recursive: true, force: true });
	rmSync(agentDir, { recursive: true, force: true });
});

/** Write a project settings file under the `observational-memory` namespace. */
function writeSettings(namespace: Record<string, unknown>): void {
	writeFileSync(join(cwd, ".pi", "settings.json"), JSON.stringify({ "observational-memory": namespace }), "utf-8");
}

/** Write the same namespace into the (temp) GLOBAL settings file. */
function writeGlobalSettings(namespace: Record<string, unknown>): void {
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ "observational-memory": namespace }), "utf-8");
}

describe("loadConfig — settings normalization", () => {
	// `normalizeSettingsConfig` falls back to DEFAULTS, not to the global settings layer, so the
	// assertions below reference DEFAULTS rather than whatever a machine's global file contributes.
	it("normalizes model entries field by field instead of replacing the whole model", () => {
		writeSettings({ models: { observer: { provider: "custom-provider", id: "custom-id", thinking: "bogus" } } });
		const config = loadConfig(cwd);
		expect(config.models.observer.provider).toBe("custom-provider");
		expect(config.models.observer.id).toBe("custom-id");
		// An unrecognised thinking level is ignored, not coerced — it falls back to the base.
		expect(config.models.observer.thinking).toBe(DEFAULTS.models.observer.thinking);
	});

	it("treats an empty string as absent and keeps a valid thinking level", () => {
		writeSettings({ models: { observer: { provider: "", id: "custom-id", thinking: "low" } } });
		const config = loadConfig(cwd);
		expect(config.models.observer.provider).toBe(DEFAULTS.models.observer.provider);
		expect(config.models.observer.id).toBe("custom-id");
		expect(config.models.observer.thinking).toBe("low");
	});

	it("keeps the base model wholesale when an entry is not a record", () => {
		writeSettings({ models: { observer: "not a record", consolidator: null } });
		const config = loadConfig(cwd);
		expect(config.models.observer).toEqual(DEFAULTS.models.observer);
		expect(config.models.consolidator).toEqual(DEFAULTS.models.consolidator);
	});

	it("accepts a boolean flag and ignores a non-boolean one (same discipline as the eviction flag)", () => {
		const baseline = loadConfig(cwd);
		writeSettings({ resumeAfterMidRunCompaction: false, debugLog: "true" });
		const config = loadConfig(cwd);
		expect(config.resumeAfterMidRunCompaction).toBe(false);
		expect(config.debugLog).toBe(baseline.debugLog);
	});

	it("reads the passive flag from the environment, in both directions", () => {
		expect(readEnvConfig({ PI_OM_PASSIVE: " ON " })).toEqual({ passive: true });
		expect(readEnvConfig({ PI_OM_PASSIVE: "False" })).toEqual({ passive: false });
		// An unrecognised value is not a passive=true coercion — it contributes nothing.
		expect(readEnvConfig({ PI_OM_PASSIVE: "maybe" })).toEqual({});
		expect(readEnvConfig({})).toEqual({});
	});

	it("keeps a valid thinking level including the max level (a settings value must not silently fall back)", () => {
		writeSettings({ models: { observer: { thinking: "max" }, consolidator: { thinking: "max" } } });
		const config = loadConfig(cwd);
		expect(config.models.observer.thinking).toBe("max");
		expect(config.models.consolidator.thinking).toBe("max");
	});

	it("survives a malformed settings file rather than throwing", () => {
		writeFileSync(join(cwd, ".pi", "settings.json"), "{ not json", "utf-8");
		const config = loadConfig(cwd);
		expect(config.evictObservedEntries).toBe(DEFAULTS.evictObservedEntries);
	});
});

describe("loadConfig — eviction keys", () => {
	// Baseline = whatever the global settings file contributes, so the assertions
	// below only depend on what this test writes.
	it("defaults the eviction flag off with the documented thresholds", () => {
		const baseline = loadConfig(cwd);
		expect(baseline.evictObservedEntries).toBe(false);
		expect(baseline.evictionMinTokens).toBe(5_000);
		expect(baseline.evictionWindowTokens).toBe(40_000);
		expect(DEFAULTS.evictObservedEntries).toBe(false);
	});

	it("reads the eviction keys from the settings namespace", () => {
		writeSettings({ evictObservedEntries: true, evictionMinTokens: 8_000, evictionWindowTokens: 30_000 });
		const config = loadConfig(cwd);
		expect(config.evictObservedEntries).toBe(true);
		expect(config.evictionMinTokens).toBe(8_000);
		expect(config.evictionWindowTokens).toBe(30_000);
	});

	it("ignores non-positive or non-integer eviction thresholds (they must not become 0 or negative)", () => {
		const baseline = loadConfig(cwd);
		writeSettings({ evictionMinTokens: 0, evictionWindowTokens: -5 });
		const config = loadConfig(cwd);
		expect(config.evictionMinTokens).toBe(baseline.evictionMinTokens);
		expect(config.evictionWindowTokens).toBe(baseline.evictionWindowTokens);
	});

	it("ignores a non-boolean eviction flag rather than coercing it", () => {
		const baseline = loadConfig(cwd);
		writeSettings({ evictObservedEntries: "true" });
		expect(loadConfig(cwd).evictObservedEntries).toBe(baseline.evictObservedEntries);
	});
});

describe("loadConfig — workerExtensions (the worker whitelist)", () => {
	it("defaults to an empty array — byte-identical worker argv for static-provider setups", () => {
		expect(DEFAULTS.workerExtensions).toEqual([]);
		expect(loadConfig(cwd).workerExtensions).toEqual([]);
	});

	it("accepts a list of paths from the project settings namespace", () => {
		writeSettings({ workerExtensions: ["/abs/ext.ts", "builtin:mcp", "npm:pi-commandcode-provider"] });
		expect(loadConfig(cwd).workerExtensions).toEqual(["/abs/ext.ts", "builtin:mcp", "npm:pi-commandcode-provider"]);
	});

	it("accepts the whitelist from the GLOBAL settings layer too", () => {
		writeGlobalSettings({ workerExtensions: ["npm:pi-commandcode-provider"] });
		expect(loadConfig(cwd).workerExtensions).toEqual(["npm:pi-commandcode-provider"]);
	});

	it("lets the project layer replace the global whitelist rather than concatenating the two", () => {
		writeGlobalSettings({ workerExtensions: ["/global/ext.ts", "builtin:mcp"] });
		writeSettings({ workerExtensions: ["/project/ext.ts"] });
		expect(loadConfig(cwd).workerExtensions).toEqual(["/project/ext.ts"]);
	});

	it("keeps an explicit empty array as an explicit empty array", () => {
		writeSettings({ workerExtensions: [] });
		expect(loadConfig(cwd).workerExtensions).toEqual([]);
	});

	it("falls back to the default on a non-array value (same per-key discipline as the number/boolean keys)", () => {
		for (const junk of ["ext.ts", 5, true, null, { path: "ext.ts" }]) {
			writeSettings({ workerExtensions: junk as never });
			expect(loadConfig(cwd).workerExtensions).toEqual(DEFAULTS.workerExtensions);
		}
	});

	it("drops non-string and empty-string entries from a valid array instead of rejecting the whole key", () => {
		writeSettings({ workerExtensions: ["/abs/ext.ts", "", 42, null, "builtin:mcp"] });
		expect(loadConfig(cwd).workerExtensions).toEqual(["/abs/ext.ts", "builtin:mcp"]);
	});
});

describe("modelChainFor — the runtime [config → session] two-tier chain", () => {
	const config = DEFAULTS;

	it("carries the configured model as tier 1 and the session model as tier 2, thinking inherited", () => {
		const session = { model: { provider: "anthropic", id: "claude-whatever" }, thinkingLevel: "low" as const };
		const { preferred, fallback } = modelChainFor("observer", config, session);

		expect(preferred).toBe(config.models.observer);
		// Structural mapping: provider/id carried, session thinking level inherited unchanged.
		expect(fallback).toEqual({ provider: "anthropic", id: "claude-whatever", thinking: "low" });
	});

	it("returns no tier 2 when the session has no model (ctx.model may be undefined)", () => {
		const { preferred, fallback } = modelChainFor("observer", config, { model: undefined });
		expect(preferred).toBe(config.models.observer);
		expect(fallback).toBeUndefined();
	});

	it("resolves each role independently and omits thinking when the session has none", () => {
		const session = { model: { provider: "openai", id: "gpt-x" } };
		expect(modelChainFor("consolidator", config, session).preferred).toBe(config.models.consolidator);
		expect(modelChainFor("consolidator", config, session).fallback).toEqual({ provider: "openai", id: "gpt-x" });
		// No thinking snapshot → no remapping, no default invention.
		expect(modelChainFor("observer", config, session).fallback).not.toHaveProperty("thinking");
	});
});

describe("loadConfig — observeFromTokens (engagement floor)", () => {
	it("defaults to 68k (owner setting) — short sessions pay for no observers until they cross it", () => {
		expect(DEFAULTS.observeFromTokens).toBe(68_000);
		expect(loadConfig(cwd).observeFromTokens).toBe(68_000);
	});

	it("accepts a positive integer from the settings namespace", () => {
		writeSettings({ observeFromTokens: 80_000 });
		expect(loadConfig(cwd).observeFromTokens).toBe(80_000);
	});

	it("accepts an explicit 0 — the floor disabled (observe from the first chunk)", () => {
		writeSettings({ observeFromTokens: 0 });
		expect(loadConfig(cwd).observeFromTokens).toBe(0);
	});

	it("ignores junk values (negative, float, non-number) — they fall back to the default, never to 0", () => {
		writeSettings({ observeFromTokens: -5 });
		expect(loadConfig(cwd).observeFromTokens).toBe(68_000);
		writeSettings({ observeFromTokens: 1.5 });
		expect(loadConfig(cwd).observeFromTokens).toBe(68_000);
		writeSettings({ observeFromTokens: "80k" });
		expect(loadConfig(cwd).observeFromTokens).toBe(68_000);
	});
});

describe("window-aware percent keys (compactWindowPercent / engageObserverPercent / tailPercent / imminenceMarginPercent)", () => {
	it("defaults need zero config: compact 75% and engage 30% of the model window; tail and margin 10% each", () => {
		expect(DEFAULTS.compactWindowPercent).toBe(75);
		expect(DEFAULTS.engageObserverPercent).toBe(30);
		expect(DEFAULTS.tailPercent).toBe(10);
		expect(DEFAULTS.imminenceMarginPercent).toBe(10);
		const config = loadConfig(cwd);
		expect(config.compactWindowPercent).toBe(75);
		expect(config.engageObserverPercent).toBe(30);
		expect(config.tailPercent).toBe(10);
		expect(config.imminenceMarginPercent).toBe(10);
	});

	it("accepts fractional percents in (0, 100] — the integer validator rejects them by design", () => {
		writeSettings({ compactWindowPercent: 37.5, engageObserverPercent: 12.5, tailPercent: 6.25, imminenceMarginPercent: 3.5 });
		const config = loadConfig(cwd);
		expect(config.compactWindowPercent).toBe(37.5);
		expect(config.engageObserverPercent).toBe(12.5);
		expect(config.tailPercent).toBe(6.25);
		expect(config.imminenceMarginPercent).toBe(3.5);
		writeSettings({ compactWindowPercent: 100, tailPercent: 100, imminenceMarginPercent: 100 });
		expect(loadConfig(cwd).compactWindowPercent).toBe(100);
		expect(loadConfig(cwd).tailPercent).toBe(100);
		expect(loadConfig(cwd).imminenceMarginPercent).toBe(100);
	});

	it("ignores junk / out-of-range / non-finite percents — they fall back to DEFAULTS, never coerce", () => {
		for (const junk of [0, -10, 101, Number.POSITIVE_INFINITY, "75", null]) {
			writeSettings({ compactWindowPercent: junk as never });
			expect(loadConfig(cwd).compactWindowPercent).toBe(DEFAULTS.compactWindowPercent);
			writeSettings({ engageObserverPercent: junk as never });
			expect(loadConfig(cwd).engageObserverPercent).toBe(DEFAULTS.engageObserverPercent);
			writeSettings({ tailPercent: junk as never });
			expect(loadConfig(cwd).tailPercent).toBe(DEFAULTS.tailPercent);
			writeSettings({ imminenceMarginPercent: junk as never });
			expect(loadConfig(cwd).imminenceMarginPercent).toBe(DEFAULTS.imminenceMarginPercent);
		}
	});
});

describe("resolveLimits — the min() resolution chain", () => {
	const config = DEFAULTS; // absolute 68k floor / 150k compact; percents 30 / 75

	it("resolves percents of the window and divides by 100 exactly once", () => {
		// 1M window: absolutes win (150k > 750k? no — 750k > 150k → absolute wins) → 150k / 68k.
		expect(resolveLimits(config, { contextWindow: 1_000_000 })).toEqual({
			compactLimit: 150_000,
			observeFloor: 68_000,
			tail: 20_000,
			batchBudget: 5_000,
		});
		// 128k window: percents win → 96k compact / 38.4k floor; tail min(20k, 12.8k, 96k) = 12.8k;
		// batch budget min(5k, 5% × 128k = 6.4k) = 5k (the absolute binds).
		expect(resolveLimits(config, { contextWindow: 128_000 })).toEqual({
			compactLimit: 96_000,
			observeFloor: 38_400,
			tail: 12_800,
			batchBudget: 5_000,
		});
	});

	it("resolves the tail through its own min() chain (absolute, percent of window, compactLimit clamp)", () => {
		// The absolute binds on a huge window.
		expect(resolveLimits(config, { contextWindow: 1_000_000 }).tail).toBe(20_000);
		// The percent binds on a mid-size window (10% × 200k = 20k ties the absolute; 10% × 100k = 10k binds).
		expect(resolveLimits(config, { contextWindow: 100_000 }).tail).toBe(10_000);
		// The compactLimit clamp binds when the dial is deliberately inverted (tail% ≥ compact%).
		// EQUALITY is reachable and ACCEPTED (owner ruling 2026-11-18: uniform 0–100 metric,
		// no adversarial-config protection — "we can't fix a stupid").
		const inverted = resolveLimits(
			{ ...config, compactAtContextTokens: 150_000, compactWindowPercent: 25, tailTokens: 500_000, tailPercent: 50 },
			{ contextWindow: 200_000 },
		);
		expect(inverted.compactLimit).toBe(50_000);
		expect(inverted.tail).toBe(50_000);
		expect(inverted.tail).toBeLessThanOrEqual(inverted.compactLimit);
	});

	it("clamps the floor to the compact limit when engage% ≥ compact% (independent dials, owner decision)", () => {
		// engage 90% ≥ compact 75% would recreate the broken geometry; the clamp preserves
		// observeFloor ≤ compactLimit for EVERY config+model combination.
		const limits = resolveLimits(
			{ ...config, observeFromTokens: 200_000, compactWindowPercent: 75, engageObserverPercent: 90 },
			{ contextWindow: 100_000 },
		);
		expect(limits.compactLimit).toBe(75_000);
		expect(limits.observeFloor).toBe(75_000);
		expect(limits.observeFloor).toBeLessThanOrEqual(limits.compactLimit);
		// Even a huge absolute floor cannot invert the ordering (engage% 100 so only the
		// absolutes and the clamp compete).
		const inverted = resolveLimits(
			{ ...config, observeFromTokens: 500_000, compactAtContextTokens: 400_000, engageObserverPercent: 100 },
			{ contextWindow: 1_000_000 },
		);
		expect(inverted.compactLimit).toBe(400_000);
		expect(inverted.observeFloor).toBe(400_000);
	});

	it("keeps the user-intent absolutes as the min() sides", () => {
		// A tiny percent vs a big absolute: the absolute wins when smaller.
		expect(
			resolveLimits({ ...config, compactWindowPercent: 10, compactAtContextTokens: 500 }, { contextWindow: 1_000_000 })
				.compactLimit,
		).toBe(500);
		expect(
			resolveLimits({ ...config, engageObserverPercent: 5, observeFromTokens: 10 }, { contextWindow: 1_000_000 })
				.observeFloor,
		).toBe(10);
	});

	describe("batchBudget — the fourth member (task 59dcd1f8)", () => {
		it("defaults 5000 tokens / 5 percent", () => {
			expect(DEFAULTS.dispatchBatchTokens).toBe(5_000);
			expect(DEFAULTS.dispatchBatchPercent).toBe(5);
			const config = loadConfig(cwd);
			expect(config.dispatchBatchTokens).toBe(5_000);
			expect(config.dispatchBatchPercent).toBe(5);
		});

		it("resolves min(dispatchBatchTokens, dispatchBatchPercent/100 × window)", () => {
			// 1M window: the absolute binds (5k < 50k).
			expect(resolveLimits(DEFAULTS, { contextWindow: 1_000_000 }).batchBudget).toBe(5_000);
			// 128k window: still the absolute (5k < 6.4k).
			expect(resolveLimits(DEFAULTS, { contextWindow: 128_000 }).batchBudget).toBe(5_000);
			// 8k window: the percent binds — 5% × 8k = 400.
			expect(resolveLimits(DEFAULTS, { contextWindow: 8_000 }).batchBudget).toBe(400);
		});

		it("takes NO compactLimit clamp — an oversized batch dial is accepted (payload-size dial, not a context limit)", () => {
			// dispatchBatchTokens 10k / 100% of an 8k window → 8k, ABOVE the 6k compact limit;
			// no clamp, no ordering invariant (AC 3).
			const limits = resolveLimits(
				{ ...DEFAULTS, dispatchBatchTokens: 10_000, dispatchBatchPercent: 100 },
				{ contextWindow: 8_000 },
			);
			expect(limits.batchBudget).toBe(8_000);
			expect(limits.batchBudget).toBeGreaterThan(limits.compactLimit);
		});

		it("dispatchBatchTokens joins the positive-integer number keys", () => {
			writeSettings({ dispatchBatchTokens: 8_000 });
			expect(loadConfig(cwd).dispatchBatchTokens).toBe(8_000);
			// Junk falls back to the default, never to 0 or a negative.
			for (const junk of [0, -5, 1.5, "8k", null]) {
				writeSettings({ dispatchBatchTokens: junk as never });
				expect(loadConfig(cwd).dispatchBatchTokens).toBe(5_000);
			}
		});

		it("dispatchBatchPercent validates like the other percent dials (0 < percent ≤ 100)", () => {
			writeSettings({ dispatchBatchPercent: 37.5, tailPercent: 6.25 });
			expect(loadConfig(cwd).dispatchBatchPercent).toBe(37.5);
			writeSettings({ dispatchBatchPercent: 100 });
			expect(loadConfig(cwd).dispatchBatchPercent).toBe(100);
			for (const junk of [0, -10, 101, Number.POSITIVE_INFINITY, "5", null]) {
				writeSettings({ dispatchBatchPercent: junk as never });
				expect(loadConfig(cwd).dispatchBatchPercent).toBe(DEFAULTS.dispatchBatchPercent);
			}
		});
	});

	it("observeFromTokens: 0 still disables the floor (min(0, …) = 0 → ungated clock)", () => {
		expect(resolveLimits({ ...config, observeFromTokens: 0 }, { contextWindow: 128_000 }).observeFloor).toBe(0);
	});

	it("falls back to the configured absolutes when the model or its window is unknown (no clamp)", () => {
		expect(resolveLimits(config, undefined)).toEqual({ compactLimit: 150_000, observeFloor: 68_000, tail: 20_000, batchBudget: 5_000 });
		expect(resolveLimits(config, {})).toEqual({ compactLimit: 150_000, observeFloor: 68_000, tail: 20_000, batchBudget: 5_000 });
		// Virtual-model safety: a degenerate window (0 / negative / NaN) must not clamp the dials.
		expect(resolveLimits(config, { contextWindow: 0 })).toEqual({ compactLimit: 150_000, observeFloor: 68_000, tail: 20_000, batchBudget: 5_000 });
		expect(resolveLimits(config, { contextWindow: -5 })).toEqual({ compactLimit: 150_000, observeFloor: 68_000, tail: 20_000, batchBudget: 5_000 });
		expect(resolveLimits(config, { contextWindow: Number.NaN })).toEqual({ compactLimit: 150_000, observeFloor: 68_000, tail: 20_000, batchBudget: 5_000 });
	});

	it("re-resolves against the CURRENT model (stateless — a mid-session model change is respected)", () => {
		const frontier = resolveLimits(config, { contextWindow: 1_000_000 });
		const local = resolveLimits(config, { contextWindow: 128_000 });
		// Same config, different model → different limits, computed fresh at each use site.
		expect(frontier.compactLimit).toBe(150_000);
		expect(local.compactLimit).toBe(96_000);
		expect(local.observeFloor).toBeLessThan(frontier.observeFloor);
		expect(local.tail).toBeLessThan(frontier.tail);
	});

	it("holds the structural ordering observeFloor ≤ compactLimit ≤ compactAtContextTokens ∧ tail ≤ compactLimit under random-ish combos", () => {
		const windows = [8_000, 8_192, 16_384, 32_000, 128_000, 200_000, 262_144, 1_000_000];
		const combos = [
			{ compactAtContextTokens: 150_000, observeFromTokens: 68_000, compactWindowPercent: 75, engageObserverPercent: 30, tailTokens: 20_000, tailPercent: 10 },
			{ compactAtContextTokens: 40_000, observeFromTokens: 68_000, compactWindowPercent: 75, engageObserverPercent: 30, tailTokens: 20_000, tailPercent: 10 },
			{ compactAtContextTokens: 150_000, observeFromTokens: 0, compactWindowPercent: 25, engageObserverPercent: 100, tailTokens: 20_000, tailPercent: 100 },
			{ compactAtContextTokens: 20_000, observeFromTokens: 100_000, compactWindowPercent: 100, engageObserverPercent: 100, tailTokens: 100_000, tailPercent: 100 },
		];
		for (const combo of combos) {
			for (const window of windows) {
				const { compactLimit, observeFloor, tail } = resolveLimits({ ...DEFAULTS, ...combo }, { contextWindow: window });
				expect(observeFloor).toBeLessThanOrEqual(compactLimit);
				expect(compactLimit).toBeLessThanOrEqual(combo.compactAtContextTokens);
				expect(compactLimit).toBeLessThanOrEqual((combo.compactWindowPercent / 100) * window + 1e-9);
				// The tail's own chain: ≤ compactLimit (clamped, equality accepted for inverted
				// dials) and ≤ its percent-of-window term.
				expect(tail).toBeLessThanOrEqual(compactLimit + 1e-9);
				expect(tail).toBeLessThanOrEqual(combo.tailTokens);
				expect(tail).toBeLessThanOrEqual((combo.tailPercent / 100) * window + 1e-9);
			}
		}
	});

	// AC 4: with the DEFAULT config and a ≥200k window, the resolved tail (and the no-backlog
	// imminence margin — see eviction.test.ts) equals today's fixed 20 000.
	it("default config, ≥200k windows: the resolved tail stays exactly the legacy 20 000", () => {
		for (const window of [200_000, 262_144, 1_000_000]) {
			expect(resolveLimits(DEFAULTS, { contextWindow: window }).tail).toBe(20_000);
		}
	});

	// AC 2's motivating failure, now structurally gone: at an 8k window the resolved compact
	// limit is ~6k and the resolved tail follows it down (the old fixed 20k tail was larger
	// than the whole compactable budget).
	it("default config, 8k window: the tail follows the compact limit down instead of dwarfing it", () => {
		const { compactLimit, tail } = resolveLimits(DEFAULTS, { contextWindow: 8_000 });
		expect(compactLimit).toBe(6_000);
		expect(tail).toBe(800);
		expect(tail).toBeLessThan(compactLimit);
	});
});

describe("sessionContextWindow — the guarded window extraction every use site feeds resolveLimits", () => {
	it("prefers the CURRENT session model's window over the live-usage window", () => {
		expect(
			sessionContextWindow({
				model: { contextWindow: 128_000 },
				getContextUsage: () => ({ contextWindow: 262_144 }),
			}),
		).toBe(128_000);
	});

	it("falls back to ctx.getContextUsage().contextWindow when the model carries no window", () => {
		// The fallback path: a context whose `model` is absent (or window-less) must still resolve
		// the percent dials from the live usage report instead of silently reverting to absolutes.
		expect(sessionContextWindow({ getContextUsage: () => ({ contextWindow: 262_144 }) })).toBe(262_144);
		expect(sessionContextWindow({ model: {}, getContextUsage: () => ({ contextWindow: 262_144 }) })).toBe(262_144);
		// A degenerate model window (0/NaN) must fall THROUGH to the usage report, not stop at it.
		expect(sessionContextWindow({ model: { contextWindow: 0 }, getContextUsage: () => ({ contextWindow: 262_144 }) })).toBe(
			262_144,
		);
		expect(
			sessionContextWindow({ model: { contextWindow: Number.NaN }, getContextUsage: () => ({ contextWindow: 262_144 }) }),
		).toBe(262_144);
	});

	it("returns undefined when neither source yields a finite positive window (absolute-only fallback)", () => {
		expect(sessionContextWindow(undefined)).toBeUndefined();
		expect(sessionContextWindow({})).toBeUndefined();
		expect(sessionContextWindow({ model: {} })).toBeUndefined();
		expect(sessionContextWindow({ model: { contextWindow: -1 } })).toBeUndefined();
		expect(sessionContextWindow({ model: { contextWindow: Number.POSITIVE_INFINITY } })).toBeUndefined();
		expect(sessionContextWindow({ getContextUsage: () => undefined })).toBeUndefined();
		expect(sessionContextWindow({ getContextUsage: () => ({}) })).toBeUndefined();
		expect(sessionContextWindow({ getContextUsage: () => ({ contextWindow: 0 }) })).toBeUndefined();
	});
});
