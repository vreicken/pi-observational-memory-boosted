/**
 * `/om:reconnect-providers` — detection-only scan of the pi installation for
 * provider-registering extensions, and rebuild of the `om.workerExtensions` whitelist
 * (config key + worker argv from task 69c6199a).
 *
 * Operator contract (2026-11): DETECTION ONLY. The scan reuses pi's own resolution
 * machinery (`DefaultPackageManager.resolve()` with onMissing → "skip" — missing npm/git
 * sources are skipped, never installed), then greps candidate files for
 * `registerProvider(...)` calls. NO pi process is spawned, NO extension code is executed,
 * and NO auth storage, env or credential state is read. Every hit is a CANDIDATE, never a
 * verified provider: comments, prose and runtime conditionals all match the text pattern,
 * and the first real worker spawn (with 69c6199a's stderr surfacing) is ground truth.
 */
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
	DefaultPackageManager,
	getAgentDir,
	SettingsManager,
	type PathMetadata,
	type ResolvedResource,
} from "@earendil-works/pi-coding-agent";
import { OM_SETTINGS_NAMESPACE } from "../config.js";
import { resolveWorkerExtensionEntries } from "../spawn/extensions.js";

const BUILTIN_PREFIX = "builtin:";
const NPM_SUGAR = "npm:";
/** Per-file size cap for the package-wide text scan (~1 MB). */
const MAX_SCAN_BYTES = 1_000_000;
/** Directory-depth cap for the recursive package scan. */
const MAX_SCAN_DEPTH = 10;
const SOURCE_SUFFIXES = [".ts", ".tsx", ".js", ".mjs", ".cjs", ".jsx"] as const;

