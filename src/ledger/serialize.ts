import type { Message, TextContent, ToolResultMessage } from "@earendil-works/pi-ai";

function pad(n: number): string {
	return n.toString().padStart(2, "0");
}

// UTC, minute precision — these strings are the chunk labels ("[User @ …]:") the observer model
// copies verbatim into observation timestamps, and the "Current UTC time:" run headers. They must
// stay UTC so the copied stamps match the UTC observation-id regime (decision 2026-11-13).
function fmtUtc(d: Date): string {
	return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}

function formatTimestamp(v: number | string | undefined): string {
	if (v === undefined) return "????-??-?? ??:??";
	const d = new Date(v);
	return Number.isNaN(d.getTime()) ? "????-??-?? ??:??" : fmtUtc(d);
}

/** "YYYY-MM-DD HH:MM" in UTC — run headers and the verbatim-tier model stamp. */
export function nowTimestamp(): string {
	return fmtUtc(new Date());
}

export const MAX_RECORD_CONTENT_CHARS = 10_000;

// -----------------------------------------------------------------------------
// Observer-payload tool-result stub (task e7301ed3) — payload layer ONLY.
//
// The master never sees the observer payload: renderSummary injects journey + memory map
// + observation lines, never this text. Stubs here are therefore a VIEW, not a data loss:
// the durable branch keeps full results, and the verbatim call record (`[name(JSON args)]`)
// stays the re-derivation pointer. The policy is uniform and owner-fixed: ONE head/tail
// pair for every tool, no tool-name classification and no exemption for unknown or
// extension tools (extension tools bypass pi's built-in 50 KB cap and are where megabyte
// results come from). Who decides what mattered is the master's job — the observer is the
// second reader — so a stub never denies the observer raw output it was entitled to re-mine.
// -----------------------------------------------------------------------------

/** Head of an oversized tool result kept in the stub. */
export const OBSERVER_STUB_HEAD_CHARS = 2_000;
/** Tail of an oversized tool result kept in the stub. */
export const OBSERVER_STUB_TAIL_CHARS = 500;

// Fixed format overhead of the stub beyond head+tail: the " … [truncated N chars] … "
// separators and marker (24 chars) plus generous slack for the digit count of N at absurd
// sizes. The slack is what makes "a stub is never larger than its original" provable
// without measuring: stub length ≤ HEAD+TAIL+OVERHEAD < original ≥ threshold+1.
const STUB_FORMAT_OVERHEAD_CHARS = 50;

/** Rendered length above which a tool result is stubbed (derived — not a config knob). */
export const OBSERVER_STUB_THRESHOLD_CHARS =
	OBSERVER_STUB_HEAD_CHARS + OBSERVER_STUB_TAIL_CHARS + STUB_FORMAT_OVERHEAD_CHARS;

/**
 * The plain text of a tool-result body for the observer payload, with non-text blocks
 * rendered as explicit placeholders (consistent with the assistant-side
 * "[non-text content omitted]"): an image-only result must never read as "the tool
 * returned nothing". Legacy string content (pure text) passes through unchanged.
 */
function toolResultBodyText(content: unknown): string {
	if (content == null) return "";
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "[non-text content omitted]";
	const parts: string[] = [];
	for (const block of content as Array<Record<string, unknown>>) {
		if (block?.type === "text" && typeof block.text === "string") {
			parts.push(block.text);
			continue;
		}
		parts.push("[non-text content omitted]");
	}
	return parts.join("\n");
}

/**
 * Stub body for an oversized result: status is carried on the label (see the tool-result
 * branch of `serializeConversation`); the body is head + explicit truncation marker + tail.
 * The dropped count N is the mass between the kept head and the kept tail — the marker's
 * honesty is the point: a truncation is a truncation, never a silent absence.
 */
function stubToolResultBody(rendered: string): string {
	const head = rendered.slice(0, OBSERVER_STUB_HEAD_CHARS);
	const tail = rendered.slice(-OBSERVER_STUB_TAIL_CHARS);
	const dropped = rendered.length - OBSERVER_STUB_HEAD_CHARS - OBSERVER_STUB_TAIL_CHARS;
	const stub = `${head} … [truncated ${dropped} chars] … ${tail}`;
	// Defensive floor: a stub must never be larger than what it replaces.
	return stub.length < rendered.length ? stub : rendered;
}

