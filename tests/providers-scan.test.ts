import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import {
	collectSourceFiles,
	deriveWhitelistEntry,
	describeCandidate,
	extractProviderName,
	filterUnseenEntries,
	formatHitFiles,
	type ProviderCandidate,
	mergeWorkerExtensions,
	readGlobalWorkerExtensions,
	readProjectWorkerExtensions,
	scanProviderCandidates,
	writeGlobalWorkerExtensions,
} from "../src/providers/scan.js";

// ── extractProviderName ──────────────────────────────────────────────────────────────────

describe("extractProviderName", () => {
	it("extracts a single-quoted provider name with whitespace after the paren", () => {
		expect(extractProviderName(`this.pi.registerProvider( 'router', {...})`)).toBe("router");
	});

	it("extracts a double-quoted provider name", () => {
		expect(extractProviderName(`pi.registerProvider("commandcode", { models: [] })`)).toBe("commandcode");
	});

	it("matches comment mentions too — the candidate contract is honest, not verified", () => {
		expect(extractProviderName(`// pi.registerProvider("commented", x)`)).toBe("commented");
	});

	it("returns undefined when the first argument is not a string literal (unextracted hit)", () => {
		expect(extractProviderName(`pi.registerProvider(PROVIDER_NAME, {})`)).toBeUndefined();
	});

	it("returns undefined for prose that only mentions registerProvider without a call", () => {
		expect(extractProviderName(`docs: how to use registerProvider with models`)).toBeUndefined();
	});
});

// ── collectSourceFiles ───────────────────────────────────────────────────────────────────

