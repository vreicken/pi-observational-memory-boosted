import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ExtensionAPI, SessionBeforeCompactEvent } from "@earendil-works/pi-coding-agent";

import { registerCompactionHook, boundaryTailProposal, canSkipObserverWait } from "../src/hooks/compaction-hook.js";
import { Runtime } from "../src/runtime.js";
import {
	observation,
	observationsPendingEntry,
	observationsRecordedEntry,
	rawMessage,
	toolResultMessage,
	unknownCustomEntry,
	type TestEntry,
} from "./fixtures/session.js";

// 40 chars ⇒ ~10 estimated tokens per source message.
const body = "x".repeat(40);

type Notification = { message: string; level?: "info" | "warning" | "error" };
type CtxStub = {
	hasUI: boolean;
	cwd: string;
	/** Absent on a headless context (ctx.hasUI false) — the hook must not need it. */
	ui?: { notify: (message: string, level?: "info" | "warning" | "error") => void };
	sessionManager?: { getBranch: () => unknown[] };
	/** Optional window sources for the veto warning's best-effort figures. */
	getContextUsage?: () => { tokens: number | null } | undefined;
	model?: { contextWindow?: number };
};
type HookHandler = (event: SessionBeforeCompactEvent, ctx: CtxStub) => Promise<unknown>;

function branchFixture(): TestEntry[] {
	return [
		rawMessage("raw-1", body),
		rawMessage("raw-2", body),
		observationsRecordedEntry("om-1", {
			observations: [observation("2026-05-02T10:00:01", { content: "early" })],
			coversUpToId: "raw-2",
		}),
		rawMessage("raw-3", body),
		rawMessage("raw-4", body),
		observationsRecordedEntry("om-2", {
			observations: [observation("2026-05-02T10:05:00", { content: "late" })],
			coversUpToId: "raw-4",
		}),
		rawMessage("raw-5", body),
		rawMessage("raw-6", body),
	];
}

function event(branch: TestEntry[]): SessionBeforeCompactEvent {
	return {
		type: "session_before_compact",
		preparation: { firstKeptEntryId: "raw-6", tokensBefore: 100 },
		branchEntries: branch,
	} as unknown as SessionBeforeCompactEvent;
}

type Harness = {
	handler: HookHandler;
	notifications: Notification[];
	ctx: CtxStub;
	runtime: Runtime;
	/** Durable ledger commits made through the pi stub (om.observations.cliff and friends). */
	appended: Array<{ customType: string; data?: unknown }>;
};

function makeHarness(opts: { branch?: TestEntry[]; withSessionManager?: boolean; withAppendEntry?: boolean } = {}): Harness {
	const branch = opts.branch ?? branchFixture();
	const runtime = new Runtime();
	runtime.configLoaded = true;
	runtime.enabled = true;

	const notifications: Notification[] = [];
	const ctx: CtxStub = {
		hasUI: true,
		cwd: "/proj",
		ui: { notify: (message, level) => notifications.push({ message, level }) },
	};
	if (opts.withSessionManager !== false) ctx.sessionManager = { getBranch: () => branch };

	const appended: Array<{ customType: string; data?: unknown }> = [];
	let registered: HookHandler | undefined;
	const piBase: Record<string, unknown> = {
		on: (name: string, handler: HookHandler) => {
			if (name === "session_before_compact") registered = handler;
		},
	};
	if (opts.withAppendEntry !== false) {
		// Like the real orchestrator, appended entries GROW the branch, so declaration's
		// recompute loop (and the projection built after it) sees its own commits.
		piBase.appendEntry = (customType: string, data?: unknown) => {
			appended.push({ customType, data });
			(branch as TestEntry[]).push({
				type: "custom",
				id: `appended-${branch.length}`,
				parentId: null,
				timestamp: "2026-05-02T10:00:00.000Z",
				customType,
				data,
			});
		};
	}
	const pi = piBase as unknown as ExtensionAPI;

	registerCompactionHook(pi, runtime);
	if (!registered) throw new Error("session_before_compact handler was not registered");
	return { handler: registered, notifications, ctx, runtime, appended };
}

