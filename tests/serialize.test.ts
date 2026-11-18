import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import {
	MAX_RECORD_CONTENT_CHARS,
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
// Task e7301ed3 — tool results label + outcome only in the observer payload
// (owner decision 2026-11-18), lookahead borrow, second-reader composition.
// ---------------------------------------------------------------------------

/** A tool-result entry with the fields the renderer reads (toolName, isError, content). */
function observedToolResult(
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

describe("tool results carry no body — label + outcome only (task e7301ed3 AC 2/3/11, owner decision 2026-11-18)", () => {
	// The observer is the second reader: it records the call and its outcome, and the master's
	// own assessment. The result's output text is not part of what it is entitled to see, so no
	// body of any size, type or provenance is rendered — there is no head, no tail, no
	// truncation marker, and no placeholder to keep an image-only result from looking empty.
	// Nothing may class results by tool name, size or content kind.
	it("every tool result renders exactly its label and outcome, whatever its body or tool name", () => {
		const bodies: Array<{ what: string; content: unknown }> = [
			{ what: "one char", content: [{ type: "text", text: "x" }] },
			{ what: "50k of text", content: [{ type: "text", text: "x".repeat(50_000) }] },
			{ what: "image only", content: [{ type: "image", data: "…", mimeType: "image/png" }] },
			{ what: "mixed text and image", content: [{ type: "text", text: "screenshot follows" }, { type: "image", data: "…" }] },
			{ what: "legacy string content", content: "plain legacy string" },
			{ what: "absent content", content: null },
		];
		// Size, content kind and the tool's identity are all irrelevant: a built-in, bash and an
		// unknown/extension tool (the kind that bypasses pi's 50 KB cap) render the same line.
		for (const toolName of ["read", "bash", "fetch_url_firecrawl", "some_extension_tool"]) {
			for (const { what, content } of bodies) {
				const entry = observedToolResult("t1", "", { content, toolName });
				expect(serializeBranchEntries([entry]), `${toolName}: ${what}`).toBe(`[Tool result for ${toolName} @ ????-??-?? ??:??] (ok)`);
			}
		}
	});

	it("the outcome comes from isError: true renders (error), undefined and false render (ok)", () => {
		const text = "x";
		expect(serializeBranchEntries([observedToolResult("t1", text, { isError: true })])).toBe("[Tool result for bash @ ????-??-?? ??:??] (error)");
		expect(serializeBranchEntries([observedToolResult("t2", text)])).toBe("[Tool result for bash @ ????-??-?? ??:??] (ok)");
		expect(serializeBranchEntries([observedToolResult("t3", text, { isError: false })])).toBe("[Tool result for bash @ ????-??-?? ??:??] (ok)");
	});
});

describe("tool results carry no body — call record stays verbatim (task e7301ed3 AC 4)", () => {
	it("the [name(JSON args)] call record is the payload's only record of what the call was", () => {
		const unit = [
			rawMessage("u1", "read the file", { message: { role: "user", content: [{ type: "text", text: "read the file" }] } } as never),
			assistant("a1", { toolName: "read", args: { path: "src/auth.ts" } }),
			observedToolResult("t1", "x".repeat(7)),
		];
		const { text } = serializeSourceAddressedBranchEntries(unit);
		expect(text).toContain('[read({"path":"src/auth.ts"})]');
	});
});

// -- Lookahead borrow (task e7301ed3 design point 3 / AC 5) ---------------------------------

describe("lookahead borrow — the intervening-user-message shape", () => {
	// A result and its interpreting assistant entry split by an intervening user message:
	// unit 0 = [a0 (the call), t0 (the result)], unit 1 = [u1, a1 (the assessment)].
	function shapeA() {
		const branch = [
			assistant("a0", { text: "running the check", toolName: "bash", args: { cmd: "vitest" } }),
			observedToolResult("t0", "all tests pass"),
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
			observedToolResult("t0", "out"),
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
			observedToolResult("t0", "out"),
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
			observedToolResult("t0", "match at line 42"),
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
			observedToolResult("t0", "out"),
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
			observedToolResult("t0", "out"),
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
				observedToolResult("t0", "out"),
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
				observedToolResult("t0", "out"),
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
			observedToolResult("t0", "out"),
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
			observedToolResult("t0", "out"),
			rawMessage("u1", "next", { message: { role: "user", content: [{ type: "text", text: "next" }] } } as never),
			assistant("a1", { thinking: "later assessment" }),
		];
		const [unit0, unit1] = partitionBranch(branch as never);
		const { sourceEntryIds } = serializeSourceAddressedBranchEntries(unit0.entries, { nextUnitEntries: unit1.entries });
		expect(sourceEntryIds).toEqual(["a0", "t0"]);
	});

	it("the result's rendering does not depend on whether a borrow happened", () => {
		// One unit with a next unit to borrow from, one without: the result line is identical.
		// A borrow only adds the assessment block; it never changes how the result itself reads.
		const resultLine = (text: string): string => {
			const line = text.split("\n").find((candidate) => candidate.startsWith("[Tool result for bash @ "));
			if (!line) throw new Error(`no tool-result line in: ${text.slice(0, 200)}`);
			return line;
		};
		const branch = [
			assistant("a0", { toolName: "bash", args: {} }),
			observedToolResult("t0", "q".repeat(2_000)),
			rawMessage("u1", "next", { message: { role: "user", content: [{ type: "text", text: "next" }] } } as never),
			assistant("a1", { thinking: "assessment" }),
		];
		const units = partitionBranch(branch as never);
		const { text } = serializeSourceAddressedBranchEntries(units[0].entries, { nextUnitEntries: units[1].entries });
		const { text: bare } = serializeSourceAddressedBranchEntries(units[0].entries);
		expect(text).toContain("Borrowed from next unit");
		expect(bare).not.toContain("Borrowed");
		expect(resultLine(text)).toBe(resultLine(bare));
	});

	it("determinism: rendering the same unit against the same snapshot is byte-identical", () => {
		const branch = [
			assistant("a0", { toolName: "bash", args: {} }),
			observedToolResult("t0", "e".repeat(2_000)),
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
	it("a unit whose thinking extracted a fact from an oversized result keeps the fact verbatim", () => {
		const unit = [
			assistant("a1", {
				thinking: "The filing shows EPS $4.20 for the quarter — recording that.",
				text: "noted the earnings figure",
				toolName: "fetch_url_firecrawl",
				args: { url: "https://example.com/filing" },
			}),
			observedToolResult("t1", "x".repeat(1_500_000), { toolName: "fetch_url_firecrawl" }),
		];
		const { text } = serializeSourceAddressedBranchEntries(unit);
		// The assessment is present verbatim…
		expect(text).toContain("[thinking: The filing shows EPS $4.20 for the quarter — recording that.]");
		// …the call record is the re-derivation pointer…
		expect(text).toContain('[fetch_url_firecrawl({"url":"https://example.com/filing"})]');
		// …and the megabyte raw body does not ride along with it.
		expect(text).not.toContain("xxxx");
		expect(text.length).toBeLessThan(1_500_000);
	});
});

// -- Defensive entry shapes (adjacent gap closed by qa, task e7301ed3) ----------------------

describe("defensive entry shapes — payload assembly never throws and never emits a bare block", () => {
	// Payload assembly runs before spawn, inside the trigger: an exception here loses the whole
	// unit, and a block that renders as an empty string would become a label with nothing under
	// it. These are the shapes a real branch can carry (a malformed timestamp, a message whose
	// content is not the array pi expects, a null block, an id-less entry) and none of them was
	// exercised before.

	it("an unparsable timestamp renders the unknown stamp instead of throwing", () => {
		const entry = rawMessage("t1", "", {
			message: { role: "toolResult", toolName: "bash", content: [], isError: true, timestamp: "not-a-date" } as never,
		});
		expect(serializeBranchEntries([entry])).toBe("[Tool result for bash @ ????-??-?? ??:??] (error)");
	});

	it("an assistant entry with no renderable content is skipped, not rendered as a bare label", () => {
		const emptyString = rawMessage("a1", "", { message: { role: "assistant", content: "" } as never });
		const emptyArray = rawMessage("a2", "", { message: { role: "assistant", content: [] } as never });
		expect(serializeBranchEntries([emptyString, emptyArray])).toBe("");
	});

	it("content that is not the expected array renders the placeholder instead of throwing", () => {
		const numeric = rawMessage("a1", "", { message: { role: "assistant", content: 42 } as never });
		expect(serializeBranchEntries([numeric])).toBe("[Assistant @ ????-??-?? ??:??]: [non-text content omitted]");
	});

	it("a null block and a nameless tool call are placeholders while a named call record survives", () => {
		const mixed = rawMessage("a1", "", {
			message: {
				role: "assistant",
				content: [null, { type: "toolCall", name: 42, arguments: {} }, { type: "toolCall", name: "read", arguments: { path: "a.ts" } }],
			} as never,
		});
		const rendered = serializeBranchEntries([mixed]);
		expect(rendered.match(/\[non-text content omitted\]/g)).toHaveLength(2);
		expect(rendered).toContain('[read({"path":"a.ts"})]');

		// A tool call with no arguments object at all is still a call record: `{}`, not a throw.
		const noArgs = rawMessage("a2", "", {
			message: { role: "assistant", content: [{ type: "toolCall", name: "bash" }] } as never,
		});
		expect(serializeBranchEntries([noArgs])).toBe("[Assistant @ ????-??-?? ??:??]: [bash({})]");
	});

	it("the verbatim tier's text extraction survives null, non-array and absent content", () => {
		const toolResult = (content: unknown) =>
			rawMessage("t1", "", { message: { role: "toolResult", toolName: "bash", content } as never });
		expect(sourceEntryPlainText(toolResult(null))).toBe("");
		expect(sourceEntryPlainText(toolResult(42))).toBe("");
		expect(sourceEntryPlainText(toolResult("plain text"))).toBe("plain text");
	});

	it("a custom message's string and unusable content both render without throwing", () => {
		expect(sourceEntryPlainText({ type: "custom_message", content: "custom text" })).toBe("custom text");
		expect(sourceEntryPlainText({ type: "custom_message", content: 42 })).toBe("");
		expect(serializeBranchEntries([{ type: "custom_message", customType: "hook", content: 42 }])).toBe(
			"[Custom (hook) @ ????-??-?? ??:??]: ",
		);
	});

	it("a branch summary whose summary is not a string contributes nothing", () => {
		expect(serializeBranchEntries([{ type: "branch_summary", summary: 42 }])).toBe("");
		expect(sourceEntryPlainText({ type: "branch_summary", summary: 42 })).toBe("");
	});

	it("source-addressed serialization skips what it cannot address or render", () => {
		const { text, sourceEntryIds } = serializeSourceAddressedBranchEntries([
			// Renderable, but no id to address it by.
			{ type: "custom_message", customType: "hook", content: "addressed by nobody" },
			// Addressed, but renders empty.
			{ type: "message", id: "a1", message: { role: "assistant", content: [] } as never },
			// Addressed, but not a source kind.
			{ type: "settings_snapshot", id: "z1" },
			// The two source kinds that are neither a plain message nor a tool result.
			{ type: "custom_message", id: "c1", customType: "hook", content: "custom line" },
			{ type: "branch_summary", id: "b1", summary: "summarised away" },
			{ type: "message", id: "u1", message: { role: "user", content: [{ type: "text", text: "user line" }] } as never },
		]);
		expect(sourceEntryIds).toEqual(["c1", "b1", "u1"]);
		expect(text).toContain("custom line");
		expect(text).toContain("summarised away");
		expect(text).toContain("user line");
		expect(text).not.toContain("addressed by nobody");
		expect(text).not.toContain("z1");
	});

	it("the borrow skips a next-unit assistant entry whose content is a string or not an array", () => {
		const branchFor = (content: unknown) => [
			assistant("a0", { toolName: "bash", args: {} }),
			observedToolResult("t0", "out"),
			rawMessage("u1", "next", { message: { role: "user", content: [{ type: "text", text: "next" }] } as never }),
			rawMessage("a1", "", { message: { role: "assistant", content } as never }),
		];
		for (const content of ["plain string content", 42]) {
			const [unit0, unit1] = partitionBranch(branchFor(content) as never);
			const { text } = serializeSourceAddressedBranchEntries(unit0.entries, { nextUnitEntries: unit1.entries });
			expect(text).not.toContain("Borrowed");
		}
	});
});
