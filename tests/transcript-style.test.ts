import { describe, expect, it } from "vitest";
import type { MarkdownTransformContext } from "@earendil-works/pi-coding-agent";

import {
	isObsMemSummary,
	restyleObsMemSummary,
	TRANSCRIPT_RENDERERS,
	transcriptMarkdownTransformer,
	type TranscriptEntry,
	type TranscriptTheme,
} from "../src/ui/transcript-style.js";
import { renderSummary, SUMMARY_OPENING_LINE } from "../src/ledger/render.js";
import { unknownCustomEntry, type TestObservation } from "./fixtures/session.js";

/** Recording theme stub — asserts styling flows through the theme parameter. */
function makeTheme(): TranscriptTheme & { colors: string[] } {
	const colors: string[] = [];
	return {
		colors,
		fg: (color, text) => {
			colors.push(color);
			return `[${color}]${text}`;
		},
		bold: (text) => `**${text}**`,
	};
}

const NO_CONTEXT: MarkdownTransformContext = {
	messageType: "summary",
	isStreaming: false,
	availableWidth: 80,
};

/** pi-shaped entry for a renderer call: registration binds the customType, pi fills the rest. */
function entry(customType: string, data: unknown): TranscriptEntry {
	return unknownCustomEntry("e1", customType, data) as unknown as TranscriptEntry;
}

/** pi-shaped EntryRenderOptions: expanded flag + keybinding hints (never used by our renderers). */
const RENDER_OPTIONS = (expanded: boolean) => ({ expanded, keyText: () => "", keyHint: () => "" });

/** Call a captured renderer the way pi's TUI does (expanded flag + keybinding hints + theme). */
function renderWith(theme: TranscriptTheme) {
	return function render(customType: string, data: unknown, expanded = false): { text: string } {
		const renderer = TRANSCRIPT_RENDERERS[customType];
		if (!renderer) throw new Error(`no renderer registered for ${customType}`);
		const component = renderer(entry(customType, data), RENDER_OPTIONS(expanded), theme);
		if (!component) throw new Error(`${customType} renderer returned undefined`);
		return component as unknown as { text: string };
	};
}

function fixtureObservations(): TestObservation[] {
	return [
		{ timestamp: "2026-05-02T10:00:00Z", content: "first observation", tokenCount: 10 },
		{ timestamp: "2026-05-02T10:00:01Z", content: "second observation", tokenCount: 12 },
		{ timestamp: "2026-05-02T10:00:02.5Z", content: "third observation", tokenCount: 8 },
	];
}

function fixtureSummary(): string {
	return renderSummary(
		"Refactored the auth module; tests now pass.",
		"### auth\nToken refresh lives in .memory/auth.md.",
		fixtureObservations(),
		["gap-1", "gap-2"],
	);
}

describe("transcriptMarkdownTransformer — pass-through (AC 1)", () => {
	it("returns non-obs-mem markdown byte-identical", () => {
		const inputs = [
			"# User question\n\nSome markdown **here**.",
			"**Compacted from 1234 tokens**\npi's own summary body", // pi's compaction summary
			"Branch summary of an earlier state", // branch summary
			"- skill block\n- content",
			"",
			`x${SUMMARY_OPENING_LINE}`, // marker not at line start
			`${SUMMARY_OPENING_LINE} extra`, // first line not EXACTLY the marker
			`\n${SUMMARY_OPENING_LINE}`, // marker on the second line
		];
		for (const markdown of inputs) {
			expect(transcriptMarkdownTransformer(markdown, NO_CONTEXT)).toBe(markdown);
			expect(isObsMemSummary(markdown)).toBe(false);
		}
	});

	it("detects the marker with exact first-line equality", () => {
		expect(isObsMemSummary(`${SUMMARY_OPENING_LINE}\n\nbody`)).toBe(true);
		expect(isObsMemSummary(SUMMARY_OPENING_LINE)).toBe(true);
	});

	it("is pinned to the producer: every non-empty renderSummary output opens with the marker", () => {
		// The gate is only sound if the real emitter always starts with these bytes — a fixture
		// alone would keep passing after renderSummary gained a prefix. Every section combination
		// (instructions-only, journey, map, observations, coverage notes, all) is checked.
		const summaries = [
			renderSummary(undefined, "## Memory map\n- auth — token refresh", []),
			renderSummary("## 2026-05-01\nStarted the project.", undefined, []),
			renderSummary(undefined, undefined, fixtureObservations()),
			renderSummary(undefined, undefined, [], ["gap-1"]),
			fixtureSummary(),
		];
		for (const summary of summaries) {
			expect(summary.length).toBeGreaterThan(0);
			expect(summary.startsWith(`${SUMMARY_OPENING_LINE}\n`)).toBe(true);
			expect(isObsMemSummary(summary)).toBe(true);
		}
	});
});