export function truncateRecordContent(content: string): string {
	if (content.length <= MAX_RECORD_CONTENT_CHARS) return content;
	const head = content.slice(0, MAX_RECORD_CONTENT_CHARS);
	const dropped = content.length - MAX_RECORD_CONTENT_CHARS;
	return `${head} … [truncated ${dropped} chars]`;
}

function textAndPlaceholders(content: unknown, options: { includeThinking?: boolean } = {}): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "[non-text content omitted]";

	const parts: string[] = [];
	for (const block of content as Array<Record<string, unknown>>) {
		if (!block || typeof block !== "object") {
			parts.push("[non-text content omitted]");
			continue;
		}
		if (block.type === "text" && typeof block.text === "string") {
			parts.push(block.text);
			continue;
		}
		if (block.type === "thinking") {
			if (options.includeThinking && typeof block.thinking === "string") {
				parts.push(`[thinking: ${block.thinking}]`);
				continue;
			}
			// Excluded thinking is private deliberation, not content — skip silently, no
			// placeholder (sourceEntryPlainText's verbatim-tier path; see task 5e11c803).
			continue;
		}
		if (block.type === "toolCall" && typeof block.name === "string") {
			parts.push(`[${block.name}(${JSON.stringify(block.arguments ?? {})})]`);
			continue;
		}
		parts.push("[non-text content omitted]");
	}
	return parts.join("\n");
}

function textOnly(content: unknown): string {
	if (content == null) return "";
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((b): b is TextContent => b?.type === "text" && typeof b.text === "string")
		.map((b) => b.text)
		.join("\n");
}

export function serializeConversation(messages: Message[]): string {
	return messages
		.map((msg): string | null => {
			const time = formatTimestamp(msg.timestamp);
			if (msg.role === "user") {
				return `[User @ ${time}]: ${textOnly(msg.content)}`;
			}
			if (msg.role === "assistant") {
				const body = textAndPlaceholders(msg.content, { includeThinking: true })
					.split("\n")
					.filter(Boolean)
					.join("\n");
				if (!body) return null;
				return `[Assistant @ ${time}]: ${body}`;
			}
			// Tool result (observer payload): placeholder-aware body, stubbed past the threshold.
			// Under the threshold the render is byte-identical to the historical textOnly render —
			// no status suffix — so the stub only ever touches oversized results.
			const toolMsg = msg as ToolResultMessage;
			const rendered = toolResultBodyText(toolMsg.content);
			if (rendered.length > OBSERVER_STUB_THRESHOLD_CHARS) {
				const status = toolMsg.isError ? "error" : "ok";
				return `[Tool result for ${toolMsg.toolName} @ ${time}] (${status}): ${stubToolResultBody(rendered)}`;
			}
			return `[Tool result for ${toolMsg.toolName} @ ${time}]: ${rendered}`;
		})
		.filter((line): line is string => line !== null)
		.join("\n\n");
}

export type RenderableEntry = {
	type: string;
	id?: string;
	timestamp?: string;
	message?: unknown;
	customType?: string;
	content?: unknown;
	summary?: unknown;
};

/**
 * The plain text of one source entry — the raw content without the timestamp label wrapper
 * (used by the tiny-unit verbatim tier, which renders its own kind label). Mirrors the
 * per-kind rendering of `serializeBranchEntries`, with ONE documented divergence: the
 * verbatim tier does NOT stub oversized tool results — a tiny unit (< 130 tokens) can never
 * hold one, and tool-result stubbing is an observer-payload policy (task e7301ed3). Thinking
 * stays excluded and contributes no placeholder (it is private deliberation, not observation
 * content).
 */
