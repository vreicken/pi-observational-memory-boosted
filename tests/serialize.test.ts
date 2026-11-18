import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import {
	MAX_RECORD_CONTENT_CHARS,
	OBSERVER_STUB_HEAD_CHARS,
	OBSERVER_STUB_TAIL_CHARS,
	OBSERVER_STUB_THRESHOLD_CHARS,
	nowTimestamp,
	serializeBranchEntries,
	serializeSourceAddressedBranchEntries,
	sourceEntryPlainText,
	truncateRecordContent,
} from "../src/ledger/serialize.js";
import { partitionBranch } from "../src/ledger/partition.js";
import {
	branchSummary,
	compactionEntry,
	customMessage,
	rawMessage,
	textCustomMessage,
	toolResultMessage,
} from "./fixtures/session.js";

/**
 * The serializers behind the tiny-unit verbatim tier (task 6090069b AC 5): the verbatim
 * observation's content is only as good as `sourceEntryPlainText`'s per-kind rendering, and
 * the observer payload is built by `serializeBranchEntries`. Both were previously exercised
 * only indirectly; the custom_message / branch_summary kinds had no assertions at all.
 */

describe("sourceEntryPlainText — raw text per source kind (no timestamp wrapper, no thinking)", () => {
	it("renders a user message's text", () => {
		expect(sourceEntryPlainText(rawMessage("u1", "hello there"))).toBe("hello there");
	});

	it("renders a tool result's text", () => {
		expect(sourceEntryPlainText(toolResultMessage("t1", "exit 0"))).toBe("exit 0");
	});

	it("renders an assistant message with thinking dropped and tool calls as placeholders", () => {
		const entry = rawMessage("a1", "", {
			message: {
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "private deliberation" },
					{ type: "text", text: "reading the file" },
					{ type: "toolCall", name: "bash", arguments: { cmd: "ls" } },
				],
			},
		});
		// The privacy guarantee: thinking text never reaches the serialized content; tool calls
		// are placeholders. The excluded thinking block contributes nothing — no placeholder
		// either — so the text and tool-call placeholder follow each other directly.
		const text = sourceEntryPlainText(entry);
		expect(text).not.toContain("private deliberation");
		expect(text).toContain("reading the file");
		expect(text).toContain('[bash({"cmd":"ls"})]');
		expect(text).toBe('reading the file [bash({"cmd":"ls"})]');
	});

	it("contributes no placeholder for an assistant entry containing ONLY a thinking block", () => {
		const entry = rawMessage("a2", "", {
			message: {
				role: "assistant",
				content: [{ type: "thinking", thinking: "private deliberation" }],
			},
		});
		expect(sourceEntryPlainText(entry)).toBe("");
	});

	it("renders custom_message text from string and block content", () => {
		expect(sourceEntryPlainText(textCustomMessage("c1", "a side note"))).toBe("a side note");
		expect(
			sourceEntryPlainText(
				customMessage("c2", [
					{ type: "text", text: "first" },
					{ type: "text", text: "second" },
					{ type: "image", data: "…" },
				]),
			),
		).toBe("first second");
	});

	it("renders a branch summary's summary", () => {
		expect(sourceEntryPlainText(branchSummary("s1", "the prior branch, summarized"))).toBe("the prior branch, summarized");
	});

	it("returns an empty string for a non-source entry (defensive fallback)", () => {
		expect(sourceEntryPlainText(compactionEntry("k1"))).toBe("");
	});

	it("truncates oversized record content with an explicit dropped-char count (claim honesty)", () => {
		const short = "x".repeat(MAX_RECORD_CONTENT_CHARS);
		expect(truncateRecordContent(short)).toBe(short);
		const long = "x".repeat(MAX_RECORD_CONTENT_CHARS + 25);
		const truncated = truncateRecordContent(long);
		expect(truncated.startsWith(short)).toBe(true);
		expect(truncated).toContain("[truncated 25 chars]");
	});
});

