/**
 * `.memory/` substrate (Phase B). The filesystem IS the long-term recall interface: the master
 * reads topic files with ordinary `ls`/`read`/`grep`. Topic files are NOT rolled back by `/tree`
 * (they track the repo, not the session branch).
 *
 * Layout under <project>/.memory/:
 *   INDEX.md            — orchestrator-owned; (re)rendered from topic front-matter
 *   <topic>.md          — consolidator-authored; YAML front-matter + current-state prose
 *   .runs/<id>.json     — transient worker IPC (not GC'd in v1)
 *
 * All writes are atomic (temp + rename) so a reader never sees a half-written file.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";

export const INDEX_FILENAME = "INDEX.md";
/**
 * The running, whole-project descriptive history. Consolidator-authored prose (no front-matter),
 * pushed into every compaction block for orientation. Like INDEX.md it is a special file, NOT a
 * topic file: it is excluded from `listTopics`/the memory map and read verbatim at compaction.
 */
export const JOURNEY_FILENAME = "JOURNEY.md";

/** The project-level `.memory/` base. Per-session roots live one level below it. */
export function memoryBaseDir(cwd: string): string {
	return join(cwd, ".memory");
}

/**
 * The per-session memory root: `.memory/<sessionId>/`. All durable long-term memory (INDEX,
 * topic files, JOURNEY) and transient `.runs/` IPC are scoped under here so two sessions in the
 * same project never share consolidator output. Keyed by the immutable session header id
 * (survives /name, /resume, /tree) — NOT the session filename or display name.
 */
export function sessionMemoryRoot(cwd: string, sessionId: string): string {
	return join(memoryBaseDir(cwd), sessionId);
}

export function indexPath(root: string): string {
	return join(root, INDEX_FILENAME);
}

export function journeyPath(root: string): string {
	return join(root, JOURNEY_FILENAME);
}

/** Read `.memory/JOURNEY.md` body, trimmed. Returns undefined when missing or effectively empty. */
export function readJourney(root: string): string | undefined {
	const path = journeyPath(root);
	if (!existsSync(path)) return undefined;
	try {
		const body = readFileSync(path, "utf-8").trim();
		return body.length > 0 ? body : undefined;
	} catch {
		return undefined;
	}
}

/** Atomic write (temp + rename). Creates parent dirs as needed. */
export function atomicWrite(path: string, content: string): void {
	mkdirSync(dirname(path), { recursive: true });
	const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
	writeFileSync(tmp, content, "utf-8");
	renameSync(tmp, path);
}

/**
 * Normalize a requested path string BEFORE resolving it against the sandbox root:
 * win32 backslashes become `/`, then leading `./` and `.memory/` segments are stripped
 * (repeatedly, so `./.memory/.memory/x` collapses too). Empty remainder = the root itself.
 *
 * Why: the sandbox root IS the session's `.memory/<sessionId>/` directory, but the prose
 * contract (kickoff prompt, CONSOLIDATOR_SYSTEM, tool descriptions) speaks project-relative
 * `.memory/…` paths, and a model can also invent them. Without normalization such a request
 * resolves one level too deep (a nested `<root>/.memory/` dir the child's own ls/grep can
 * never see — both skip dot-names), orphaning JOURNEY.md and topic files from INDEX.md.
 * With it, every `.memory/…` mention is true from the child's view: it lands at the root.
 * Backslashes are normalized on all platforms: the only producer of `\` separators here is
 * a model quoting a win32 path, and a literal `.memory\x.md` POSIX filename is not a shape
 * anything in this repo writes.
 *
 * Also exported for the post-run reconciler (src/memory/reconcile.ts): a relative path
 * collected from inside the stranded nested dir gets the SAME leading-`.memory/`-strip
 * before it becomes a root-level destination, so the doubled shape
 * `<root>/.memory/.memory/x.md` converges to root `x.md` instead of recreating the nested
 * dir the reconciler exists to remove.
 */