describe("collectSourceFiles", () => {
	it("walks recursively, skipping node_modules and dotfiles/dot-dirs", () => {
		const root = mkdtempSync(join(tmpdir(), "om-scan-"));
		try {
			mkdirSync(join(root, "src", "node_modules", "dep"), { recursive: true });
			mkdirSync(join(root, "src", ".hidden"), { recursive: true });
			mkdirSync(join(root, "src", "deep"), { recursive: true });
			writeFileSync(join(root, "index.ts"), "");
			writeFileSync(join(root, "src", "runtime.js"), "");
			writeFileSync(join(root, "src", "deep", "more.mjs"), "");
			writeFileSync(join(root, "src", "node_modules", "dep", "hidden.ts"), "");
			writeFileSync(join(root, "src", ".hidden", "secret.ts"), "");
			writeFileSync(join(root, "readme.md"), "");
			writeFileSync(join(root, "ext.ts.disabled"), "");
			const files = collectSourceFiles(root);
			const names = files.map((f) => f.slice(root.length + 1));
			expect(names).toContain("index.ts");
			expect(names).toContain(join("src", "runtime.js"));
			expect(names).toContain(join("src", "deep", "more.mjs"));
			expect(names.some((n) => n.includes("node_modules"))).toBe(false);
			expect(names.some((n) => n.includes(".hidden"))).toBe(false);
			expect(names).not.toContain("readme.md");
			// `.disabled` is never a scannable source suffix
			expect(names.some((n) => n.endsWith(".disabled"))).toBe(false);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

// ── deriveWhitelistEntry ─────────────────────────────────────────────────────────────────

describe("deriveWhitelistEntry", () => {
	const agentDir = getAgentDir();
	const npmRoot = join(agentDir, "npm", "node_modules");

	it("derives npm: sugar for a user-scope npm package", () => {
		const pkgRoot = join(npmRoot, "pi-fake-provider");
		const entry = deriveWhitelistEntry(
			{
				path: join(pkgRoot, "index.ts"),
				enabled: true,
				metadata: { source: "npm:pi-fake-provider", scope: "user", origin: "package", packageRoot: pkgRoot },
			},
			agentDir,
		);
		// package.json absent → falls back to the absolute packageRoot (never a wrong sugar)
		expect(entry).toBe(pkgRoot);
	});

	it("derives npm: sugar from package.json name for a user-scope npm package", () => {
		// A throwaway agent dir so the "user-scope install location" is a real temp path.
		const fakeAgentDir = mkdtempSync(join(tmpdir(), "om-npmagent-"));
		const pkgRoot = join(fakeAgentDir, "npm", "node_modules", "pi-fake-provider");
		try {
			mkdirSync(pkgRoot, { recursive: true });
			writeFileSync(join(pkgRoot, "package.json"), JSON.stringify({ name: "pi-fake-provider" }));
			const entry = deriveWhitelistEntry(
				{
					path: join(pkgRoot, "index.ts"),
					enabled: true,
					metadata: {
						source: "npm:pi-fake-provider",
						scope: "user",
						origin: "package",
						packageRoot: pkgRoot,
					},
				},
				fakeAgentDir,
			);
			expect(entry).toBe("npm:pi-fake-provider");
		} finally {
			rmSync(fakeAgentDir, { recursive: true, force: true });
		}
	});

	it("keeps the absolute packageRoot for a local/git package", () => {
		const pkgRoot = "C:/somewhere/else/pkg";
		const entry = deriveWhitelistEntry(
			{
				path: join(pkgRoot, "index.ts"),
				enabled: true,
				metadata: { source: pkgRoot, scope: "user", origin: "package", packageRoot: pkgRoot },
			},
			agentDir,
		);
		expect(entry).toBe(pkgRoot);
	});

	it("keeps the absolute packageRoot for a PROJECT-scope npm package (not the user-scope dir)", () => {
		// `npm:` source, but the package root lives outside `<agentDir>/npm/node_modules` — the
		// sugar would resolve to the WRONG directory, so the absolute root is the honest form.
		const projectRoot = join(tmpdir(), "om-project-npm", "node_modules", "pi-fake-provider");
		const entry = deriveWhitelistEntry(
			{
				path: join(projectRoot, "index.ts"),
				enabled: true,
				metadata: { source: "npm:pi-fake-provider", scope: "project", origin: "package", packageRoot: projectRoot },
			},
			agentDir,
		);
		expect(entry).toBe(projectRoot);
	});

	it("uses the absolute entry path for a discovered file", () => {
		const entryPath = join(agentDir, "extensions", "router-models.ts");
		const entry = deriveWhitelistEntry(
			{ path: entryPath, enabled: true, metadata: { source: "auto", scope: "user", origin: "top-level" } },
			agentDir,
		);
		expect(entry).toBe(entryPath);
	});
});

// ── mergeWorkerExtensions ────────────────────────────────────────────────────────────────

describe("mergeWorkerExtensions", () => {
	const cwd = process.cwd();

	it("preserves existing entries and appends only unseen additions", () => {
		const existing = [join(getAgentDir(), "npm", "node_modules", "pkg-a")];
		const merged = mergeWorkerExtensions(existing, ["npm:pkg-b", "npm:pkg-a"], cwd);
		expect(merged).toEqual([...existing, "npm:pkg-b"]);
	});

	it("dedupes by RESOLVED form: npm: sugar vs the absolute user-scope install path", () => {
		const agentDir = getAgentDir();
		const absolute = join(agentDir, "npm", "node_modules", "pkg-a");
		const merged = mergeWorkerExtensions(["npm:pkg-a"], [absolute], cwd, agentDir);
		expect(merged).toEqual(["npm:pkg-a"]);
	});

	it("dedupes case-insensitively on Windows", () => {
		const absolute = join(getAgentDir(), "npm", "node_modules", "pkg-a");
		const variant = process.platform === "win32" ? absolute.toUpperCase() : absolute + "-suffix";
		const merged = mergeWorkerExtensions([absolute], [variant], process.cwd());
		if (process.platform === "win32") expect(merged).toEqual([absolute]);
		else expect(merged).toEqual([absolute, variant]);
	});
});

// ── filterUnseenEntries (membership-based pending — QA finding f1442237) ─────────────────

describe("filterUnseenEntries", () => {
	const cwd = process.cwd();

	it("returns a genuinely new candidate even when the existing list holds resolved-equivalent duplicates", () => {
		const agentDir = getAgentDir();
		const absoluteDup = join(agentDir, "npm", "node_modules", "pkg-a");
		// The exact QA repro: `mergeWorkerExtensions` of this pair + ["npm:pkg-b"] returns a
		// list of length 2 — a length-derived pending would be [] and the new candidate would
		// silently drop. Membership keeps it.
		expect(filterUnseenEntries(["npm:pkg-a", absoluteDup], ["npm:pkg-b"], cwd, agentDir)).toEqual(["npm:pkg-b"]);
		// And the merge itself stays a 2-entry list (the length the old slice logic trusted).
		expect(mergeWorkerExtensions(["npm:pkg-a", absoluteDup], ["npm:pkg-b"], cwd, agentDir)).toEqual([
			"npm:pkg-a",
			"npm:pkg-b",
		]);
	});

	it("dedupes additions among themselves and passes through an empty result", () => {
		expect(filterUnseenEntries(["npm:pkg-a"], ["npm:pkg-a", "npm:pkg-b", "npm:pkg-a"], cwd)).toEqual(["npm:pkg-b"]);
		expect(filterUnseenEntries(["npm:pkg-a"], ["npm:pkg-a"], cwd)).toEqual([]);
	});
});

// ── global settings write ────────────────────────────────────────────────────────────────

describe("writeGlobalWorkerExtensions", () => {
	let agentDir: string;

	afterEach(() => {
		if (agentDir) rmSync(agentDir, { recursive: true, force: true });
	});

	function prepareAgentDir(initial?: string): string {
		agentDir = mkdtempSync(join(tmpdir(), "om-writetest-"));
		if (initial !== undefined) writeFileSync(join(agentDir, "settings.json"), initial);
		return agentDir;
	}

	it("creates the namespace in a missing settings file", () => {
		prepareAgentDir();
		const { existing, merged } = writeGlobalWorkerExtensions(agentDir, ["npm:pkg-a"], process.cwd());
		expect(existing).toEqual([]);
		expect(merged).toEqual(["npm:pkg-a"]);
		const raw = JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf-8")) as Record<string, unknown>;
		expect(raw).toEqual({ "observational-memory": { workerExtensions: ["npm:pkg-a"] } });
	});

	it("preserves other keys and existing namespace content, merging workerExtensions", () => {
		prepareAgentDir(
			JSON.stringify({
				theme: "dark",
				"observational-memory": { chunkTokens: 9999, workerExtensions: ["npm:pkg-old"] },
			}),
		);
		const { existing, merged } = writeGlobalWorkerExtensions(agentDir, ["npm:pkg-new"], process.cwd());
		expect(existing).toEqual(["npm:pkg-old"]);
		expect(merged).toEqual(["npm:pkg-old", "npm:pkg-new"]);
		const raw = JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf-8")) as Record<string, unknown>;
		expect(raw.theme).toBe("dark");
		expect(raw["observational-memory"]).toEqual({ chunkTokens: 9999, workerExtensions: ["npm:pkg-old", "npm:pkg-new"] });
	});

	it("dedupes an addition already present in its resolved form", () => {
		prepareAgentDir(JSON.stringify({ "observational-memory": { workerExtensions: ["npm:pkg-a"] } }));
		const absolute = join(agentDir, "npm", "node_modules", "pkg-a");
		const { merged } = writeGlobalWorkerExtensions(agentDir, [absolute], process.cwd());
		expect(merged).toEqual(["npm:pkg-a"]);
	});

	it("refuses to clobber an unreadable settings file", () => {
		const dir = prepareAgentDir("{ not json");
		expect(() => writeGlobalWorkerExtensions(dir, ["npm:pkg-a"], process.cwd())).toThrow(/not valid JSON/);
	});

	it("readGlobalWorkerExtensions reads the fresh global list", () => {
		prepareAgentDir(JSON.stringify({ "observational-memory": { workerExtensions: ["npm:pkg-x"] } }));
		expect(readGlobalWorkerExtensions(agentDir)).toEqual(["npm:pkg-x"]);
	});
});

describe("readProjectWorkerExtensions", () => {
	let cwd: string;

	afterEach(() => {
		if (cwd) rmSync(cwd, { recursive: true, force: true });
	});

	it("reads the project-level list", () => {
		cwd = mkdtempSync(join(tmpdir(), "om-proj-"));
		mkdirSync(join(cwd, ".pi"), { recursive: true });
		writeFileSync(
			join(cwd, ".pi", "settings.json"),
			JSON.stringify({ "observational-memory": { workerExtensions: ["npm:proj-pkg"] } }),
		);
		expect(readProjectWorkerExtensions(cwd)).toEqual(["npm:proj-pkg"]);
	});

	it("returns empty when no project settings exist or they are unreadable", () => {
		cwd = mkdtempSync(join(tmpdir(), "om-proj-"));
		expect(readProjectWorkerExtensions(cwd)).toEqual([]);
		mkdirSync(join(cwd, ".pi"), { recursive: true });
		writeFileSync(join(cwd, ".pi", "settings.json"), "{ not json");
		expect(readProjectWorkerExtensions(cwd)).toEqual([]);
	});
});

// ── the scan itself (real pi resolver, temp agent dir) ───────────────────────────────────

describe("scanProviderCandidates", () => {
	let agentDir: string;
	let cwd: string;

	afterEach(() => {
		if (agentDir) rmSync(agentDir, { recursive: true, force: true });
		if (cwd) rmSync(cwd, { recursive: true, force: true });
	});

	function prepare(): void {
		agentDir = mkdtempSync(join(tmpdir(), "om-scanagent-"));
		cwd = mkdtempSync(join(tmpdir(), "om-scanproj-"));
	}

	function makePackage(root: string, name: string): void {
		mkdirSync(join(root, "src"), { recursive: true });
		writeFileSync(join(root, "package.json"), JSON.stringify({ name, pi: { extensions: ["./index.ts"] } }));
		// The commandcode shape: the manifest entry mentions registerProvider only in a
		// comment; the real call lives in a package source file.
		writeFileSync(join(root, "index.ts"), `// pi.registerProvider("${name}-comment", ...);`);
		writeFileSync(
			join(root, "src", "runtime.ts"),
			`export function boot(pi) { pi.registerProvider("${name}-prov", {}); }`,
		);
	}

	it("finds discovered files and package sources, grouped by packageRoot", async () => {
		prepare();
		mkdirSync(join(agentDir, "extensions"), { recursive: true });
		writeFileSync(join(agentDir, "extensions", "router-models.ts"), `pi.registerProvider("router", {});`);
		writeFileSync(join(agentDir, "extensions", "off.ts.disabled"), `pi.registerProvider("disabled-prov");`);

		const pkgRoot = join(cwd, "packages", "fake-provider");
		makePackage(pkgRoot, "fake");
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ packages: [{ source: pkgRoot.split(sep).join("/") }] }));

		const candidates = await scanProviderCandidates(cwd, agentDir);
		expect(candidates).toHaveLength(2);

		const discovered = candidates.find((c) => c.sourceKind === "discovered");
		expect(discovered).toBeDefined();
		expect(discovered?.providerNames).toEqual(["router"]);
		expect(discovered?.whitelistEntry).toBe(join(agentDir, "extensions", "router-models.ts"));
		expect(discovered?.packageRoot).toBeUndefined();

		const pkg = candidates.find((c) => c.sourceKind === "package local");
		expect(pkg).toBeDefined();
		expect([...(pkg?.providerNames ?? [])].sort()).toEqual(["fake-comment", "fake-prov"].sort());
		expect(pkg?.whitelistEntry).toBe(pkgRoot);
		expect(pkg?.packageRoot).toBe(pkgRoot);
		// hits include the entry file (comment mention) AND the real src call
		expect(pkg?.hitFiles.some((f) => f.endsWith("index.ts"))).toBe(true);
		expect(pkg?.hitFiles.some((f) => f.endsWith(join("src", "runtime.ts")))).toBe(true);
	});

	it("excludes om's own package by name (the whitelist self-reload footgun)", async () => {
		prepare();
		const pkgRoot = join(cwd, "packages", "pi-observational-memory-boosted");
		makePackage(pkgRoot, "pi-observational-memory-boosted");
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ packages: [{ source: pkgRoot.split(sep).join("/") }] }));
		const candidates = await scanProviderCandidates(cwd, agentDir);
		expect(candidates).toHaveLength(0);
	});

	it("excludes disabled resources and files with no registerProvider mention", async () => {
		prepare();
		mkdirSync(join(agentDir, "extensions"), { recursive: true });
		writeFileSync(join(agentDir, "extensions", "silent.ts"), `export const x = 1;`);
		writeFileSync(join(agentDir, "extensions", "gated.ts.disabled"), `pi.registerProvider("disabled");`);
		const candidates = await scanProviderCandidates(cwd, agentDir);
		expect(candidates).toHaveLength(0);
	});

	it("reports an unextracted hit (unnamed registerProvider call) as an honest candidate", async () => {
		prepare();
		mkdirSync(join(agentDir, "extensions"), { recursive: true });
		writeFileSync(join(agentDir, "extensions", "unnamed.ts"), `pi.registerProvider(getName(), {});`);
		const candidates = await scanProviderCandidates(cwd, agentDir);
		expect(candidates).toHaveLength(1);
		expect(candidates[0]?.providerNames).toEqual([]);
		expect(candidates[0]?.hitFiles.some((f) => f.endsWith("unnamed.ts"))).toBe(true);
	});
});