describe("serializeBranchEntries — per-kind block rendering", () => {
	it("renders custom_message and branch_summary blocks with their labels", () => {
		const text = serializeBranchEntries([
			textCustomMessage("c1", "a side note", { timestamp: "2026-05-02T10:00:00.000Z" }),
			branchSummary("s1", "summarized", { timestamp: "2026-05-02T10:00:00.000Z" }),
		]);
		expect(text).toContain("[Custom @ ");
		expect(text).toContain("]: a side note");
		expect(text).toContain("[Branch summary @ ");
		expect(text).toContain("]: summarized");
	});

	it("names a custom_message's customType in its label", () => {
		const text = serializeBranchEntries([customMessage("c1", "tagged", { customType: "om-note" })]);
		expect(text).toContain("[Custom (om-note) @ ");
	});

	it("renders a message entry through the conversation serializer", () => {
		const text = serializeBranchEntries([rawMessage("u1", "hello")]);
		expect(text).toContain("[User @ ");
		expect(text).toContain("]: hello");
	});

	it("renders a custom_message's block content and an assistant's thinking/unknown blocks", () => {
		const custom = serializeBranchEntries([customMessage("c1", [{ type: "text", text: "block note" }])]);
		expect(custom).toContain("]: block note");

		// serializeConversation is the one path that INCLUDES thinking (private deliberation is
		// kept for the observer payload); unknown and malformed blocks become placeholders.
		const assistant = serializeBranchEntries([
			rawMessage("a1", "", {
				message: {
					role: "assistant",
					content: [{ type: "thinking", thinking: "deliberation" }, null, { type: "image", data: "…" }, { type: "text", text: "answer" }],
				},
			}),
		]);
		expect(assistant).toContain("[thinking: deliberation]");
		expect(assistant).toContain("answer");
		expect(assistant.match(/\[non-text content omitted\]/g)).toHaveLength(2);
	});
});

describe("UTC timestamp rendering — chunk labels and run headers (task 0fcf0468 AC 1)", () => {
	// The chunk labels ("[User @ …]:") are what the observer model copies into its observation
	// timestamps, and ids.ts interprets a copied stamp as UTC. A regression to local getters
	// would split the frame again with every id test still green, so pin the rendered strings in
	// a NON-UTC zone — a binary serializing in UTC would otherwise pass a local-vs-UTC test by
	// accident on a UTC host.
	const originalTz = process.env.TZ;
	beforeAll(() => {
		process.env.TZ = "America/New_York";
	});
	afterAll(() => {
		if (originalTz === undefined) delete process.env.TZ;
		else process.env.TZ = originalTz;
	});

	it("renders a message label from the entry's UTC clock, not the machine's local clock", () => {
		// 14:30Z is 10:30 in America/New_York (EDT): a local rendering would read 10:30.
		// A message entry is rendered through serializeConversation, which reads the Message's own
		// timestamp (the entry-level timestamp drives only the custom/branch-summary labels).
		// The guard below fails loudly if the zone override did not take effect, so the label
		// assertion can never pass vacuously against a UTC host clock.
		expect(new Date("2026-06-25T14:30:00Z").getHours()).not.toBe(14);
		const text = serializeBranchEntries([
			rawMessage("u1", "hello", {
				message: { role: "user", content: [{ type: "text", text: "hello" }], timestamp: "2026-06-25T14:30:00.000Z" },
			}),
		]);
		expect(text).toContain("[User @ 2026-06-25 14:30]");
	});

	it("renders nowTimestamp() (the run header / verbatim-tier stamp) in UTC", () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-06-25T14:30:00Z"));
		try {
			expect(nowTimestamp()).toBe("2026-06-25 14:30");
		} finally {
			vi.useRealTimers();
		}
	});
});

// ---------------------------------------------------------------------------
// Task e7301ed3 — uniform tool-result stubs in the observer payload,
// lookahead borrow, second-reader composition.
// ---------------------------------------------------------------------------

/** A tool-result entry with the fields the stub renderer reads (toolName, isError, content). */
function stubResult(
	id: string,
	text: string,
	opts: { toolName?: string; isError?: boolean; content?: unknown; timestamp?: string } = {},
): ReturnType<typeof toolResultMessage> {
	const message: Record<string, unknown> = {
		role: "toolResult",
		toolName: opts.toolName ?? "bash",
		content: opts.content ?? [{ type: "text", text }],
	};
	if (opts.isError !== undefined) message.isError = opts.isError;
	return toolResultMessage(id, text, { ...(opts.timestamp ? { timestamp: opts.timestamp } : {}), message: message as never });
}

