import { describe, expect, it } from "vitest";

import { serializeBranchEntries, sourceEntryPlainText, truncateRecordContent, MAX_RECORD_CONTENT_CHARS } from "../src/ledger/serialize.js";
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
