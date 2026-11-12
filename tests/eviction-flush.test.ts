import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
	ExtensionAPI,
	SessionBoundaryDraft,
	TurnEndEvent,
	TurnEndEventResult,
} from "@earendil-works/pi-coding-agent";
import { SessionManager } from "@earendil-works/pi-coding-agent";

// The observer commit path spawns subprocesses; the wiring under test here is only that a
// COMMIT (>=1 observation) enqueues eviction candidates from the exact slice. Swap the spawn
// and IPC modules for stubs so no real worker runs.
vi.mock("../src/spawn/launch.js", () => ({
	spawnWorker: vi.fn(),
	buildWorkerArgv: vi.fn(() => []),
	buildWorkerEnv: vi.fn(() => ({})),
}));
vi.mock("../src/spawn/runs.js", () => ({
	readObserverResult: vi.fn(),
	readWorkerCost: vi.fn(),
	runCostPath: vi.fn(() => "cost"),
	runResultPath: vi.fn(() => "result"),
}));

import { spawnWorker } from "../src/spawn/launch.js";
import { readObserverResult, readWorkerCost } from "../src/spawn/runs.js";
import { evaluateObserverTriggers } from "../src/hooks/observer-trigger.js";
import { registerEvictionFlush } from "../src/hooks/eviction-flush.js";
import { spanEvictionDrafts } from "../src/ledger/eviction.js";
import { Runtime } from "../src/runtime.js";
import {
	assistantToolCallMessage,
	contextEditEntry,
	rawMessage,
	toolResultMessage,
	observationsRecordedEntry,
	observation,
	type TestEntry,
} from "./fixtures/session.js";

const GIANT = "x".repeat(40_000); // ~10k tokens — above evictionMinTokens (5000)
const TAIL = "z".repeat(80_000); // ~20k tokens — puts the span outside the shipped 20k tail window

type Notification = { message: string; level?: "info" | "warning" | "error" };
type CtxStub = {
	hasUI: boolean;
	cwd: string;
	ui: { notify: (message: string, level?: "info" | "warning" | "error") => void };
	sessionManager: { getBranch: () => unknown[] };
	getContextUsage?: () => { tokens: number | null } | undefined;
	/** Optional session-model window for the resolved compactLimit in the imminence guard. */
	model?: { contextWindow?: number };
};
type BoundaryHandler = (
	event: TurnEndEvent,
	ctx: CtxStub,
) => TurnEndEventResult | void;

// The span [u1, a1, r1] must sit OUTSIDE the verbatim-tail window to be evictable, so the
// branch carries a ~20k-token tail behind it: depth from the tip at r1 is ~20010, inside the
// eligible band [tailTokens, evictionWindowTokens]. The firing tests therefore run under the
// shipped default tail window, not under a disabled guard. With `withRecord` the branch also
// carries the committed record for the span's covering chunk — without it the coverage the
// span relies on is not on the branch (e.g. rewound away) and the flush must reject.
function observedBranch(withRecord = true): TestEntry[] {
	const base: TestEntry[] = [
		rawMessage("u1", "find the biggest file"),
		assistantToolCallMessage("a1", { toolName: "bash" }),
		toolResultMessage("r1", GIANT),
		rawMessage("u2", "next turn"),
		toolResultMessage("tail", TAIL),
	];
	if (!withRecord) return base;
	return [
		...base,
		observationsRecordedEntry("om1", { observations: [observation("2026-05-02T10:00:00")], coversUpToId: "r1" }),
	];
}

// The same turn with nothing behind it: the span ends ~10 tokens from the tip, i.e. inside the
// verbatim-tail window, where eviction would leave it in neither representation.
function shallowBranch(): TestEntry[] {
	return [
		rawMessage("u1", "find the biggest file"),
		assistantToolCallMessage("a1", { toolName: "bash" }),
		toolResultMessage("r1", GIANT),
		rawMessage("u2", "next turn"),
		observationsRecordedEntry("om1", { observations: [observation("2026-05-02T10:00:00")], coversUpToId: "r1" }),
	];
}

function turnEvent(overrides: { entries?: SessionBoundaryDraft[] } = {}): TurnEndEvent {
	return {
		type: "turn_end",
		turnIndex: 0,
		message: { role: "user", content: "hi" },
		toolResults: [],
		entries: overrides.entries ?? [],
		continue: false,
	} as unknown as TurnEndEvent;
}