/** An assistant entry with thinking (and optionally text / a tool call). */
function assistant(id: string, opts: { thinking?: string; text?: string; toolName?: string; args?: unknown; timestamp?: string } = {}): ReturnType<typeof rawMessage> {
	const content: unknown[] = [];
	if (opts.thinking !== undefined) content.push({ type: "thinking", thinking: opts.thinking });
	if (opts.text !== undefined) content.push({ type: "text", text: opts.text });
	if (opts.toolName !== undefined) content.push({ type: "toolCall", id: `${id}-call`, name: opts.toolName, arguments: opts.args ?? {} });
	return rawMessage(id, "", {
		...(opts.timestamp ? { timestamp: opts.timestamp } : {}),
		message: { role: "assistant", content } as never,
	});
}

/** The body of a serialized tool-result line, after its label and optional status. */
function toolResultBodyOf(line: string): string {
	const match = line.match(/\] (?:\(ok\)|\(error\))?: (.*)$/s) ?? line.match(/\]: (.*)$/s);
	if (!match) throw new Error(`not a tool-result line: ${line.slice(0, 120)}`);
	return match[1];
}

describe("tool-result stub — threshold mechanics (task e7301ed3 AC 2)", () => {
	it("a result at the threshold−1 renders byte-identically to today (no stub, no status)", () => {
		const size = OBSERVER_STUB_THRESHOLD_CHARS - 1;
		const text = "x".repeat(size);
		const entry = stubResult("t1", text);
		expect(serializeBranchEntries([entry])).toBe(`[Tool result for bash @ ????-??-?? ??:??]: ${text}`);
	});

	it("a result AT the threshold renders byte-identically (≤ threshold is verbatim)", () => {
		const text = "x".repeat(OBSERVER_STUB_THRESHOLD_CHARS);
		const entry = stubResult("t1", text);
		const rendered = serializeBranchEntries([entry]);
		expect(rendered).toBe(`[Tool result for bash @ ????-??-?? ??:??]: ${text}`);
		expect(rendered.length).toBe(`[Tool result for bash @ ????-??-?? ??:??]: `.length + OBSERVER_STUB_THRESHOLD_CHARS);
	});

	it("a result at threshold+1 is stubbed: intact label, ok status, head, marker with the correct N, tail", () => {
		const text = "x".repeat(OBSERVER_STUB_THRESHOLD_CHARS + 1);
		const entry = stubResult("t1", text);
		const rendered = serializeBranchEntries([entry]);
		expect(rendered).toMatch(/^\[Tool result for bash @ \?\?\?\?-\?\?-\?\? \?\?:\?\?\] \(ok\): /);
		expect(rendered).toContain(` … [truncated 51 chars] … `);
		// Head = the first HEAD chars, tail = the last TAIL chars, in order, exactly once.
		const body = toolResultBodyOf(rendered);
		expect(body.startsWith("x".repeat(OBSERVER_STUB_HEAD_CHARS))).toBe(true);
		expect(body.endsWith("x".repeat(OBSERVER_STUB_TAIL_CHARS))).toBe(true);
		expect(rendered.match(/truncated/g)).toHaveLength(1);
		// A stub is never larger than its original body.
		expect(body.length).toBeLessThan(text.length);
	});

	it("the status comes from isError: error results render (error), undefined isError renders ok", () => {
		const text = "x".repeat(OBSERVER_STUB_THRESHOLD_CHARS + 10);
		const error = serializeBranchEntries([stubResult("t1", text, { isError: true })]);
		expect(error).toContain("] (error): ");
		const defaulted = serializeBranchEntries([stubResult("t2", text)]);
		expect(defaulted).toContain("] (ok): ");
		const ok = serializeBranchEntries([stubResult("t3", text, { isError: false })]);
		expect(ok).toContain("] (ok): ");
	});

	it("the stub is never longer than its original at threshold−1, threshold and threshold+1", () => {
		for (const size of [OBSERVER_STUB_THRESHOLD_CHARS - 1, OBSERVER_STUB_THRESHOLD_CHARS, OBSERVER_STUB_THRESHOLD_CHARS + 1]) {
			const text = "x".repeat(size);
			const rendered = serializeBranchEntries([stubResult("t1", text)]);
			const body = toolResultBodyOf(rendered);
			// Under the threshold the body IS the original; at +1 the stub is strictly smaller.
			expect(body.length).toBeLessThanOrEqual(text.length);
		}
	});

	it("legacy string content survives both the verbatim and the stub path", () => {
		const entry = toolResultMessage("t1", "", { message: { role: "toolResult", toolName: "bash", content: "plain legacy string" } as never });
		expect(serializeBranchEntries([entry])).toBe("[Tool result for bash @ ????-??-?? ??:??]: plain legacy string");

		const big = toolResultMessage("t2", "", {
			message: { role: "toolResult", toolName: "bash", content: "y".repeat(OBSERVER_STUB_THRESHOLD_CHARS + 5) } as never,
		});
		const rendered = serializeBranchEntries([big]);
		expect(rendered).toContain("] (ok): ");
		expect(rendered).toContain(" … [truncated 55 chars] … ");
	});
});