// ── display helpers ──────────────────────────────────────────────────────────────────────

describe("describeCandidate", () => {
	const base: ProviderCandidate = {
		entryPath: "/agent/extensions/router-models.ts",
		packageRoot: undefined,
		source: "auto",
		sourceKind: "discovered",
		providerNames: ["router"],
		hitFiles: ["/agent/extensions/router-models.ts"],
		whitelistEntry: "/agent/extensions/router-models.ts",
	};

	it("renders provider name, source kind and the derived whitelist entry", () => {
		expect(describeCandidate(base)).toBe("router — discovered — /agent/extensions/router-models.ts");
	});

	it("keeps an unextracted hit honest instead of inventing a name", () => {
		expect(describeCandidate({ ...base, providerNames: [] })).toBe(
			"(unextracted) — discovered — /agent/extensions/router-models.ts",
		);
	});
});

describe("formatHitFiles", () => {
	it("shortens hits relative to the package root and caps the list", () => {
		const base = process.platform === "win32" ? "C:/pkg" : "/pkg";
		const candidate: ProviderCandidate = {
			entryPath: join(base, "index.ts"),
			packageRoot: base,
			source: "src",
			sourceKind: "package local",
			providerNames: ["p"],
			hitFiles: [join(base, "index.ts"), join(base, "src", "runtime.ts"), join(base, "src", "a.ts"), join(base, "src", "b.ts"), join(base, "src", "c.ts"), join(base, "src", "d.ts")],
			whitelistEntry: base,
		};
		const line = formatHitFiles(candidate, "/proj");
		expect(line).toContain("index.ts");
		expect(line).toContain(join("src", "runtime.ts"));
		expect(line).toContain("(+1 more)");
	});
});
