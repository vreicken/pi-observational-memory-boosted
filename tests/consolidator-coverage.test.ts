import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// The consolidator dispatch spawns a worker subprocess and reads its captured cost off disk;
// both are stubbed (same shape as consolidator-trigger.test.ts) so the trigger's own
// contract — prefix-conditioned trigger/fire, batch content, cliff fee notes — is what runs.
vi.mock("../src/spawn/launch.js", () => ({
	spawnWorker: vi.fn(),
	buildWorkerArgv: vi.fn(() => ["stub-argv"]),
	buildWorkerEnv: vi.fn(() => ({ OM_WORKER: "consolidator" })),
}));
vi.mock("../src/spawn/runs.js", () => ({
	readObserverResult: vi.fn(),
	readWorkerCost: vi.fn(),
	runCostPath: vi.fn(() => "cost-path"),
	runResultPath: vi.fn(() => "result-path"),
}));

import { buildWorkerArgv, spawnWorker } from "../src/spawn/launch.js";
import {
	consolidatedBatchCoverageNotes,
	evaluateConsolidatorTrigger,
} from "../src/hooks/consolidator-trigger.js";
import {
	coveredPrefix,
	foldLedger,
	OM_OBSERVATIONS_DROPPED,
	poolTokens,
	promotableObservations,
} from "../src/ledger/index.js";
import { Runtime } from "../src/runtime.js";
import {
	observation,
	observationsCliffEntry,
	observationsDroppedEntry,
	observationsPendingEntry,
	observationsRecordedEntry,
	rawMessage,
	type TestEntry,
	type TestObservation,
} from "./fixtures/session.js";

const body = "x".repeat(40); // 10 estimated tokens per source message

const tempRoots: string[] = [];

type Harness = {
	pi: ExtensionAPI;
	ctx: {
		hasUI: boolean;
		sessionManager: { getBranch: () => TestEntry[]; getEntries: () => TestEntry[] };
		getContextUsage: () => { tokens: number | null } | undefined;
	};
	runtime: Runtime;
	appended: Array<{ customType: string; data: unknown }>;
};

function obs(ts: string, content: string, tokenCount = 10): TestObservation {
	return observation(ts, { content, tokenCount });
}

/** Source entries raw-1..raw-N with DISTINCT timestamps, so cliff windows are comparable. */
function rawChain(count: number): TestEntry[] {
	const entries: TestEntry[] = [];
	for (let i = 1; i <= count; i++) {
		entries.push(rawMessage(`raw-${i}`, body, { timestamp: `2026-05-02T10:${String(i).padStart(2, "0")}:00.000Z` }));
	}
	return entries;
}

function recorded(id: string, coversUpToId: string, observations: TestObservation[]): TestEntry {
	return observationsRecordedEntry(id, { observations, coversUpToId });
}

function makeTriggerHarness(
	branch: TestEntry[],
	opts: { consolidateAtPoolTokens?: number; poolTargetTokens?: number } = {},
): Harness {
	const runtime = new Runtime();
	runtime.enabled = true;
	runtime.configLoaded = true;
	runtime.config.consolidateAtPoolTokens = opts.consolidateAtPoolTokens ?? 20;
	runtime.config.poolTargetTokens = opts.poolTargetTokens ?? 10;
	// The dispatch writes INDEX.md after the run; keep it off any real .memory path.
	const root = mkdtempSync(join(tmpdir(), "om-coverage-"));
	tempRoots.push(root);
	runtime.memoryRoot = join(root, ".memory", "sess-1");

	const appended: Array<{ customType: string; data: unknown }> = [];
	const pi = {
		on: () => {},
		appendEntry: (customType: string, data: unknown) => appended.push({ customType, data }),
	} as unknown as ExtensionAPI;
	const ctx = {
		hasUI: false,
		sessionManager: { getBranch: () => branch, getEntries: () => branch },
		getContextUsage: () => ({ tokens: 0 }),
	};
	return { pi, ctx, runtime, appended };
}

/** After a dispatching evaluate, await the fire-and-forget run so mocks stay clean. */
async function settleDispatch(h: Harness): Promise<void> {
	expect(h.runtime.consolidatorInFlight).toBe(true); // the run claimed the gate synchronously
	await vi.waitFor(() => expect(h.runtime.consolidatorInFlight).toBe(false));
}

