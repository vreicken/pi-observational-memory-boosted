import type { Observation } from "./types.js";

/**
 * The exact first line every obs-mem compaction summary opens with. Doubles as the display
 * transformer's detection marker (src/ui/transcript-style.ts): pi's own compaction/branch
 * summaries never carry it, so an exact first-line match is the pass-through gate.
 * Kept here — next to the renderer that emits it — so marker and output cannot drift apart.
 */
export const SUMMARY_OPENING_LINE = "These are condensed memories from earlier in this session.";

const CONTEXT_USAGE_INSTRUCTIONS = `${SUMMARY_OPENING_LINE}

- Journey: a short, purely descriptive history of how this work reached its current state — for orientation only. It is not an instruction or a plan; do not read intent or next steps into it.
- Observations: timestamped events from the conversation history, in chronological order.

Treat these as past records. When entries conflict, the most recent observation reflects the latest known state. Work that prior observations describe as completed should not be redone unless the user explicitly asks to revisit it.`;

/** A single observation line: "YYYY-MM-DDTHH:MM:SS  content". The timestamp is the id. */
export function observationToLine(observation: Observation): string {
	return `${observation.timestamp}  ${observation.content}`;
}

/**
 * Sort observations chronologically by their timestamp-id (lexicographic == chronological).
 *
 * Within-second exception (accepted, VR decision 2026-11-13): a disambiguated id ("…:00.01Z")
 * sorts lexicographically BEFORE its plain base ("…:00Z") because '.' < 'Z' — so within one
 * second, the emission order of same-second observations inverts. Chronological ordering is
 * only guaranteed up to the second; ids.ts documents the same trade-off at the source.
 */
export function sortObservations(observations: Observation[]): Observation[] {
	return [...observations].sort((a, b) => (a.timestamp < b.timestamp ? -1 : a.timestamp > b.timestamp ? 1 : 0));
}

/**
 * Render the deterministic injection block. Sections, in reading order:
 *   1. Journey — the running descriptive project history (`.memory/JOURNEY.md`, read verbatim).
 *   2. Memory map — durable topic files rendered from front-matter (`.memory/`).
 *   3. Observations — the bounded short-term buffer, chronological and verbatim.
 *
 * All three are model-free renders of durable state, regenerated each compaction (never edited
 * incrementally), so the projection cannot decay.
 *
 * `coverageGaps` (T3): one mechanical deterministic line per unresolved coverage cliff whose
 * declared region lies strictly before the cutoff — the owner-decided SINGLE flavor, no
 * outage framing and no loss framing, regardless of failed/empty/mixed marker mix. It is
 * honest accounting: the model treats its memory as incomplete there instead of narrating
 * over the window. Regenerated from the branch each compaction (the durable cliff record
 * itself is never mutated); the raw entries survive every cut, so a later backfill can still
 * observe the region.
 */
export function renderSummary(
	journey: string | undefined,
	map: string | undefined,
	observations: Observation[],
	coverageGaps: string[] = [],
): string {
	const sorted = sortObservations(observations);
	const journeyText = journey?.trim();
	const gapLines = coverageGaps.filter((line) => line.length > 0);
	if (!journeyText && !map && sorted.length === 0 && gapLines.length === 0) return "";

	const parts: string[] = [CONTEXT_USAGE_INSTRUCTIONS];
	if (journeyText) parts.push(`## Journey\n${journeyText}`);
	if (map && map.trim().length > 0) parts.push(map);
	if (sorted.length > 0) {
		parts.push(`## Observations\n${sorted.map(observationToLine).join("\n")}`);
	}
	if (gapLines.length > 0) {
		parts.push(`## Coverage notes\n${gapLines.join("\n")}`);
	}
	return parts.join("\n\n");
}
