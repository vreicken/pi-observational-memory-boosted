import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// The consolidator dispatch spawns a worker subprocess and reads its captured cost off disk;
// both are stubbed (same shape as consolidator-trigger.test.ts) so the trigger's own
// contract — scan-conditioned trigger/fire, batch content, exhausted-unit fee notes — is
// what runs.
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

/** Source entries raw-1..raw-N with DISTINCT timestamps, so unit windows are comparable. */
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

/** A cheap 1-token observation marking a unit observed without steering the batch. */
function filler(i: number): TestObservation {
	return obs(`2026-05-02T10:00:2${i}`, `filler ${i}`, 1);
}

type Hole = { unit: number; primary: number; fallback: number; outcome?: "failed" | "empty" };

/**
 * A lone-user unit chain (each raw message closes and opens its own canonical unit).
 * Units in `marks` carry the given observations; units in `holes` carry a pending attempt
 * marker; everything else gets a 1-token filler marker (observed). Units listed in `fresh`
 * stay unobserved (a live gate).
 */
function unitBranch(
	count: number,
	marks: Record<number, TestObservation[]>,
	holes: Hole[] = [],
	fresh: number[] = [],
): TestEntry[] {
	const branch = rawChain(count);
	for (let i = 1; i <= count; i++) {
		if (fresh.includes(i)) continue;
		const mark = marks[i];
		if (mark) branch.push(recorded(`om-${i}`, `raw-${i}`, mark));
		const hole = holes.find((h) => h.unit === i);
		if (hole) {
			branch.push(
				observationsPendingEntry(`pending-${i}`, {
					coversUpToId: `raw-${i}`,
					outcome: hole.outcome ?? "failed",
					primaryAttempts: hole.primary,
					fallbackAttempts: hole.fallback,
				}),
			);
		}
		if (!mark && !hole) branch.push(recorded(`om-${i}`, `raw-${i}`, [filler(i)]));
	}
	return branch;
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
 * The promotable-pool skeleton pinned by the research stage (task 2a95360e, draft item 7),
 * re-based onto the canonical unit scan (task 6090069b AC 7): a LIVE hole (unobserved-under-
 * cap or in-flight) gates; an EXHAUSTED unit no longer does — it renders a fee note instead.
 */
describe("consolidator unit-scan conditioning (T4 re-based)", () => {
	it("case 1 — observed chain: every unit is observed, so every observation is promotable", async () => {
		const branch = unitBranch(5, {
			2: [obs("2026-05-02T10:00:01", "from chunk 2")],
			5: [obs("2026-05-02T10:05:01", "from chunk 5")],
		});
		// Branch order, not timestamp order — promotableObservations walks the branch.
		const promotable = promotableObservations(branch);
		expect(promotable.observations.map((o) => o.timestamp)).toEqual([
			"2026-05-02T10:00:21", // filler 1
			"2026-05-02T10:00:01", // from chunk 2
			"2026-05-02T10:00:23", // filler 3
			"2026-05-02T10:00:24", // filler 4
			"2026-05-02T10:05:01", // from chunk 5
		]);
		expect(promotable.tokens).toBe(23);

		// Drain respects selectPromotionOverflow: the OLDEST overflow carries, the newest stay.
		const h = makeTriggerHarness(branch, { consolidateAtPoolTokens: 15, poolTargetTokens: 10 });
		evaluateConsolidatorTrigger(h.pi, h.runtime, h.ctx);
		await settleDispatch(h);
		expect(lastPrompt()).toContain("2026-05-02T10:00:01  from chunk 2");
		expect(lastPrompt()).not.toContain("from chunk 5");
	});

	it("case 2 — a LIVE hole gates: post-hole markers are BLOCKED, raw pressure never bypasses", async () => {
		const branch = unitBranch(
			8,
			{
				2: [obs("2026-05-02T10:00:01", "pre-hole a", 5)],
				5: [obs("2026-05-02T10:05:01", "pre-hole b", 5)],
				7: [obs("2026-05-02T10:07:01", "post-hole a", 100)],
				8: [obs("2026-05-02T10:08:01", "post-hole b", 100)],
			},
			[{ unit: 6, primary: 1, fallback: 0 }],
		);
		// The cutoff sits at the live unit raw-6: units 7/8 wait behind the gate.
		expect(promotableObservations(branch).observations.map((o) => o.timestamp)).toEqual([
			"2026-05-02T10:00:21", // filler 1
			"2026-05-02T10:00:01", // pre-hole a
			"2026-05-02T10:00:23", // filler 3
			"2026-05-02T10:00:24", // filler 4
			"2026-05-02T10:05:01", // pre-hole b
		]);

		// Trigger conditioning: the raw pool (213 tok) is far over the threshold, but the
		// PROMOTABLE pool (13 tok) is under it — no consolidator spawns that could legally
		// drain nothing. Raw-pool pressure never bypasses the gate rule (owner ruling
		// 2026-11-11: Side B rejected, no bypass at any threshold).
		const h = makeTriggerHarness(branch, { consolidateAtPoolTokens: 20, poolTargetTokens: 50 });
		evaluateConsolidatorTrigger(h.pi, h.runtime, h.ctx);
		expect(poolTokens(foldLedger(branch).activeObservations)).toBe(213);
		expect(spawnWorker).not.toHaveBeenCalled();
		expect(h.runtime.consolidatorInFlight).toBe(false);
	});

	it("case 2b — a drain that IS legal under an open hole hands over ONLY gated-in observations", async () => {
		// The end-to-end pin for the task's core claim: the trigger's THRESHOLD and its DRAIN SET
		// are both scan-conditioned. A spawn that fires while a live hole sits later in the
		// branch must not carry a single gated-out observation, and must tombstone only what it
		// carried.
		const branch = unitBranch(
			8,
			{
				1: [obs("2026-05-02T10:00:01", "pre-hole a", 10)],
				2: [obs("2026-05-02T10:00:02", "pre-hole b", 10)],
				3: [obs("2026-05-02T10:00:03", "pre-hole c", 10)],
				5: [obs("2026-05-02T10:07:01", "post-hole a", 100)],
				6: [obs("2026-05-02T10:08:01", "post-hole b", 100)],
			},
			[{ unit: 4, primary: 1, fallback: 0 }],
			[7, 8],
		);
		// Promotable 30 tok crosses the 20-token threshold, so the consolidator DOES fire.
		// Target 10 keeps the newest pre-hole observation; the older two drain.
		const h = makeTriggerHarness(branch, { consolidateAtPoolTokens: 20, poolTargetTokens: 10 });
		evaluateConsolidatorTrigger(h.pi, h.runtime, h.ctx);
		await settleDispatch(h);

		const prompt = lastPrompt()!;
		expect(prompt).toContain("pre-hole a");
		expect(prompt).toContain("pre-hole b");
		expect(prompt).not.toContain("pre-hole c"); // kept in the buffer by the target
		expect(prompt).not.toContain("post-hole a");
		expect(prompt).not.toContain("post-hole b");

		// The tombstone follows the batch, not the raw pool: only the drained timestamps.
		const drops = h.appended.filter((entry) => entry.customType === OM_OBSERVATIONS_DROPPED);
		expect(drops).toHaveLength(1);
		expect(drops[0].data).toMatchObject({
			observationTimestamps: ["2026-05-02T10:00:01", "2026-05-02T10:00:02"],
		});
		// The gated observations stay active — they are waiting, not consolidated.
		expect(foldLedger(branch).activeObservations.map((o) => o.timestamp)).toContain("2026-05-02T10:08:01");
	});

	it("case 3 — hole closed by a late recorded marker: the scan releases the pool and the trigger fires", async () => {
		const branch = unitBranch(
			8,
			{
				2: [obs("2026-05-02T10:00:01", "pre-hole")],
				7: [obs("2026-05-02T10:07:01", "post-hole a")],
				8: [obs("2026-05-02T10:08:01", "post-hole b")],
			},
			[{ unit: 6, primary: 1, fallback: 0 }],
		);
		// Before the retry the live hole gates everything behind it.
		const gated = promotableObservations(branch);
		expect(gated.observations.map((o) => o.timestamp)).not.toContain("2026-05-02T10:07:01");

		// The late successful retry re-observes exactly the failed unit (recorded at raw-6):
		// the pending marker loses the scan (observed wins), the cutoff jumps past raw-6.
		branch.push(recorded("om-6-late", "raw-6", [obs("2026-05-02T10:06:02", "hole closed late")]));
		const promotable = promotableObservations(branch);
		expect(promotable.observations.map((o) => o.timestamp)).toContain("2026-05-02T10:07:01");
		expect(promotable.observations).toHaveLength(8);

		// The next boundary event fires the trigger on the now-drainable pool.
		const h = makeTriggerHarness(branch, { consolidateAtPoolTokens: 20, poolTargetTokens: 30 });
		evaluateConsolidatorTrigger(h.pi, h.runtime, h.ctx);
		await settleDispatch(h);
		expect(lastPrompt()).toContain("2026-05-02T10:00:01  pre-hole");
	});

	it("case 4 — exhausted unit: the batch carries the fee note and nothing gates", async () => {
		const branch = unitBranch(
			8,
			{
				2: [obs("2026-05-02T10:00:01", "pre-gap")],
				7: [obs("2026-05-02T10:07:01", "post-gap a")],
				8: [obs("2026-05-02T10:08:01", "post-gap b")],
			},
			[{ unit: 6, primary: 2, fallback: 3 }],
		);
		// Exhausted units are honest accounting: everything promotes.
		const promotable = promotableObservations(branch);
		expect(promotable.observations).toHaveLength(7);

		// Trigger is on the promotable pool and fires; target keeps only the newest obs so the
		// handed batch spans the exhausted window (pre-gap + post-gap observations).
		const h = makeTriggerHarness(branch, { consolidateAtPoolTokens: 20, poolTargetTokens: 10 });
		evaluateConsolidatorTrigger(h.pi, h.runtime, h.ctx);
		await settleDispatch(h);
		const prompt = lastPrompt();

		// ONE mechanical line, the owner's single flavor, with the exhausted unit's span.
		const noteLine =
			"[coverage note] no observations exist for this window between 2026-05-02T10:06:00.000Z and 2026-05-02T10:06:00.000Z; observation attempts were exhausted";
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
		const branch = unitBranch(
			8,
			{ 7: [obs("2026-05-02T10:07:01", "post-gap a")], 8: [obs("2026-05-02T10:08:01", "post-gap b")] },
			[{ unit: 6, primary: 2, fallback: 3 }],
		);
		// A drain that kept only the post-window observations (legal: the batch is whatever the
		// drain picked): the note rides at the batch head.
		const batch = [obs("2026-05-02T10:07:01", "post-gap a"), obs("2026-05-02T10:08:01", "post-gap b")];
		const notes = consolidatedBatchCoverageNotes(branch, batch);
		expect(notes).toHaveLength(1);
		// anchor undefined = batch head (the batch STARTS inside the discontinuity).
		expect(notes[0].anchor).toBeUndefined();
	});

	it("case 4c — a batch sitting entirely BEFORE the window carries no note (it cannot narrate across it)", () => {
		const branch = unitBranch(
			8,
			{ 2: [obs("2026-05-02T10:00:01", "pre-gap")] },
			[{ unit: 6, primary: 2, fallback: 3 }],
			[5, 7, 8],
		);
		const promote = promotableObservations(branch).observations;
		expect(promote.map((o) => o.timestamp)).toEqual([
			"2026-05-02T10:00:21", // filler 1
			"2026-05-02T10:00:01", // pre-gap
			"2026-05-02T10:00:23", // filler 3
			"2026-05-02T10:00:24", // filler 4
		]);
		expect(consolidatedBatchCoverageNotes(branch, promote)).toEqual([]);
	});

	it("case 4d — a superseded exhausted unit produces no note, by derivation", () => {
		const branch = unitBranch(
			8,
			{
				2: [obs("2026-05-02T10:00:01", "pre-gap")],
				6: [obs("2026-05-02T10:06:01", "hole observed")],
				7: [obs("2026-05-02T10:07:01", "post-gap a")],
			},
			[{ unit: 6, primary: 2, fallback: 3 }],
			[8],
		);
		// The late recorded marker at raw-6 flips the scan to observed: no exhausted unit and
		// no unresolved cliff remains — the note dissolves by derivation.
		const promote = [obs("2026-05-02T10:06:01", "hole observed")];
		expect(consolidatedBatchCoverageNotes(branch, promote)).toEqual([]);
	});

	it("case 4e — a grandfathered cliff without a resolvable fromId reads its window start as 'the start'", () => {
		const branch = unitBranch(
			8,
			{ 7: [obs("2026-05-02T10:07:01", "post-gap a")] },
			[{ unit: 6, primary: 2, fallback: 3 }],
			[8],
		);
		// Cursor-era declaration: no fromId — the span reads from the branch head. The
		// exhausted-unit note AND the grandfathered cliff note both ride (ids differ by design).
		const batch = [obs("2026-05-02T10:07:01", "post-gap a")];
		branch.push(observationsCliffEntry("cliff-6", { coversUpToId: "raw-6" }));
		const notes = consolidatedBatchCoverageNotes(branch, batch);
		expect(notes).toHaveLength(2);
		expect(notes.some((n) => n.line.includes("between the start and 2026-05-02T10:06:00.000Z"))).toBe(true);
	});

	it("case 4f — a batch spanning TWO exhausted windows carries one note per window, in branch order", () => {
		// Multiple terminal boundaries can exhaust before an intervening compaction, so a single
		// batch can cross more than one gap. Each window gets its own line, in branch order;
		// the grandfathered cliffs ride after the scan-derived notes.
		const branch = unitBranch(
			8,
			{
				2: [obs("2026-05-02T10:00:01", "pre-gap a")],
				5: [obs("2026-05-02T10:05:01", "between gaps")],
				7: [obs("2026-05-02T10:07:01", "post-gap a")],
				8: [obs("2026-05-02T10:08:01", "post-gap b")],
			},
			[
				{ unit: 4, primary: 2, fallback: 3 },
				{ unit: 6, primary: 2, fallback: 3 },
			],
		);
		branch.push(
			observationsCliffEntry("cliff-4", { coversUpToId: "raw-4", fromId: "raw-2" }),
			observationsCliffEntry("cliff-6", { coversUpToId: "raw-6", fromId: "raw-4" }),
		);
		const batch = [
			obs("2026-05-02T10:00:01", "pre-gap a"),
			obs("2026-05-02T10:05:01", "between gaps"),
			obs("2026-05-02T10:07:01", "post-gap a"),
			obs("2026-05-02T10:08:01", "post-gap b"),
		];
		const notes = consolidatedBatchCoverageNotes(branch, batch);
		expect(notes).toHaveLength(4);
		// Exhausted units first: window 4 (10:04) → anchored before the between-gaps obs;
		// window 6 (10:06) → anchored before the first post-gap observation.
		expect(notes[0].anchor).toBe("2026-05-02T10:05:01");
		expect(notes[0].line).toContain("between 2026-05-02T10:04:00.000Z and 2026-05-02T10:04:00.000Z");
		expect(notes[1].anchor).toBe("2026-05-02T10:07:01");
		expect(notes[1].line).toContain("between 2026-05-02T10:06:00.000Z and 2026-05-02T10:06:00.000Z");
		// Then the grandfathered cliffs, in branch order.
		expect(notes[2].anchor).toBe("2026-05-02T10:05:01");
		expect(notes[2].line).toContain("between 2026-05-02T10:02:00.000Z and 2026-05-02T10:04:00.000Z");
		expect(notes[3].anchor).toBe("2026-05-02T10:07:01");
		expect(notes[3].line).toContain("between 2026-05-02T10:04:00.000Z and 2026-05-02T10:06:00.000Z");
	});

	it("case 4g — a boundary-second observation id ('…:00Z') post-dates the window at the same second (the accepted 'Z' > '.' edge)", () => {
		// Production id shapes (src/ids.ts): observation ids are "…:00Z" / "…:00.NNZ", while
		// branch-entry timestamps are toISOString "…:00.000Z". 'Z' (90) sorts after '.' (46), so
		// an id for the SAME second as the window end compares GREATER and is read as
		// post-dating the window. Accepted within-second imprecision (VR decision 2026-11-13,
		// option b) — parsing the ids instead would be a behaviour change.
		const branch = unitBranch(8, { 7: [obs("2026-05-02T10:07:01Z", "post-gap a")] }, [
			{ unit: 6, primary: 2, fallback: 3 },
		]);

		// Same second as the window end (raw-6 = 10:06:00.000Z): the note rides, anchored at the
		// batch head because the batch starts inside the discontinuity.
		const boundary = consolidatedBatchCoverageNotes(branch, [obs("2026-05-02T10:06:00Z", "boundary second")]);
		expect(boundary).toHaveLength(1);
		expect(boundary[0].anchor).toBeUndefined();

		// The disambiguated shape rides the same edge.
		const disambiguated = consolidatedBatchCoverageNotes(branch, [
			obs("2026-05-02T10:06:00.01Z", "disambiguated"),
		]);
		expect(disambiguated).toHaveLength(1);

		// One second earlier is unambiguously before the window: no note.
		expect(consolidatedBatchCoverageNotes(branch, [obs("2026-05-02T10:05:59Z", "before")])).toEqual([]);
	});

	it("case 5 — attribution is first-valid-record-wins: a later marker under the gate never re-attributes", () => {
		// Synthetic out-of-order shape (legal entries): true origin gated, later duplicate
		// observed. The sharp pin — an attempt-duplicate must NOT rescue the observation out of
		// the gate its true origin sits behind.
		const branch = unitBranch(
			10,
			{
				2: [obs("2026-05-02T10:00:01", "early")],
				7: [obs("2026-05-02T10:07:01", "dup filler", 10)],
				9: [obs("2026-05-02T10:09:01", "true origin", 100)],
			},
			[{ unit: 8, primary: 1, fallback: 0 }],
			[10],
		);
		// Branch order matters for first-valid-wins: the true origin (om-9) sits EARLIER on the
		// branch than the attempt-duplicate re-delivering the same timestamp at raw-7. Branch
		// order, not unit order — the synthetic duplicate marker is appended last.
		branch.push(recorded("om-7b", "raw-7", [obs("2026-05-02T10:09:01", "attempt duplicate", 100)]));
		const promotable = promotableObservations(branch);
		// Units 1-7 promote (early + fillers + dup filler); the 10:09:01 timestamp's FIRST valid
		// origin is om-9 (unit raw-9, gated) — the later duplicate at raw-7 does not re-attribute.
		expect(promotable.observations.map((o) => o.timestamp)).not.toContain("2026-05-02T10:09:01");
		expect(promotable.observations.map((o) => o.timestamp)).toContain("2026-05-02T10:00:01");
		expect(promotable.tokens).toBe(25);
	});

	it("case 5b — a stale/foreign marker (unresolvable coversUpToId) contributes no scan evidence", () => {
		const branch = unitBranch(3, {
			1: [obs("2026-05-02T10:00:21", "filler", 1)],
			2: [obs("2026-05-02T10:02:01", "attributable")],
		});
		branch.push(
			observationsRecordedEntry("om-foreign", {
				observations: [obs("2026-05-02T10:01:01", "unattributable")],
				coversUpToId: "not-on-this-branch",
			}),
		);
		const promotable = promotableObservations(branch);
		expect(promotable.observations.map((o) => o.timestamp)).toEqual([
			"2026-05-02T10:00:21", // filler 1
			"2026-05-02T10:02:01", // attributable
			"2026-05-02T10:00:23", // filler 3
		]);
		// The foreign marker's observation stays in the raw folded pool (foldLedger sees it);
		// it just never becomes promotable from that marker.
		expect(foldLedger(branch).activeObservations).toHaveLength(4);
	});

	it("case 5c — a later observed marker CAN deliver an observation whose first origin was foreign", () => {
		const branch = unitBranch(3, {
			1: [obs("2026-05-02T10:00:21", "filler", 1)],
			2: [obs("2026-05-02T10:01:01", "rescued")],
		});
		branch.push(
			observationsRecordedEntry("om-foreign", {
				observations: [obs("2026-05-02T10:01:01", "rescued")],
				coversUpToId: "not-on-this-branch",
			}),
		);
		const promotable = promotableObservations(branch);
		expect(promotable.observations.map((o) => o.content)).toContain("rescued");
		expect(promotable.observations).toHaveLength(3);
	});

	it("case 6 — tombstone-only branch: no promotable pool, no spawn", () => {
		const branch = unitBranch(3, {}, [], [1, 2, 3]);
		branch.push(observationsDroppedEntry("drop-1", { observationTimestamps: ["2026-05-02T10:00:01"], coversUpToId: "raw-1" }));
		expect(promotableObservations(branch)).toEqual({ observations: [], tokens: 0 });
		const h = makeTriggerHarness(branch, { consolidateAtPoolTokens: 0, poolTargetTokens: 10 });
		evaluateConsolidatorTrigger(h.pi, h.runtime, h.ctx);
		expect(spawnWorker).not.toHaveBeenCalled();
		expect(h.runtime.consolidatorInFlight).toBe(false);
	});

	it("case 7 — tombstones interleave: the promotable pool subtracts at timestamp level, aligned with fold", () => {
		const branch = unitBranch(5, {
			2: [obs("2026-05-02T10:00:01", "keep a"), obs("2026-05-02T10:00:02", "drop me")],
			5: [obs("2026-05-02T10:05:01", "keep b")],
		});
		branch.push(observationsDroppedEntry("drop-1", { observationTimestamps: ["2026-05-02T10:00:02"], coversUpToId: "raw-2" }));
		const promotable = promotableObservations(branch);
		expect(promotable.observations.map((o) => o.content)).toEqual([
			"filler 1",
			"keep a",
			"filler 3",
			"filler 4",
			"keep b",
		]);
		expect(promotable.tokens).toBe(23);
		// Alignment with fold: the active raw buffer is exactly the promotable set here.
		expect(foldLedger(branch).activeObservations.map((o) => o.timestamp)).toEqual(
			promotable.observations.map((o) => o.timestamp),
		);
	});

	it("case 8 — suppression then release: no spawn while the hole holds, spawn on the next event after it closes", async () => {
		const branch = unitBranch(
			8,
			{
				2: [obs("2026-05-02T10:00:01", "pre-hole")],
				7: [obs("2026-05-02T10:07:01", "post-hole a")],
			},
			[{ unit: 6, primary: 1, fallback: 0 }],
			[8],
		);
		const h = makeTriggerHarness(branch, { consolidateAtPoolTokens: 30, poolTargetTokens: 20 });

		evaluateConsolidatorTrigger(h.pi, h.runtime, h.ctx);
		expect(spawnWorker).not.toHaveBeenCalled(); // promotable 24 tok < 30 threshold
		expect(h.runtime.consolidatorInFlight).toBe(false);

		// The hole closes (late successful retry commits after the trigger check).
		branch.push(recorded("om-6-late", "raw-6", [obs("2026-05-02T10:06:01", "hole closed")]));

		evaluateConsolidatorTrigger(h.pi, h.runtime, h.ctx);
		await settleDispatch(h);
		expect(lastPrompt()).toContain("pre-hole");
	});
});

/**
 * Consumer wiring points (T4 research item 7 but outside the case skeleton): the footer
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
		const branch = unitBranch(
			8,
			{
				2: [obs("2026-05-02T10:00:01", "pre-hole")],
				7: [obs("2026-05-02T10:07:01", "post-hole a", 100)],
			},
			[{ unit: 6, primary: 1, fallback: 0 }],
			[8],
		);
		const runtime = new Runtime();
		runtime.enabled = true;
		runtime.configLoaded = true;
		expect(gaugePoolValue(runtime, branch)).toBe(14);
	});

	it("footer pool gauge shows the whole buffer on a hole-free chain (promotable == raw)", () => {
		const branch = unitBranch(4, {
			4: [obs("2026-05-02T10:04:01", "a"), obs("2026-05-02T10:04:02", "b")],
		});
		const runtime = new Runtime();
		runtime.enabled = true;
		runtime.configLoaded = true;
		expect(gaugePoolValue(runtime, branch)).toBe(23);
	});

	it("/om:status splits raw vs promotable when a live hole gates the drain", async () => {
		const branch = unitBranch(
			8,
			{
				2: [obs("2026-05-02T10:00:01", "pre-hole")],
				7: [obs("2026-05-02T10:07:01", "post-hole a", 100)],
			},
			[{ unit: 6, primary: 1, fallback: 0 }],
			[8],
		);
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
		expect(report).toContain("pool: 114 tok");
		// Interior-gated pool note (task 74c136eb AC 6): unit 6's under-cap chain is an interior
		// hole (unit 8's fresh tail is NOT the gate — holes are disjoint ascending), so the note
		// names automatic dispatch as the primary drain path.
		expect(report).toContain(
			"promotable: 14 tok — 100 tok waits behind an interior coverage hole (drains when the region is covered — automatic dispatch, retry, or cliff)",
		);
	});

	it("/om:status shows no promotable split on a hole-free chain", async () => {
		const branch = unitBranch(4, {
			4: [obs("2026-05-02T10:04:01", "a"), obs("2026-05-02T10:04:02", "b")],
		});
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
		expect(report).toContain("pool: 23 tok");
		expect(report).not.toContain("promotable:");
	});

	it("/om:consolidate under a hole reports the honest nothing-promotable wording", async () => {
		// No marker before the live hole at raw-6: the cutoff sits at unit raw-1 and NOTHING
		// is promotable — the drain set is empty by derivation, not by threshold.
		const branch = unitBranch(
			8,
			{
				2: [obs("2026-05-02T10:00:01", "pre-hole", 5)],
				7: [obs("2026-05-02T10:07:01", "post-hole a")],
			},
			[{ unit: 6, primary: 1, fallback: 0 }],
			[1, 3, 4, 5, 8],
		);
		const runtime = new Runtime();
		runtime.enabled = true;
		runtime.configLoaded = true;
		runtime.config.poolTargetTokens = 2;

		const notifications: Array<{ message: string }> = [];
		const { pi, handlers } = makeCommandPi();
		const { registerConsolidateCommand } = await import("../src/commands/consolidate.js");
		registerConsolidateCommand(pi, runtime);
		await handlers.get("om:consolidate")!("", statusContext(branch, "/proj", notifications));

		// ...but the drain set is EMPTY — the gate is the scan cutoff, not the threshold.
		expect(spawnWorker).not.toHaveBeenCalled();
		const message = notifications[0].message;
		expect(message).toContain("nothing to consolidate");
		// AC 10 pins the drain PATH, not only the hole phrase: automatic dispatch is named first
		// (a retry is manual, a cliff is grandfathered-only — neither is the primary path).
		expect(message).toContain(
			"sits behind an unresolved coverage hole and drains when the region is covered — automatic dispatch, retry, or cliff",
		);
	});

	it("/om:consolidate drains the promotable overflow when the scan allows it", async () => {
		// The fillers sit BEFORE the target observations chronologically, so the drain's
		// oldest-first sweep releases them alongside "older" and keeps the newest ("newer").
		const branch = unitBranch(4, {
			1: [obs("2026-05-02T09:59:51", "filler 1", 1)],
			2: [obs("2026-05-02T10:00:01", "older", 30), obs("2026-05-02T10:00:02", "newer", 5)],
			3: [obs("2026-05-02T09:59:53", "filler 3", 1)],
		}, [], [4]);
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
