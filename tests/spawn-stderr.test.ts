import { describe, expect, it } from "vitest";

import { summarizeWorkerStderr, workerFailureMessage, workerProviderHint } from "../src/spawn/stderr.js";

/**
 * Simulated provider-missing worker exit: the real-world stderr shape that motivated the
 * module — a flood of `No models match pattern` startup warnings (one per enabledModels
 * entry, all on stderr) followed by the fatal line, which prints LAST.
 */
function providerMissingStderr(warningCount = 30): string {
	const warnings = Array.from({ length: warningCount }, (_, i) => {
		const pattern = i % 2 === 0 ? "commandcode/deepseek/deepseek-v4.1-flash" : "commandcode/z-ai/glm-5.3-flash";
		return `Warning: No models match pattern "${pattern}"`;
	});
	warnings.push('Error: Model "commandcode/z-ai/glm-5.3-flash" not found. Use --list-models to see available models.');
	return warnings.join("\n");
}

describe("summarizeWorkerStderr — tail-biased, warning-filtered retention", () => {
	it("drops the nonfatal warning flood and keeps the fatal line (which prints last)", () => {
		const summary = summarizeWorkerStderr(providerMissingStderr(30));
		expect(summary).not.toContain("No models match pattern");
		expect(summary).toContain('Model "commandcode/z-ai/glm-5.3-flash" not found');
		// Tail-bias: short enough for the toast regardless of the warning count.
		expect(summary.length).toBeLessThanOrEqual(400);
	});

	it("tail-truncates with an ellipsis when the retained stderr exceeds the budget", () => {
		const stderr = Array.from({ length: 40 }, (_, i) => `some other startup line ${i}`).join("\n") + "\nfatal line";
		const summary = summarizeWorkerStderr(stderr, 100);
		expect(summary.startsWith("…")).toBe(true);
		expect(summary.endsWith("fatal line")).toBe(true);
	});

	it("returns an empty string for empty or warning-only stderr", () => {
		expect(summarizeWorkerStderr("")).toBe("");
		expect(summarizeWorkerStderr("Warning: No models match pattern \"a/b\"\n")).toBe("");
		expect(summarizeWorkerStderr("\n\n  \n")).toBe("");
	});
});

describe("workerProviderHint — the om.workerExtensions marker detection", () => {
	it("fires on the observed fatal markers (full stderr, not the truncated summary)", () => {
		for (const stderr of [
			providerMissingStderr(30),
			'Error: Model "x/y" not found.',
			'Error: Unknown provider "z".',
			"Error: No models available. Check your installation.",
		]) {
			expect(workerProviderHint(stderr)).toBe(
				"the model's provider may come from a package extension — add it to om.workerExtensions",
			);
		}
	});

	it("stays silent on unrelated stderr", () => {
		expect(workerProviderHint("boom")).toBeUndefined();
		// The nonfatal warning lines alone must not trigger the hint.
		expect(workerProviderHint('Warning: No models match pattern "a/b"')).toBeUndefined();
	});
});

describe("workerFailureMessage — the shared dispatch-site failure construction", () => {
	it("carries label, code, the summarized stderr and the hint for a provider-missing exit", () => {
		const message = workerFailureMessage("observer", { code: 1, stderr: providerMissingStderr(30) });
		expect(message.startsWith("observer exited with code 1")).toBe(true);
		expect(message).toContain('Model "commandcode/z-ai/glm-5.3-flash" not found');
		expect(message).toContain("om.workerExtensions");
		expect(message.length).toBeLessThan(600);
	});

	it("is a bare label + code when the worker left no stderr", () => {
		expect(workerFailureMessage("consolidator", { code: 1, stderr: "" })).toBe("consolidator exited with code 1");
		expect(workerFailureMessage("observer", { code: 1, stderr: "boom" })).toBe("observer exited with code 1: boom");
	});
});
