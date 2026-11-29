import { describe, expect, it } from "vitest";
import {
	// Partition + scan under test
	inFlightUnitIdsOf,
	partitionBranch,
	scanUnitFlags,
	unitTokens,
	VERBATIM_UNIT_TOKEN_THRESHOLD,
} from "../src/ledger/index.js";
import {
	assistantToolCallMessage,
	branchSummary,
	observationsCliffEntry,
	observationsPendingEntry,
	observationsRecordedEntry,
	observation,
	rawMessage,
	toolResultMessage,
	customMessage,
	compactionEntry,
	contextEditEntry,
} from "./fixtures/session.js";

/**
 * AC 9 regression tests (task 6090069b) — the canonical kind-based partition, the flag fold,
 * the hunter's selection shape, and the config-immunity assertion (AC 8). Built on the
 * VERIFIED real entry shapes (AC 9(f)): an assistant response is ONE message fusing
 * thinking+text+toolCall blocks; tool results are separate consecutive entries.
 */

/** A standalone assistant-text entry (rule 4's glue kind). */
function assistantTextMessage(id: string, text: string) {
	return rawMessage(id, text, {
		message: { role: "assistant", content: [{ type: "text", text }] },
	});
}

const ownerSequence = () => [
	rawMessage("m1", "do the thing"),
	assistantToolCallMessage("m2", { text: "thinking…", toolName: "bash", toolCallId: "c1" }),
	toolResultMessage("m3", "result 1"),
	toolResultMessage("m4", "result 2"),
	assistantTextMessage("m5", "done, both results read"),
	rawMessage("m6", "yep"),
	assistantTextMessage("m7", "glad that worked"),
	rawMessage("m8", "now steer this way"),
	assistantToolCallMessage("m9", { text: "more thinking…", toolName: "bash", toolCallId: "c2" }),
	toolResultMessage("m10", "result 3"),
];

describe("partitionBranch — canonical kind-based units (AC 1)", () => {
	it("AC 9(f): the owner's 10-entry real-entry sequence parses into exactly 3 units", () => {
		const units = partitionBranch(ownerSequence());
		expect(units).toHaveLength(3);
		// Unit 1: user + deliberation + 2 calls + results + interpretation.
		expect(units[0].endId).toBe("m5");
		expect(units[0].entries.map((e) => e.id)).toEqual(["m1", "m2", "m3", "m4", "m5"]);
		// Unit 2: user + reaction (the tiny "yep" unit).
		expect(units[1].endId).toBe("m7");
		expect(units[1].entries.map((e) => e.id)).toEqual(["m6", "m7"]);
		// Unit 3: steering + reaction + call + result (frontier).
		expect(units[2].endId).toBe("m10");
		expect(units[2].entries.map((e) => e.id)).toEqual(["m8", "m9", "m10"]);
	});

	it("consecutive user messages get separate units (rule 2)", () => {
		const units = partitionBranch([rawMessage("u1", "one"), rawMessage("u2", "two")]);
		expect(units.map((u) => u.endId)).toEqual(["u1", "u2"]);
	});

	it("a tool-calling assistant glues into the open unit — the request is never split from the work done for it (rule 3 realized per AC 9(f))", () => {
		const units = partitionBranch([
			rawMessage("u1", "go"),
			assistantToolCallMessage("a1", { toolCallId: "c1" }),
			toolResultMessage("t1", "out"),
		]);
		expect(units).toHaveLength(1);
		expect(units[0].endId).toBe("t1");
		expect(units[0].entries.map((e) => e.id)).toEqual(["u1", "a1", "t1"]);
	});

	it("a text-only assistant joins the open unit (rule 4)", () => {
		const units = partitionBranch([
			rawMessage("u1", "go"),
			toolResultMessage("t1", "out"),
			assistantTextMessage("a1", "reads fine"),
		]);
		expect(units).toHaveLength(1);
		expect(units[0].endId).toBe("a1");
		expect(units[0].entries.map((e) => e.id)).toEqual(["u1", "t1", "a1"]);
	});

	it("a toolResult never opens... except when nothing is open (glue-at-head rule)", () => {
		const units = partitionBranch([toolResultMessage("t1", "orphan result")]);
		expect(units).toHaveLength(1);
		expect(units[0].endId).toBe("t1");
	});

	it("branch_summary closes and opens; custom_message glues (AC 1 rulings)", () => {
		const units = partitionBranch([
			rawMessage("u1", "before summary"),
			branchSummary("s1", "a summary"),
			customMessage("c1", "an annotation"),
		]);
		expect(units.map((u) => u.endId)).toEqual(["u1", "c1"]);
		// The summary's unit holds the glue-attached annotation too.
		expect(units[1].entries.map((e) => e.id)).toEqual(["s1", "c1"]);
	});

	it("non-source entries (ledger records, compaction, context edits) are skipped cleanly", () => {
		const units = partitionBranch([
			rawMessage("u1", "go"),
			observationsRecordedEntry("r1", { observations: [observation("2026-05-02T10:00:00")], coversUpToId: "u1" }),
			compactionEntry("k1", { summary: "old compaction" }),
			contextEditEntry("e1", { targetId: "u1", replacement: null }),
			toolResultMessage("t1", "out"),
		]);
		expect(units).toHaveLength(1);
		expect(units[0].endId).toBe("t1");
		expect(units[0].entries.map((e) => e.id)).toEqual(["u1", "t1"]);
	});

	it("identical branch → identical unit chain, independent of any config knob (AC 8 config-immunity)", () => {
		// The partition reads only entry kinds — there is no config input to vary. Assert the
		// pure re-derivation property: partitioning the same branch twice yields deep-equal
		// chains, and appending a new boundary never moves an existing unit's end id.
		const branch = ownerSequence();
		const first = partitionBranch(branch);
		const again = partitionBranch([...branch]);
		expect(again.map((u) => ({ endId: u.endId, settled: u.settled, entries: u.entries.length }))).toEqual(
			first.map((u) => ({ endId: u.endId, settled: u.settled, entries: u.entries.length })),
		);
		const appended = partitionBranch([...branch, rawMessage("m11", "and now this")]);
		expect(appended.slice(0, 2).map((u) => u.endId)).toEqual(first.slice(0, 2).map((u) => u.endId));
		// The appended user message splits the frontier: the old frontier (m10) CLOSES and becomes
		// settled; the new frontier is the lone-user unit.
		expect(appended).toHaveLength(4);
		expect(appended[2].settled).toBe(true);
		expect(appended[3].endId).toBe("m11");
		expect(appended[3].settled).toBe(false);
	});
});