describe("registerEvictionFlush", () => {
	const createdTempRoots: string[] = [];
	afterEach(() => {
		for (const root of createdTempRoots) rmSync(root, { recursive: true, force: true });
		createdTempRoots.length = 0;
		vi.clearAllMocks();
	});

	function makeHarness(opts: {
		enabled?: boolean;
		passive?: boolean;
		flagOn?: boolean;
		branch?: TestEntry[];
		liveTokens?: number | null | undefined;
		compactAtContextTokens?: number;
		/** Session-model window fed to the ctx stub (resolved compactLimit for the imminence guard). */
		sessionModelContextWindow?: number;
		chunkTokens?: number;
		tailTokens?: number;
	}): { runtime: Runtime; turn: BoundaryHandler[]; settle: BoundaryHandler[]; notifications: Notification[]; ctx: CtxStub } {
		const runtime = new Runtime();
		runtime.enabled = opts.enabled ?? true;
		runtime.configLoaded = true;
		runtime.config.passive = opts.passive ?? false;
		runtime.config.evictObservedEntries = opts.flagOn ?? true;
		if (opts.compactAtContextTokens !== undefined) runtime.config.compactAtContextTokens = opts.compactAtContextTokens;
		if (opts.chunkTokens !== undefined) runtime.config.chunkTokens = opts.chunkTokens;
		// Shipped default, so the firing tests prove a span can satisfy BOTH depth guards at
		// once; the tail-window rejection test uses a branch whose span ends inside the window.
		runtime.config.tailTokens = opts.tailTokens ?? 20_000;
		createdTempRoots.push(mkdtempSync(join(tmpdir(), "om-eviction-")));
		runtime.memoryRoot = join(createdTempRoots.at(-1)!, ".memory", "sess-1");

		const turn: BoundaryHandler[] = [];
		const settle: BoundaryHandler[] = [];
		const pi = {
			on: (event: string, handler: BoundaryHandler) => {
				if (event === "turn_end") turn.push(handler);
				if (event === "agent_before_settle") settle.push(handler);
			},
		} as unknown as ExtensionAPI;

		registerEvictionFlush(pi, runtime);

		const notifications: Notification[] = [];
		const ctx: CtxStub = {
			hasUI: true,
			cwd: "/proj",
			ui: { notify: (message, level) => notifications.push({ message, level }) },
			sessionManager: { getBranch: () => opts.branch ?? [] },
			getContextUsage: () => (opts.liveTokens === undefined ? undefined : { tokens: opts.liveTokens ?? null }),
		model: opts.sessionModelContextWindow === undefined ? undefined : { contextWindow: opts.sessionModelContextWindow },
		};
		if (turn.length === 0 || settle.length === 0) throw new Error("eviction handlers were not registered");
		return { runtime, turn, settle, notifications, ctx };
	}

	it("does nothing while om is disabled", () => {
		const { runtime, turn, ctx } = makeHarness({ enabled: false });
		runtime.pendingEvictions.push({ entryIds: ["u1", "a1", "r1"], coversUpToId: "r1", tokens: 9000 });
		expect(turn[0](turnEvent(), ctx)).toBeUndefined();
	});

	it("does nothing in passive mode", () => {
		const { runtime, turn, ctx } = makeHarness({ passive: true });
		runtime.pendingEvictions.push({ entryIds: ["u1", "a1", "r1"], coversUpToId: "r1", tokens: 9000 });
		expect(turn[0](turnEvent(), ctx)).toBeUndefined();
	});

	it("does nothing with the config flag off (default)", () => {
		const { runtime, turn, ctx } = makeHarness({ flagOn: false });
		runtime.pendingEvictions.push({ entryIds: ["u1", "a1", "r1"], coversUpToId: "r1", tokens: 9000 });
		expect(turn[0](turnEvent(), ctx)).toBeUndefined();
	});

	it("does nothing when no committed slice left candidates", () => {
		const { turn, ctx } = makeHarness({ branch: observedBranch() });
		expect(turn[0](turnEvent(), ctx)).toBeUndefined();
	});

	it("returns no drafts while projected context is inside the compaction-imminence window", () => {
		// Explicit chunkTokens so the guard boundary lands inside the test's numbers instead of
		// being satisfied trivially by the default chunk size (which makes the threshold negative).
		const { runtime, turn, ctx } = makeHarness({ branch: observedBranch(), compactAtContextTokens: 12_000, chunkTokens: 1_000, liveTokens: 10_000 });
		runtime.pendingEvictions.push({ entryIds: ["u1", "a1", "r1"], coversUpToId: "r1", tokens: 9000 });
		expect(turn[0](turnEvent(), ctx)).toBeUndefined();
		expect(runtime.pendingEvictions).toHaveLength(0);
	});

	it("still flushes just outside the imminence window (the guard is a boundary, not a blanket veto)", () => {
		const { runtime, turn, ctx } = makeHarness({
			branch: observedBranch(),
			compactAtContextTokens: 12_000,
			chunkTokens: 1_000,
			liveTokens: 9_999,
		});
		runtime.pendingEvictions.push({ entryIds: ["u1", "a1", "r1"], coversUpToId: "r1", tokens: 9000 });
		const entries = turn[0](turnEvent(), ctx)?.entries ?? [];
		expect(entries.map((entry) => (entry as { targetId?: string }).targetId)).toEqual(["u1", "a1", "r1"]);
	});
it("feeds the RESOLVED compactLimit into the imminence guard (window-aware, not the raw absolute)", () => {
	// The resolved limit is min(absolute, percent × window) — with a 128k model and a 200k
	// absolute it is 96k, so the ACTUAL compaction trigger now fires at 96k and eviction's
	// imminence notion must follow: 95k live is imminent against the resolved limit (the
	// trigger would fire soon after) but NOT against the raw absolute.
	const { runtime, turn, ctx } = makeHarness({
		branch: observedBranch(),
		compactAtContextTokens: 200_000,
		chunkTokens: 1_000,
		liveTokens: 95_000,
		sessionModelContextWindow: 128_000,
	});
	runtime.pendingEvictions.push({ entryIds: ["u1", "a1", "r1"], coversUpToId: "r1", tokens: 9000 });
	expect(turn[0](turnEvent(), ctx)).toBeUndefined();
	expect(runtime.pendingEvictions).toHaveLength(0);

	// Unknown window → the absolute: the same live usage is NOT imminent and the span flushes.
	const { runtime: rt2, turn: turn2, ctx: ctx2 } = makeHarness({
		branch: observedBranch(),
		compactAtContextTokens: 200_000,
		chunkTokens: 1_000,
		liveTokens: 95_000,
	});
	rt2.pendingEvictions.push({ entryIds: ["u1", "a1", "r1"], coversUpToId: "r1", tokens: 9000 });
	const flushed = turn2[0](turnEvent(), ctx2)?.entries ?? [];
	expect(flushed.map((entry) => (entry as { targetId?: string }).targetId)).toEqual(["u1", "a1", "r1"]);
});

	it("chains context_edit omission drafts after the accumulated boundary entries on turn_end", async () => {
		const branch = observedBranch();
		const { runtime, turn, notifications, ctx } = makeHarness({ branch });
		runtime.pendingEvictions.push({ entryIds: ["u1", "a1", "r1"], coversUpToId: "r1", tokens: 9000 });

		const foreign: SessionBoundaryDraft = { type: "custom", customType: "other.ext", data: {} };
		const result = turn[0](turnEvent({ entries: [foreign] }), ctx);

		const entries = result?.entries ?? [];
		expect(entries[0]).toBe(foreign);
		expect(entries.slice(1)).toEqual([
			{ type: "context_edit", targetId: "u1", replacement: null },
			{ type: "context_edit", targetId: "a1", replacement: null },
			{ type: "context_edit", targetId: "r1", replacement: null },
		]);
		// Omission is metadata-only: no continuation is requested.
		expect(result?.continue).toBeUndefined();
		// Toasts go through the coalescer — one tick for the batched notify.
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(notifications.some((note) => note.message.includes("evicted 3 entries"))).toBe(true);
	});

	it("flushes the same candidates on agent_before_settle (catch-flush for settled runs)", () => {
		const branch = observedBranch();
		const { runtime, settle, ctx } = makeHarness({ branch });
		runtime.pendingEvictions.push({ entryIds: ["u1", "a1", "r1"], coversUpToId: "r1", tokens: 9000 });

		const result = settle[0](turnEvent(), ctx);
		const entries = result?.entries ?? [];
		expect(entries.map((entry) => (entry as { targetId?: string }).targetId)).toEqual(["u1", "a1", "r1"]);
	});

	it("drains the pending candidates on flush so nothing re-fires", () => {
		const branch = observedBranch();
		const { runtime, turn, ctx } = makeHarness({ branch });
		runtime.pendingEvictions.push({ entryIds: ["u1", "a1", "r1"], coversUpToId: "r1", tokens: 9000 });
		expect(turn[0](turnEvent(), ctx)).toBeDefined();
		expect(runtime.pendingEvictions).toHaveLength(0);
		expect(turn[0](turnEvent(), ctx)).toBeUndefined();
	});

	// The double-absence defect (QA run 38ca2b3b) is a boundary-level property too: the shipped
	// Runtime default carries tailTokens 20 000, and the pending span ends ~10 tokens from the
	// tip — the next snap would keep the range verbatim instead of folding its covering chunk.
	it("never flushes a span inside the verbatim-tail window (the next snap keeps it verbatim)", () => {
		// Shipped-default tail window (tailTokens 20 000): the span [u1, a1, r1] ends ~10 tokens
		// from the tip, so the next snap would keep the range verbatim instead of folding its
		// covering chunk — the omitted span would sit in neither representation.
		const branch = shallowBranch();
		const { runtime, turn, ctx, notifications } = makeHarness({ branch });
		runtime.pendingEvictions.push({ entryIds: ["u1", "a1", "r1"], coversUpToId: "r1", tokens: 9000 });

		expect(turn[0](turnEvent(), ctx)).toBeUndefined();
		expect(runtime.pendingEvictions).toHaveLength(0); // drained: a tail-window span just rides verbatim
		expect(runtime.evictionRecords).toHaveLength(0);
		expect(notifications).toHaveLength(0);
	});

	it("records what it flushed so /om:status counts only OM-appended omissions", () => {
		const branch = observedBranch();
		const { runtime, turn, ctx } = makeHarness({ branch });
		runtime.pendingEvictions.push({ entryIds: ["u1", "a1", "r1"], coversUpToId: "r1", tokens: 9000 });

		turn[0](turnEvent(), ctx);

		expect(runtime.evictionRecords.map((record) => record.entryIds)).toEqual([["u1", "a1", "r1"]]);
	});

	// pi applies a boundary dispatch all-or-nothing: an invalid draft from ANOTHER extension
	// in the same chain drops OM's drafts too, so the flush must de-credit records whose
	// omissions never landed (review pass 2: "counting applied entries").
	it("de-credits records whose omissions pi dropped, before recording the new flush", () => {
		const branch = observedBranch();
		branch.push(contextEditEntry("ce-u2", { targetId: "u2", replacement: null })); // landed earlier
		const { runtime, turn, ctx } = makeHarness({ branch });
		runtime.evictionRecords.push(
			{ entryIds: ["u2"], coversUpToId: "r1", tokens: 10 }, // confirmed: omission on branch
			{ entryIds: ["ghost-1"], coversUpToId: "ghost-1", tokens: 5_000 }, // never landed (failed dispatch)
		);
		runtime.pendingEvictions.push({ entryIds: ["u1", "a1", "r1"], coversUpToId: "r1", tokens: 9_000 });

		turn[0](turnEvent(), ctx);

		expect(runtime.evictionRecords.map((record) => record.entryIds)).toEqual([
			["u2"], // reconciled: still landed
			["u1", "a1", "r1"], // the new flush's fresh record (confirmed at the next flush/status)
		]);
	});

	it("skips spans whose targets became stale since the commit (no Invalid boundary entries fallout)", () => {
		const { runtime, turn, ctx, notifications } = makeHarness({ branch: observedBranch() });
		runtime.pendingEvictions.push({
			entryIds: ["ghost-1", "ghost-2"], // ids not on the active branch (tree stray)
			coversUpToId: "ghost-2",
			tokens: 9000,
		});
		expect(turn[0](turnEvent(), ctx)).toBeUndefined();
		// No notify either: nothing was evicted.
		expect(notifications).toHaveLength(0);
	});

	it("degrades conservatively to a no-op after resume: no eviction from ledger coverage alone", () => {
		// A fresh Runtime (the resume shape) with an empty pendingEvictions list, against a
		// branch whose ledger already holds committed coverage. The pre-resume slice rides
		// verbatim — decisions are never inferred from bare ledger watermarks.
		const branch = observedBranch();
		branch.push(observationsRecordedEntry("rec-1", { observations: [observation("2026-05-02T10:00:00")], coversUpToId: "r1" }));
		const { runtime, turn, ctx } = makeHarness({ branch });
		expect(runtime.pendingEvictions).toHaveLength(0);
		expect(turn[0](turnEvent(), ctx)).toBeUndefined();
	});

it("composes with a compaction draft in the same boundary, keeping the chained order", () => {
		// With a LIVE threshold-triggered compaction the flush declines by the imminence guard
		// (the threshold sits inside the imminence window — co-firing is impossible by design),
		// so the same-boundary composition to verify is the chained accumulation: a compaction
		// draft from another handler/extension arrives in the set, and the flusher chains AFTER
		// it without disturbing anything.
		const branch = observedBranch();
		const { runtime, turn, ctx } = makeHarness({ branch });
		runtime.pendingEvictions.push({ entryIds: ["u1", "a1", "r1"], coversUpToId: "r1", tokens: 9000 });

		const compactionDraft: SessionBoundaryDraft = {
			type: "compaction",
			summary: "already prepared",
			firstKeptEntryId: "u4",
		};
		const result = turn[0](turnEvent({ entries: [compactionDraft] }), ctx);

		expect(result?.entries).toHaveLength(4);
		expect(result?.entries?.[0]).toBe(compactionDraft);
		expect(result?.entries?.slice(1).every((entry) => (entry as { type: string }).type === "context_edit")).toBe(true);
		// Omission drafts never touch the continuation decision.
		expect(result?.continue).toBeUndefined();
	});
});