describe("tool-result stub — the uniform policy (task e7301ed3 AC 3)", () => {
	it("the owner-fixed head/tail pair is exactly 2000/500 chars", () => {
		// AC 3 names the defaults; without this pin a quiet constant drift would still pass
		// every other stub test (they are all computed from the exported constants).
		expect(OBSERVER_STUB_HEAD_CHARS).toBe(2000);
		expect(OBSERVER_STUB_TAIL_CHARS).toBe(500);
	});

	it("a built-in tool, bash, and an unknown/extension tool stub identically apart from the label", () => {
		const body = "z".repeat(OBSERVER_STUB_THRESHOLD_CHARS + 100);
		const bodies = ["read", "bash", "fetch_url_firecrawl"].map((toolName) => {
			const rendered = serializeBranchEntries([stubResult("t1", body, { toolName })]);
			expect(rendered).toMatch(new RegExp(`^\\[Tool result for ${toolName} @ `));
			return toolResultBodyOf(rendered);
		});
		// One HEAD/TAIL constant pair, no tool-name lookup anywhere in the stub path: the
		// bodies (head + marker + tail) are identical for every tool name.
		expect(bodies[0]).toBe(bodies[1]);
		expect(bodies[1]).toBe(bodies[2]);
		expect(bodies[0]).toContain(" … [truncated 150 chars] … ");
	});
});

describe("tool-result stub — call record stays verbatim (task e7301ed3 AC 4)", () => {
	it("a stubbed result's payload still carries the verbatim [name(JSON args)] call record", () => {
		const unit = [
			rawMessage("u1", "read the file", { message: { role: "user", content: [{ type: "text", text: "read the file" }] } } as never),
			assistant("a1", { toolName: "read", args: { path: "src/auth.ts" } }),
			stubResult("t1", "x".repeat(OBSERVER_STUB_THRESHOLD_CHARS + 7)),
		];
		const { text } = serializeSourceAddressedBranchEntries(unit);
		expect(text).toContain('[read({"path":"src/auth.ts"})]');
		expect(text).toContain(" … [truncated 57 chars] … ");
	});
});

describe("tool-result stub — non-text content placeholders (task e7301ed3 AC 11)", () => {
	it("an image-only tool result renders its label plus the placeholder — never an empty body", () => {
		const entry = stubResult("t1", "", { content: [{ type: "image", data: "…", mimeType: "image/png" }] });
		const rendered = serializeBranchEntries([entry]);
		expect(rendered).toBe("[Tool result for bash @ ????-??-?? ??:??]: [non-text content omitted]");
	});

	it("a mixed text+image result renders its text plus the placeholder", () => {
		const entry = stubResult("t1", "", {
			content: [{ type: "text", text: "screenshot follows" }, { type: "image", data: "…" }],
		});
		const rendered = serializeBranchEntries([entry]);
		expect(rendered).toContain("screenshot follows");
		expect(rendered).toContain("[non-text content omitted]");
		expect(toolResultBodyOf(rendered)).toBe("screenshot follows\n[non-text content omitted]");
	});

	it("placeholder mass counts toward the stub threshold (oversized placeholders stub too)", () => {
		// The rendered length is measured AFTER placeholder substitution.
		const entry = stubResult("t1", "", { content: [{ type: "text", text: "y".repeat(OBSERVER_STUB_THRESHOLD_CHARS + 3) }, { type: "image", data: "…" }] });
		const rendered = serializeBranchEntries([entry]);
		expect(rendered).toContain("] (ok): ");
		expect(rendered).toContain(" … [truncated 80 chars] … ");
	});
});