describe("transcriptMarkdownTransformer — restyle (AC 2)", () => {
	it("emits a compact derived header with counts derived from the content", () => {
		const out = restyleObsMemSummary(fixtureSummary());
		const firstLine = out.split("\n")[0];
		// 3 observation id-lines, 2 coverage notes — derived, not hardcoded.
		expect(firstLine).toBe("**om compaction · 3 observations · 2 coverage notes**");
	});

	it("subordinates the bulk without losing content", () => {
		const summary = fixtureSummary();
		const out = restyleObsMemSummary(summary);
		const outLines = out.split("\n");
		// Header + blank line, then the blockquoted bulk mirroring the summary line-for-line.
		expect(outLines.slice(0, 2)).toEqual(["**om compaction · 3 observations · 2 coverage notes**", ""]);
		const bulk = outLines.slice(2);
		const summaryLines = summary.split("\n");
		expect(bulk).toHaveLength(summaryLines.length);
		for (let i = 0; i < summaryLines.length; i++) {
			const expected = summaryLines[i].length > 0 ? `> ${summaryLines[i]}` : ">";
			expect(bulk[i]).toBe(expected);
		}
	});

	it("never duplicates pi's own compaction header", () => {
		const out = transcriptMarkdownTransformer(fixtureSummary(), NO_CONTEXT);
		expect(out).not.toContain("Compacted from");
	});

	it("counts zero when sections are missing but keeps the marker gate", () => {
		const bare = `${SUMMARY_OPENING_LINE}\n\n(no sections)`;
		const out = restyleObsMemSummary(bare);
		expect(out.split("\n")[0]).toBe("**om compaction**");
	});

	it("does not count observation-shaped lines outside the Observations section", () => {
		const tricky = `${SUMMARY_OPENING_LINE}\n\n## Journey\n2026-05-02T10:00:00Z  not an observation\n## Observations\n2026-05-02T10:00:00Z  real`;
		const out = restyleObsMemSummary(tricky);
		// The journey line is timestamp-shaped but lives outside `## Observations` — not counted;
		// there is no Coverage notes section here, so no coverage clause either.
		expect(out.split("\n")[0]).toBe("**om compaction · 1 observations**");
	});
});

describe("transcriptMarkdownTransformer — determinism (AC 5)", () => {
	it("same input → same output on repeated runs", () => {
		const summary = fixtureSummary();
		expect(transcriptMarkdownTransformer(summary, NO_CONTEXT)).toBe(transcriptMarkdownTransformer(summary, NO_CONTEXT));
	});

	it("output is independent of context (messageId, timestamp, availableWidth)", () => {
		const summary = fixtureSummary();
		const restored: MarkdownTransformContext = {
			messageType: "summary",
			isStreaming: false,
			availableWidth: 120,
			messageId: "entry-abc",
			timestamp: "2026-05-02T12:00:00.000Z",
		};
		expect(transcriptMarkdownTransformer(summary, restored)).toBe(transcriptMarkdownTransformer(summary, NO_CONTEXT));
	});

	it("a restored persisted compaction entry renders identically after resume", () => {
		const summary = fixtureSummary();
		const live = transcriptMarkdownTransformer(summary, NO_CONTEXT);
		const resumed = transcriptMarkdownTransformer(summary, {
			...NO_CONTEXT,
			messageId: "c-1",
			timestamp: "2026-05-02T12:34:56.789Z",
		});
		expect(resumed).toBe(live);
	});
});

