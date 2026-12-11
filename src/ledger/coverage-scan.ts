/**
 * The unified positional coverage scan (task 0f61db18 — the one scan every coverage consumer
 * routes through).
 *
 * Coverage is POSITIONAL: a recorded `om.observations.recorded` marker covers the source-entry
 * interval `[coversFromId, coversUpToId]` (inclusive ordinals in the branch's SOURCE-entry
 * sequence). Legacy markers without `coversFromId` follow the uniform fallback rule (owner
 * ruling 2026-12-11 — no grandfathering machinery): a `coversUpToId` resolving to a canonical
 * unit end covers that unit's span; any other legacy shape contributes no coverage. Terminal
 * pending chains (attempt caps reached, no recorded marker) ARE the durable gap records: the
 * scan derives each one's region as the uncovered stretch ending at its `coversUpToId`, so
 * the coverage watermark can jump it, the compaction cut renders gap notices from it, and
 * promotion passes it (AC 8, VR ruling f — no new ledger entries).
 *
 * One pure pass derives, in source-ordinal space:
 *  - `markerIntervals` — the raw per-marker intervals, ascending (straddle checks use the RAW
 *    intervals: merging would invent straddles where two adjacent whole-unit markers tile
 *    cleanly across a legal boundary);
 *  - `gaps` — terminal-gap regions (the durable gap records), ascending;
 *  - `holes` — uncovered regions under the markers ∪ gaps tiling, ascending, tail included;
 *  - `watermark` — the deepest source ordinal W such that every source entry from the branch
 *    root through W is covered by a marker interval or a terminal gap (−1 when nothing is);
 *  - `dispatchable` — `holes` minus the caller's in-flight overlay (the hunter's targets).
 *
 * The canonical unit partition (task 6090069b) is retained for FRAMING only: legal compaction
 * cut candidates stay canonical unit ends, and the fallback rule resolves legacy markers
 * against unit spans. Nothing coverage-related keys on unit ends anymore.
 */

import { isObservationsPendingEntry, isObservationsRecordedEntry, type Entry, type ObservationsPendingEntryData } from "./types.js";
import { dispatchTierFor, partitionBranch } from "./partition.js";
import { isSourceEntry } from "./progress.js";

/** An inclusive `[fromOrd, toOrd]` span of SOURCE-entry ordinals. */
export type CoverageInterval = {
	fromOrd: number;
	toOrd: number;
};

/**
 * One terminal-gap region — the durable gap record (AC 8). `fromOrd`/`toOrd` name the
 * unobserved stretch the terminal pending chain accounts for; `pending` is the chain's
 * latest (terminal) attempt state, carried for the gap consumers (notices, /om:status,
 * retry eligibility by outcome).
 */
export type CoverageGap = CoverageInterval & {
	pending: ObservationsPendingEntryData;
	/** Branch index of the gap's end entry (the terminal pending's `coversUpToId`). */
	toIndex: number;
	/** Branch index of the gap's start entry. */
	fromIndex: number;
};

export type CoverageScan = {
	/** Source ordinal → branch index. */
	sourceIndexes: number[];
	/** Source ordinal → source entry id. */
	sourceIds: string[];
	/** Raw per-marker coverage intervals, ascending by fromOrd (never merged). */
	markerIntervals: CoverageInterval[];
	/** Terminal-gap regions, ascending. */
	gaps: CoverageGap[];
	/** Uncovered regions under the markers ∪ gaps tiling, ascending (tail region included). */
	holes: CoverageInterval[];
	/**
	 * The coverage watermark: deepest source ordinal W with every source entry root..W covered
	 * (−1 when nothing is). Derived as (first hole's start − 1), tipOrd when no hole exists.
	 */
	watermark: number;
	/** Last source ordinal (−1 when the branch holds no source entries). */
	tipOrd: number;
	/** The resolved in-flight overlay intervals, ascending (claims, not coverage). */
	overlay: CoverageInterval[];
	/** `holes` minus `overlay` — the hunter's dispatch targets, oldest-first. */
	dispatchable: CoverageInterval[];
	/**
	 * Valid marker interval by MARKER ENTRY id (unique per entry; several markers may share a
	 * coversUpToId). Legacy/degenerate markers that contribute no coverage are absent.
	 */
	intervalByMarkerEntryId: Map<string, CoverageInterval>;
	/** Coverage end ordinal by `coversUpToId` — any valid marker at that id wins. */
	endOrdByCoversId: Map<string, number>;
	/** Source ordinal of a canonical unit's first source entry, by the unit's END id (the legacy fallback's span source). */
	unitStartOrdByEndId: Map<string, number>;
};

export type InFlightInterval = {
	/** First source entry id of the claimed region. */
	fromId: string;
	/** Last source entry id of the claimed region. */
	toId: string;
};