// -- Lookahead borrow (task e7301ed3 design point 3 / AC 5) ---------------------------------

describe("lookahead borrow — the intervening-user-message shape", () => {
	// A result and its interpreting assistant entry split by an intervening user message:
	// unit 0 = [a0 (the call), t0 (the result)], unit 1 = [u1, a1 (the assessment)].
	function shapeA() {
		const branch = [
			assistant("a0", { text: "running the check", toolName: "bash", args: { cmd: "vitest" } }),
			stubResult("t0", "all tests pass"),
			rawMessage("u1", "thanks — now the docs?", { message: { role: "user", content: [{ type: "text", text: "thanks — now the docs?" }] } } as never),
			assistant("a1", { thinking: "the tests passed, so the login handler works; next docs", text: "moving to the docs" }),
		];
		return partitionBranch(branch as never);
	}

	it("borrows the next unit's first assistant entry's thinking, visibly labelled", () => {
		const [unit0, unit1] = shapeA();
		const { text } = serializeSourceAddressedBranchEntries(unit0.entries, { nextUnitEntries: unit1.entries });
		expect(text).toContain("[Borrowed from next unit — assistant assessment @ ");
		expect(text).toContain("[thinking: the tests passed, so the login handler works; next docs]");
	});

	it("borrows the text blocks when the assistant entry carries no thinking", () => {
		const branch = [
			assistant("a0", { toolName: "bash", args: {} }),
			stubResult("t0", "out"),
			rawMessage("u1", "next", { message: { role: "user", content: [{ type: "text", text: "next" }] } } as never),
			assistant("a1", { text: "the command output was clean" }),
		];
		const [unit0, unit1] = partitionBranch(branch as never);
		const { text } = serializeSourceAddressedBranchEntries(unit0.entries, { nextUnitEntries: unit1.entries });
		expect(text).toContain("[Borrowed from next unit — assistant assessment @ ");
		expect(text).toContain("the command output was clean");
		expect(text).not.toContain("[thinking:");
	});

	it("the borrowed block carries the ASSESSMENT's own UTC timestamp", () => {
		const branch = [
			assistant("a0", { toolName: "bash", args: {} }),
			stubResult("t0", "out"),
			rawMessage("u1", "next", { message: { role: "user", content: [{ type: "text", text: "next" }] } } as never),
			assistant("a1", { thinking: "looks good", timestamp: "2026-06-25T14:30:00.000Z" }),
		];
		const [unit0, unit1] = partitionBranch(branch as never);
		const { text } = serializeSourceAddressedBranchEntries(unit0.entries, { nextUnitEntries: unit1.entries });
		expect(text).toContain("[Borrowed from next unit — assistant assessment @ 2026-06-25 14:30]:");
	});
});

describe("lookahead borrow — the branch_summary shape", () => {
	it("borrows across a branch_summary boundary too", () => {
		const branch = [
			assistant("a0", { toolName: "grep", args: {} }),
			stubResult("t0", "match at line 42"),
			branchSummary("s1", "prior branch summarized"),
			assistant("a1", { thinking: "the grep hit confirms the symbol lives in the ledger module" }),
		];
		const units = partitionBranch(branch as never);
		expect(units).toHaveLength(2);
		const { text } = serializeSourceAddressedBranchEntries(units[0].entries, { nextUnitEntries: units[1].entries });
		expect(text).toContain("[Borrowed from next unit — assistant assessment @ ");
		expect(text).toContain("[thinking: the grep hit confirms the symbol lives in the ledger module]");
	});
});

