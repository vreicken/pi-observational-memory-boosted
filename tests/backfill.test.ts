import { describe, expect, it, vi } from "vitest";

import { registerBackfillCommand } from "../src/commands/backfill.js";
import { Runtime } from "../src/runtime.js";

type HandlerOpts = { description?: string; handler: (args: string, ctx: unknown) => Promise<void> };

function registered(): { handler: HandlerOpts["handler"]; description: string } {
	const commands = new Map<string, HandlerOpts>();
	const pi = { registerCommand: (name: string, options: HandlerOpts) => commands.set(name, options) };
	registerBackfillCommand(pi as never, new Runtime());
	const entry = commands.get("om:backfill");
	if (!entry) throw new Error("om:backfill was not registered");
	return { handler: entry.handler, description: entry.description ?? "" };
}

describe("/om:backfill — deprecated stub (AC 10)", () => {
	it("registers on the pipeline with a deprecation description", () => {
		const { description } = registered();
		expect(description).toContain("Deprecated");
		expect(description).toContain("/om:retry-obs");
	});

	it("notifies the user to use /om:retry-obs and does nothing else", async () => {
		const { handler } = registered();
		const notifications: Array<{ message: string; level?: string }> = [];
		const notify = (message: string, level?: string) => notifications.push({ message, level });

		await handler("", { hasUI: true, ui: { notify } });

		expect(notifications).toHaveLength(1);
		expect(notifications[0].message).toContain("deprecated");
		expect(notifications[0].message).toContain("/om:retry-obs");
		expect(notifications[0].level).toBe("info");
	});

	it("is inert without a UI (headless contexts get no notification)", async () => {
		const { handler } = registered();
		const notify = vi.fn();
		await handler("", { hasUI: false, ui: { notify } });
		expect(notify).not.toHaveBeenCalled();
	});

	it("ignores any arguments passed by muscle memory", async () => {
		const { handler } = registered();
		const notifications: Array<{ message: string }> = [];
		await handler("raw-5... --force", { hasUI: true, ui: { notify: (m: string) => notifications.push({ message: m }) } });
		expect(notifications).toHaveLength(1); // the deprecation notice, unchanged
		expect(notifications[0].message).not.toContain("raw-5...");
	});
});