export function normalizeMemoryPath(requestedPath: string): string {
	let p = requestedPath.replace(/\\/g, "/");
	let prev: string;
	do {
		prev = p;
		p = p.replace(/^\.\/+/, "").replace(/^\.memory\/+/, "");
		// A bare `.memory` (no trailing segment) means the root itself — there is no legit file
		// of that name in the sandbox, only the nested-dir bug shape.
		if (p === ".memory") p = "";
	} while (p !== prev);
	return p;
}

/**
 * Resolve a (possibly relative) path against the session memory sandbox root and confirm it
 * stays inside. Returns the absolute path, or undefined if it escapes the sandbox. A leading
 * `.memory/` segment (and `./`, win32 `\`) is normalized away first (see
 * normalizeMemoryPath), so prose-style `.memory/JOURNEY.md` requests land at the root.
 * The consolidator's scoped tools use this to reject any path outside the sandbox
 * (design risk 6).
 */
export function resolveWithinMemory(root: string, requestedPath: string): string | undefined {
	const base = resolve(root);
	const abs = resolve(base, normalizeMemoryPath(requestedPath));
	const rel = relative(base, abs);
	if (rel === "" || rel === ".") return abs; // the session memory root itself
	if (rel.startsWith("..") || resolve(base, rel) !== abs) return undefined;
	return abs;
}

export type TopicFrontMatter = {
	id?: string;
	title?: string;
	summary?: string;
	updated?: string;
};

export type Topic = TopicFrontMatter & {
	/** Path relative to the project root, e.g. ".memory/auth.md". */
	path: string;
	/** Bare filename, e.g. "auth.md". */
	filename: string;
};

const FRONT_MATTER_RE = /^---\n([\s\S]*?)\n---\n?/;

/**
 * Parse leading YAML-ish front-matter. Intentionally tiny (no YAML dep): supports the flat
 * `key: value` fields the consolidator authors (id, title, summary, updated). Returns the
 * parsed fields plus the body after the front-matter block.
 */
export function parseFrontMatter(content: string): { front: TopicFrontMatter; body: string } {
	const match = FRONT_MATTER_RE.exec(content);
	if (!match) return { front: {}, body: content };
	const front: TopicFrontMatter = {};
	for (const line of match[1].split("\n")) {
		const idx = line.indexOf(":");
		if (idx < 0) continue;
		const key = line.slice(0, idx).trim();
		let value = line.slice(idx + 1).trim();
		if (
			(value.startsWith('"') && value.endsWith('"')) ||
			(value.startsWith("'") && value.endsWith("'"))
		) {
			value = value.slice(1, -1);
		}
		if (key === "id" || key === "title" || key === "summary" || key === "updated") {
			front[key] = value;
		}
	}
	return { front, body: content.slice(match[0].length) };
}

/**
 * List parsed topic files (every `*.md` except INDEX.md/JOURNEY.md) under a session memory
 * root, sorted by filename. Each topic's `path` is rendered relative to the project cwd (e.g.
 * `.memory/<sessionId>/auth.md`) so the master can `read`/`grep` it directly from the map.
 */
export function listTopics(root: string): Topic[] {
	if (!existsSync(root)) return [];
	const cwd = resolve(root, "..", "..");
	const topics: Topic[] = [];
	for (const filename of readdirSync(root)) {
		if (!filename.endsWith(".md") || filename === INDEX_FILENAME || filename === JOURNEY_FILENAME) continue;
		let content: string;
		try {
			content = readFileSync(join(root, filename), "utf-8");
		} catch {
			continue;
		}
		const { front } = parseFrontMatter(content);
		// Topic paths are rendered artefact content (INDEX.md / memory map) read on any platform,
		// so they always use POSIX separators regardless of the host OS.
		topics.push({ ...front, path: relative(cwd, join(root, filename)).split(sep).join("/"), filename });
	}
	topics.sort((a, b) => (a.filename < b.filename ? -1 : a.filename > b.filename ? 1 : 0));
	return topics;
}