describe("lookahead borrow — no-borrow conditions (task e7301ed3 AC 5)", () => {
	function unitEndingOnResult(opts: { nextUnit?: ReturnType<typeof rawMessage>[] } = {}) {
		const branch = [
			assistant("a0", { toolName: "bash", args: {} }),
			stubResult("t0", "out"),
			...(opts.nextUnit ?? []),
		];
		const units = partitionBranch(branch as never);
		return { unit0: units[0], unit1: units[1] };
	}

	it("no borrow when there is no next unit (or the option is omitted — the suppress hook)", () => {
		const { unit0 } = unitEndingOnResult();
		const suppressed = serializeSourceAddressedBranchEntries(unit0.entries);
		expect(suppressed.text).not.toContain("Borrowed");
		const explicitUndefined = serializeSourceAddressedBranchEntries(unit0.entries, { nextUnitEntries: undefined });
		expect(explicitUndefined.text).toBe(suppressed.text);
	});

	it("no borrow when the next unit holds no assistant entry", () => {
		const { unit0, unit1 } = unitEndingOnResult({
			nextUnit: [rawMessage("u1", "a user reply only", { message: { role: "user", content: [{ type: "text", text: "a user reply only" }] } } as never)],
		});
		const { text } = serializeSourceAddressedBranchEntries(unit0.entries, { nextUnitEntries: unit1?.entries });
		expect(text).not.toContain("Borrowed");
	});

	it("no borrow when the result is already followed by assistant content in its own unit", () => {
		const branch = [
			rawMessage("u1", "do it", { message: { role: "user", content: [{ type: "text", text: "do it" }] } } as never),
			assistant("a0", { toolName: "bash", args: {} }),
			stubResult("t0", "out"),
			assistant("a1", { thinking: "the interpretation lives in the SAME unit" }),
			rawMessage("u2", "next turn", { message: { role: "user", content: [{ type: "text", text: "next turn" }] } } as never),
			assistant("a2", { thinking: "unrelated later assessment" }),
		];
		const units = partitionBranch(branch as never);
		// Unit 0 = [u1, a0, t0, a1] — the result is interpreted in-unit.
		const { text } = serializeSourceAddressedBranchEntries(units[0].entries, { nextUnitEntries: units[1]?.entries });
		expect(text).not.toContain("Borrowed");
	});

	it("blank thinking borrows nothing (no text fallback)", () => {
		// The rule is "is the thinking text blank?", so every way of being blank behaves the
		// same: an empty string, whitespace only, or a block whose text an extension blanked.
		for (const blank of ["", "   ", "\n\t"]) {
			const branch = [
				assistant("a0", { toolName: "bash", args: {} }),
				stubResult("t0", "out"),
				rawMessage("u1", "next", { message: { role: "user", content: [{ type: "text", text: "next" }] } } as never),
				assistant("a1", { thinking: blank, text: "the withheld assessment's text" }),
			];
			const [unit0, unit1] = partitionBranch(branch as never);
			const { text } = serializeSourceAddressedBranchEntries(unit0.entries, { nextUnitEntries: unit1.entries });
			expect(text).not.toContain("Borrowed");
			expect(text).not.toContain("the withheld assessment's text");
		}
	});

	it("non-blank thinking text is borrowed verbatim, whatever it says", () => {
		// The borrow is the text, not a judgement about the text: it is copied as it stands even
		// when the text is a placeholder someone else substituted (a provider's redaction, an
		// extension rewriting or restoring blocks), and unknown extra fields on the block are
		// irrelevant. No branch here may depend on where the string came from.
		for (const thinking of ["the build failed at src/auth.ts:47", "[Reasoning redacted]"]) {
			const branch = [
				assistant("a0", { toolName: "bash", args: {} }),
				stubResult("t0", "out"),
				rawMessage("u1", "next", { message: { role: "user", content: [{ type: "text", text: "next" }] } } as never),
				rawMessage("a1", "", {
					message: {
						role: "assistant",
						content: [{ type: "thinking", thinking, someThirdPartyField: "irrelevant" }],
					},
				} as never),
			];
			const [unit0, unit1] = partitionBranch(branch as never);
			const { text } = serializeSourceAddressedBranchEntries(unit0.entries, { nextUnitEntries: unit1.entries });
			expect(text).toContain("[Borrowed from next unit — assistant assessment @ ");
			expect(text).toContain(`[thinking: ${thinking}]`);
		}
	});

	it("a borrow borrows nothing when the next unit's first assistant entry is empty", () => {
		const branch = [
			assistant("a0", { toolName: "bash", args: {} }),
			stubResult("t0", "out"),
			rawMessage("u1", "next", { message: { role: "user", content: [{ type: "text", text: "next" }] } } as never),
			assistant("a1", {}),
		];
		const [unit0, unit1] = partitionBranch(branch as never);
		const { text } = serializeSourceAddressedBranchEntries(unit0.entries, { nextUnitEntries: unit1.entries });
		expect(text).not.toContain("Borrowed");
	});
});

