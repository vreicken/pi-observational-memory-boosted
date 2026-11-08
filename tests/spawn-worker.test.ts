import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { spawnWorker } from "../src/spawn/launch.js";

/**
 * Test-file header note on deliberate unhit lines: the two lines that stay
 * unhit after this suite are both untestable, with the reasons stated per line:
 *
 *  - launch.ts:37 — the `catch` fall-through in `resolvePiBinary` (realpathSync).
 *    Unreachable in tests: hitting it requires `process.argv[1]` to be a symlink
 *    whose target is missing at test runtime (i.e. a broken install).
 *  - launch.ts:98 (~99) — the SIGKILL fallback body in the abort handler, dead code
 *    under current semantics: `proc.killed` flips true the moment kill() is CALLED,
 *    so `!proc.killed` is false forever after the first SIGTERM, the 3s fallback
 *    callback never runs, and the guard line stays unhit (tracked in nocka_task
 *    e0dcef55-7be9-4b6f-9247-72a0d235e5fd).
 */

// Children are plain `node -e` scripts — no network, no pi binary needed. Everything
// asserted below is the real spawnWorker against a real subprocess.
const node = process.execPath;

describe("spawnWorker (real subprocess)", () => {
	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "om-worker-"));
	});
	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	it("resolves {code:0, signal:null, stderr:\"\"} on a clean exit", async () => {
		const res = await spawnWorker({
			argv: [node, "-e", "process.exit(0)"],
			cwd: dir,
			env: process.env,
		});
		expect(res).toEqual({ code: 0, signal: null, stderr: "" });
	});

	it("captures stderr and the non-zero exit code", async () => {
		const res = await spawnWorker({
			argv: [node, "-e", 'process.stderr.write("boom\\n"); process.exit(3)'],
			cwd: dir,
			env: process.env,
		});
		expect(res).toEqual({ code: 3, signal: null, stderr: "boom\n" });
	});

	it("maps a spawn failure to {code:1, signal:null, stderr:'spawn error'} via the error event", async () => {
		// Impossible command: ENOENT. Both `error` and `close` fire on a spawn failure
		// (close carries the negated UV error code on Windows), but `error` fires first
		// — node core guarantees close after exit-or-error (nodejs/node#65506) — and
		// spawnWorker resolves first-listener-wins, so the result is deterministic.
		const res = await spawnWorker({
			argv: ["om-no-such-binary-xyz-9876"],
			cwd: dir,
			env: process.env,
		});
		expect(res).toEqual({ code: 1, signal: null, stderr: "spawn error" });
	});

	it("creates a not-yet-existing (nested) cwd before spawn", async () => {
		const cwd = join(dir, "missing", "nested");
		expect(existsSync(cwd)).toBe(false);
		const res = await spawnWorker({
			argv: [node, "-e", "process.exit(0)"],
			cwd,
			env: process.env,
		});
		expect(res.code).toBe(0);
		expect(existsSync(cwd)).toBe(true);
	});

	it("kills the child on abort mid-run: {code:null, signal:'SIGTERM', stderr:''}", async () => {
		// The child staying alive must come from itself (setInterval), since "child is
		// up" is not observable through spawnWorker's public API — stderr is consumed
		// internally. Wall clock is used here only to schedule the abort, never asserted.
		const controller = new AbortController();
		setTimeout(() => controller.abort(), 300).unref?.();

		const res = await spawnWorker({
			argv: [node, "-e", "setInterval(() => {}, 1000)"],
			cwd: dir,
			env: process.env,
			signal: controller.signal,
		});
		// SIGTERM is fatal on Windows too (TerminateProcess) and node reports the
		// signal with code null — the same shape POSIX reports.
		expect(res).toEqual({ code: null, signal: "SIGTERM", stderr: "" });
	});

	it("kills the child when the signal was already aborted before spawn", async () => {
		const controller = new AbortController();
		controller.abort();

		const res = await spawnWorker({
			argv: [node, "-e", "setInterval(() => {}, 1000)"],
			cwd: dir,
			env: process.env,
			signal: controller.signal,
		});
		// proc.kill() on a not-yet-spawned child does not throw; the child dies with
		// the same shape as the mid-run abort.
		expect(res).toEqual({ code: null, signal: "SIGTERM", stderr: "" });
	});
});