/** The last dispatch's piped stdin payload — consolidator data blocks ride stdin, not argv (a29adc56). */
function lastPrompt(): string | undefined {
	const call = vi.mocked(spawnWorker).mock.calls.at(-1)?.[0];
	return call?.stdin as string | undefined;
}

beforeEach(() => {
	vi.mocked(spawnWorker).mockImplementation(() => Promise.resolve({ code: 0, signal: null, stderr: "" }));
});

afterEach(() => {
	for (const root of tempRoots) rmSync(root, { recursive: true, force: true });
	tempRoots.length = 0;
	vi.clearAllMocks();
});

/**
 * The 8-case promotable-pool skeleton pinned by the research stage (task 2a95360e, draft
 * item 7) + the consumer wiring points. Shapes mirror tests/ledger.coverage.test.ts.
 */
describe("consolidator covered-prefix conditioning (T4)", () => {
	it("case 1 — contiguous chain: every marker is in-prefix, so every observation is promotable", async () => {
		const branch: TestEntry[] = [
			...rawChain(5),
			recorded("om-2", "raw-2", [obs("2026-05-02T10:00:01", "from chunk 2")]),
			recorded("om-5", "raw-5", [obs("2026-05-02T10:05:01", "from chunk 5")]),
		];
		expect(coveredPrefix(branch).tipIndex).toBe(4); // raw-5
		const promotable = promotableObservations(branch);
		expect(promotable.observations.map((o) => o.timestamp)).toEqual([
			"2026-05-02T10:00:01",
			"2026-05-02T10:05:01",
		]);
		expect(promotable.tokens).toBe(20);

		// Drain respects selectPromotionOverflow: the OLDEST overflow carries, the newest stay.
		const h = makeTriggerHarness(branch, { consolidateAtPoolTokens: 15, poolTargetTokens: 10 });
		evaluateConsolidatorTrigger(h.pi, h.runtime, h.ctx);
		await settleDispatch(h);
		expect(lastPrompt()).toContain("2026-05-02T10:00:01  from chunk 2");
		expect(lastPrompt()).not.toContain("from chunk 5");
	});

	it("case 2 — 6-dies/7-commits: post-hole markers are BLOCKED, only the pre-hole markers drain", async () => {
		const branch: TestEntry[] = [
			...rawChain(8),
			recorded("om-2", "raw-2", [obs("2026-05-02T10:00:01", "pre-hole a")]),
			recorded("om-5", "raw-5", [obs("2026-05-02T10:05:01", "pre-hole b")]),
			observationsPendingEntry("pending-6", {
				coversUpToId: "raw-6",
				outcome: "failed",
				primaryAttempts: 2,
				fallbackAttempts: 3,
			}),
			recorded("om-7", "raw-7", [obs("2026-05-02T10:07:01", "post-hole a", 100)]),
			recorded("om-8", "raw-8", [obs("2026-05-02T10:08:01", "post-hole b", 100)]),
		];
		// The prefix stalls at raw-5 (pending-6 blocks om-7 and om-8 positionally).
		expect(coveredPrefix(branch).tipIndex).toBe(4);
		expect(promotableObservations(branch).observations.map((o) => o.timestamp)).toEqual([
			"2026-05-02T10:00:01",
			"2026-05-02T10:05:01",
		]);

		// Trigger conditioning: the raw pool (220 tok) is far over the threshold, but the
		// PROMOTABLE pool (10 tok) is under it — no consolidator spawns that could legally
		// drain nothing. Raw-pool pressure never bypasses the prefix rule (owner ruling
		// 2026-11-11: Side B rejected, no bypass at any threshold).
		const h = makeTriggerHarness(branch, { consolidateAtPoolTokens: 20, poolTargetTokens: 50 });
		evaluateConsolidatorTrigger(h.pi, h.runtime, h.ctx);
		expect(poolTokens(foldLedger(branch).activeObservations)).toBe(220);
		expect(spawnWorker).not.toHaveBeenCalled();
		expect(h.runtime.consolidatorInFlight).toBe(false);
	});

	it("case 2b — a drain that IS legal under an open hole hands over ONLY in-prefix observations", async () => {
		// The end-to-end pin for the task's core claim: the trigger's THRESHOLD and its DRAIN SET
		// are both prefix-conditioned. Case 2 proves the threshold side (raw over, promotable
		// under → no spawn); this proves the batch side — a spawn that fires while the hole is
		// open must not carry a single post-hole observation, and must tombstone only what it
		// carried. Without this, a drain that reads the raw pool behind a promotable threshold
		// would pass every other case here.
		const branch: TestEntry[] = [
			...rawChain(8),
			recorded("om-2", "raw-2", [
				obs("2026-05-02T10:00:01", "pre-hole a"),
				obs("2026-05-02T10:00:02", "pre-hole b"),
			]),
			observationsPendingEntry("pending-6", {
				coversUpToId: "raw-6",
				outcome: "failed",
				primaryAttempts: 2,
				fallbackAttempts: 3,
			}),
			recorded("om-7", "raw-7", [obs("2026-05-02T10:07:01", "post-hole a", 100)]),
			recorded("om-8", "raw-8", [obs("2026-05-02T10:08:01", "post-hole b", 100)]),
		];
		// Promotable 20 tok crosses the 20-token threshold, so the consolidator DOES fire.
		// Target 10 keeps the newest pre-hole observation; the older one drains.
		const h = makeTriggerHarness(branch, { consolidateAtPoolTokens: 20, poolTargetTokens: 10 });
		evaluateConsolidatorTrigger(h.pi, h.runtime, h.ctx);
		await settleDispatch(h);

		const prompt = lastPrompt()!;
		expect(prompt).toContain("pre-hole a");
		expect(prompt).not.toContain("pre-hole b"); // kept in the buffer by the target
		expect(prompt).not.toContain("post-hole a");
		expect(prompt).not.toContain("post-hole b");

		// The tombstone follows the batch, not the raw pool: only the drained pre-hole timestamp.
		const drops = h.appended.filter((entry) => entry.customType === OM_OBSERVATIONS_DROPPED);
		expect(drops).toHaveLength(1);
		expect(drops[0].data).toMatchObject({
			observationTimestamps: ["2026-05-02T10:00:01"],
		});
		// The blocked observations stay active — they are waiting, not consolidated.
		expect(foldLedger(branch).activeObservations.map((o) => o.timestamp)).toContain("2026-05-02T10:08:01");
	});

	it("case 3 — hole closed by retry (recorded at C == P): the tip jumps and the drained pool fires", async () => {
		const branch: TestEntry[] = [
			...rawChain(8),
			recorded("om-2", "raw-2", [obs("2026-05-02T10:00:01", "pre-hole")]),
			observationsPendingEntry("pending-6", {
				coversUpToId: "raw-6",
				outcome: "failed",
				primaryAttempts: 2,
				fallbackAttempts: 3,
			}),
			recorded("om-7", "raw-7", [obs("2026-05-02T10:07:01", "post-hole a")]),
			recorded("om-8", "raw-8", [obs("2026-05-02T10:08:01", "post-hole b")]),
			// The late successful retry re-observes exactly the failed boundary (raw-6).
			recorded("om-6", "raw-6", [obs("2026-05-02T10:06:01", "hole closed")]),
		];
		expect(coveredPrefix(branch).tipIndex).toBe(7); // raw-8
		const promotable = promotableObservations(branch);
		expect(promotable.observations.map((o) => o.timestamp)).toHaveLength(4);
		expect(promotable.observations.map((o) => o.timestamp)).toContain("2026-05-02T10:07:01");

		// The next boundary event fires the trigger on the now-drainable pool.
		const h = makeTriggerHarness(branch, { consolidateAtPoolTokens: 20, poolTargetTokens: 30 });
		evaluateConsolidatorTrigger(h.pi, h.runtime, h.ctx);
		await settleDispatch(h);
		expect(lastPrompt()).toContain("2026-05-02T10:00:01  pre-hole");
	});

	it("case 4 — cliff shape: the cliff extends the prefix and the batch carries the fee note", async () => {
		const branch: TestEntry[] = [
			...rawChain(8),
			recorded("om-2", "raw-2", [obs("2026-05-02T10:00:01", "pre-gap")]),
			observationsPendingEntry("pending-6", {
				coversUpToId: "raw-6",
				outcome: "failed",
				primaryAttempts: 2,
				fallbackAttempts: 3,
			}),
			observationsCliffEntry("cliff-6", { coversUpToId: "raw-6", fromId: "raw-2" }),
			recorded("om-7", "raw-7", [obs("2026-05-02T10:07:01", "post-gap a")]),
			recorded("om-8", "raw-8", [obs("2026-05-02T10:08:01", "post-gap b")]),
		];
		expect(coveredPrefix(branch).tipIndex).toBe(7);
		const promotable = promotableObservations(branch);
		expect(promotable.observations).toHaveLength(3);

		// Trigger is on the promotable pool and fires; target keeps only the newest obs so the
		// handed batch spans the declared gap (pre-gap + post-gap observations).
		const h = makeTriggerHarness(branch, { consolidateAtPoolTokens: 20, poolTargetTokens: 10 });
		evaluateConsolidatorTrigger(h.pi, h.runtime, h.ctx);
		await settleDispatch(h);
		const prompt = lastPrompt();

		// ONE mechanical line, T3's single owner flavor, with the cliff's span timestamps.
		const noteLine =
			"[coverage note] no observations exist for this window between 2026-05-02T10:02:00.000Z and 2026-05-02T10:06:00.000Z; observation attempts were exhausted";
		expect(prompt).toContain(noteLine);
		// Inserted between the pre-gap group and the post-gap group it precedes.
		const noteAt = prompt!.indexOf(noteLine);
		const preGapAt = prompt!.indexOf("2026-05-02T10:00:01  pre-gap");
		const postGapAt = prompt!.indexOf("2026-05-02T10:07:01  post-gap a");
		expect(preGapAt).toBeGreaterThan(-1);
		expect(postGapAt).toBeGreaterThan(noteAt);
		expect(noteAt).toBeGreaterThan(preGapAt);

		// The journey instruction rides along (in the `-p` instruction now — a29adc56 split the
		// data payload onto stdin, but the instruction still lands after the data blocks).
		const instruction = String((vi.mocked(buildWorkerArgv).mock.calls.at(-1)?.[0] as { kickoffPrompt?: string } | undefined)?.kickoffPrompt);
		expect(instruction).toContain("acknowledge the discontinuity in place");
	});

	it("case 4b — a batch sitting entirely AFTER the window still gets the note, anchored at the head", () => {
		const branch: TestEntry[] = [
			...rawChain(8),
			observationsPendingEntry("pending-6", {
				coversUpToId: "raw-6",
				outcome: "failed",
				primaryAttempts: 2,
				fallbackAttempts: 3,
			}),
			observationsCliffEntry("cliff-6", { coversUpToId: "raw-6", fromId: "raw-2" }),
			recorded("om-7", "raw-7", [obs("2026-05-02T10:07:01", "post-gap a")]),
			recorded("om-8", "raw-8", [obs("2026-05-02T10:08:01", "post-gap b")]),
		];
		const promote = promotableObservations(branch).observations;
		const notes = consolidatedBatchCoverageNotes(branch, promote);
		expect(notes).toHaveLength(1);
		// anchor undefined = batch head (the batch STARTS inside the discontinuity).
		expect(notes[0].anchor).toBeUndefined();
	});

	it("case 4c — a batch sitting entirely BEFORE the window carries no note (it cannot narrate across it)", () => {
		const branch: TestEntry[] = [
			...rawChain(8),
			recorded("om-2", "raw-2", [obs("2026-05-02T10:00:01", "pre-gap")]),
			observationsPendingEntry("pending-6", {
				coversUpToId: "raw-6",
				outcome: "failed",
				primaryAttempts: 2,
				fallbackAttempts: 3,
			}),
			observationsCliffEntry("cliff-6", { coversUpToId: "raw-6", fromId: "raw-2" }),
			// Post-window tail stays unobserved; nothing recorded past the window.
		];
		const promote = promotableObservations(branch).observations;
		expect(promote.map((o) => o.timestamp)).toEqual(["2026-05-02T10:00:01"]);
		expect(consolidatedBatchCoverageNotes(branch, promote)).toEqual([]);
	});

	it("case 4d — a superseded (backfilled) cliff produces no note, by derivation", () => {
		const branch: TestEntry[] = [
			...rawChain(8),
			recorded("om-2", "raw-2", [obs("2026-05-02T10:00:01", "pre-gap")]),
			observationsPendingEntry("pending-6", {
				coversUpToId: "raw-6",
				outcome: "failed",
				primaryAttempts: 2,
				fallbackAttempts: 3,
			}),
			observationsCliffEntry("cliff-6", { coversUpToId: "raw-6", fromId: "raw-2" }),
			recorded("om-7", "raw-7", [obs("2026-05-02T10:07:01", "post-gap a")]),
			// Backfill success recorded at C == the cliff's coversIndex supersedes the cliff.
			recorded("om-6", "raw-6", [obs("2026-05-02T10:06:01", "hole observed")]),
		];
		const promote = promotableObservations(branch).observations;
		expect(consolidatedBatchCoverageNotes(branch, promote)).toEqual([]);
	});

	it("case 4e — a cliff without a resolvable fromId reads its window start as 'the start'", () => {
		const branch: TestEntry[] = [
			...rawChain(8),
			observationsPendingEntry("pending-6", {
				coversUpToId: "raw-6",
				outcome: "failed",
				primaryAttempts: 2,
				fallbackAttempts: 3,
			}),
			// Pre-shape cliff: no fromId — the span reads from the branch head.
			observationsCliffEntry("cliff-6", { coversUpToId: "raw-6" }),
			recorded("om-7", "raw-7", [obs("2026-05-02T10:07:01", "post-gap a")]),
		];
		const notes = consolidatedBatchCoverageNotes(branch, promotableObservations(branch).observations);
		expect(notes).toHaveLength(1);
		expect(notes[0].line).toContain("between the start and 2026-05-02T10:06:00.000Z");
	});

	it("case 4f — a batch spanning TWO unresolved cliffs carries one note per cliff, in branch order", () => {
		// Multiple terminal boundaries can exhaust before an intervening compaction, so a single
		// batch can cross more than one declared gap. Each gap gets its own line, in branch order.
		const branch: TestEntry[] = [
			...rawChain(8),
			recorded("om-2", "raw-2", [obs("2026-05-02T10:00:01", "pre-gap a")]),
			observationsPendingEntry("pending-4", {
				coversUpToId: "raw-4",
				outcome: "failed",
				primaryAttempts: 2,
				fallbackAttempts: 3,
			}),
			observationsCliffEntry("cliff-4", { coversUpToId: "raw-4", fromId: "raw-2" }),
			recorded("om-5", "raw-5", [obs("2026-05-02T10:05:01", "between gaps")]),
			observationsPendingEntry("pending-6", {
				coversUpToId: "raw-6",
				outcome: "failed",
				primaryAttempts: 2,
				fallbackAttempts: 3,
			}),
			observationsCliffEntry("cliff-6", { coversUpToId: "raw-6", fromId: "raw-4" }),
			recorded("om-7", "raw-7", [obs("2026-05-02T10:07:01", "post-gap a")]),
			recorded("om-8", "raw-8", [obs("2026-05-02T10:08:01", "post-gap b")]),
		];
		expect(coveredPrefix(branch).tipIndex).toBe(7);
		const notes = consolidatedBatchCoverageNotes(branch, promotableObservations(branch).observations);
		expect(notes).toHaveLength(2);
		// Window 1 ends at raw-4 (10:04Z) → the note rides before the first later observation.
		expect(notes[0].anchor).toBe("2026-05-02T10:05:01");
		expect(notes[0].line).toContain("between 2026-05-02T10:02:00.000Z and 2026-05-02T10:04:00.000Z");
		// Window 2 ends at raw-6 (10:06Z) → anchored before the first post-gap observation.
		expect(notes[1].anchor).toBe("2026-05-02T10:07:01");
		expect(notes[1].line).toContain("between 2026-05-02T10:04:00.000Z and 2026-05-02T10:06:00.000Z");
	});

	it("case 5 — attribution is first-valid-record-wins: a later in-prefix duplicate never re-attributes", () => {
		// Synthetic out-of-order shape (legal entries): true origin blocked forever, later
		// duplicate inside the tip. The sharp pin — an attempt-duplicate must NOT rescue the
		// observation out of the hole its true origin sits in.
		const branch: TestEntry[] = [
			...rawChain(10),
			recorded("om-2", "raw-2", [obs("2026-05-02T10:00:01", "early")]),
			observationsPendingEntry("pending-8", {
				coversUpToId: "raw-8",
				outcome: "failed",
				primaryAttempts: 2,
				fallbackAttempts: 3,
			}),
			// True origin of X: recorded beyond the pending boundary — blocked (raw-9 > tip).
			recorded("om-9", "raw-9", [obs("2026-05-02T10:09:01", "true origin", 100)]),
			// LATER marker on the branch re-delivering the same timestamp, at a boundary the
			// tip already covers: in-prefix under any attribution.
			recorded("om-7b", "raw-7", [obs("2026-05-02T10:09:01", "attempt duplicate", 100)]),
		];
		expect(coveredPrefix(branch).tipIndex).toBe(6); // raw-7
		const promotable = promotableObservations(branch);
		expect(promotable.observations.map((o) => o.timestamp)).toEqual(["2026-05-02T10:00:01"]);
		expect(promotable.tokens).toBe(10);
	});

	it("case 5b — a stale/foreign marker (unresolvable coversUpToId) contributes no prefix evidence", () => {
		const branch: TestEntry[] = [
			...rawChain(3),
			observationsRecordedEntry("om-foreign", {
				observations: [obs("2026-05-02T10:01:01", "unattributable")],
				coversUpToId: "not-on-this-branch",
			}),
			observationsRecordedEntry("om-2", {
				observations: [obs("2026-05-02T10:02:01", "attributable")],
				coversUpToId: "raw-2",
			}),
		];
		const promotable = promotableObservations(branch);
		expect(promotable.observations.map((o) => o.timestamp)).toEqual(["2026-05-02T10:02:01"]);
		// The foreign marker's observation stays in the raw folded pool (foldLedger sees it);
		// it just never becomes promotable from that marker.
		expect(foldLedger(branch).activeObservations).toHaveLength(2);
	});

	it("case 5c — a later in-prefix marker CAN deliver an observation whose first origin was foreign", () => {
		const branch: TestEntry[] = [
			...rawChain(3),
			observationsRecordedEntry("om-foreign", {
				observations: [obs("2026-05-02T10:01:01", "rescued")],
				coversUpToId: "not-on-this-branch",
			}),
			recorded("om-2", "raw-2", [obs("2026-05-02T10:01:01", "rescued")]),
		];
		expect(promotableObservations(branch).observations).toHaveLength(1);
	});

	it("case 6 — tombstone-only branch: no promotable pool, no spawn", () => {
		const branch: TestEntry[] = [
			...rawChain(3),
		 observationsDroppedEntry("drop-1", { observationTimestamps: ["2026-05-02T10:00:01"], coversUpToId: "raw-1" }),
		];
		expect(promotableObservations(branch)).toEqual({ observations: [], tokens: 0 });
		const h = makeTriggerHarness(branch, { consolidateAtPoolTokens: 0, poolTargetTokens: 10 });
		evaluateConsolidatorTrigger(h.pi, h.runtime, h.ctx);
		expect(spawnWorker).not.toHaveBeenCalled();
		expect(h.runtime.consolidatorInFlight).toBe(false);
	});

	it("case 7 — tombstones interleave: the promotable pool subtracts at timestamp level, aligned with fold", () => {
		const branch: TestEntry[] = [
			...rawChain(5),
			recorded("om-2", "raw-2", [obs("2026-05-02T10:00:01", "keep a"), obs("2026-05-02T10:00:02", "drop me")]),
			observationsDroppedEntry("drop-1", {
				observationTimestamps: ["2026-05-02T10:00:02"],
				coversUpToId: "raw-2",
			}),
			recorded("om-5", "raw-5", [obs("2026-05-02T10:05:01", "keep b")]),
		];
		const promotable = promotableObservations(branch);
		expect(promotable.observations.map((o) => o.content)).toEqual(["keep a", "keep b"]);
		expect(promotable.tokens).toBe(20);
		// Alignment with fold: the active raw buffer is exactly the promotable set here.
		expect(foldLedger(branch).activeObservations.map((o) => o.timestamp)).toEqual(
			promotable.observations.map((o) => o.timestamp),
		);
	});

	it("case 8 — suppression then release: no spawn while the hole holds, spawn on the next event after it closes", async () => {
		const branch: TestEntry[] = [
			...rawChain(8),
			recorded("om-2", "raw-2", [obs("2026-05-02T10:00:01", "pre-hole")]),
			observationsPendingEntry("pending-6", {
				coversUpToId: "raw-6",
				outcome: "failed",
				primaryAttempts: 2,
				fallbackAttempts: 3,
			}),
			recorded("om-7", "raw-7", [obs("2026-05-02T10:07:01", "post-hole a")]),
		];
		const h = makeTriggerHarness(branch, { consolidateAtPoolTokens: 20, poolTargetTokens: 20 });

		evaluateConsolidatorTrigger(h.pi, h.runtime, h.ctx);
		expect(spawnWorker).not.toHaveBeenCalled();
		expect(h.runtime.consolidatorInFlight).toBe(false);

		// The hole closes (late successful retry at C == P commits after the trigger check).
		branch.push(recorded("om-6", "raw-6", [obs("2026-05-02T10:06:01", "hole closed")]));

		evaluateConsolidatorTrigger(h.pi, h.runtime, h.ctx);
		await settleDispatch(h);
		expect(lastPrompt()).toContain("pre-hole");
	});
});