describe("lookahead borrow — bookkeeping hygiene (task e7301ed3 AC 5/6/7)", () => {
	it("borrows do not join sourceEntryIds: the payload's ids stay the unit's own", () => {
		const branch = [
			assistant("a0", { toolName: "bash", args: {} }),
			stubResult("t0", "out"),
			rawMessage("u1", "next", { message: { role: "user", content: [{ type: "text", text: "next" }] } } as never),
			assistant("a1", { thinking: "later assessment" }),
		];
		const [unit0, unit1] = partitionBranch(branch as never);
		const { sourceEntryIds } = serializeSourceAddressedBranchEntries(unit0.entries, { nextUnitEntries: unit1.entries });
		expect(sourceEntryIds).toEqual(["a0", "t0"]);
	});

	it("stubbing applies whether or not a borrow happens", () => {
		const oversized = "q".repeat(OBSERVER_STUB_THRESHOLD_CHARS + 20);
		const withBorrow = [
			assistant("a0", { toolName: "bash", args: {} }),
			stubResult("t0", oversized),
			rawMessage("u1", "next", { message: { role: "user", content: [{ type: "text", text: "next" }] } } as never),
			assistant("a1", { thinking: "assessment" }),
		];
		const units = partitionBranch(withBorrow as never);
		const { text } = serializeSourceAddressedBranchEntries(units[0].entries, { nextUnitEntries: units[1].entries });
		expect(text).toContain(" … [truncated 70 chars] … ");
		expect(text).toContain("Borrowed from next unit");

		const withoutBorrow = [
			assistant("a0", { toolName: "bash", args: {} }),
			stubResult("t0", oversized),
		];
		const alone = partitionBranch(withoutBorrow as never);
		const { text: bare } = serializeSourceAddressedBranchEntries(alone[0].entries);
		expect(bare).toContain(" … [truncated 70 chars] … ");
		expect(bare).not.toContain("Borrowed");
	});

	it("determinism: rendering the same unit against the same snapshot is byte-identical", () => {
		const branch = [
			assistant("a0", { toolName: "bash", args: {} }),
			stubResult("t0", "e".repeat(OBSERVER_STUB_THRESHOLD_CHARS + 2)),
			rawMessage("u1", "next", { message: { role: "user", content: [{ type: "text", text: "next" }] } } as never),
			assistant("a1", { thinking: "assessment" }),
		];
		const units = partitionBranch(branch as never);
		const first = serializeSourceAddressedBranchEntries(units[0].entries, { nextUnitEntries: units[1].entries });
		const second = serializeSourceAddressedBranchEntries(units[0].entries, { nextUnitEntries: units[1].entries });
		expect(second).toEqual(first);
	});
});

// -- Second-reader composition (task e7301ed3 AC 10) ----------------------------------------

describe("second-reader composition — the master's assessment survives, the raw mass does not", () => {
	it("a unit whose thinking extracted a fact from an oversized stubbed result keeps the fact verbatim while the result is stubbed", () => {
		const unit = [
			assistant("a1", {
				thinking: "The filing shows EPS $4.20 for the quarter — recording that.",
				text: "noted the earnings figure",
				toolName: "fetch_url_firecrawl",
				args: { url: "https://example.com/filing" },
			}),
			stubResult("t1", "x".repeat(1_500_000), { toolName: "fetch_url_firecrawl" }),
		];
		const { text } = serializeSourceAddressedBranchEntries(unit);
		// The assessment is present verbatim…
		expect(text).toContain("[thinking: The filing shows EPS $4.20 for the quarter — recording that.]");
		// …the call record is the re-derivation pointer…
		expect(text).toContain('[fetch_url_firecrawl({"url":"https://example.com/filing"})]');
		// …and the megabyte raw body is a stub, not a memory burden.
		expect(text).toContain("] (ok): ");
		expect(text).toContain(" … [truncated 1497500 chars] … ");
		expect(text.length).toBeLessThan(1_500_000);
	});
});
