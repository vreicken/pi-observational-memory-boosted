import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ExtensionAPI, SessionBeforeCompactEvent } from "@earendil-works/pi-coding-agent";

import { registerCompactionHook, boundaryTailProposal, canSkipObserverWait, coverageGapNoticeLines, reserveTailMeasurement } from "../src/hooks/compaction-hook.js";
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

/** One recorded observation marker whose covers id is the unit end `id`. */
let omCounter = 0;
function om(id: string, content: string): TestEntry {
	omCounter += 1;
	return observationsRecordedEntry(`om-${id}-${content}`, {
		observations: [observation(`2026-05-02T10:00:${String(omCounter).padStart(2, "0")}`, { content })],
		coversUpToId: id,
	});
}

function branchFixture(): TestEntry[] {
	return [
		rawMessage("raw-1", body),
		om("raw-1", "oldest"),
		rawMessage("raw-2", body),
		om("raw-2", "early"),
		rawMessage("raw-3", body),
		om("raw-3", "mid"),
		rawMessage("raw-4", body),
		om("raw-4", "late"),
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
	/** Durable ledger commits made through the pi stub. */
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
		// Like the real orchestrator, appended entries GROW the branch.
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

	it("resolves the verbatim tail window-relatively from the CURRENT session model (task f144ad12)", async () => {
		const harness = makeHarness();
		harness.runtime.memoryRoot = join(root, ".memory", "sess-1");
		// The RAW absolute stays 20 000; the CURRENT model's window is tiny, so the percent term
		// binds: min(20 000, 10% × 300 = 30, compactLimit 225) = 30 — exact at the raw-3 boundary
		// (candidate tails are 50/40/30/20; the unobserved raw-5 unit bounds the legal region).
		harness.ctx.model = { contextWindow: 300 };

		const result = (await harness.handler(event(branchFixture()), harness.ctx)) as {
			compaction: { firstKeptEntryId: string };
		};

		// Tail 30 is exact at the raw-3 boundary → keep raw-4. (The un-windowed 20 000 target sits
		// above every candidate tail (50/40/30/20), so it keeps the shallowest boundary raw-2.)
		expect(harness.runtime.config.tailTokens).toBe(20_000);
		expect(result.compaction.firstKeptEntryId).toBe("raw-4");
		expect(harness.runtime.lastCompactionObserverWait).toBe("skipped");
	});

	// AC 6 (live-safety): a mid-session window change moves only FUTURE cut decisions — never
	// unit identity, never markers, never existing compaction entries.
	it("a mid-session window change alters only the next snap — nothing durable moves", async () => {
		const harness = makeHarness();
		harness.runtime.memoryRoot = join(root, ".memory", "sess-1");
		const branch = branchFixture();
		const branchLength = branch.length;

		harness.ctx.model = { contextWindow: 300 }; // resolved tail 30 → keep raw-4
		const small = (await harness.handler(event(branch), harness.ctx)) as { compaction: { firstKeptEntryId: string } };

		harness.ctx.model = { contextWindow: 1_000_000 }; // resolved tail 20 000 → shallowest boundary, keep raw-2
		const frontier = (await harness.handler(event(branch), harness.ctx)) as { compaction: { firstKeptEntryId: string } };

		expect(small.compaction.firstKeptEntryId).toBe("raw-4");
		expect(frontier.compaction.firstKeptEntryId).toBe("raw-2");
		// Same config, same branch: only the window moved. No durable record was written and no
		// entry was appended — existing compaction entries and markers are untouched.
		expect(harness.appended).toEqual([]);
		expect(branch).toHaveLength(branchLength);
	});

	it("waits for observers, recomputes the snap, then renders", async () => {
		// The branch is mutable: an observer commits a new chunk while compaction waits, which is
		// exactly the state the pre-wait snap cannot see. A run that skipped the re-read (or just
		// reused the pre-wait snap) would keep the older cut and lose the just-committed block.
		const live: TestEntry[] = [
			rawMessage("raw-1", body),
			om("raw-1", "oldest"),
			rawMessage("raw-2", body),
			om("raw-2", "early"),
			rawMessage("raw-3", body),
			om("raw-3", "mid"),
			rawMessage("raw-4", body),
		];
		const harness = makeHarness({ branch: live });
		harness.runtime.memoryRoot = join(root, ".memory", "sess-1");
		harness.runtime.config.tailTokens = 5; // pre-wait snapped tail 10 > 5 ⇒ not stable ⇒ wait
		harness.runtime.trackObserverTask(
			(async () => {
				// Commit AFTER compaction is already suspended in its observer wait — a synchronous
				// push here would have landed before the pre-wait snap was even taken.
				await new Promise((resolve) => setImmediate(resolve));
				live.push(
					om("raw-4", "late"),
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
		// Post-wait branch: the new boundary at raw-4 (tail 20) is the closest cut to 5; the
		// pre-wait snap (boundary at raw-3, tail 10) would have kept raw-4.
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
		// The ghost chunk is excluded from the scan, so with no journey on disk the rendered
		// block would be EMPTY — the hook's survival fallback (pi-initiated, non-manual reason)
		// now defers to pi's own summarizer instead of returning the "" block. The fallback snap
		// behavior itself is pinned with a journey present so the block is non-empty.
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

	it("the kept start after a glue-head tool-result unit is the next user opener", async () => {
		// A glue-head unit opens with a tool result (its own unit, endId = the result's id):
		// the first source entry after its boundary is the following user opener — a valid
		// cut point — so the boundary qualifies and the tail starts at raw-2.
		const branch: TestEntry[] = [
			toolResultMessage("tr-0", body),
			om("tr-0", "glue-head"),
			rawMessage("raw-1", body),
			om("raw-1", "first"),
			rawMessage("raw-2", body),
		];
		const harness = makeHarness({ branch });
		harness.runtime.memoryRoot = join(root, ".memory", "sess-1");
		harness.runtime.config.tailTokens = 10;

		const result = (await harness.handler(
			{ ...event(branch), preparation: { firstKeptEntryId: "raw-2", tokensBefore: 100 } } as unknown as SessionBeforeCompactEvent,
			harness.ctx,
		)) as { compaction: { summary: string; firstKeptEntryId: string } };

		// Tails: tr-0 → 20, raw-1 → 10. 10 is exact at raw-1 → keep raw-2.
		expect(result.compaction.firstKeptEntryId).toBe("raw-2");
		expect(result.compaction.summary).toContain("first");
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

	it("measures the no-blocker reservation with the snap arithmetic (QA: the fallback paths)", () => {
		// A branch with no source entries has nothing to keep verbatim — /om:status runs this on
		// any branch, and boundaryTailProposal would throw on exactly this shape.
		expect(reserveTailMeasurement([], 20)).toBe(0);
		expect(reserveTailMeasurement([om("raw-1", "only")], 20)).toBe(0);

		// A source-bearing branch whose only unit end has no legal cut point after it: the snap
		// cannot measure a tail, so the resolved target itself is the reservation.
		const single = [rawMessage("raw-1", body), toolResultMessage("tool-1", body), om("tool-1", "single")];
		expect(reserveTailMeasurement(single, 7)).toBe(7);

		// A whole-branch legal region (every unit observed): the measured tail is the snap's kept
		// region, not the target — 5 tokens selects the ~10-token boundary below raw-2.
		const observed = [
			rawMessage("raw-1", body),
			om("raw-1", "one"),
			rawMessage("raw-2", body),
			om("raw-2", "two"),
			rawMessage("raw-3", body),
			om("raw-3", "three"),
		];
		expect(reserveTailMeasurement(observed, 5)).toBe(10);
	});

	it("waits whenever it cannot prove the snap stable", () => {
		const branch = [rawMessage("raw-1", body), rawMessage("raw-2", body)];

		// No tail measurement (no qualifying boundary) — nothing to reason about.
		expect(canSkipObserverWait(branch, "raw-2", undefined, 20_000, [])).toBe(false);
		// The kept entry is not on the branch: the cutoff index is unknown.
		expect(canSkipObserverWait(branch, "gone", 5, 20_000, [])).toBe(false);
		// Tail larger than the target: a just-committed boundary could still improve it.
		expect(canSkipObserverWait(branch, "raw-2", 30, 20, [])).toBe(false);
		// An in-flight observer whose unit ends before the cutoff can still fold into the block.
		expect(canSkipObserverWait(branch, "raw-2", 5, 20_000, [{ intervals: [{ fromId: "raw-1", toId: "raw-1" }] }])).toBe(false);
		// A stable snap plus observers working the tail region is the one provable skip.
		expect(canSkipObserverWait(branch, "raw-2", 5, 20_000, [{ intervals: [{ fromId: "raw-2", toId: "raw-2" }] }])).toBe(true);
	});
});

describe("coverage gap notices at compaction (AC 6: exhausted units replace cliff declaration)", () => {
	// Pinned terminal-outage shape (owner-converged scenario): units 1-5 observed, unit 6 died
	// for good (2 primary + 3 fallback attempts, deterministic, no wall clock), units 7-8
	// observed again. Prompt 10 compacts.
	let root: string;

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "om-hook-"));
	});
	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	function terminalBranch(): TestEntry[] {
		return [
			rawMessage("raw-1", body, { timestamp: "2026-05-02T10:00:01.000Z" }),
			observationsRecordedEntry("om-1", { observations: [observation("2026-05-02T10:00:01")], coversUpToId: "raw-1" }),
			rawMessage("raw-2", body, { timestamp: "2026-05-02T10:00:02.000Z" }),
			observationsRecordedEntry("om-2", { observations: [observation("2026-05-02T10:00:02")], coversUpToId: "raw-2" }),
			rawMessage("raw-3", body, { timestamp: "2026-05-02T10:00:03.000Z" }),
			observationsRecordedEntry("om-3", { observations: [observation("2026-05-02T10:00:03")], coversUpToId: "raw-3" }),
			rawMessage("raw-4", body, { timestamp: "2026-05-02T10:00:04.000Z" }),
			observationsRecordedEntry("om-4", { observations: [observation("2026-05-02T10:00:04")], coversUpToId: "raw-4" }),
			rawMessage("raw-5", body, { timestamp: "2026-05-02T10:00:05.000Z" }),
			observationsRecordedEntry("om-5", { observations: [observation("2026-05-02T10:00:05")], coversUpToId: "raw-5" }),
			rawMessage("raw-6", body, { timestamp: "2026-05-02T10:00:06.000Z" }),
			observationsPendingEntry("pending-6", { coversUpToId: "raw-6", outcome: "failed", primaryAttempts: 2, fallbackAttempts: 3 }),
			rawMessage("raw-7", body, { timestamp: "2026-05-02T10:00:07.000Z" }),
			observationsRecordedEntry("om-7", { observations: [observation("2026-05-02T10:00:07")], coversUpToId: "raw-7" }),
			rawMessage("raw-8", body, { timestamp: "2026-05-02T10:00:08.000Z" }),
			observationsRecordedEntry("om-8", { observations: [observation("2026-05-02T10:00:08")], coversUpToId: "raw-8" }),
			rawMessage("raw-9", body, { timestamp: "2026-05-02T10:00:09.000Z" }),
			rawMessage("raw-10", body, { timestamp: "2026-05-02T10:00:10.000Z" }),
		];
	}

	function eventFor(branch: TestEntry[]): SessionBeforeCompactEvent {
		return {
			type: "session_before_compact",
			preparation: { firstKeptEntryId: "raw-10", tokensBefore: 100 },
			branchEntries: branch,
		} as unknown as SessionBeforeCompactEvent;
	}

	it("appends NO cliff record, and renders ONE mechanical notice line for the exhausted unit", async () => {
		const branch = terminalBranch();
		const harness = makeHarness({ branch });
		harness.runtime.memoryRoot = join(root, ".memory", "sess-1");
		harness.runtime.config.tailTokens = 30;

		const result = (await harness.handler(eventFor(branch), harness.ctx)) as {
			compaction: { summary: string; firstKeptEntryId: string; details: unknown };
		};

		// No durable declaration: the cut is scan-derived from the attempt flags — exhausted
		// units are honest accounting, and the notice is derived, not replayed (AC 6).
		expect(harness.appended).toEqual([]);
		expect(harness.notifications.filter((n) => n.level === "warning")).toHaveLength(0);
		// The exhausted unit no longer bounds the cut: candidates extend through end-of-8, and
		// tailTokens 30 is exact at end-of-7 → keep raw-8.
		expect(result.compaction.firstKeptEntryId).toBe("raw-8");
		// The gap notice survives on THIS and every subsequent compaction while the region
		// stays unobserved — the window is the exhausted unit's own entries.
		expect(result.compaction.summary).toContain("## Coverage notes");
		expect(result.compaction.summary).toContain(
			"no observations exist for this window between 2026-05-02T10:00:06.000Z and 2026-05-02T10:00:06.000Z; observation attempts were exhausted",
		);
		// Single flavor, mechanically derived: no outage framing, no loss framing, and the
		// details blob is untouched.
		expect(result.compaction.summary).not.toMatch(/outage|lost|dropped/);
		expect(result.compaction.details).toMatchObject({ type: "om.folded", version: 1 });
	});

	it("the lone-user frontier bounds the cut even at a tiny tail target; the exhausted window before it keeps its notice", async () => {
		const branch = terminalBranch();
		const harness = makeHarness({ branch });
		harness.runtime.memoryRoot = join(root, ".memory", "sess-1");
		// Tails: raw-1 → 90 … raw-8 → 20, raw-9 → 10. raw-10 is a lone-user frontier
		// (unsettled, unobserved) so the legal region ends at end-of-9; tailTokens 20 is exact at
		// end-of-8 → keep raw-9.
		harness.runtime.config.tailTokens = 20;

		const result = (await harness.handler(eventFor(branch), harness.ctx)) as {
			compaction: { summary: string; firstKeptEntryId: string };
		};
		expect(result.compaction.firstKeptEntryId).toBe("raw-9");
		// raw-6 (the exhausted unit) lies STRICTLY BEFORE that cutoff, so its derived gap notice
		// renders — exhausted units ride the notice, never the verbatim tail.
		expect(result.compaction.summary).toContain("## Coverage notes");
		expect(result.compaction.summary).toContain(
			"no observations exist for this window between 2026-05-02T10:00:06.000Z and 2026-05-02T10:00:06.000Z; observation attempts were exhausted",
		);
	});

	it("a still-live hole stops NOTHING: the cut lands before it and no notice exists yet", async () => {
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

		// Unit 6 is unobserved-under-cap: the legal region ends before it; the cut lands at
		// end-of-5 (tail 50, the accepted safety margin) with no notice (nothing exhausted).
		expect(harness.appended).toEqual([]);
		expect(harness.notifications.filter((n) => n.level === "warning")).toHaveLength(0);
		expect(result.compaction.firstKeptEntryId).toBe("raw-6");
		expect(result.compaction.summary).not.toContain("Coverage notes");
	});

	it("coverageGapNoticeLines: one line per exhausted unit before the cutoff, plus grandfathered unresolved cliffs", () => {
		const branch = [
			rawMessage("raw-1", body, { timestamp: "2026-05-02T10:00:01.000Z" }),
			observationsRecordedEntry("om-1", { observations: [observation("2026-05-02T10:00:01")], coversUpToId: "raw-1" }),
			rawMessage("raw-2", body, { timestamp: "2026-05-02T10:00:02.000Z" }),
			observationsPendingEntry("p-2", { coversUpToId: "raw-2", outcome: "failed", primaryAttempts: 2, fallbackAttempts: 3 }),
			rawMessage("raw-3", body, { timestamp: "2026-05-02T10:00:03.000Z" }),
			observationsPendingEntry("p-3", { coversUpToId: "raw-3", outcome: "failed", primaryAttempts: 2, fallbackAttempts: 3 }),
			// Grandfathered cursor-era cliff over raw-3 (declared by the old dispatch path).
			{
				type: "custom",
				id: "cliff-3",
				parentId: null,
				timestamp: "2026-05-02T10:00:03.500Z",
				customType: "om.observations.cliff",
				data: { coversUpToId: "raw-3", fromId: "raw-2" },
			} as unknown as TestEntry,
			rawMessage("raw-4", body, { timestamp: "2026-05-02T10:00:04.000Z" }),
		];

		// Cutoff at raw-4 (index 6): exhausted units raw-2 (idx 1) and raw-3 (idx 3) are before
		// it; the unresolved cliff over raw-3 also renders (its declared region precedes it).
		const lines = coverageGapNoticeLines(branch as never, "raw-4");
		expect(lines).toEqual([
			"no observations exist for this window between 2026-05-02T10:00:02.000Z and 2026-05-02T10:00:02.000Z; observation attempts were exhausted",
			"no observations exist for this window between 2026-05-02T10:00:03.000Z and 2026-05-02T10:00:03.000Z; observation attempts were exhausted",
			"no observations exist for this window between 2026-05-02T10:00:02.000Z and 2026-05-02T10:00:03.000Z; observation attempts were exhausted",
		]);

		// At the cutoff itself (raw-3): its exhausted unit and cliff ride verbatim — no lines.
		expect(coverageGapNoticeLines(branch as never, "raw-3")).toEqual([
			"no observations exist for this window between 2026-05-02T10:00:02.000Z and 2026-05-02T10:00:02.000Z; observation attempts were exhausted",
		]);
	});

	it("a recorded marker covering the cliff's declared boundary silences the grandfathered line (recordedCovers supersession)", () => {
		const branch = [
			rawMessage("raw-1", body, { timestamp: "2026-05-02T10:00:01.000Z" }),
			rawMessage("raw-2", body, { timestamp: "2026-05-02T10:00:02.000Z" }),
			observationsPendingEntry("p-2", { coversUpToId: "raw-2", outcome: "failed", primaryAttempts: 2, fallbackAttempts: 3 }),
			{
				type: "custom",
				id: "cliff-2",
				parentId: null,
				timestamp: "2026-05-02T10:00:02.500Z",
				customType: "om.observations.cliff",
				data: { coversUpToId: "raw-2", fromId: "raw-1" },
			} as unknown as TestEntry,
			// Manual re-observe: a recorded marker committed at C == the cliff's coversIndex.
			observationsRecordedEntry("om-retry", { observations: [observation("2026-05-02T10:00:09")], coversUpToId: "raw-2" }),
			rawMessage("raw-3", body, { timestamp: "2026-05-02T10:00:03.000Z" }),
		];
		// The cliff left the unresolved set, and unit raw-2 is observed → no lines at all.
		expect(coverageGapNoticeLines(branch as never, "raw-3")).toEqual([]);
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
});
