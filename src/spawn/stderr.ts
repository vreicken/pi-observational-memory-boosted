/**
 * Worker-stderr rendering for failure messages — load-bearing for the om.workerExtensions
 * design (and any provider-resolution failure): a worker spawned under `--no-extensions`
 * floods stderr with per-pattern `No models match pattern "..."` startup warnings (one per
 * enabledModels entry, ~70 chars each, ALL on stderr) BEFORE the fatal line, and the fatal
 * line prints LAST. A head-truncation budget (`slice(0, 200)`, the pre-task shape) is
 * consumed entirely by the warning flood, which hides the fatal line and made the failure
 * undiagnosable in the om toast.
 *
 * Retention is therefore TAIL-BIASED (the fatal line is what survives), and the known-
 * nonfatal startup warning lines are dropped so the tail stays small enough for the toast.
 */
const STDERR_SUMMARY_BUDGET = 400;
const NONFATAL_STDERR_LINE = "No models match pattern";

/**
 * Fatal model/provider-resolution markers (observed set, 2026-11): `Model "<model>" not
 * found` is the `-p` flow's fatal line; `Unknown provider "<provider>"` appears only on the
 * `--provider`-only flow; `No models available` when the catalog is empty. When one shows
 * up in a worker's stderr, the likeliest cause is a provider registered by a package
 * extension that the whitelisted worker never loaded.
 */
const FATAL_PROVIDER_MARKERS: readonly RegExp[] = [
	/Model "[^"]+" not found/,
	/Unknown provider "[^"]+"/,
	/No models available/,
];

/** Tail-biased, warning-filtered stderr retention for a failure message. */
export function summarizeWorkerStderr(stderr: string, budget: number = STDERR_SUMMARY_BUDGET): string {
	const lines = stderr
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => line.length > 0 && !line.includes(NONFATAL_STDERR_LINE));
	if (lines.length === 0) return "";
	const joined = lines.join("\n");
	return joined.length > budget ? `…${joined.slice(-budget)}` : joined;
}

/** The one-line `om.workerExtensions` hint when stderr carries a fatal provider-resolution marker. */
export function workerProviderHint(stderr: string): string | undefined {
	return FATAL_PROVIDER_MARKERS.some((marker) => marker.test(stderr))
		? "the model's provider may come from a package extension — add it to om.workerExtensions"
		: undefined;
}

/**
 * The failure message both dispatch sites throw/record (`lastWorkerError`): bare label +
 * exit code, the summarized stderr, and the hint when applicable. Hint detection runs on
 * the FULL stderr, not the truncated summary, so a marker cut by the budget still fires.
 */
export function workerFailureMessage(label: string, exit: { code: number | null; stderr: string }): string {
	const summary = summarizeWorkerStderr(exit.stderr);
	const hint = workerProviderHint(exit.stderr);
	return `${label} exited with code ${exit.code}${summary ? `: ${summary}` : ""}${hint ? ` — ${hint}` : ""}`;
}