export function sourceEntryPlainText(entry: RenderableEntry): string {
	if (entry.type === "message" && entry.message) {
		const msg = entry.message as Message;
		if (msg.role === "assistant") {
			return textAndPlaceholders(msg.content)
				.split("\n")
				.filter(Boolean)
				.join(" ");
		}
		return textOnly(msg.content);
	}
	if (entry.type === "custom_message") return renderCustomMessageText(entry);
	if (entry.type === "branch_summary" && typeof entry.summary === "string") return entry.summary;
	return "";
}

function renderCustomMessageText(entry: RenderableEntry): string {
	const text =
		typeof entry.content === "string"
			? entry.content
			: Array.isArray(entry.content)
				? (entry.content as Array<{ type?: string; text?: string }>)
						.filter((b) => b?.type === "text" && typeof b.text === "string")
						.map((b) => b.text as string)
						.join(" ")
				: "";
	return text;
}

function renderCustomMessage(entry: RenderableEntry): string {
	const time = formatTimestamp(entry.timestamp);
	const text =
		typeof entry.content === "string"
			? entry.content
			: Array.isArray(entry.content)
				? (entry.content as Array<{ type?: string; text?: string }>)
						.filter((b) => b?.type === "text" && typeof b.text === "string")
						.map((b) => b.text as string)
						.join("\n")
				: "";
	const tag = entry.customType ? `Custom (${entry.customType})` : "Custom";
	return `[${tag} @ ${time}]: ${text}`;
}

export function serializeBranchEntries(entries: RenderableEntry[]): string {
	const blocks: string[] = [];
	for (const entry of entries) {
		if (entry.type === "message" && entry.message) {
			const part = serializeConversation([entry.message as Message]);
			if (part) blocks.push(part);
			continue;
		}
		if (entry.type === "custom_message") {
			blocks.push(renderCustomMessage(entry));
			continue;
		}
		if (entry.type === "branch_summary" && typeof entry.summary === "string") {
			const time = formatTimestamp(entry.timestamp);
			blocks.push(`[Branch summary @ ${time}]: ${entry.summary}`);
		}
	}
	return blocks.join("\n\n");
}

export type SourceAddressedSerialization = {
	text: string;
	sourceEntryIds: string[];
};

function isSourceRenderableEntry(entry: RenderableEntry): boolean {
	return entry.type === "message" || entry.type === "custom_message" || entry.type === "branch_summary";
}

export type SourceAddressedOptions = {
	/**
	 * The canonical partition's NEXT unit's entries — the lookahead-borrow source. Omit
	 * (or pass nothing) to suppress the borrow entirely: that is the explicit suppress
	 * hook the batch-dispatch task (59dcd1f8, design point 9) uses to skip the borrow when
	 * the borrowed-from unit is already inside the same batch.
	 */
	nextUnitEntries?: RenderableEntry[];
};

function messageRoleOf(entry: RenderableEntry): string | undefined {
	if (entry.type !== "message" || !entry.message) return undefined;
	return (entry.message as { role?: string }).role;
}

/**
 * The lookahead borrow (task e7301ed3, design point 3) — the ONE place the borrow decision
 * lives. When the unit ends on a tool result with no assistant entry after it (the result's
 * interpretation was split off — an intervening user message or branch_summary opened the
 * next unit), and that next unit holds an assistant entry, append that entry's assessment
 * to the payload, visibly labelled, so the master's own judgment of the result sits next to
 * it instead of a unit away. This is an extraction aid, not state: it applies whether or
 * not the result was stubbed, and borrows commit nothing (the caller derives the next unit
 * purely from the branch snapshot; borrows write no markers and no flags).
 *
 * What is borrowed: thinking TEXT, verbatim. The rule is textual and cares about nothing
 * else — not which fields a block carries, not who put the text there. A block whose text is
 * blank (empty or whitespace-only) contributes nothing and, because a blank thinking block
 * suppresses the fallback, does not borrow the entry's text either: an entry's visible reply
 * is not a substitute for an assessment made in thinking. Only an entry with no thinking
 * block at all falls back to its text blocks. Whatever a non-blank block says is copied as it
 * stands; a placeholder substituted by a provider or by an extension is non-blank text like
 * any other and needs no special case here. Duplicate observations from a shared borrowed
 * think are acceptable — fold and consolidation handle them.
 *
 * Returns undefined whenever nothing qualifies: no next unit, no assistant entry in it, no
 * trailing uninterpreted tool result, or nothing borrowable in the assistant entry.
 */