describe("settled definition (AC 3) — branch-derived", () => {
	it("a closed unit is settled by construction", () => {
		const units = partitionBranch([rawMessage("u1", "one"), rawMessage("u2", "two")]);
		expect(units[0].settled).toBe(true);
	});

	it("the frontier unit is unsettled iff it holds only user entries", () => {
		const loneUser = partitionBranch([rawMessage("u1", "one")]);
		expect(loneUser[0].settled).toBe(false);
		const finishedTurn = partitionBranch([rawMessage("u1", "one"), toolResultMessage("t1", "out")]);
		expect(finishedTurn[0].settled).toBe(true);
	});

	it("turn_end's finished turn frontier dispatches immediately; agent_start's lone-user frontier stays guarded", () => {
		// agent_start: the just-opened frontier holds only the new user message.
		const atAgentStart = partitionBranch([rawMessage("u1", "kick off")]);
		expect(atAgentStart[atAgentStart.length - 1].settled).toBe(false);
		// turn_end: the just-finished turn's frontier holds assistant content.
		const atTurnEnd = partitionBranch([
			rawMessage("u0", "kick off"),
			toolResultMessage("t0", "out"),
			rawMessage("u1", "next"),
		]);
		expect(atTurnEnd[atTurnEnd.length - 1].settled).toBe(false); // the new lone-user frontier
		expect(atTurnEnd[0].settled).toBe(true); // the finished turn
	});
});