/**
 * Consumer wiring points (T4 research item 7 but outside the 8-case skeleton): the footer
 * pool gauge, /om:status's raw/promotable split, and /om:consolidate's manual path — all
 * presentational or plumbing on top of the same promotable-pool derivation.
 */
describe("consumer wiring — displays and /om:consolidate (T4 scope)", () => {
	/** The pool gauge value the footer would render for this branch (off the gauge setter). */
	function gaugePoolValue(runtime: Runtime, branch: TestEntry[]): number {
		const spy = vi.spyOn(runtime.status, "setGauges");
		runtime.refreshFooterGauges(branch, null);
		const gauges = spy.mock.calls.at(-1)?.[0];
		spy.mockRestore();
		if (!gauges) throw new Error("refreshFooterGauges did not set gauges");
		return gauges.poolValue;
	}

	type Handler = (args: string, ctx: unknown) => Promise<void>;

	function makeCommandPi(): { pi: ExtensionAPI; handlers: Map<string, Handler> } {
		const handlers = new Map<string, Handler>();
		const pi = {
			registerCommand: (name: string, options: { handler: Handler }) => {
				handlers.set(name, options.handler);
			},
		} as unknown as ExtensionAPI;
		return { pi, handlers };
	}

	function statusContext(
		branch: TestEntry[],
		root: string,
		notifications: Array<{ message: string }>,
	): Record<string, unknown> {
		return {
			hasUI: true,
			cwd: root,
			ui: { notify: (message: string) => notifications.push({ message }) },
			sessionManager: { getBranch: () => branch, getEntries: () => branch, getSessionId: () => "sess" },
			getContextUsage: () => ({ tokens: 0 }),
		};
	}

	function tempMemoryRoot(): string {
		const root = mkdtempSync(join(tmpdir(), "om-coverage-wiring-"));
		tempRoots.push(root);
		return join(root, ".memory", "sess-1");
	}

	it("footer pool gauge reflects the PROMOTABLE pool, not the raw pool", () => {
		const branch: TestEntry[] = [
			...rawChain(8),
			recorded("om-2", "raw-2", [obs("2026-05-02T10:00:01", "pre-hole")]),
			observationsPendingEntry("pending-6", {
				coversUpToId: "raw-6",
				outcome: "failed",
				primaryAttempts: 2,
				fallbackAttempts: 3,
			}),
			recorded("om-7", "raw-7", [obs("2026-05-02T10:07:01", "post-hole a", 100)]),
		];
		const runtime = new Runtime();
		runtime.enabled = true;
		runtime.configLoaded = true;
		expect(gaugePoolValue(runtime, branch)).toBe(10);
	});

	it("footer pool gauge shows the whole buffer on a hole-free chain (promotable == raw)", () => {
		const branch: TestEntry[] = [
			...rawChain(4),
			recorded("om-4", "raw-4", [obs("2026-05-02T10:04:01", "a"), obs("2026-05-02T10:04:02", "b")]),
		];
		const runtime = new Runtime();
		runtime.enabled = true;
		runtime.configLoaded = true;
		expect(gaugePoolValue(runtime, branch)).toBe(20);
	});

	it("/om:status splits raw vs promotable when a hole gates the prefix", async () => {
		const branch: TestEntry[] = [
			...rawChain(8),
			recorded("om-2", "raw-2", [obs("2026-05-02T10:00:01", "pre-hole")]),
			observationsPendingEntry("pending-6", {
				coversUpToId: "raw-6",
				outcome: "failed",
				primaryAttempts: 2,
				fallbackAttempts: 3,
			}),
			recorded("om-7", "raw-7", [obs("2026-05-02T10:07:01", "post-hole a", 100)]),
		];
		const runtime = new Runtime();
		runtime.enabled = true;
		runtime.configLoaded = true;
		runtime.memoryRoot = tempMemoryRoot();

		const notifications: Array<{ message: string }> = [];
		const { pi, handlers } = makeCommandPi();
		const { registerStatusCommand } = await import("../src/commands/status.js");
		registerStatusCommand(pi, runtime);
		await handlers.get("om:status")!("", statusContext(branch, tempRoots.at(-1)!, notifications));

		const report = notifications[0].message;
		expect(report).toContain("pool: 110 tok");
		expect(report).toContain("promotable: 10 tok — 100 tok waits behind an unresolved coverage hole");
	});

	it("/om:status shows no promotable split on a hole-free chain", async () => {
		const branch: TestEntry[] = [
			...rawChain(4),
			recorded("om-4", "raw-4", [obs("2026-05-02T10:04:01", "a"), obs("2026-05-02T10:04:02", "b")]),
		];
		const runtime = new Runtime();
		runtime.enabled = true;
		runtime.configLoaded = true;
		runtime.memoryRoot = tempMemoryRoot();

		const notifications: Array<{ message: string }> = [];
		const { pi, handlers } = makeCommandPi();
		const { registerStatusCommand } = await import("../src/commands/status.js");
		registerStatusCommand(pi, runtime);
		await handlers.get("om:status")!("", statusContext(branch, tempRoots.at(-1)!, notifications));

		const report = notifications[0].message;
		expect(report).toContain("pool: 20 tok");
		expect(report).not.toContain("promotable:");
	});

	it("/om:consolidate under a hole reports the honest nothing-promotable wording", async () => {
		const branch: TestEntry[] = [
			...rawChain(8),
			recorded("om-2", "raw-2", [obs("2026-05-02T10:00:01", "pre-hole", 5)]),
			observationsPendingEntry("pending-6", {
				coversUpToId: "raw-6",
				outcome: "failed",
				primaryAttempts: 2,
				fallbackAttempts: 3,
			}),
			recorded("om-7", "raw-7", [obs("2026-05-02T10:07:01", "post-hole a")]),
		];
		const runtime = new Runtime();
		runtime.enabled = true;
		runtime.configLoaded = true;
		runtime.config.poolTargetTokens = 2; // promotable (5 tok) sits above target...

		const notifications: Array<{ message: string }> = [];
		const { pi, handlers } = makeCommandPi();
		const { registerConsolidateCommand } = await import("../src/commands/consolidate.js");
		registerConsolidateCommand(pi, runtime);
		await handlers.get("om:consolidate")!("", statusContext(branch, "/proj", notifications));

		// ...but the drain set is EMPTY — the gate is the prefix threshold bypass, not the rule.
		expect(spawnWorker).not.toHaveBeenCalled();
		const message = notifications[0].message;
		expect(message).toContain("nothing to consolidate");
		expect(message).toContain("unresolved coverage hole");
	});

	it("/om:consolidate drains the promotable overflow when the prefix allows it", async () => {
		const branch: TestEntry[] = [
			...rawChain(4),
			recorded("om-2", "raw-2", [obs("2026-05-02T10:00:01", "older", 30), obs("2026-05-02T10:00:02", "newer", 5)]),
		];
		const runtime = new Runtime();
		runtime.enabled = true;
		runtime.configLoaded = true;
		runtime.config.poolTargetTokens = 5;
		runtime.memoryRoot = tempMemoryRoot();

		const { pi, handlers } = makeCommandPi();
		const { registerConsolidateCommand } = await import("../src/commands/consolidate.js");
		registerConsolidateCommand(pi, runtime);
		// hasUI false so no UI context is needed on the dispatch path.
		const notifications: Array<{ message: string }> = [];
		const ctx = {
			...statusContext(branch, "/proj", notifications),
			hasUI: false,
			ui: undefined,
		};
		await handlers.get("om:consolidate")!("", ctx);

		// The manual run bypassed the threshold; wait out the fast stubbed dispatch.
		await vi.waitFor(() => expect(runtime.consolidatorInFlight).toBe(false));
		expect(spawnWorker).toHaveBeenCalledTimes(1);
		expect(lastPrompt()).toContain("older");
		expect(lastPrompt()).not.toContain("newer");
	});
});