describe("registerCompactionHook", () => {
	let root: string;

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "om-hook-"));
	});
	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	it("returns undefined while om is disabled", async () => {
		const harness = makeHarness();
		harness.runtime.enabled = false;
		expect(await harness.handler(event(branchFixture()), harness.ctx)).toBeUndefined();
	});

	it("returns undefined in passive mode", async () => {
		const harness = makeHarness();
		harness.runtime.config.passive = true;
		expect(await harness.handler(event(branchFixture()), harness.ctx)).toBeUndefined();
	});

	it("cancels a duplicate compaction without touching the guard", async () => {
		const harness = makeHarness();
		harness.runtime.memoryRoot = join(root, ".memory", "sess-1");
		harness.runtime.compactHookInFlight = true;

		const result = await harness.handler(event(branchFixture()), harness.ctx);

		expect(result).toEqual({ cancel: true });
		expect(harness.runtime.compactHookInFlight).toBe(true);
		expect(harness.notifications).toEqual([
			{ message: "om: another compaction is already in progress; cancelling duplicate", level: "warning" },
		]);
	});

	it("skips the observer wait and renders the block from settled state", async () => {
		const harness = makeHarness();
		harness.runtime.memoryRoot = join(root, ".memory", "sess-1");
		harness.runtime.config.tailTokens = 20; // snapped tail is exactly 20 ⇒ stable ⇒ skip

		const result = (await harness.handler(event(branchFixture()), harness.ctx)) as {
			compaction: { summary: string; firstKeptEntryId: string; tokensBefore: number };
		};

		expect(harness.runtime.lastCompactionObserverWait).toBe("skipped");
		expect(harness.runtime.compactHookInFlight).toBe(false);
		expect(harness.notifications).toHaveLength(0);
		expect(result.compaction.firstKeptEntryId).toBe("raw-5");
		expect(result.compaction.tokensBefore).toBe(100);
		expect(result.compaction.summary).toContain("early");
		expect(result.compaction.summary).toContain("late");
	});

	it("waits for observers, recomputes the snap, then renders", async () => {
		// The branch is mutable: an observer commits a new chunk while compaction waits, which is
		// exactly the state the pre-wait snap cannot see. A run that skipped the re-read (or just
		// reused the pre-wait snap) would keep the older cut and lose the just-committed block.
		const live: TestEntry[] = [
			rawMessage("raw-1", body),
			rawMessage("raw-2", body),
			observationsRecordedEntry("om-1", {
				observations: [observation("2026-05-02T10:00:01", { content: "early" })],
				coversUpToId: "raw-2",
			}),
			rawMessage("raw-3", body),
			rawMessage("raw-4", body),
		];
		const harness = makeHarness({ branch: live });
		harness.runtime.memoryRoot = join(root, ".memory", "sess-1");
		harness.runtime.config.tailTokens = 5; // pre-wait snapped tail 20 > 5 ⇒ not stable ⇒ wait
		harness.runtime.trackObserverTask(
			(async () => {
				// Commit AFTER compaction is already suspended in its observer wait — a synchronous
				// push here would have landed before the pre-wait snap was even taken.
				await new Promise((resolve) => setImmediate(resolve));
				live.push(
					observationsRecordedEntry("om-2", {
						observations: [observation("2026-05-02T10:05:00", { content: "late" })],
						coversUpToId: "raw-4",
					}),
					rawMessage("raw-5", body),
					rawMessage("raw-6", body),
				);
			})(),
		);

		const result = (await harness.handler(event(live), harness.ctx)) as {
			compaction: { summary: string; firstKeptEntryId: string };
		};

		expect(harness.runtime.lastCompactionObserverWait).toBe("waited");
		expect(harness.notifications).toEqual([
			{ message: "om: waiting for in-flight observers before folding…", level: "info" },
		]);
		// Post-wait branch: the new chunk boundary at raw-4 makes raw-5 the closest cut; the
		// pre-wait snap (boundary at raw-2) would have kept raw-3.
		expect(result.compaction.firstKeptEntryId).toBe("raw-5");
		expect(result.compaction.summary).toContain("early");
		expect(result.compaction.summary).toContain("late");
	});

	it("falls back to the event's branchEntries when the context exposes no session manager", async () => {
		const branch = branchFixture();
		const harness = makeHarness({ branch, withSessionManager: false });
		harness.runtime.memoryRoot = join(root, ".memory", "sess-1");
		harness.runtime.config.tailTokens = 20;

		const result = (await harness.handler(event(branch), harness.ctx)) as {
			compaction: { firstKeptEntryId: string };
		};

		expect(result.compaction.firstKeptEntryId).toBe("raw-5");
	});

	it("ignores a committed chunk whose coversUpToId is not on the branch", async () => {
		// /tree navigation (or an eviction/rollback) can leave a chunk pointing at an entry the
		// active branch no longer holds. That chunk cannot mark a cutoff — folding it into the
		// summary would render observations for content the model may still see verbatim.
		const branch: TestEntry[] = [
			rawMessage("raw-1", body),
			observationsRecordedEntry("om-ghost", {
				observations: [observation("2026-05-02T10:00:01", { content: "ghost-observation" })],
				coversUpToId: "not-on-this-branch",
			}),
			rawMessage("raw-2", body),
			rawMessage("raw-3", body),
		];
		const harness = makeHarness({ branch });
		harness.runtime.memoryRoot = join(root, ".memory", "sess-1");
		// The ghost chunk is excluded from the projection, so with no journey on disk the rendered
		// block would be EMPTY — the hook's survival fallback (pi-initiated, non-manual reason)
		// now defers to pi's own summarizer instead of returning the "" block. The ghost-fallback
		// snap behavior itself is pinned with a journey present so the block is non-empty.
		mkdirSync(harness.runtime.memoryRoot, { recursive: true });
		writeFileSync(join(harness.runtime.memoryRoot, "JOURNEY.md"), "project journey placeholder", "utf-8");

		const result = (await harness.handler(
			{ ...event(branch), preparation: { firstKeptEntryId: "raw-3", tokensBefore: 100 } } as unknown as SessionBeforeCompactEvent,
			harness.ctx,
		)) as { compaction: { summary: string; firstKeptEntryId: string } };

		// No boundary qualifies ⇒ pi's proposed cutoff stands verbatim.
		expect(result.compaction.firstKeptEntryId).toBe("raw-3");
		// An unstable snap (no tail measurement) always waits rather than claiming a skip.
		expect(harness.runtime.lastCompactionObserverWait).toBe("waited");
		expect(result.compaction.summary).not.toContain("ghost-observation");
	});

	it("skips a chunk boundary whose next source entry is a tool result", async () => {
		// A tool call and its result must never be split by the cutoff: the boundary after om-1 is
		// followed by a tool result, so it cannot start the kept tail. The later boundary (om-2,
		// followed by a user message) is the one that can.
		const branch: TestEntry[] = [
			rawMessage("raw-1", body),
			rawMessage("raw-2", body),
			observationsRecordedEntry("om-1", {
				observations: [observation("2026-05-02T10:00:01", { content: "early" })],
				coversUpToId: "raw-2",
			}),
			// A non-source entry, then the tool result: neither can start the kept tail.
			unknownCustomEntry("marker-1", "pi.provenance", { at: 1 }),
			toolResultMessage("tool-1", body),
			rawMessage("raw-3", body),
			observationsRecordedEntry("om-2", {
				observations: [observation("2026-05-02T10:05:00", { content: "late" })],
				coversUpToId: "raw-3",
			}),
			rawMessage("raw-4", body),
		];
		const harness = makeHarness({ branch });
		harness.runtime.memoryRoot = join(root, ".memory", "sess-1");
		harness.runtime.config.tailTokens = 5;

		const result = (await harness.handler(
			{ ...event(branch), preparation: { firstKeptEntryId: "raw-4", tokensBefore: 100 } } as unknown as SessionBeforeCompactEvent,
			harness.ctx,
		)) as { compaction: { summary: string; firstKeptEntryId: string } };

		expect(result.compaction.firstKeptEntryId).toBe("raw-4");
		expect(result.compaction.summary).toContain("early");
		expect(result.compaction.summary).toContain("late");
	});

	it("cancels a duplicate headless compaction without touching the guard", async () => {
		const harness = makeHarness();
		harness.runtime.memoryRoot = join(root, ".memory", "sess-1");
		harness.runtime.compactHookInFlight = true;
		delete harness.ctx.ui;
		harness.ctx.hasUI = false;

		expect(await harness.handler(event(branchFixture()), harness.ctx)).toEqual({ cancel: true });
		expect(harness.runtime.compactHookInFlight).toBe(true);
	});

	it("renders a headless compaction with no ui to notify", async () => {
		const harness = makeHarness();
		harness.runtime.memoryRoot = join(root, ".memory", "sess-1");
		harness.runtime.config.tailTokens = 5; // forces the wait — whose progress notify has no ui
		delete harness.ctx.ui;
		harness.ctx.hasUI = false;

		const result = (await harness.handler(event(branchFixture()), harness.ctx)) as {
			compaction: { firstKeptEntryId: string };
		};

		expect(result.compaction.firstKeptEntryId).toBe("raw-5");
		expect(harness.runtime.compactHookInFlight).toBe(false);
		expect(harness.notifications).toEqual([]);
	});
});

