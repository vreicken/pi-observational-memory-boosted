import { describe, expect, it, vi, beforeEach } from "vitest";

// The observer trigger spawns subprocesses; stubbed like the dispatch suite — no real runs.
vi.mock("../src/spawn/launch.js", () => ({
	spawnWorker: vi.fn(),
	buildWorkerArgv: vi.fn((opts: { model: { provider: string; id: string }; kickoffPrompt: string }) => [
		"--model",
		`${opts.model.provider}/${opts.model.id}`,
		"-p",
		opts.kickoffPrompt,
	]),
	buildWorkerEnv: vi.fn((role: string, opts: { tier?: string }) => ({ OM_WORKER: role, OM_TIER: opts.tier })),
}));
vi.mock("../src/spawn/runs.js", () => ({
	readObserverResult: vi.fn(),
	readWorkerCost: vi.fn(),
	runCostPath: vi.fn(() => "cost"),
	runResultPath: vi.fn(() => "result"),
}));

import { spawnWorker } from "../src/spawn/launch.js";
import { readWorkerCost } from "../src/spawn/runs.js";
import { checkDrainStall, dispatchTipDeltaOnAgentEnd, evaluateObserverTriggers } from "../src/hooks/observer-trigger.js";
import { Runtime } from "../src/runtime.js";
import type { TestEntry } from "./fixtures/session.js";
import {
	observation,
	observationsPendingEntry,
	observationsRecordedEntry,
	rawMessage,
	toolResultMessage,
} from "./fixtures/session.js";

const body = "x".repeat(40); // 10 estimated tokens per message

type NotifySpy = Array<{ message: string; level?: string }>;

function makeCtx(branch: TestEntry[], opts: { getContextUsage?: () => { tokens: number | null } } = {}) {
	const notifications: NotifySpy = [];
	const runtime = new Runtime();
	runtime.enabled = true;
	runtime.configLoaded = true;
	runtime.config.passive = false;
	runtime.config.observeFromTokens = 0;
	const ctx = {
		hasUI: true,
		ui: { notify: (message: string, level?: "info" | "warning" | "error") => notifications.push({ message, level }) },
		sessionManager: { getBranch: () => [...branch], getEntries: () => [] },
		getContextUsage: opts.getContextUsage ?? (() => undefined),
		// The tier-2 fallback binds to the session model; without it a primary-exhausted chain
		// aborts the dispatch before the spawn (honest, but useless for the streak pin).
		model: { provider: "sess", id: "sess-model" },
	};
	// Appended ledger entries land on the persistent branch, like the real orchestrator's pi.
	const pi = {
		on: () => {},
		appendEntry: (customType: string, data?: unknown) => {
			branch.push({ type: "custom", id: `appended-${branch.length}`, parentId: null, timestamp: "x", customType, data } as unknown as TestEntry);
		},
	};
	return { runtime, ctx, pi, notifications };
}

beforeEach(() => {
	vi.clearAllMocks();
	vi.mocked(readWorkerCost).mockReturnValue(undefined);
});