describe("observer commit selects eviction candidates from the exact committed slice", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	function makeObserverEnv(opts: { flagOn?: boolean } = {}) {
		const runtime = new Runtime();
		runtime.enabled = true;
		runtime.configLoaded = true;
		runtime.config.passive = false;
		runtime.config.evictObservedEntries = opts.flagOn ?? true;
		// Must exceed the branch's span tokens so exactly ONE observer dispatches: the tail
		// filler that puts the span outside the verbatim-tail window is itself larger than the
		// default chunk budget, and a 10k chunk clock would fire a second observer for it.
		runtime.config.chunkTokens = 15_000;
		// Floor off: these tests pin the ungated dispatch/eviction behavior; the floor has its own suite.
		runtime.config.observeFromTokens = 0;

		// Record-less branch: the record arrives only when THIS run's commit lands (via the
		// appendEntry stub that grows the branch), matching the real commit sequence.
		const branch = observedBranch(false);
		const appended: Array<{ customType: string; data: unknown }> = [];
		const pi = {
			on: () => {},
			// Like the real master, the commit GROWS the branch so later clock reads see the
			// committed record. (With the record pre-seeded in the stub the watermark would
			// shift the dispatched slice in selectSourceSlice — not the shape under test.)
			appendEntry: (customType: string, data: unknown) => {
				appended.push({ customType, data });
				(branch as TestEntry[]).push({
					type: "custom",
					id: `rec-${appended.length}`,
					parentId: null,
					timestamp: "2026-05-02T10:00:00.000Z",
					customType,
					data,
				});
			},
		} as unknown as ExtensionAPI;

		const ctx = {
			hasUI: true,
			ui: { notify: () => {} },
			sessionManager: { getBranch: () => branch, getEntries: () => [] },
			getContextUsage: () => undefined,
		};

		return { runtime, pi, ctx, appended };
	}

	async function dispatchAndWait(env: ReturnType<typeof makeObserverEnv>): Promise<ReturnType<typeof makeObserverEnv>> {
		evaluateObserverTriggers(env.pi, env.runtime, env.ctx as never);
		await env.runtime.whenObserversIdle();
		return env;
	}

	it("enqueues an oversized wholly-covered span after a commit with >=1 observation", async () => {
		vi.mocked(spawnWorker).mockResolvedValue({ code: 0, signal: null, stderr: "" });
		vi.mocked(readObserverResult).mockReturnValue({ observations: [{ timestamp: "2026-05-02 10:00", content: "saw the file" }] });
		vi.mocked(readWorkerCost).mockReturnValue(undefined);

		const { runtime, appended } = await dispatchAndWait(makeObserverEnv());

		expect(appended).toHaveLength(1);
		expect(appended[0].customType).toBe("om.observations.recorded");
		expect(runtime.pendingEvictions).toHaveLength(1);
		// The candidate spans exactly what the committed slice observed and was terminated by.
		expect(runtime.pendingEvictions[0].entryIds).toEqual(["u1", "a1", "r1"]);
		expect(runtime.pendingEvictions[0].tokens).toBeGreaterThan(5000);
	});

	it("enqueues nothing when the observer failed (no commit, no coverage)", async () => {
		vi.mocked(spawnWorker).mockResolvedValue({ code: 1, signal: null, stderr: "boom" });
		vi.mocked(readWorkerCost).mockReturnValue(undefined);

		const { runtime, appended } = await dispatchAndWait(makeObserverEnv());

		// The failure commits its durable pending marker (T2 bookkeeping) — never a coverage record.
		expect(appended).toHaveLength(1);
		expect(appended[0].customType).toBe("om.observations.pending");
		expect(runtime.pendingEvictions).toHaveLength(0);
	});

	it("enqueues nothing for a zero-observation chunk (it commits no record)", async () => {
		vi.mocked(spawnWorker).mockResolvedValue({ code: 0, signal: null, stderr: "" });
		vi.mocked(readObserverResult).mockReturnValue({ observations: [] });
		vi.mocked(readWorkerCost).mockReturnValue(undefined);

		const { runtime, appended } = await dispatchAndWait(makeObserverEnv());

		// No coverage record and no eviction candidates — but the empty pass commits its durable
		// pending marker with the honest "empty" outcome (T2 bookkeeping).
		expect(appended).toHaveLength(1);
		expect(appended[0].customType).toBe("om.observations.pending");
		expect((appended[0].data as { outcome: string }).outcome).toBe("empty");
		expect(runtime.pendingEvictions).toHaveLength(0);
	});

	it("enqueues nothing while the eviction flag is off", async () => {
		vi.mocked(spawnWorker).mockResolvedValue({ code: 0, signal: null, stderr: "" });
		vi.mocked(readObserverResult).mockReturnValue({ observations: [{ timestamp: "2026-05-02 10:00", content: "saw the file" }] });
		vi.mocked(readWorkerCost).mockReturnValue(undefined);

		const { runtime, appended } = await dispatchAndWait(makeObserverEnv({ flagOn: false }));

		// The observation still commits; only eviction selection is skipped.
		expect(appended).toHaveLength(1);
		expect(runtime.pendingEvictions).toHaveLength(0);
	});
});