describe("boundary helpers", () => {
	it("refuses to propose a kept start for a branch with no source entries", () => {
		expect(() => boundaryTailProposal([], 20)).toThrow("branch has no source entries to compact");
		expect(() => boundaryTailProposal([observationsRecordedEntry("om-1", { observations: [observation("t")], coversUpToId: "x" })], 20)).toThrow(
			"branch has no source entries to compact",
		);
	});

	it("proposes the entry that leaves a tail within the budget", () => {
		const branch = [rawMessage("raw-1", body), rawMessage("raw-2", body), rawMessage("raw-3", body)];

		// 40 chars ≈ 10 tokens each; a 15-token budget fits only the last two entries' worth.
		expect(boundaryTailProposal(branch, 15)).toBe("raw-2");
		expect(boundaryTailProposal(branch, 1_000)).toBe("raw-3");
	});

	it("proposes past a tool result (and past non-source entries) to a real cut point", () => {
		// A tool result may not start the kept tail — a cut there would orphan the result from its
		// call. The proposal has to walk past it to the next legal boundary.
		const branch = [
			rawMessage("raw-1", body),
			unknownCustomEntry("marker-1", "pi.provenance", { at: 1 }),
			toolResultMessage("tool-1", body),
			rawMessage("raw-2", body),
			rawMessage("raw-3", body),
		];

		// Tail past raw-1 is ~30 (marker is non-source, so it weighs nothing): over the budget.
		expect(boundaryTailProposal(branch, 20)).toBe("raw-2");
	});

	it("waits whenever it cannot prove the snap stable", () => {
		const branch = [rawMessage("raw-1", body), rawMessage("raw-2", body)];

		// No tail measurement (no qualifying boundary) — nothing to reason about.
		expect(canSkipObserverWait(branch, "raw-2", undefined, 20_000, [])).toBe(false);
		// The kept entry is not on the branch: the cutoff index is unknown.
		expect(canSkipObserverWait(branch, "gone", 5, 20_000, [])).toBe(false);
		// Tail larger than the target: a just-committed boundary could still improve it.
		expect(canSkipObserverWait(branch, "raw-2", 30, 20, [])).toBe(false);
		// An in-flight observer whose chunk ends before the cutoff can still fold into the block.
		expect(canSkipObserverWait(branch, "raw-2", 5, 20_000, [{ coversUpToId: "raw-1" }])).toBe(false);
		// A stable snap plus observers working the tail region is the one provable skip.
		expect(canSkipObserverWait(branch, "raw-2", 5, 20_000, [{ coversUpToId: "raw-2" }])).toBe(true);
	});
});

