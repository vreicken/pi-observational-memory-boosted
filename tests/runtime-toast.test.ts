import { afterEach, describe, expect, it, vi } from "vitest";

import { Runtime } from "../src/runtime.js";

function enabledRuntime(): Runtime {
	const runtime = new Runtime();
	runtime.enabled = true;
	runtime.configLoaded = true;
	return runtime;
}

/**
 * `Runtime.queueToast` is the batching seam parallel observer/consolidator finish toasts use so
 * two success lines landing in the same tick are not collapsed by pi's showStatus(). The three
 * branches it owns — non-info bypass, one flush per tick, and shutdown cancel — were uncovered.
 */
describe("Runtime.queueToast batching", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it("fires warning/error toasts immediately, outside the queue", () => {
		const runtime = enabledRuntime();
		const notify = vi.fn();

		runtime.queueToast("boom", "error", notify);

		expect(notify).toHaveBeenCalledTimes(1);
		expect(notify).toHaveBeenCalledWith("boom", "error");
		// Nothing was queued, so a later tick has nothing to flush.
		runtime.cancelPendingToasts();
		expect(notify).toHaveBeenCalledTimes(1);
	});

	it("coalesces same-tick info lines into one multi-line notify", () => {
		vi.useFakeTimers();
		const runtime = enabledRuntime();
		const notify = vi.fn();

		runtime.queueToast("one", "info", notify);
		runtime.queueToast("two", "info", notify);
		// A second line landing while the flush is pending must reuse the one timer.
		expect(notify).not.toHaveBeenCalled();

		vi.advanceTimersByTime(1);

		expect(notify).toHaveBeenCalledTimes(1);
		expect(notify).toHaveBeenCalledWith("one\ntwo", "info");
	});

	it("cancelPendingToasts drops the queued lines and clears the pending timer", () => {
		vi.useFakeTimers();
		const runtime = enabledRuntime();
		const notify = vi.fn();

		runtime.queueToast("dropped", "info", notify);
		runtime.cancelPendingToasts();
		vi.advanceTimersByTime(5);
		expect(notify).not.toHaveBeenCalled();

		// The cancel cleared the timer, so the next info line schedules a fresh flush.
		runtime.queueToast("fresh", "info", notify);
		vi.advanceTimersByTime(1);
		expect(notify).toHaveBeenCalledTimes(1);
		expect(notify).toHaveBeenCalledWith("fresh", "info");
	});
});
