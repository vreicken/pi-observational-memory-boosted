/**
 * The path-contract invariant (task bfbbffd2 AC 1). The consolidator child only ever sees
 * paths through prose: the kickoff prompt (buildConsolidatorPrompt), the system prompt
 * (CONSOLIDATOR_SYSTEM) and the tool descriptions. The bug this pins: those prose sites
 * speak project-relative `.memory/…` paths while the sandbox root is already the
 * `.memory/<sessionId>/` directory, so a literal resolution nests one level too deep and the
 * child's own ls/grep (which skip dot-names) can never see the dir it created.
 *
 * The invariant: EVERY `.md` path mention in either prose site, resolved through the ONE
 * shared sandbox resolver the child's scoped tools actually use (resolveWithinMemory — the
 * same root buildWorkerEnv passes as OM_MEMORY_DIR), lands DIRECTLY under the memory root —
 * reachable by the parent-side readers (journeyPath, indexPath, listTopics). Extraction is a
 * regex over the prose, so any future path mention added to either site is covered
 * automatically.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CONSOLIDATOR_SYSTEM } from "../agent/consolidator/prompt.js";
import { buildConsolidatorPrompt } from "../src/hooks/consolidator-trigger.js";
import { buildWorkerEnv } from "../src/spawn/launch.js";
import {
	INDEX_FILENAME,
	JOURNEY_FILENAME,
	indexPath,
	journeyPath,
	listTopics,
	resolveWithinMemory,
} from "../src/memory/paths.js";

/**
 * Every `.md` path mention in prose. Requires at least one path character before the dot so
 * prose fragments like "the filename without .md" are not extracted as paths. Path chars
 * cover word chars, dots, slashes and win32 backslashes (`.memory/JOURNEY.md` extracts whole).
 */
const MD_MENTION_RE = /[A-Za-z0-9_./\\-]+\.md/g;

describe("consolidator path contract (AC 1)", () => {
	let memoryRoot: string;

	beforeEach(() => {
		memoryRoot = mkdtempSync(join(tmpdir(), "om-contract-"));
	});

	afterEach(() => {
		rmSync(memoryRoot, { recursive: true, force: true });
	});

	/** Every distinct `.md` mention a prose site makes, resolved against the sandbox root. */
	function extractMentions(prose: string): { mention: string; resolved: string }[] {
		const mentions = [...new Set(prose.match(MD_MENTION_RE) ?? [])];
		return mentions.map((mention) => ({ mention, resolved: resolveWithinMemory(memoryRoot, mention)! }));
	}

	/** The shared contract: every mention resolves to a file directly under the memory root. */
	function expectContractHolds(prose: string, source: string): void {
		const mentions = extractMentions(prose);
		// The extraction must actually bite — an empty prose site would vacuously pass.
		expect(mentions.length, `${source} must mention at least one .md path`).toBeGreaterThan(0);
		for (const { mention, resolved } of mentions) {
			expect(resolved, `${source}: "${mention}" must resolve inside the sandbox`).toBeDefined();
			expect(
				dirname(resolved),
				`${source}: "${mention}" must land directly under the memory root, not a nested dir`,
			).toBe(memoryRoot);
		}
	}

	/** Special files map onto the parent-side readers; topic mentions are listTopics-visible. */
	function expectParentReadersSee(prose: string, source: string): void {
		for (const { mention, resolved } of extractMentions(prose)) {
			if (basename(mention) === JOURNEY_FILENAME) {
				expect(resolved, `${source}: JOURNEY mention must normalize to journeyPath`).toBe(journeyPath(memoryRoot));
			} else if (basename(mention) === INDEX_FILENAME) {
				expect(resolved, `${source}: INDEX mention must normalize to indexPath`).toBe(indexPath(memoryRoot));
			} else {
				// A topic mention must land where listTopics looks: write a stub topic at the
				// resolved path and expect the parent-side reader to see it.
				writeFileSync(
					resolved,
					`---\nid: ${basename(resolved).replace(/\.md$/, "")}\ntitle: ${basename(resolved)}\nsummary: stub\nupdated: 2026-05-02\n---\nbody\n`,
				);
			}
		}
		const filenames = listTopics(memoryRoot).map((t) => t.filename);
		for (const { mention } of extractMentions(prose)) {
			const base = basename(mention);
			if (base === JOURNEY_FILENAME || base === INDEX_FILENAME) continue;
			expect(filenames, `${source}: topic mention "${mention}" must be visible to listTopics`).toContain(base);
		}
	}

	it("the kickoff prompt's .md mentions all resolve directly under the memory root", () => {
		const { stdinPayload, instruction } = buildConsolidatorPrompt(memoryRoot, [], 400, []);
		const prose = `${stdinPayload}\n${instruction}`;
		expectContractHolds(prose, "buildConsolidatorPrompt");
		expectParentReadersSee(prose, "buildConsolidatorPrompt");
	});

	it("the consolidator system prompt's .md mentions all resolve directly under the memory root", () => {
		expectContractHolds(CONSOLIDATOR_SYSTEM, "CONSOLIDATOR_SYSTEM");
		expectParentReadersSee(CONSOLIDATOR_SYSTEM, "CONSOLIDATOR_SYSTEM");
	});

	it("resolves through the SAME root buildWorkerEnv hands the child as OM_MEMORY_DIR", () => {
		const env = buildWorkerEnv("consolidator", { memoryRoot, runId: "run-contract" });
		// Pin the root identity: the contract above is only meaningful if the resolver's root is
		// exactly what the child's scoped tools receive.
		expect(env.OM_MEMORY_DIR).toBe(memoryRoot);
	});
});