/** Cut one interval out of a hole; returns the remaining pieces (possibly none). */
function subtract(hole: CoverageInterval, cut: CoverageInterval): CoverageInterval[] {
	if (cut.toOrd < hole.fromOrd || cut.fromOrd > hole.toOrd) return [hole];
	const rest: CoverageInterval[] = [];
	if (cut.fromOrd > hole.fromOrd) rest.push({ fromOrd: hole.fromOrd, toOrd: cut.fromOrd - 1 });
	if (cut.toOrd < hole.toOrd) rest.push({ fromOrd: cut.toOrd + 1, toOrd: hole.toOrd });
	return rest;
}

/**
 * The one pure coverage scan. `opts.inFlight` feeds the overlay: claimed regions stay
 * UNCOVERED for every coverage semantic (watermark, promotion, the compaction cut — an
 * in-flight run has committed nothing) but are removed from `dispatchable` so the hunter
 * never double-dispatches material a live run is working (the moving-endId defect W1 is dead:
 * the overlay is keyed at the region's stable START, not at a moving end id).
 */
export function scanCoverage(branch: Entry[], opts: { inFlight?: readonly InFlightInterval[] } = {}): CoverageScan {
	// Source-entry ordinals: the partition tiles the source sequence exactly, so a unit's
	// ordinal span is contiguous arithmetic over the same walk.
	const sourceIndexes: number[] = [];
	const sourceIds: string[] = [];
	for (let i = 0; i < branch.length; i++) {
		if (!isSourceEntry(branch[i])) continue;
		sourceIndexes.push(i);
		sourceIds.push(branch[i].id);
	}
	const ordinals = new Map<string, number>();
	for (let ord = 0; ord < sourceIds.length; ord++) ordinals.set(sourceIds[ord], ord);
	const tipOrd = sourceIds.length - 1;

	const units = partitionBranch(branch);
	const unitByEndId = new Map<string, { fromOrd: number; toOrd: number }>();
	for (const unit of units) {
		const fromOrd = ordinals.get(unit.entries[0]?.id ?? unit.endId);
		const toOrd = ordinals.get(unit.endId);
		if (fromOrd === undefined || toOrd === undefined) continue;
		unitByEndId.set(unit.endId, { fromOrd, toOrd });
	}

	// Raw marker intervals (AC 3): explicit coversFromId → that interval; absent → the uniform
	// legacy fallback (unit-end rule); unresolvable/degenerate shapes contribute nothing.
	const markerIntervals: CoverageInterval[] = [];
	const intervalByMarkerEntryId = new Map<string, CoverageInterval>();
	const endOrdByCoversId = new Map<string, number>();
	const unitStartOrdByEndId = new Map<string, number>();
	for (const [endId, span] of unitByEndId) unitStartOrdByEndId.set(endId, span.fromOrd);
	for (const entry of branch) {
		if (!isObservationsRecordedEntry(entry)) continue;
		const toOrd = ordinals.get(entry.data.coversUpToId);
		if (toOrd === undefined) continue;
		let fromOrd: number | undefined;
		const coversFromId = entry.data.coversFromId;
		if (typeof coversFromId === "string" && coversFromId.length > 0) {
			fromOrd = ordinals.get(coversFromId);
		} else {
			fromOrd = unitByEndId.get(entry.data.coversUpToId)?.fromOrd;
		}
		// Fail-closed: a start past its end (or an unresolvable start) claims nothing.
		if (fromOrd === undefined || fromOrd > toOrd) continue;
		markerIntervals.push({ fromOrd, toOrd });
		intervalByMarkerEntryId.set(entry.id, { fromOrd, toOrd });
		endOrdByCoversId.set(entry.data.coversUpToId, toOrd);
	}
	markerIntervals.sort((a, b) => a.fromOrd - b.fromOrd || a.toOrd - b.toOrd);

	// The latest attempt state per coversUpToId (branch-order supersession), then the terminal
	// chains (both caps hit, no recorded marker) — each becomes a durable gap record.
	const pendingByEnd = new Map<string, ObservationsPendingEntryData>();
	for (const entry of branch) {
		if (!isObservationsPendingEntry(entry)) continue;
		pendingByEnd.set(entry.data.coversUpToId, entry.data);
	}
	const terminalPendings: { ord: number; pending: ObservationsPendingEntryData; toIndex: number }[] = [];
	for (const [coversUpToId, pending] of pendingByEnd) {
		if (dispatchTierFor(pending) !== "terminal") continue;
		const ord = ordinals.get(coversUpToId);
		if (ord === undefined) continue;
		terminalPendings.push({ ord, pending, toIndex: sourceIndexes[ord] });
	}
	terminalPendings.sort((a, b) => a.ord - b.ord);

	// One interleaved sweep: coverage atoms in ascending position order (a marker sorts before
	// a pending at the same position — the recorded marker supersedes the attempt). The
	// frontier F never legally jumps uncovered material: each jump records the hole it leapt.
	const gaps: CoverageGap[] = [];
	const holes: CoverageInterval[] = [];
	let frontier = -1;
	let mi = 0;
	let pi = 0;
	while (mi < markerIntervals.length || pi < terminalPendings.length) {
		const marker = markerIntervals[mi];
		const pending = terminalPendings[pi];
		// Markers first at equal positions (position key: marker.fromOrd vs pending.ord) —
		// a recorded marker covering a pending's end supersedes the attempt.
		if (marker && (!pending || marker.fromOrd <= pending.ord)) {
			if (marker.fromOrd > frontier + 1) holes.push({ fromOrd: frontier + 1, toOrd: marker.fromOrd - 1 });
			frontier = Math.max(frontier, marker.toOrd);
			mi++;
			continue;
		}
		if (pending) {
			if (pending.ord > frontier) {
				gaps.push({
					fromOrd: frontier + 1,
					toOrd: pending.ord,
					pending: pending.pending,
					toIndex: pending.toIndex,
					fromIndex: sourceIndexes[Math.max(0, frontier + 1)],
				});
				frontier = pending.ord;
			}
			pi++;
			continue;
		}
		break;
	}
	if (tipOrd > frontier) holes.push({ fromOrd: frontier + 1, toOrd: tipOrd });

	// Watermark: everything from the root is covered until the FIRST hole breaks contiguity.
	const watermark = holes.length > 0 ? holes[0].fromOrd - 1 : tipOrd;

	// Overlay resolution (fail-soft: an id that no longer resolves on this branch claims
	// nothing here; the run itself will fail closed at commit).
	const overlay: CoverageInterval[] = [];
	for (const claim of opts.inFlight ?? []) {
		const fromOrd = ordinals.get(claim.fromId);
		const toOrd = ordinals.get(claim.toId);
		if (fromOrd === undefined || toOrd === undefined || fromOrd > toOrd) continue;
		overlay.push({ fromOrd, toOrd });
	}
	overlay.sort((a, b) => a.fromOrd - b.fromOrd || a.toOrd - b.toOrd);

	let dispatchable = holes.map((hole) => ({ ...hole }));
	for (const claim of overlay) {
		const next: CoverageInterval[] = [];
		for (const hole of dispatchable) next.push(...subtract(hole, claim));
		dispatchable = next;
	}

	return {
		sourceIndexes,
		sourceIds,
		markerIntervals,
		gaps,
		holes,
		watermark,
		tipOrd,
		overlay,
		dispatchable,
		intervalByMarkerEntryId,
		endOrdByCoversId,
		unitStartOrdByEndId,
	};
}

