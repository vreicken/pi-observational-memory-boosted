import { estimateStringTokens } from "./tokens.js";
import type { Observation } from "./ledger/types.js";

/** What the observer model emits: minute-resolution event time (UTC) + single-line content. */
export type ModelObservation = {
	timestamp: string; // "YYYY-MM-DD HH:MM" (UTC)
	content: string;
};

const MODEL_TIMESTAMP_RE = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2})$/;

function pad(n: number): string {
	return n.toString().padStart(2, "0");
}

/**
 * Format an absolute time (epoch ms or parseable string) to a UTC "YYYY-MM-DDTHH:MM:SSZ" id base.
 * UTC (never local): the id must be unambiguous across DST fall-back, timezone changes and
 * cross-machine inspection, and branch-entry timestamps are UTC too (same comparison frame).
 */
function formatAnchorBase(anchor: number | string | undefined): string | undefined {
	if (anchor === undefined) return undefined;
	const d = new Date(anchor);
	if (Number.isNaN(d.getTime())) return undefined;
	return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}T${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}Z`;
}

/**
 * Convert a model-emitted minute-resolution timestamp ("YYYY-MM-DD HH:MM") into a
 * second-resolution UTC id base ("YYYY-MM-DDTHH:MM:00Z"). Returns undefined if it doesn't match
 * the expected shape, so the caller can fall back to a source-entry anchor.
 */
function modelTimestampToBase(modelTimestamp: string): string | undefined {
	const m = MODEL_TIMESTAMP_RE.exec(modelTimestamp.trim());
	if (!m) return undefined;
	return `${m[1]}T${m[2]}:00Z`;
}

export type AssignTimestampsOptions = {
	/** Already-used timestamp ids (the folded buffer) so new ids never collide across batches. */
	used?: Iterable<string>;
	/**
	 * Fallback anchor for observations whose model timestamp is missing/malformed — typically
	 * the chunk's last bounding source-entry time (epoch ms or parseable string).
	 */
	fallbackAnchor?: number | string;
};

/**
 * L5: the orchestrator re-derives a precise, unique id-timestamp for each model observation
 * at commit. The model only emits minute resolution (OM-proven, low copy-fidelity risk); the
 * orchestrator turns that into a UTC "YYYY-MM-DDTHH:MM:SSZ" id, inserting a deterministic
 * ".01", ".02", … disambiguator before the trailing "Z" when two observations resolve to the
 * same second ("…:00Z", "…:00.01Z", …; within the batch or against the existing buffer).
 * `tokenCount` is computed here, never by the model.
 *
 * Format note (decision 2026-11-13): ids are UTC-qualified. Pre-swap ledgers carried local,
 * offset-less ids — none are assumed to exist, so no migration or mixed-ledger handling.
 *
 * Within-second sort order (accepted misorder): a disambiguated id ("…:00.01Z") sorts
 * lexicographically BEFORE its plain base ("…:00Z") because '.' < 'Z'. String-lexicographic
 * ordering (render.ts sortObservations) is therefore chronological only up to the second;
 * the sub-second disambiguation order inverts. Accepted by VR decision 2026-11-13 (option b).
 */
export function assignObservationTimestamps(
	modelObservations: ModelObservation[],
	options: AssignTimestampsOptions = {},
): Observation[] {
	const used = new Set<string>(options.used ?? []);
	const fallbackBase = formatAnchorBase(options.fallbackAnchor) ?? formatAnchorBase(Date.now())!;
	const result: Observation[] = [];

	for (const model of modelObservations) {
		const content = model.content;
		const base = modelTimestampToBase(model.timestamp) ?? fallbackBase;

		// The disambiguator goes before the trailing "Z": "…:00Z" → "…:00.01Z".
		let timestamp = base;
		if (used.has(timestamp)) {
			let suffix = 1;
			do {
				timestamp = `${base.slice(0, -1)}.${pad(suffix)}Z`;
				suffix++;
			} while (used.has(timestamp));
		}
		used.add(timestamp);

		result.push({ timestamp, content, tokenCount: estimateStringTokens(content) });
	}

	return result;
}