function borrowedAssessment(entries: RenderableEntry[], nextUnitEntries?: RenderableEntry[]): string | undefined {
	if (!nextUnitEntries?.length) return undefined;

	// A tool result with no assistant entry after it, inside this unit?
	let lastAssistant = -1;
	let lastToolResult = -1;
	for (let i = 0; i < entries.length; i++) {
		const role = messageRoleOf(entries[i]);
		if (role === "assistant") lastAssistant = i;
		else if (role === "toolResult") lastToolResult = i;
	}
	if (lastToolResult === -1 || lastToolResult < lastAssistant) return undefined;

	// The next unit's FIRST assistant entry is the assessment of what follows the split.
	const assistantEntry = nextUnitEntries.find((entry) => messageRoleOf(entry) === "assistant");
	if (!assistantEntry?.message) return undefined;
	const content = (assistantEntry.message as { content?: unknown }).content;
	if (typeof content === "string") return undefined; // no thinking/text blocks to borrow
	if (!Array.isArray(content)) return undefined;

	const blocks = content as Array<Record<string, unknown>>;
	// Blank text is not an assessment: every non-blank block is copied verbatim below, and a
	// blank one is dropped here and suppresses the text fallback further down.
	const thinking = blocks.filter(
		(b) => b?.type === "thinking" && typeof b.thinking === "string" && b.thinking.trim() !== "",
	);
	let borrowed: string[];
	if (thinking.length > 0) {
		borrowed = thinking.map((b) => `[thinking: ${b.thinking as string}]`);
	} else {
		// Nothing to borrow from thinking. An entry that HAS a blank thinking block still borrows
		// nothing — its visible text is not a substitute. Only an entry with no thinking block at
		// all falls back to its text.
		const hasThinking = blocks.some((b) => b?.type === "thinking");
		if (hasThinking) return undefined;
		borrowed = blocks
			.filter((b) => b?.type === "text" && typeof b.text === "string" && (b.text as string).trim() !== "")
			.map((b) => b.text as string);
	}
	if (borrowed.length === 0) return undefined;

	// The borrowed block carries the ASSESSMENT's own timestamp so observations distilled
	// from it anchor to the entry that made the assessment, not to the borrowed-from unit's
	// result. The block is NOT added to sourceEntryIds — the payload's ids stay the unit's own.
	const msg = assistantEntry.message as { timestamp?: number | string };
	const time = formatTimestamp(msg.timestamp ?? assistantEntry.timestamp);
	return `[Borrowed from next unit — assistant assessment @ ${time}]:\n${borrowed.join("\n")}`;
}

/**
 * Serialize a slice of source entries into an observer prompt chunk, each block prefixed
 * with its source entry id. v1 observations carry no `sourceEntryIds`, but the labels keep
 * the chunk readable and let the orchestrator anchor timestamps to bounding source entries.
 *
 * When `options.nextUnitEntries` is supplied, a trailing uninterpreted tool result in the
 * unit borrows the next unit's assistant assessment (see `borrowedAssessment`); the borrowed
 * block is appended to the payload but is NOT a source entry of this unit.
 */
export function serializeSourceAddressedBranchEntries(
	entries: RenderableEntry[],
	options: SourceAddressedOptions = {},
): SourceAddressedSerialization {
	const blocks: string[] = [];
	const sourceEntryIds: string[] = [];
	for (const entry of entries) {
		if (!entry.id || !isSourceRenderableEntry(entry)) continue;
		const rendered = serializeBranchEntries([entry]);
		if (!rendered.trim()) continue;
		sourceEntryIds.push(entry.id);
		blocks.push(`[Source entry id: ${entry.id}]\n${rendered}`);
	}
	const borrow = borrowedAssessment(entries, options.nextUnitEntries);
	if (borrow) blocks.push(borrow);
	return { text: blocks.join("\n\n"), sourceEntryIds };
}