describe("AC 10 signature (a) — the drain-stall toast on the deterministic stall signature", () => {
	/** Pool over threshold, promotable under it: unit 1 fails under cap (the hole), units 2–4 recorded with mass. */
	function stalledBranch(): TestEntry[] {
		const bigObservation = (ts: string) => observation(ts, { tokenCount: 6_000 });
		return [
			rawMessage("u1", body),
			toolResultMessage("t1", "out"),
			observationsPendingEntry("p1", { coversUpToId: "t1", outcome: "failed", primaryAttempts: 1, fallbackAttempts: 0 }),
			rawMessage("u2", body),
			toolResultMessage("t2", "out"),
			observationsRecordedEntry("om-2", { observations: [bigObservation("2026-05-02T10:00:02")], coversUpToId: "t2" }),
			rawMessage("u3", body),
			toolResultMessage("t3", "out"),
			observationsRecordedEntry("om-3", { observations: [bigObservation("2026-05-02T10:00:03")], coversUpToId: "t3" }),
			rawMessage("u4", body),
			toolResultMessage("t4", "out"),
			observationsRecordedEntry("om-4", { observations: [bigObservation("2026-05-02T10:00:04")], coversUpToId: "t4" }),
		];
	}

	it("toasts ONCE per episode when the pool exceeds the threshold but the promotable mass gates it, with everything idle", () => {
		const branch = stalledBranch();
		const { runtime, ctx, notifications } = makeCtx(branch);
		// The consolidator is idle and no observer is working; the pool (18k) sits above the
		// consolidation threshold while the watermark stops at the under-cap hole (0 promotable).
		checkDrainStall(runtime, ctx as never);
		checkDrainStall(runtime, ctx as never);

		const stalls = notifications.filter((n) => n.message.includes("drain stalled"));
		expect(stalls).toHaveLength(1);
		expect(stalls[0].level).toBe("warning");
		expect(stalls[0].message).toContain("18,000 tok");
		expect(stalls[0].message).toContain("0 tok is promotable");
		// Interior-gated (task 74c136eb AC 11): unit 1's under-cap chain is an interior hole
		// (toOrd < tipOrd — units 2–4 are covered), so the hole clause AND the retry hint stay.
		expect(stalls[0].message).toContain("a coverage hole gates the drain");
		expect(stalls[0].message).toContain("/om:retry-obs can re-observe one");
	});

	/**
	 * The TAIL-gated stall (task 74c136eb AC 11): every hole touches the tip, so the blocked
		 * mass cannot be interior-hole-gated. The non-promotable mass here attributes to a LEGACY
		 * marker at a non-unit end (contributes no coverage — the watermark stops only at the
		 * tail), while the real markers' small observation is promotable.
	 */
	function tailGatedBranch(): TestEntry[] {
		return [
			rawMessage("u1", body),
			toolResultMessage("t1", "out"),
			observationsRecordedEntry("om-1", { observations: [observation("2026-05-02T10:00:01")], coversUpToId: "t1" }),
			// Legacy shape: "u2" is a user opener, not a unit end — contributes no coverage, but
			// its observation sits in the pool (first-valid-record-wins attribution, endOrd ∞).
			observationsRecordedEntry("om-legacy", { observations: [observation("2026-05-02T10:00:02", { tokenCount: 20_000 })], coversUpToId: "u2" }),
			rawMessage("u2", body),
			toolResultMessage("t2", "out"),
		];
	}

	it("a tail-gated stall states the tail is covered automatically and drops the hole clause and the retry hint", () => {
		const branch = tailGatedBranch();
		const { runtime, ctx, notifications } = makeCtx(branch);
		checkDrainStall(runtime, ctx as never);

		const stalls = notifications.filter((n) => n.message.includes("drain stalled"));
		expect(stalls).toHaveLength(1);
		expect(stalls[0].message).toContain("20,010 tok");
		expect(stalls[0].message).toContain("10 tok is promotable");
		expect(stalls[0].message).toContain("the unobserved tail gates the drain — the tail is covered automatically at the next settled turn");
		expect(stalls[0].message).not.toContain("a coverage hole gates the drain");
		expect(stalls[0].message).not.toContain("retry-obs");
	});

	it("a stall gated by NO hole at all (legacy markers only) names the no-coverage gate honestly", () => {
		// Both units covered by real markers (no holes anywhere) + a legacy marker carrying the
		// mass: nothing is interior or tail-gated, so neither promise would be honest.
		const branch: TestEntry[] = [
			rawMessage("u1", body),
			toolResultMessage("t1", "out"),
			observationsRecordedEntry("om-1", { observations: [observation("2026-05-02T10:00:01")], coversUpToId: "t1" }),
			rawMessage("u2", body),
			toolResultMessage("t2", "out"),
			observationsRecordedEntry("om-2", { observations: [observation("2026-05-02T10:00:02")], coversUpToId: "t2" }),
			observationsRecordedEntry("om-legacy", { observations: [observation("2026-05-02T10:00:03", { tokenCount: 20_000 })], coversUpToId: "u2" }),
		];
		const { runtime, ctx, notifications } = makeCtx(branch);
		checkDrainStall(runtime, ctx as never);

		const stalls = notifications.filter((n) => n.message.includes("drain stalled"));
		expect(stalls).toHaveLength(1);
		expect(stalls[0].message).toContain("a marker that contributes no coverage gates the drain");
		expect(stalls[0].message).not.toContain("retry-obs");
	});

	it("does not fire when the consolidator is running or observers are in flight (not idle)", () => {
		const branch = stalledBranch();
		const { runtime, ctx, notifications } = makeCtx(branch);
		runtime.consolidatorInFlight = true;
		checkDrainStall(runtime, ctx as never);
		expect(notifications.filter((n) => n.message.includes("drain stalled"))).toHaveLength(0);
	});

	it("clears when the condition clears — the hole resolves and the stall can re-arm later", () => {
		const branch = stalledBranch();
		const { runtime, ctx, notifications } = makeCtx(branch);
		checkDrainStall(runtime, ctx as never);
		expect(notifications.filter((n) => n.message.includes("drain stalled"))).toHaveLength(1);

		// The hole resolves: a recorded marker covers unit 1 → the whole pool is promotable.
		const resolved = [
			...branch.slice(0, 3),
			observationsRecordedEntry("om-1", { observations: [observation("2026-05-02T10:00:01")], coversUpToId: "t1" }),
			...branch.slice(3),
		];
		const cleared = makeCtx(resolved);
		cleared.runtime.drainStallNotified = true;
		checkDrainStall(cleared.runtime, cleared.ctx as never);
		expect(cleared.notifications.filter((n) => n.message.includes("drain stalled"))).toHaveLength(0);
		// Re-armable: a fresh stall after the cleared episode fires again (the else branch
		// above reset the episode flag).
		const again = makeCtx(stalledBranch());
		checkDrainStall(again.runtime, again.ctx as never);
		expect(again.notifications.filter((n) => n.message.includes("drain stalled"))).toHaveLength(1);
	});

	it("rides the hunter's boundary evaluation (no dedicated clock)", () => {
		const branch = stalledBranch();
		const { runtime, ctx, pi, notifications } = makeCtx(branch);
		void pi;
		// Budget above every region's mass → no dispatch, observers stay idle, the check runs.
		runtime.config.dispatchBatchTokens = 5000;
		evaluateObserverTriggers({ on: () => {}, appendEntry: () => {} } as never, runtime, ctx as never);
		expect(notifications.filter((n) => n.message.includes("drain stalled"))).toHaveLength(1);
	});
});