describe("omission drafts, applied the way pi applies them, drop the span from projected context", () => {
	it("omits the evicted span from the model's context while the raw log stays intact", () => {
		const branch = [
			rawMessage("u1", "prompt one"),
			assistantToolCallMessage("a1", { toolName: "bash" }, { parentId: "u1" }),
			toolResultMessage("r1", GIANT, { parentId: "a1" }),
			rawMessage("u2", "next turn", { parentId: "r1" }),
		];
		const sm = SessionManager.inMemory(process.cwd(), undefined, branch as never);
		expect(sm.buildSessionProjection().messages.map((m) => m.role)).toEqual(["user", "assistant", "toolResult", "user"]);

		for (const draft of spanEvictionDrafts({ entryIds: ["u1", "a1", "r1"], coversUpToId: "r1", tokens: 9000 })) {
			sm.appendContextEdit(draft.targetId, draft.replacement);
		}

		// The evicted span is gone from what the model sees; the un-evicted turn is not.
		expect(sm.buildSessionProjection().messages.map((m) => m.role)).toEqual(["user"]);
		// Immutability: every evicted source entry is still on the branch.
		expect(sm.getBranch().filter((entry) => (entry as { type: string }).type === "message").map((entry) => (entry as { id: string }).id)).toEqual([
			"u1",
			"a1",
			"r1",
			"u2",
		]);
		expect(sm.getBranch().filter((entry) => (entry as { type: string }).type === "context_edit")).toHaveLength(3);
	});
});
