/**
 * Display-only restyling of the transcript blocks pi-obs-mem itself generates.
 *
 * Two mechanisms, because pi renders two different kinds of injection:
 *
 *   1. A Markdown transformer restricted to the `summary` (expanded branch/compaction
 *      summaries) and `custom` (sendMessage custom messages / skill blocks) surfaces.
 *      The `summary` surface is the one that fires for obs-mem content today — compaction
 *      summaries rendered in the expanded transcript view. The `custom` surface is inert
 *      for obs-mem (it covers pi.sendMessage custom MESSAGES and skill blocks; obs-mem
 *      writes custom ENTRIES via appendEntry, a different mechanism) but is declared per
 *      the task's contract so future obs-mem custom messages are covered by the same gate.
 *
 *   2. Entry renderers for the five custom types obs-mem appends via `pi.appendEntry`.
 *      pi's TUI only renders custom entries when a renderer is registered for their
 *      customType, so these registrations make the OM ledger entries visible in the
 *      transcript for the first time. Entry renderers never participate in LLM context.
 *
 * Everything here is display-only: the transformer sees only the display copy of a summary
 * (the model receives the original via `session_before_compact`), and entry renderers are
 * TUI-only. Detection is an exact first-line match on the marker obs-mem's renderSummary
 * always emits (`SUMMARY_OPENING_LINE`) — markdown written by anything else (pi's own
 * compaction/branch summaries, other extensions) passes through byte-identical.
 */
import { Text, type Component } from "@earendil-works/pi-tui";
import type {
	EntryRenderOptions,
	ExtensionAPI,
	MarkdownTransformer,
	MarkdownTransformerOptions,
} from "@earendil-works/pi-coding-agent";
import { SUMMARY_OPENING_LINE } from "../ledger/render.js";
import {
	isCostEntry,
	isObservationsDroppedEntry,
	isObservationsPendingEntry,
	isObservationsRecordedEntry,
	OM_COST,
	OM_ENABLED,
	OM_OBSERVATIONS_DROPPED,
	OM_OBSERVATIONS_PENDING,
	OM_OBSERVATIONS_RECORDED,
	type Entry,
} from "../ledger/index.js";

/** Surfaces the display transformer runs on (`summary` + `custom` per the task contract). */
const TRANSFORMER_MESSAGE_TYPES: MarkdownTransformerOptions["messageTypes"] = ["summary", "custom"];

/** An observation id line: "YYYY-MM-DDTHH:MM:SS[.NN]Z␣␣content" (see observationToLine). */
const OBSERVATION_LINE_PATTERN = /^\d{4}-\d{2}-\d{2}T[\d:.]+Z {2}/;

/** Line-prefix added to every bulk line to subordinate it (pi-tui blockquote styling). */
const QUOTE_PREFIX = ">";

/**
 * The display transformer. Pure: no session-state reads, no availableWidth-dependent
 * content — the same markdown renders identically on /resume, /fork and width changes.
 *
 * Markdown whose first line is not exactly obs-mem's summary opener is returned unchanged
 * (byte-identical). pi prepends its own `**Compacted from N tokens**` header AFTER the
 * transform, so this must not (and does not) emit that header.
 */
export const transcriptMarkdownTransformer: MarkdownTransformer = (markdown) => {
	if (!isObsMemSummary(markdown)) return markdown;
	return restyleObsMemSummary(markdown);
};

/** Exact detection gate: the summary's FIRST line must equal obs-mem's opener verbatim. */
export function isObsMemSummary(markdown: string): boolean {
	const newline = markdown.indexOf("\n");
	const firstLine = newline === -1 ? markdown : markdown.slice(0, newline);
	return firstLine === SUMMARY_OPENING_LINE;
}

/**
 * Restyle an obs-mem summary: a compact derived header (counts derived from the content —
 * observation id-lines and coverage-note lines) followed by the original bulk blockquoted,
 * so the bulk renders subordinate without any content loss.
 */
export function restyleObsMemSummary(markdown: string): string {
	const lines = markdown.split("\n");
	let observations = 0;
	let coverageNotes = 0;
	let section = "instructions";
	for (let i = 1; i < lines.length; i++) {
		if (lines[i] === "## Observations") section = "observations";
		else if (lines[i] === "## Coverage notes") section = "coverage";
		else if (lines[i] === "## Journey") section = "journey";
		else if (section === "observations" && OBSERVATION_LINE_PATTERN.test(lines[i])) observations++;
		else if (section === "coverage" && lines[i].length > 0) coverageNotes++;
	}
	const headerParts: string[] = ["om compaction"];
	if (observations > 0) headerParts.push(`${observations} observations`);
	if (coverageNotes > 0) headerParts.push(`${coverageNotes} coverage notes`);
	const header = `**${headerParts.join(" · ")}**`;
	const bulk = lines.map((line) => (line.length > 0 ? `${QUOTE_PREFIX} ${line}` : QUOTE_PREFIX)).join("\n");
	return `${header}\n\n${bulk}`;
}

/** Minimal structural view of pi's theme — the real `Theme` satisfies it. */
export interface TranscriptTheme {
	fg(color: string, text: string): string;
	bold(text: string): string;
}

/** Minimal structural view of a custom entry — the real `CustomEntry` satisfies it. */
export interface TranscriptEntry {
	data?: unknown;
}