describe("scanUnitFlags — the fold (AC 2)", () => {
	it("a unit is observed iff a recorded marker exists at its canonical end id", () => {
		const branch = [rawMessage("u1", "go"), toolResultMessage("t1", "out")];
		expect(scanUnitFlags(branch)[0].observed).toBe(false);
		const withMarker = [
			...branch,
			observationsRecordedEntry("r1", { observations: [observation("2026-05-02T10:00:00")], coversUpToId: "t1" }),
		];
		expect(scanUnitFlags(withMarker)[0].observed).toBe(true);
	});

	it("grandfathered markers at non-unit ends do NOT make units observed (AC 8 migration rule)", () => {
		const branch = [rawMessage("u1", "go"), toolResultMessage("t1", "out")];
		// A cursor-era marker whose coversUpToId is not a canonical unit end.
		const grandfathered = [
			...branch,
			observationsRecordedEntry("r1", { observations: [observation("2026-05-02T10:00:00")], coversUpToId: "mid-something" }),
		];
		const flags = scanUnitFlags(grandfathered);
		expect(flags[0].observed).toBe(false);
	});

	it("exhausted = caps hit (2 primary + 3 fallback) with no recorded marker; tier follows the counters", () => {
		const branch = [
			rawMessage("u1", "go"),
			toolResultMessage("t1", "out"),
			observationsPendingEntry("p1", { coversUpToId: "t1", outcome: "failed", primaryAttempts: 2, fallbackAttempts: 3 }),
		];
		const flags = scanUnitFlags(branch);
		expect(flags[0].tier).toBe("terminal");
		expect(flags[0].exhausted).toBe(true);
		expect(flags[0].observed).toBe(false);
		expect(flags[0].blocking).toBe(false); // exhausted does not block the compaction cut
	});

	it("under-cap pendings keep the unit dispatchable and blocking", () => {
		const branch = [
			rawMessage("u1", "go"),
			toolResultMessage("t1", "out"),
			observationsPendingEntry("p1", { coversUpToId: "t1", outcome: "failed", primaryAttempts: 1, fallbackAttempts: 0 }),
		];
		const flags = scanUnitFlags(branch);
		expect(flags[0].tier).toBe("primary");
		expect(flags[0].exhausted).toBe(false);
		expect(flags[0].blocking).toBe(true);
	});

	it("inFlight overlay marks the unit and keeps an exhausted unit blocking", () => {
		const branch = [
			rawMessage("u1", "go"),
			toolResultMessage("t1", "out"),
			observationsPendingEntry("p1", { coversUpToId: "t1", outcome: "failed", primaryAttempts: 2, fallbackAttempts: 3 }),
		];
		const inFlight = inFlightUnitIdsOf([{ unitIds: ["t1"] }]);
		const flags = scanUnitFlags(branch, inFlight);
		expect(flags[0].inFlight).toBe(true);
		expect(flags[0].blocking).toBe(true); // in-flight exhausted unit still blocks the cut
	});

	it("in-flight overlay fed from observersInFlight-shaped values keyed on unitIds lists", () => {
		expect(inFlightUnitIdsOf([])).toEqual(new Set());
		expect(inFlightUnitIdsOf([{ unitIds: ["t1"] }, { unitIds: ["t2"] }])).toEqual(new Set(["t1", "t2"]));
	});
});

describe("tiny-unit verbatim tier boundary (AC 9(g)) — threshold constant", () => {
	it("the threshold sits in the owner's 100–150 tok band", () => {
		expect(VERBATIM_UNIT_TOKEN_THRESHOLD).toBeGreaterThanOrEqual(100);
		expect(VERBATIM_UNIT_TOKEN_THRESHOLD).toBeLessThanOrEqual(150);
	});

	it("a tiny 'yep' unit is under the threshold; a real turn's unit is over it", () => {
		const tiny = partitionBranch([rawMessage("u1", "yep")]);
		expect(unitTokens(tiny[0])).toBeLessThan(VERBATIM_UNIT_TOKEN_THRESHOLD);
		const big = partitionBranch([rawMessage("u1", "x".repeat(1000))]);
		expect(unitTokens(big[0])).toBeGreaterThan(VERBATIM_UNIT_TOKEN_THRESHOLD);
	});
});

describe("grandfathered cliff records remain readable, read-only (AC 4 retention)", () => {
	it("cliff entries do not perturb the partition or the scan", () => {
		const branch = [
			rawMessage("u1", "go"),
			toolResultMessage("t1", "out"),
			observationsCliffEntry("cl1", { coversUpToId: "t1", fromId: "u1" }),
		];
		const units = partitionBranch(branch);
		expect(units).toHaveLength(1);
		const flags = scanUnitFlags(branch);
		expect(flags[0].observed).toBe(false);
		expect(flags[0].tier).toBe("primary"); // cliff alone does not exhaust — it is display state
	});
});