/** Source ordinal → branch index. */
export function branchIndexAt(scan: CoverageScan, ord: number): number | undefined {
	return scan.sourceIndexes[ord];
}

/** The source entry ids covering one interval — `[fromId, toId]`. */
export function intervalIds(scan: CoverageScan, interval: CoverageInterval): { fromId: string; toId: string } {
	return { fromId: scan.sourceIds[interval.fromOrd], toId: scan.sourceIds[interval.toOrd] };
}

/** Branch indexes of an interval's endpoints. */
export function intervalIndexes(scan: CoverageScan, interval: CoverageInterval): { fromIndex: number; toIndex: number } {
	return { fromIndex: scan.sourceIndexes[interval.fromOrd], toIndex: scan.sourceIndexes[interval.toOrd] };
}

/** A gap interval's id pair — the region a manual retry re-observes. */
export function gapIds(scan: CoverageScan, gap: CoverageGap): { fromId: string; toId: string } {
	return { fromId: scan.sourceIds[gap.fromOrd], toId: scan.sourceIds[gap.toOrd] };
}

/**
 * Is a source ordinal a LEGAL compaction cut position (AC 2)? A boundary is legal iff
 * coverage from the region start through it is contiguous (it sits at-or-before the
 * watermark) AND no coverage atom straddles it. Operationally: the boundary must BE the end
 * of some coverage atom (a raw marker interval's `coversUpToId`, or a terminal gap's end).
 * Cutting mid-atom would drop an atom's raw content while excluding its observations (a
 * marker straddling the cutoff never renders); inside a terminal gap the content would drop
 * with its gap notice unrendered (a notice renders only when the gap's end is strictly
 * before the cutoff). `boundaryOrd === -1` (the branch head) is vacuously legal.
 */
export function isLegalCutPosition(scan: CoverageScan, boundaryOrd: number): boolean {
	if (boundaryOrd === -1) return true;
	if (boundaryOrd > scan.watermark) return false;
	for (const interval of scan.markerIntervals) {
		if (interval.fromOrd <= boundaryOrd && boundaryOrd < interval.toOrd) return false;
	}
	for (const gap of scan.gaps) {
		if (gap.fromOrd <= boundaryOrd && boundaryOrd < gap.toOrd) return false;
	}
	// At-or-before the watermark with no straddle ⇒ the boundary is covered by an atom that
	// ends exactly at it (any atom covering it ends ≥ it; not straddling ⇒ ends ≤ it).
	return true;
}