/** A `registerProvider(` with a string-literal first argument → best-effort provider name. */
const REGISTER_PROVIDER_NAMED_RE = /registerProvider\s*\(\s*["']([^"']+)["']/g;
/** Any `registerProvider(` call — the candidate-detection net (unnamed = unextracted). */
const REGISTER_PROVIDER_ANY_RE = /registerProvider\s*\(/g;

export interface ProviderCandidate {
	/** Manifest entry path of the pi resource (absolute). */
	entryPath: string;
	/** Package root for package-origin resources; undefined for discovered/configured files. */
	packageRoot: string | undefined;
	/** Raw pi `metadata.source` string (e.g. `npm:pi-commandcode-provider`, `auto`). */
	source: string;
	/** Human label: `package npm:…` / `package git…` / `package local` / `discovered` / `configured`. */
	sourceKind: string;
	/** Best-effort extracted provider names (empty = "(unextracted)" in the UI). */
	providerNames: string[];
	/** Files where a `registerProvider(` hit was found (absolute). */
	hitFiles: string[];
	/** The `om.workerExtensions` entry this candidate derives to. */
	whitelistEntry: string;
}

// ── own-package exclusion ───────────────────────────────────────────────────────────────

/**
 * OM's own package root = two levels above `src/providers/`. Whitelisting it would re-load
 * om inside workers (documented footgun in config.ts) — so the scan never offers it.
 */
const OWN_PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

let ownPackageNameCache: string | undefined;

function ownPackageName(): string {
	if (ownPackageNameCache === undefined) {
		try {
			const parsed = JSON.parse(readFileSync(join(OWN_PACKAGE_ROOT, "package.json"), "utf-8")) as { name?: unknown };
			ownPackageNameCache = typeof parsed.name === "string" ? parsed.name : "pi-observational-memory-boosted";
		} catch {
			ownPackageNameCache = "pi-observational-memory-boosted";
		}
	}
	return ownPackageNameCache;
}

function isWindows(): boolean {
	return process.platform === "win32";
}

function foldPath(path: string): string {
	return isWindows() ? path.toLowerCase() : path;
}

function isWithin(child: string, parent: string): boolean {
	const c = foldPath(child);
	const p = foldPath(parent);
	// Both separators accepted — resolver paths and joins may mix them on Windows.
	return c === p || c.startsWith(`${p}\\`) || c.startsWith(`${p}/`);
}

/** True when the resource IS om's own package (or a file inside it) — never a candidate. */
function isOwnPackage(resource: ResolvedResource): boolean {
	const root = resource.metadata.packageRoot ?? dirname(resource.path);
	if (foldPath(root) === foldPath(OWN_PACKAGE_ROOT) || isWithin(resource.path, OWN_PACKAGE_ROOT)) return true;
	const name = readPackageName(root);
	return name !== undefined && name === ownPackageName();
}

// ── text scan ───────────────────────────────────────────────────────────────────────────

function isScannableSource(name: string): boolean {
	return (SOURCE_SUFFIXES as readonly string[]).some((suffix) => name.endsWith(suffix));
}

/** Recursive `.ts`/`.js` family listing under a package root, skipping node_modules/dotfiles. */
export function collectSourceFiles(root: string, depth = 0): string[] {
	if (depth > MAX_SCAN_DEPTH) return [];
	const out: string[] = [];
	let entries: import("node:fs").Dirent[];
	try {
		entries = readdirSync(root, { withFileTypes: true });
	} catch {
		return out;
	}
	for (const entry of entries) {
		if (entry.name.startsWith(".")) continue;
		const full = join(root, entry.name);
		if (entry.isDirectory()) {
			if (entry.name === "node_modules") continue;
			out.push(...collectSourceFiles(full, depth + 1));
		} else if (entry.isFile() && isScannableSource(entry.name)) {
			out.push(full);
		}
	}
	return out;
}

/** Best-effort provider-name extraction from one source file's text (undefined = unextracted hit). */
export function extractProviderName(text: string): string | undefined {
	REGISTER_PROVIDER_NAMED_RE.lastIndex = 0;
	const match = REGISTER_PROVIDER_NAMED_RE.exec(text);
	return match?.[1];
}

function scanFile(filePath: string): { hit: boolean; provider?: string } {
	let size = 0;
	try {
		size = statSync(filePath).size;
	} catch {
		return { hit: false };
	}
	if (!Number.isFinite(size) || size > MAX_SCAN_BYTES) return { hit: false };
	let text: string;
	try {
		text = readFileSync(filePath, "utf-8");
	} catch {
		return { hit: false };
	}
	const named = extractProviderName(text);
	if (named !== undefined) return { hit: true, provider: named };
	REGISTER_PROVIDER_ANY_RE.lastIndex = 0;
	if (REGISTER_PROVIDER_ANY_RE.test(text)) return { hit: true };
	return { hit: false };
}

// ── whitelist-entry derivation ──────────────────────────────────────────────────────────

function readPackageName(packageRoot: string): string | undefined {
	try {
		const parsed = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf-8")) as { name?: unknown };
		return typeof parsed.name === "string" && parsed.name.length > 0 ? parsed.name : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Derive the `om.workerExtensions` entry for a resource, matching
 * `resolveWorkerExtensionEntries` semantics: `npm:<pkg>` sugar for USER-scope npm packages
 * (installed under `<agentDir>/npm/node_modules/`), absolute packageRoot for local/git
 * packages, absolute entry-file path for discovered/configured files. Project-scope npm
 * installs live outside the user-scope dir, so they resolve to their absolute packageRoot.
 */
export function deriveWhitelistEntry(resource: ResolvedResource, agentDir: string): string {
	const packageRoot = resource.metadata.packageRoot;
	if (packageRoot) {
		const userNpmRoot = join(agentDir, "npm", "node_modules");
		if (resource.metadata.source.startsWith(NPM_SUGAR) && isWithin(packageRoot, userNpmRoot)) {
			const name = readPackageName(packageRoot);
			if (name) return `${NPM_SUGAR}${name}`;
		}
		return packageRoot;
	}
	return resource.path;
}

function sourceKindLabel(metadata: PathMetadata): string {
	if (metadata.origin === "package") {
		if (metadata.source.startsWith(NPM_SUGAR)) return `package ${metadata.source}`;
		if (metadata.source.startsWith("git")) return `package git`;
		return "package local";
	}
	return metadata.source === "auto" ? "discovered" : "configured";
}

// ── the scan ────────────────────────────────────────────────────────────────────────────

interface ScanGroup {
	entryPath: string;
	packageRoot: string | undefined;
	source: string;
	sourceKind: string;
	whitelistEntry: string;
	providerNames: string[];
	hitFiles: string[];
}

/**
 * Scan the pi installation for provider-registering extension candidates. Uses pi's own
 * resolver — `SettingsManager.create(cwd, agentDir)` + `DefaultPackageManager.resolve()`
 * with onMissing → "skip", so missing npm/git sources are skipped, NEVER installed. Purely
 * detection: no pi spawn, no extension execution, no auth access. Candidates = enabled,
 * non-`builtin:` extension resources whose entry file or package sources mention
 * `registerProvider(`.
 */
export async function scanProviderCandidates(cwd: string, agentDir: string = getAgentDir()): Promise<ProviderCandidate[]> {
	const settingsManager = SettingsManager.create(cwd, agentDir);
	const packageManager = new DefaultPackageManager({ cwd, agentDir, settingsManager });
	const resolved = await packageManager.resolve(async () => "skip");

	const groups = new Map<string, ScanGroup>();
	for (const resource of resolved.extensions) {
		if (!resource.enabled || resource.path.startsWith(BUILTIN_PREFIX)) continue;
		if (isOwnPackage(resource)) continue;

		const packageRoot = resource.metadata.packageRoot;
		// The entry file is ALWAYS scanned; a package-origin resource ALSO scans its package
		// sources — the real `registerProvider(...)` call often lives outside the manifest
		// entry (e.g. pi-commandcode-provider registers in src/runtime.ts, its entry
		// index.ts only mentions it in comments).
		let files = collectEntryFiles(resource);
		if (packageRoot) {
			const packageFiles = collectSourceFiles(packageRoot);
			const seen = new Set(files.map(foldPath));
			files = [...files, ...packageFiles.filter((f) => !seen.has(foldPath(f)))];
		}

		const providerNames: string[] = [];
		const hitFiles: string[] = [];
		for (const file of files) {
			const { hit, provider } = scanFile(file);
			if (!hit) continue;
			hitFiles.push(file);
			if (provider && !providerNames.includes(provider)) providerNames.push(provider);
		}
		if (hitFiles.length === 0) continue;

		const key = foldPath(packageRoot ?? resource.path);
		const group = groups.get(key);
		if (group) {
			for (const name of providerNames) if (!group.providerNames.includes(name)) group.providerNames.push(name);
			group.hitFiles.push(...hitFiles);
			continue;
		}
		groups.set(key, {
			entryPath: resource.path,
			packageRoot,
			source: resource.metadata.source,
			sourceKind: sourceKindLabel(resource.metadata),
			whitelistEntry: deriveWhitelistEntry(resource, agentDir),
			providerNames,
			hitFiles,
		});
	}

	return [...groups.values()].map((group) => ({
		entryPath: group.entryPath,
		packageRoot: group.packageRoot,
		source: group.source,
		sourceKind: group.sourceKind,
		providerNames: group.providerNames,
		hitFiles: group.hitFiles,
		whitelistEntry: group.whitelistEntry,
	}));
}

function collectEntryFiles(resource: ResolvedResource): string[] {
	try {
		if (statSync(resource.path).isDirectory()) return collectSourceFiles(resource.path);
	} catch {
		return [];
	}
	return [resource.path];
}

// ── global-settings read / merge / write ────────────────────────────────────────────────

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function isNonEmptyString(value: unknown): value is string {
	return typeof value === "string" && value.length > 0;
}

/** Current `om.workerExtensions` from GLOBAL `<agentDir>/settings.json` (fresh read). */
export function readGlobalWorkerExtensions(agentDir: string = getAgentDir()): string[] {
	return readGlobalSettingsNamespace(agentDir).workerExtensions;
}

function readGlobalSettingsNamespace(
	agentDir: string,
): { workerExtensions: string[]; namespace: Record<string, unknown>; raw: Record<string, unknown> } {
	const settingsPath = join(agentDir, "settings.json");
	let raw: Record<string, unknown> = {};
	if (existsSync(settingsPath)) {
		let parsed: unknown;
		try {
			parsed = JSON.parse(readFileSync(settingsPath, "utf-8"));
		} catch (error) {
			// Never clobber an unreadable settings file — surface and stop.
			throw new Error(`global settings.json is not valid JSON (${settingsPath}): ${String(error)}`);
		}
		if (isRecord(parsed)) raw = parsed;
	}
	const namespace = isRecord(raw[OM_SETTINGS_NAMESPACE]) ? (raw[OM_SETTINGS_NAMESPACE] as Record<string, unknown>) : {};
	const existing = Array.isArray(namespace.workerExtensions)
		? namespace.workerExtensions.filter(isNonEmptyString)
		: [];
	return { workerExtensions: existing, namespace, raw };
}

/** Current `om.workerExtensions` from PROJECT `<cwd>/.pi/settings.json` (shadow warning source). */
export function readProjectWorkerExtensions(cwd: string): string[] {
	const projectPath = join(cwd, ".pi", "settings.json");
	if (!existsSync(projectPath)) return [];
	try {
		const parsed = JSON.parse(readFileSync(projectPath, "utf-8")) as Record<string, unknown>;
		const namespace = isRecord(parsed[OM_SETTINGS_NAMESPACE]) ? (parsed[OM_SETTINGS_NAMESPACE] as Record<string, unknown>) : {};
		return Array.isArray(namespace.workerExtensions) ? namespace.workerExtensions.filter(isNonEmptyString) : [];
	} catch {
		return [];
	}
}

/**
 * Fold an entry to its RESOLVED form for dedupe comparisons (see resolveWorkerExtensionEntries):
 * `npm:` sugar and the absolute user-scope install path collapse to the same form; case-insensitive
 * on Windows (NTFS paths), exact elsewhere.
 */
function resolvedEntryForm(entry: string, masterCwd: string, agentDir: string): string {
	const [form] = resolveWorkerExtensionEntries([entry], masterCwd, agentDir);
	const base = form ?? entry;
	return isWindows() ? base.toLowerCase() : base;
}

/**
 * Merge additions into an existing whitelist, deduping by RESOLVED form
 * (`resolveWorkerExtensionEntries` semantics, case-insensitive on Windows). Existing
 * entries are preserved in place and win over additions.
 */
export function mergeWorkerExtensions(
	existing: readonly string[],
	additions: readonly string[],
	masterCwd: string,
	agentDir: string = getAgentDir(),
): string[] {
	const resolved = (entry: string): string => resolvedEntryForm(entry, masterCwd, agentDir);
	const seen = new Set<string>();
	const merged: string[] = [];
	for (const entry of existing) {
		if (seen.has(resolved(entry))) continue;
		seen.add(resolved(entry));
		merged.push(entry);
	}
	for (const entry of additions) {
		if (seen.has(resolved(entry))) continue;
		seen.add(resolved(entry));
		merged.push(entry);
	}
	return merged;
}

/**
 * The additions whose RESOLVED form is NOT already present in `existing`, deduped among
 * themselves. MEMBERSHIP-based — never derive "what is new" from list lengths:
 * `mergeWorkerExtensions` dedupes the existing list too, so `merged.slice(existing.length)`
 * hides a genuinely new candidate whenever the existing list holds two entries with the
 * same resolved form (e.g. a hand-edited list carrying both `npm:pkg-a` and its absolute
 * user-scope path — the exact shape QA caught in the first implementation).
 */
export function filterUnseenEntries(
	existing: readonly string[],
	additions: readonly string[],
	masterCwd: string,
	agentDir: string = getAgentDir(),
): string[] {
	const seen = new Set(existing.map((entry) => resolvedEntryForm(entry, masterCwd, agentDir)));
	const unseen: string[] = [];
	for (const entry of additions) {
		const form = resolvedEntryForm(entry, masterCwd, agentDir);
		if (seen.has(form)) continue;
		seen.add(form);
		unseen.push(entry);
	}
	return unseen;
}

/**
 * Write `om.workerExtensions` into GLOBAL `<agentDir>/settings.json` under the
 * `observational-memory` namespace: direct read-modify-write, preserving all other keys
 * and existing namespace content (SettingsManager has no generic setter; OM has no runtime
 * deps — an unlocked once-per-confirm write is the accepted shape). Project-level settings
 * are never touched.
 */
export function writeGlobalWorkerExtensions(
	agentDir: string,
	additions: readonly string[],
	masterCwd: string,
): { existing: string[]; merged: string[] } {
	const { workerExtensions: existing, namespace, raw } = readGlobalSettingsNamespace(agentDir);
	const merged = mergeWorkerExtensions(existing, additions, masterCwd, agentDir);
	raw[OM_SETTINGS_NAMESPACE] = { ...namespace, workerExtensions: merged };
	writeFileSync(join(agentDir, "settings.json"), `${JSON.stringify(raw, null, 2)}\n`);
	return { existing, merged };
}

// ── display ─────────────────────────────────────────────────────────────────────────────

/** One line per candidate: `provider — source kind — whitelist entry`, honest "(unextracted)" label. */
export function describeCandidate(candidate: ProviderCandidate): string {
	const names = candidate.providerNames.length > 0 ? candidate.providerNames.join(", ") : "(unextracted)";
	return `${names} — ${candidate.sourceKind} — ${candidate.whitelistEntry}`;
}

/** Shorten hit-file lists for display: paths relative to the package root / cwd when possible. */
export function formatHitFiles(candidate: ProviderCandidate, cwd: string): string {
	const base = candidate.packageRoot ?? cwd;
	const parts = candidate.hitFiles.slice(0, 5).map((file) => {
		const rel = foldPath(file).startsWith(foldPath(base)) ? file.slice(base.length + 1) : file;
		return rel;
	});
	const hidden = candidate.hitFiles.length - parts.length;
	return `${parts.join(", ")}${hidden > 0 ? ` (+${hidden} more)` : ""}`;
}