describe("cliff declaration at compaction preparation (T3 AC2: declare-then-snap)", () => {
	// Pinned terminal-outage shape (owner-converged scenario): master at prompt 8 → chunks
	// 6+7 dispatch in parallel, chunk 7 commits, chunk 6 dies for good (2 primary + 3 fallback
	// attempts, deterministic, no wall clock). Prompt 10 compacts.
	let root: string;

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "om-hook-"));
	});
	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	function terminalBranch(): TestEntry[] {
		return [
			rawMessage("raw-1", body),
			rawMessage("raw-2", body),
			rawMessage("raw-3", body),
			rawMessage("raw-4", body),
			rawMessage("raw-5", body, { timestamp: "2026-05-02T10:00:05.000Z" }),
			observationsRecordedEntry("om-5", { observations: [observation("2026-05-02T10:00:01")], coversUpToId: "raw-5" }),
			rawMessage("raw-6", body, { timestamp: "2026-05-02T10:00:06.000Z" }),
			observationsPendingEntry("pending-6", { coversUpToId: "raw-6", outcome: "failed", primaryAttempts: 2, fallbackAttempts: 3 }),
			rawMessage("raw-7", body),
			observationsRecordedEntry("om-7", { observations: [observation("2026-05-02T10:00:02")], coversUpToId: "raw-7" }),
			rawMessage("raw-8", body),
			observationsRecordedEntry("om-8", { observations: [observation("2026-05-02T10:00:03")], coversUpToId: "raw-8" }),
			rawMessage("raw-9", body),
			rawMessage("raw-10", body),
		];
	}

	function eventFor(branch: TestEntry[]): SessionBeforeCompactEvent {
		return {
			type: "session_before_compact",
			preparation: { firstKeptEntryId: "raw-10", tokensBefore: 100 },
			branchEntries: branch,
		} as unknown as SessionBeforeCompactEvent;
	}

	it("declares the cliff, snaps past the declared region, and renders ONE mechanical notice line", async () => {
		const branch = terminalBranch();
		const harness = makeHarness({ branch });
		harness.runtime.memoryRoot = join(root, ".memory", "sess-1");
		harness.runtime.config.tailTokens = 30;

		const result = (await harness.handler(eventFor(branch), harness.ctx)) as {
			compaction: { summary: string; firstKeptEntryId: string; details: unknown };
		};

		// ONE durable cliff record with the T3 shape { coversUpToId, fromId } — the declaring
		// prefix tip is bound into the record (fresh-frontier declarations omit fromId).
		expect(harness.appended).toEqual([
			{ customType: "om.observations.cliff", data: { coversUpToId: "raw-6", fromId: "raw-5" } },
		]);
		// Warning notify on the NEW declaration only.
		const warnings = harness.notifications.filter((n) => n.level === "warning");
		expect(warnings).toHaveLength(1);
		expect(warnings[0].message).toContain("coverage cliff declared");
		expect(warnings[0].message).toContain("attempts were exhausted");
		// The cut advanced past the declared region: candidates now include the cliff
		// boundary (raw-6 → tail 40) and end-of-7 (raw-7 → tail 30, exact for tailTokens 30).
		expect(result.compaction.firstKeptEntryId).toBe("raw-8");
		// The region is no longer a hole — it is accounted for — and the notice survives on
		// THIS and every subsequent compaction while it stays unresolved.
		expect(result.compaction.summary).toContain("## Coverage notes");
		expect(result.compaction.summary).toContain(
			"no observations exist for this window between 2026-05-02T10:00:05.000Z and 2026-05-02T10:00:06.000Z; observation attempts were exhausted",
		);
		// Single flavor, mechanically derived: no outage framing, no loss framing, and the
		// details blob is untouched (the notice is regenerated, not replayed).
		expect(result.compaction.summary).not.toMatch(/outage|lost|dropped/);
		expect(result.compaction.details).toMatchObject({ type: "om.folded", version: 1 });
	});

	it("declares a frontier hole with NO fromId when nothing is covered yet (all-failed tip = −1)", async () => {
		const branch: TestEntry[] = [
			rawMessage("raw-1", body),
			observationsPendingEntry("pending-1", { coversUpToId: "raw-1", outcome: "failed", primaryAttempts: 2, fallbackAttempts: 3 }),
			rawMessage("raw-2", body),
			rawMessage("raw-3", body),
		];
		const harness = makeHarness({ branch });
		harness.runtime.memoryRoot = join(root, ".memory", "sess-1");
		harness.runtime.config.tailTokens = 15;

		const result = (await harness.handler(eventFor(branch), harness.ctx)) as {
			compaction: { firstKeptEntryId: string };
		};

		// declare-then-snap: the cliff extends the prefix tip to raw-1, which becomes the
		// only boundary candidate; the cut lands there with the over-budget tail accepted.
		expect(harness.appended).toEqual([
			{ customType: "om.observations.cliff", data: { coversUpToId: "raw-1" } },
		]);
		expect(result.compaction.firstKeptEntryId).toBe("raw-2");
		expect(harness.notifications.filter((n) => n.level === "warning")).toHaveLength(1);
	});

	it("STOPS at the first non-terminal hole: no cliff, no warning, the hole rides verbatim", async () => {
		const branch = terminalBranch().map((entry) =>
			entry.id === "pending-6"
				? observationsPendingEntry("pending-6", { coversUpToId: "raw-6", outcome: "failed", primaryAttempts: 1, fallbackAttempts: 0 })
				: entry,
		);
		const harness = makeHarness({ branch });
		harness.runtime.memoryRoot = join(root, ".memory", "sess-1");
		harness.runtime.config.tailTokens = 30;

		const result = (await harness.handler(eventFor(branch), harness.ctx)) as {
			compaction: { summary: string; firstKeptEntryId: string };
		};

		// A later cliff would falsely declare this still-unresolved region (the cliff covers
		// EVERYTHING from the tip through its coversUpToId) — the loop must declare nothing.
		expect(harness.appended).toEqual([]);
		expect(harness.notifications.filter((n) => n.level === "warning")).toHaveLength(0);
		// Hole-aware snap: only end-of-5 lies inside the prefix tip; the cut lands there with
		// the 50-tok over-budget tail, and no notice exists (nothing declared yet).
		expect(result.compaction.firstKeptEntryId).toBe("raw-6");
		expect(result.compaction.summary).not.toContain("Coverage notes");
	});

	it("does not re-declare on a second compaction, but re-renders the notice while unresolved", async () => {
		const branch = terminalBranch();
		const harness = makeHarness({ branch });
		harness.runtime.memoryRoot = join(root, ".memory", "sess-1");
		harness.runtime.config.tailTokens = 30;

		const first = (await harness.handler(eventFor(branch), harness.ctx)) as { compaction: { summary: string } };
		expect(harness.appended).toHaveLength(1);

		const second = (await harness.handler(eventFor(branch), harness.ctx)) as { compaction: { summary: string } };
		// Dedupe: a boundary carrying an unresolved cliff is never re-declared.
		expect(harness.appended).toHaveLength(1);
		expect(harness.notifications.filter((n) => n.level === "warning")).toHaveLength(1);
		// But the notice is deterministically regenerated each compaction — the discontinuity
		// must not silently leave the model's context on the next cut.
		expect(second.compaction.summary).toContain("## Coverage notes");
		expect(first.compaction.summary).toContain("## Coverage notes");
	});

	it("falls back to analysis-only when no commit callback is provided (no dangling declarations)", async () => {
		const branch = terminalBranch();
		const harness = makeHarness({ branch, withSessionManager: false, withAppendEntry: false });
		harness.runtime.memoryRoot = join(root, ".memory", "sess-1");
		harness.runtime.config.tailTokens = 30;

		const result = (await harness.handler(eventFor(branch), harness.ctx)) as {
			compaction: { summary: string; firstKeptEntryId: string };
		};

		// With no appendEntry there is no commit path — the loop declares nothing and the
		// pre-declaration hole-aware shape applies (cut at the prefix tip end-of-5).
		expect(harness.appended).toEqual([]);
		expect(result.compaction.firstKeptEntryId).toBe("raw-6");
	});
});

