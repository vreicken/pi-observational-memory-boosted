import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { spawnWorker } from "../src/spawn/launch.js";

/**
 * Test-file header note on coverage of launch.ts's abort-handler SIGKILL fallback:
 *
 *  - launch.ts:101 — the fallback body in the abort handler. Its guard is a real
 *    liveness check (`exitCode === null && signalCode === null`, nocka_task
 *    e0dcef55-7be9-4b6f-9247-72a0d235e5fd), so after an ignored SIGTERM the
 *    fallback genuinely fires — covered on POSIX by the "escalates to SIGKILL"
 *    test below. On Windows the line stays unhit and no test here can reach it:
 *    SIGTERM is TerminateProcess on Windows, so the child is always dead well
 *    before the +3s fallback and the guard evaluates false.
 *
 * `resolvePiBinary`'s fall-through (launch.ts:37) is NOT listed here: it is reachable
 * and covered by tests/spawn.smoke.test.ts, which drives `process.argv[1]` through
 * the absent / missing / non-JS-entry cases. Every other line of this module is hit.
 */

// Children are plain `node -e` scripts — no network, no pi binary needed. Everything
// asserted below is the real spawnWorker against a real subprocess.
const node = process.execPath;

describe("spawnWorker stdin transport (nocka_task a29adc56)", () => {
	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "om-worker-stdin-"));
	});
	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	// The Windows ENAMETOOLONG regression: the kickoff payload used to ride the `-p` argv
	// argument, and Windows' CreateProcessW caps the joined command line at 32,767 chars —
	// a >32k payload failed to spawn at all. Piped stdin carries it fine on every platform.
	it("delivers a >32,767-char stdin payload fully to a real child (spawn ENAMETOOLONG regression)", async () => {
		// 200k chars: well past the argv cap, and large enough to exercise pipe backpressure.
		const payload = "x".repeat(200_000);
		const res = await spawnWorker({
			// The argv itself stays tiny — chunk text must never appear in it.
			argv: [
				node,
				"-e",
				'let n=0; process.stdin.on("data",(d)=>{n+=d.length}); process.stdin.on("end",()=>{process.stderr.write("len="+n); process.exit(0)})',
			],
			cwd: dir,
			env: process.env,
			stdin: payload,
		});
		expect(res.code).toBe(0);
		expect(res.stderr).toBe(`len=${payload.length}`);
	});

	it("does not crash the master when the child exits without reading stdin (EOF/EPIPE swallow)", async () => {
		// A child that dies before reading its stdin makes the large write surface an uncaught
		// "EOF"/"EPIPE" error event on proc.stdin — without the swallowing error listener this
		// kills the test process. The child's own exit code is what the caller sees.
		const res = await spawnWorker({
			argv: [node, "-e", "process.exit(0)"],
			cwd: dir,
			env: process.env,
			stdin: "y".repeat(200_000),
		});
		expect(res).toEqual({ code: 0, signal: null, stderr: "" });
	});

	it("does not crash the master when the child crashes without reading stdin, and surfaces its code", async () => {
		const res = await spawnWorker({
			argv: [node, "-e", 'process.stderr.write("boom\\n"); process.exit(7)'],
			cwd: dir,
			env: process.env,
			stdin: "y".repeat(200_000),
		});
		expect(res).toEqual({ code: 7, signal: null, stderr: "boom\n" });
	});

	// Guards the other half of the `stdio[0]` ternary: no `stdin` option must mean "ignore",
	// never a pipe nobody closes. A regression to always-pipe would make a reading child wait
	// on a pipe that is never ended — pi blocks on stdin to EOF before its first prompt, so the
	// worker would hang forever. The child below reads stdin, so only an ended-or-ignored stdin
	// lets it exit at all.
	it("without a stdin option the child's stdin is closed, not an open pipe a reader would wait on", async () => {
		const res = await spawnWorker({
			argv: [
				node,
				"-e",
				'let n=0; process.stdin.on("data",(d)=>{n+=d.length}); process.stdin.on("end",()=>{process.stderr.write("eof "+n); process.exit(0)})',
			],
			cwd: dir,
			env: process.env,
		});
		expect(res).toEqual({ code: 0, signal: null, stderr: "eof 0" });
	});

	// An empty-string payload is still a payload (`!== undefined`): the pipe is opened, ended
	// immediately, and the child sees a clean zero-byte EOF. Nothing on the dispatch paths sends
	// "", but the guard's semantics are the thing this pins.
	it("treats an empty-string payload as a payload: pipe opened, ended, zero-byte EOF", async () => {
		const res = await spawnWorker({
			argv: [
				node,
				"-e",
				'let n=0; process.stdin.on("data",(d)=>{n+=d.length}); process.stdin.on("end",()=>{process.stderr.write("eof "+n); process.exit(0)})',
			],
			cwd: dir,
			env: process.env,
			stdin: "",
		});
		expect(res).toEqual({ code: 0, signal: null, stderr: "eof 0" });
	});

	it("closes stdin (end) so a reading child sees EOF", async () => {
		// If the pipe were left open the child would hang on its read and the run would time
		// out; seeing "end" is the EOF proof.
		const res = await spawnWorker({
			argv: [
				node,
				"-e",
				'process.stdin.on("data",()=>{}); process.stdin.on("end",()=>{process.stderr.write("eof"); process.exit(0)})',
			],
			cwd: dir,
			env: process.env,
			stdin: "payload",
		});
		expect(res).toEqual({ code: 0, signal: null, stderr: "eof" });
	});
});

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

	it.skipIf(process.platform === "win32")("escalates to SIGKILL when the child ignores SIGTERM",
		async () => {
			// POSIX only: on Windows SIGTERM is TerminateProcess, so a child cannot
			// ignore it and the SIGKILL escalation branch is unreachable there. The
			// abort is held back until the child has installed its SIGTERM handler
			// (ready-file handshake) — a fixed delay would race a slow node start and
			// turn this into a false "died of SIGTERM" failure.
			const ready = join(dir, "ready");
			const controller = new AbortController();

			const pending = spawnWorker({
				// Child installs a no-op SIGTERM handler and keeps running, forcing the
				// 3s fallback past its liveness check into the SIGKILL.
				argv: [
					node,
					"-e",
					`process.on("SIGTERM", () => {}); require("node:fs").writeFileSync(${JSON.stringify(ready)}, ""); setInterval(() => {}, 1e6)`,
				],
				cwd: dir,
				env: process.env,
				signal: controller.signal,
			});
			await vi.waitFor(() => expect(existsSync(ready)).toBe(true), { timeout: 5000 });
			controller.abort();
			const res = await pending;
			// ~3s after the abort the ignored SIGTERM escalates to SIGKILL, so the
			// explicit timeout must exceed vitest's 5s default by a margin.
			expect(res).toEqual({ code: null, signal: "SIGKILL", stderr: "" });
		},
		10_000,
	);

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
