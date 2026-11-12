/**
 * Subprocess worker launch — the yt-edit `pi -e <ext> -p` pattern (L2).
 *
 * NOT the subagents extension: that uses `--no-session --mode json`, which would defeat
 * decision 11's requirement that every worker be an ordinary recorded GLOBAL session. We
 * spawn a plain headless `pi` with no `--session-dir`, so the run is recorded under the
 * project path in `~/.pi/agent/sessions` and is openable in the session browser.
 */
import { spawn } from "node:child_process";
import { mkdirSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import type { ConfiguredModel } from "../config.js";
import { runCostPath, runResultPath } from "./runs.js";

/** Repo root = two levels up from src/spawn/. The shared agent extension lives at agent/index.ts. */
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const AGENT_EXTENSION_PATH = join(REPO_ROOT, "agent", "index.ts");

export function modelArg(model: ConfiguredModel): string {
	return `${model.provider}/${model.id}`;
}

/** Resolve the `pi` entry point (subagents' trick), falling back to `pi` on PATH. */
export function resolvePiBinary(): { command: string; baseArgs: string[] } {
	const entry = process.argv[1];
	if (entry) {
		try {
			const realEntry = realpathSync(entry);
			if (/\.(?:mjs|cjs|js)$/i.test(realEntry)) {
				return { command: process.execPath, baseArgs: [realEntry] };
			}
		} catch {
			// fall through
		}
	}
	return { command: "pi", baseArgs: [] };
}

/**
 * Build the worker's argv. `kickoffPrompt` is the OPERATIVE INSTRUCTION only — the large
 * kickoff payload (conversation chunk / consolidator data blocks) travels via piped stdin
 * (`spawnWorker`'s `stdin` option), never through argv: Windows' CreateProcessW caps the
 * whole joined command line at 32,767 chars, and unbounded chunks exceed it by design
 * (surface as `spawn ENAMETOOLONG`).
 */
export function buildWorkerArgv(opts: {
	model: ConfiguredModel;
	sessionName: string;
	kickoffPrompt: string;
	agentExtensionPath?: string;
	/**
	 * Pre-resolved `om.workerExtensions` entries (see resolveWorkerExtensionEntries) — passed
	 * as `-e <entry>` pairs BEFORE the agent extension entry, while `-ne` is retained so
	 * discovered/configured/builtin/package extensions stay excluded. Resolution happens in
	 * the master; this opt receives absolute paths / package-root dirs / `builtin:` values
	 * only. Empty/undefined = byte-identical argv to the static-provider shape.
	 */
	workerExtensions?: string[];
}): string[] {
	const pi = resolvePiBinary();
	const args = [
		...pi.baseArgs,
		"--no-extensions",
		"--no-skills",
		"--no-prompt-templates",
		"--no-context-files",
		"--no-builtin-tools",
		"--model",
		modelArg(opts.model),
	];
	if (opts.model.thinking) args.push("--thinking", opts.model.thinking);
	// Whitelist first, then the agent extension: explicit -e paths still load under -ne
	// (resource-loader.js:424), so each whitelisted provider package resolves its models.
	for (const entry of opts.workerExtensions ?? []) args.push("-e", entry);
	args.push("-e", opts.agentExtensionPath ?? AGENT_EXTENSION_PATH);
	args.push("-n", opts.sessionName);
	args.push("-p", opts.kickoffPrompt);
	return [pi.command, ...args];
}

export type WorkerExit = { code: number | null; signal: NodeJS.Signals | null; stderr: string };

/**
 * Spawn a headless worker; resolve when it exits. Workers run in their master session's
 * `.memory/<sessionId>/` root (not the project cwd) so pi keys the run into a distinct global
 * session bucket and it never clutters the project's `/resume` picker. The root is ensured to
 * exist before spawn — `spawn()` would ENOENT otherwise (the memory root is created lazily on
 * first durable write when there is no parent to seed).
 */
export function spawnWorker(opts: {
	argv: string[];
	cwd: string;
	env: NodeJS.ProcessEnv;
	/** Optional kickoff payload piped to the child's stdin (pi prepends it to the `-p` message). */
	stdin?: string;
	signal?: AbortSignal;
}): Promise<WorkerExit> {
	const [command, ...rest] = opts.argv;
	mkdirSync(opts.cwd, { recursive: true });
	return new Promise<WorkerExit>((resolvePromise) => {
		const proc = spawn(command, rest, {
			cwd: opts.cwd,
			env: opts.env,
			// stdin is piped only when there is a payload to deliver (pi reads piped stdin in
			// every non-TTY mode); "ignore" otherwise, matching the no-payload shape.
			stdio: [opts.stdin === undefined ? "ignore" : "pipe", "ignore", "pipe"],
		});
		if (opts.stdin !== undefined) {
			// A child that exits without reading its stdin makes this large write surface an
			// uncaught "EOF"/"EPIPE" error event on proc.stdin, which would kill the master
			// process (verified crash hazard). Swallow it: the child's exit code/stderr already
			// carries the failure. end() closes the pipe so a reading child sees EOF and pi
			// does not wait forever for the payload to finish.
			proc.stdin?.on("error", () => {});
			proc.stdin?.end(opts.stdin);
		}
		let stderr = "";
		proc.stderr?.on("data", (d: Buffer) => {
			stderr += d.toString();
		});
		proc.on("error", () => resolvePromise({ code: 1, signal: null, stderr: stderr || "spawn error" }));
		proc.on("close", (code, signal) => resolvePromise({ code, signal, stderr }));

		if (opts.signal) {
			const kill = () => {
				proc.kill("SIGTERM");
				setTimeout(() => {
					// Liveness check, not `!proc.killed`: `killed` flips true the moment kill()
					// is CALLED, which would make this fallback unreachable. Both exitCode and
					// signalCode are null only while the child is genuinely still running.
					if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
				}, 3000).unref?.();
			};
			if (opts.signal.aborted) kill();
			else opts.signal.addEventListener("abort", kill, { once: true });
		}
	});
}

export type ObserverLaunchEnv = {
	/** Absolute `.memory/<sessionId>/` root — IPC files and the consolidator sandbox live here. */
	memoryRoot: string;
	runId: string;
	/** Which observer chain tier this run uses; stamped so the run's cost record carries it. */
	tier?: "primary" | "fallback";
};

/**
 * Build the env a worker subprocess needs to write its result file. The kickoff payload is
 * NOT passed via env/file/argv — it is piped to the worker's stdin, which pi prepends to the
 * `-p` instruction to form the recorded user message, so the run stays faithfully inspectable
 * on resume (decision 11).
 */
export function buildWorkerEnv(role: "observer" | "consolidator", opts: ObserverLaunchEnv): NodeJS.ProcessEnv {
	return {
		...process.env,
		OM_WORKER: role,
		OM_RUN_ID: opts.runId,
		OM_RESULT_PATH: runResultPath(opts.memoryRoot, opts.runId),
		// Per-run cost handoff: the worker extension writes pi's built-in usage.cost.total here.
		OM_COST_PATH: runCostPath(opts.memoryRoot, opts.runId),
		// The run's model tier, reported back inside the cost file (observer tiering only).
		...(opts.tier ? { OM_TIER: opts.tier } : {}),
		// Sandbox root for the consolidator's scoped file tools (design risk 6).
		OM_MEMORY_DIR: opts.memoryRoot,
	};
}