describe("registerCompactionHook — empty-block guard (veto / survival fallback)", () => {
	let root: string;

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "om-hook-empty-"));
	});
	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	/** A branch with nothing to render: no observations, no cliffs — and no journey/map on disk. */
	function bareBranch(): TestEntry[] {
		return [rawMessage("raw-1", body), rawMessage("raw-2", body), rawMessage("raw-3", body)];
	}

	function eventWithReason(branch: TestEntry[], reason: "manual" | "threshold" | "overflow"): SessionBeforeCompactEvent {
		return {
			...event(branch),
			reason,
		} as unknown as SessionBeforeCompactEvent;
	}

	it("vetoes a MANUAL compaction with an empty block: { cancel: true } + warning naming both knob families", async () => {
		const harness = makeHarness({ branch: bareBranch() });
		harness.runtime.memoryRoot = join(root, ".memory", "sess-1");
		harness.ctx.getContextUsage = () => ({ tokens: 40_000 });
		harness.ctx.model = { contextWindow: 1_000_000 };

		const result = await harness.handler(eventWithReason(bareBranch(), "manual"), harness.ctx);

		expect(result).toEqual({ cancel: true });
		// The wait notify (unstable snap on a boundary-less branch) fires first; the warning is last.
		expect(harness.notifications.at(-1)).toEqual({
			message:
				"om: compaction blocked — no observations committed yet (context 40,000 tok / window 1,000,000 tok): " +
				"lower observeFromTokens/engageObserverPercent or raise compactAtContextTokens/compactWindowPercent",
			level: "warning",
		});
	});

	it("renders the veto warning with ? for absent usage/window figures", async () => {
		const harness = makeHarness({ branch: bareBranch() });
		harness.runtime.memoryRoot = join(root, ".memory", "sess-1");

		await harness.handler(eventWithReason(bareBranch(), "manual"), harness.ctx);

		expect(harness.notifications.at(-1)!.message).toContain("(context ? tok / window ? tok)");
	});

	it("NEVER vetoes a pi-initiated compaction (threshold): survival fallback defers to pi's summarizer", async () => {
		// pi-initiated compactions are survival-tier by construction (pi fires them only within
		// reserveTokens of the window); cancelling one kills the run — no compaction appended,
		// no retry scheduled. An empty OM block must not replace pi's summary either: return
		// undefined so pi's own summarizer runs.
		const harness = makeHarness({ branch: bareBranch() });
		harness.runtime.memoryRoot = join(root, ".memory", "sess-1");

		for (const reason of ["threshold", "overflow"] as const) {
			const result = await harness.handler(eventWithReason(bareBranch(), reason), harness.ctx);
			expect(result).toBeUndefined();
		}
		// Only the wait notify fires (boundary-less branch → unstable snap); NO veto warning.
		expect(harness.notifications.filter((n) => n.level === "warning")).toEqual([]);
	});

	it("returns the compaction for a MANUAL compaction with a non-empty block (veto only when empty)", async () => {
		const harness = makeHarness();
		harness.runtime.memoryRoot = join(root, ".memory", "sess-1");
		harness.runtime.config.tailTokens = 20; // skip the observer wait — the block renders immediately

		const result = (await harness.handler(eventWithReason(branchFixture(), "manual"), harness.ctx)) as {
			compaction: { summary: string };
		};

		expect(result.compaction.summary).toContain("early");
		expect(harness.notifications).toEqual([]);
	});
})