describe("entry renderers (AC 3)", () => {
	const RENDERER_TYPES = [
		"om.enabled",
		"om.cost",
		"om.observations.pending",
		"om.observations.recorded",
		"om.observations.dropped",
	];

	it("covers exactly the five OM custom types", () => {
		expect(Object.keys(TRANSCRIPT_RENDERERS).sort()).toEqual([...RENDERER_TYPES].sort());
	});

	it("renders valid payloads through the theme parameter", () => {
		const theme = makeTheme();
		const render = renderWith(theme);

		expect(render("om.enabled", { enabled: true }).text).toContain("[success]memory on");
		expect(render("om.enabled", { enabled: false }).text).toContain("[muted]memory off");

		expect(render("om.cost", { costUsd: 0.01234, role: "observer", runId: "r1", tier: "primary" }).text).toContain(
			"$0.0123 observer · primary",
		);
		expect(render("om.cost", { costUsd: 0.5, role: "consolidator", runId: "r2" }).text).toContain("consolidator");

		expect(
			render("om.observations.recorded", { observations: fixtureObservations(), coversUpToId: "2026-05-02T10:00:02.5Z" }).text,
		// shortId drops the fraction disambiguator for display only.
		).toContain("+3 observations · covers 2026-05-02T10:00:02Z");

		expect(
			render("om.observations.dropped", { observationTimestamps: ["2026-05-02T10:00:00Z"], coversUpToId: "2026-05-02T10:00:00Z" })
				.text,
		).toContain("−1 observations consolidated");

		expect(
			render("om.observations.pending", {
				coversUpToId: "2026-05-02T10:00:00Z",
				outcome: "failed",
				primaryAttempts: 2,
				fallbackAttempts: 1,
			}).text,
		).toContain("[warning]observer failed");
		expect(theme.colors).toContain("accent"); // the om label is theme-styled
	});

	it("expanded recorded entry without coversFromId falls back to the coversUpToId span (legacy shape)", () => {
		const theme = makeTheme();
		const render = renderWith(theme);
		const text = render(
			"om.observations.recorded",
			{ observations: fixtureObservations(), coversUpToId: "2026-05-02T10:00:02.5Z" },
			true,
		).text;
		// Legacy entries carry no positional start: the span is the single coversUpToId anchor.
		expect(text).toContain("span 2026-05-02T10:00:02Z");
		expect(text).not.toContain("→");
	});

	it("expanded view adds detail lines (recorded/dropped/pending)", () => {
		const theme = makeTheme();
		const render = renderWith(theme);

		expect(render("om.observations.recorded", { observations: fixtureObservations(), coversUpToId: "2026-05-02T10:00:01Z", coversFromId: "2026-05-02T10:00:00Z" }, true).text).toContain(
			"span 2026-05-02T10:00:00Z → 2026-05-02T10:00:01Z",
		);
		expect(render("om.observations.dropped", { observationTimestamps: ["2026-05-02T10:00:00Z"], coversUpToId: "2026-05-02T10:00:01Z" }, true).text).toContain(
			"2026-05-02T10:00:00Z",
		);
		expect(
			render(
				"om.observations.pending",
				{ coversUpToId: "2026-05-02T10:00:00Z", outcome: "empty", primaryAttempts: 1, fallbackAttempts: 0 },
				true,
			).text,
		).toContain("covers 2026-05-02T10:00:00Z");
	});

	it("does not throw on garbled or missing data (pi shows its themed error box only on throw)", () => {
		const theme = makeTheme();
		for (const customType of Object.keys(TRANSCRIPT_RENDERERS)) {
			for (const data of [undefined, null, {}, { garbage: true }, "string"]) {
				const renderer = TRANSCRIPT_RENDERERS[customType];
				const invoke = () => renderer(entry(customType, data), RENDER_OPTIONS(false), theme);
				expect(invoke).not.toThrow();
				const component = invoke() as unknown as { text: string };
				expect(component.text).toContain("om");
			}
		}
	});
});