describe("AC 10 signature (b) — the repeated-tip-dispatch toast (span-keyed streak)", () => {
	/** Two units ≈ ~6k serialized — at/above the 5k tipDispatchFloor, and whose runs FAIL. */
	function bigUnitBranch(): TestEntry[] {
		return [rawMessage("u1", "y".repeat(12_000)), toolResultMessage("t1", "out"), rawMessage("u2", "y".repeat(12_000)), toolResultMessage("t2", "out")];
	}

	it("toasts after three consecutive dispatch decisions over the SAME span; a different span resets the streak", async () => {
		vi.mocked(spawnWorker).mockResolvedValue({ code: 1, signal: null, stderr: "boom" });
		const branch = bigUnitBranch();
		const { runtime, ctx, pi, notifications } = makeCtx(branch);

		// Three agent_end dispatch decisions over the SAME span [u1..t2]: the first two fail (a
		// pending marker each — pending is not coverage, so the region is unchanged) and the
		// third's decision span is identical — the storm shape, toasted once. The third run
		// succeeds and its marker covers the tail.
		vi.mocked(spawnWorker)
			.mockResolvedValueOnce({ code: 1, signal: null, stderr: "boom" })
			.mockResolvedValueOnce({ code: 1, signal: null, stderr: "boom" })
			.mockResolvedValue({ code: 0, signal: null, stderr: "" });
		const readResult = await import("../src/spawn/runs.js");
		vi.mocked(readResult.readObserverResult)
			// Only a successful spawn reads a result (failing runs never get that far): the
			// third run is the success, so the FIRST read returns the tail's observations.
			.mockReturnValue({ observations: [{ timestamp: "2026-05-02T10:00:01", content: "tail covered" }] });

		for (let i = 0; i < 3; i++) {
			await dispatchTipDeltaOnAgentEnd(pi as never, runtime, ctx as never);
			await runtime.whenObserversIdle();
		}

		const repeats = notifications.filter((n) => n.message.includes("keeps re-dispatching"));
		expect(repeats).toHaveLength(1);
		expect(repeats[0].level).toBe("warning");
		// Two failing runs left their pending markers (the chain paces, it does not silence);
		// the successful third run committed the recorded marker instead.
		const pendings = branch.filter((entry) => (entry as { customType?: string }).customType === "om.observations.pending");
		expect(pendings).toHaveLength(2);
		// A fourth moment over a FRESH tail (different span: the marker covers [u1..t2], so the
		// next delta starts past it) resets the streak to 1 and re-arms the toast.
		branch.push(rawMessage("u3", "y".repeat(12_000)), toolResultMessage("t3", "out"), rawMessage("u4", "y".repeat(12_000)), toolResultMessage("t4", "out"));
		vi.mocked(spawnWorker).mockResolvedValue({ code: 1, signal: null, stderr: "boom" });
		await dispatchTipDeltaOnAgentEnd(pi as never, runtime, ctx as never);
		await runtime.whenObserversIdle();
		expect(notifications.filter((n) => n.message.includes("keeps re-dispatching"))).toHaveLength(1);
		expect(runtime.tipDispatchRepeatCount).toBe(1);
	});

	it("a successful second run covers the tail — no third same-span decision, the streak never trips", async () => {
		const branch = bigUnitBranch();
		const { runtime, ctx, pi, notifications } = makeCtx(branch);

		vi.mocked(spawnWorker)
			.mockResolvedValueOnce({ code: 1, signal: null, stderr: "boom" })
			.mockResolvedValue({ code: 0, signal: null, stderr: "" });
		const readResult = await import("../src/spawn/runs.js");
		vi.mocked(readResult.readObserverResult)
			.mockReturnValue({ observations: [{ timestamp: "2026-05-02T10:00:01", content: "tail covered" }] });

		await dispatchTipDeltaOnAgentEnd(pi as never, runtime, ctx as never); // fails (count 1)
		await runtime.whenObserversIdle();
		await dispatchTipDeltaOnAgentEnd(pi as never, runtime, ctx as never); // same span again (pending is not coverage — count 2)…
		await runtime.whenObserversIdle();
		// …the run SUCCEEDS and its marker covers the tail: no further delta exists, so there
		// is no third same-span decision and the toast never fires.
		expect(notifications.filter((n) => n.message.includes("keeps re-dispatching"))).toHaveLength(0);
		expect(runtime.tipDispatchRepeatCount).toBeLessThan(3);
	});

	it("a GROWN tail (same fromId, new toId) also resets the streak — deliberate, not a coverage mechanism", async () => {
		// The documented corollary of span identity (observer-trigger.ts noteTipDispatch / the
		// checkDrainStall header): a failed run leaves the region [u1..t2] pending, and appending
		// more entries extends it to [u1..t4] — SAME fromId, different toId. That is a different
		// span, so the streak resets to 1 rather than climbing toward a false toast. Pinned so a
		// future "fix" cannot restore the serialized-size heuristic that produced the
		// session-01a267b7 false positive.
		vi.mocked(spawnWorker).mockResolvedValue({ code: 1, signal: null, stderr: "boom" });
		const branch = bigUnitBranch();
		const { runtime, ctx, pi, notifications } = makeCtx(branch);

		await dispatchTipDeltaOnAgentEnd(pi as never, runtime, ctx as never); // fails → pending [u1..t2]
		await runtime.whenObserversIdle();
		await dispatchTipDeltaOnAgentEnd(pi as never, runtime, ctx as never); // same span → count 2
		await runtime.whenObserversIdle();
		expect(runtime.tipDispatchRepeatCount).toBe(2);

		// The tail grows past the pending marker: [u1..t4] — same fromId, new toId.
		branch.push(
			rawMessage("u3", "y".repeat(12_000)),
			toolResultMessage("t3", "out"),
			rawMessage("u4", "y".repeat(12_000)),
			toolResultMessage("t4", "out"),
		);
		await dispatchTipDeltaOnAgentEnd(pi as never, runtime, ctx as never);
		await runtime.whenObserversIdle();

		// A dispatch HAPPENED (spawn called, ~6k ≥ floor) and it reset the streak — not a
		// no-dispatch pass that would leave the count at 2.
		expect(vi.mocked(spawnWorker).mock.calls.length).toBe(3);
		expect(runtime.lastTipDispatchSpan).toEqual({ fromId: "u1", toId: "t4" });
		expect(runtime.tipDispatchRepeatCount).toBe(1);
		expect(notifications.filter((n) => n.message.includes("keeps re-dispatching"))).toHaveLength(0);
	});

	it("a successful run's marker removes the delta — no further dispatch decision, no toast", async () => {
		const branch = bigUnitBranch();
		const { runtime, ctx, pi, notifications } = makeCtx(branch);

		vi.mocked(spawnWorker).mockResolvedValue({ code: 0, signal: null, stderr: "" });
		const readResult = await import("../src/spawn/runs.js");
		vi.mocked(readResult.readObserverResult).mockReturnValue({
			observations: [{ timestamp: "2026-05-02T10:00:01", content: "tail covered" }],
		});

		await dispatchTipDeltaOnAgentEnd(pi as never, runtime, ctx as never);
		await runtime.whenObserversIdle();
		// The marker covers the whole tail: the next moment has no dispatchable delta at all.
		await dispatchTipDeltaOnAgentEnd(pi as never, runtime, ctx as never);
		await runtime.whenObserversIdle();

		expect(notifications.filter((n) => n.message.includes("keeps re-dispatching"))).toHaveLength(0);
		expect(runtime.tipDispatchRepeatCount).toBeLessThan(3);
	});
});