type EntryRendererFn = (entry: TranscriptEntry, options: EntryRenderOptions, theme: TranscriptTheme) => Component | undefined;

/** Shorten an id-timestamp for display: keep the date + time, drop the fraction. */
function shortId(id: string): string {
	return id.replace(/(\.\d+)?Z$/, "Z");
}

function omLabel(theme: TranscriptTheme): string {
	return theme.fg("accent", theme.bold("om"));
}

function muted(theme: TranscriptTheme, text: string): string {
	return theme.fg("muted", text);
}

/**
 * Render an unrecognized data payload (a future shape, a garbled entry) as a muted generic
 * line instead of throwing. A renderer throw is caught by pi and surfaces as its themed
 * error box, but the ledger type guards keep the common path clean.
 */
function fallbackLine(customType: string, theme: TranscriptTheme): Component {
	return new Text(muted(theme, `om ${customType} entry`));
}

function renderEnabled(entry: TranscriptEntry, _options: EntryRenderOptions, theme: TranscriptTheme): Component {
	const data = entry.data as { enabled?: boolean } | undefined;
	if (!data || typeof data.enabled !== "boolean") return fallbackLine(OM_ENABLED, theme);
	const text = data.enabled
		? `${omLabel(theme)} ${theme.fg("success", "memory on")}`
		: `${muted(theme, "om")} ${muted(theme, "memory off")}`;
	return new Text(text);
}

function renderCost(entry: TranscriptEntry, _options: EntryRenderOptions, theme: TranscriptTheme): Component {
	if (!isCostEntry(entry as Entry)) return fallbackLine(OM_COST, theme);
	const data = entry.data as { costUsd: number; role: string; tier?: string };
	const tier = data.tier ? ` · ${data.tier}` : "";
	return new Text(`${omLabel(theme)} ${muted(theme, `cost $${data.costUsd.toFixed(4)} ${data.role}${tier}`)}`);
}

function renderRecorded(entry: TranscriptEntry, options: EntryRenderOptions, theme: TranscriptTheme): Component {
	if (!isObservationsRecordedEntry(entry as Entry)) return fallbackLine(OM_OBSERVATIONS_RECORDED, theme);
	const data = entry.data as { observations: unknown[]; coversUpToId: string; coversFromId?: string };
	const collapsed = `${omLabel(theme)} ${muted(theme, `+${data.observations.length} observations · covers ${shortId(data.coversUpToId)}`)}`;
	if (!options.expanded) return new Text(collapsed);
	const span = data.coversFromId ? `${shortId(data.coversFromId)} → ${shortId(data.coversUpToId)}` : shortId(data.coversUpToId);
	return new Text(`${collapsed}\n${muted(theme, `span ${span}`)}`);
}

function renderDropped(entry: TranscriptEntry, options: EntryRenderOptions, theme: TranscriptTheme): Component {
	if (!isObservationsDroppedEntry(entry as Entry)) return fallbackLine(OM_OBSERVATIONS_DROPPED, theme);
	const data = entry.data as { observationTimestamps: unknown[]; coversUpToId: string };
	const collapsed = `${omLabel(theme)} ${muted(theme, `−${data.observationTimestamps.length} observations consolidated · ${shortId(data.coversUpToId)}`)}`;
	if (!options.expanded) return new Text(collapsed);
	return new Text(`${collapsed}\n${muted(theme, data.observationTimestamps.join(", "))}`);
}

function renderPending(entry: TranscriptEntry, options: EntryRenderOptions, theme: TranscriptTheme): Component {
	if (!isObservationsPendingEntry(entry as Entry)) return fallbackLine(OM_OBSERVATIONS_PENDING, theme);
	const data = entry.data as { coversUpToId: string; outcome: string; primaryAttempts: number; fallbackAttempts: number };
	const color = data.outcome === "failed" ? "warning" : "muted";
	const collapsed = `${omLabel(theme)} ${theme.fg(color, `observer ${data.outcome}`)}${muted(theme, ` · attempts primary ${data.primaryAttempts} · fallback ${data.fallbackAttempts}`)}`;
	if (!options.expanded) return new Text(collapsed);
	return new Text(`${collapsed}\n${muted(theme, `covers ${shortId(data.coversUpToId)}`)}`);
}

/** The five OM custom types and their renderers — registered verbatim, nothing else. */
export const TRANSCRIPT_RENDERERS: Readonly<Record<string, EntryRendererFn>> = {
	[OM_ENABLED]: renderEnabled,
	[OM_COST]: renderCost,
	[OM_OBSERVATIONS_RECORDED]: renderRecorded,
	[OM_OBSERVATIONS_DROPPED]: renderDropped,
	[OM_OBSERVATIONS_PENDING]: renderPending,
};

/** Register the display transformer and the OM entry renderers on the extension API. */
export function registerTranscriptStyling(pi: ExtensionAPI): void {
	pi.registerMarkdownTransformer(transcriptMarkdownTransformer, { messageTypes: TRANSFORMER_MESSAGE_TYPES });
	for (const [customType, renderer] of Object.entries(TRANSCRIPT_RENDERERS)) {
		pi.registerEntryRenderer<unknown>(customType, renderer);
	}
}
