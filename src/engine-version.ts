/**
 * Engine guard — refuses to run under pi versions this fork does not support.
 *
 * pi injects ITS OWN copy of `@earendil-works/pi-coding-agent` into the extension's module
 * resolution at load time; peerDependencies ranges are never consulted by the managed
 * install, so the only real gate is this runtime check against the host's exported
 * `VERSION`. Typecheck-verified floor is 1.6.0 (1.5.0 and 0.74.2 break on missing
 * MarkdownTransformerOptions / PathMetadata.packageRoot APIs); 1.x majors above the
 * verified band are refused loudly rather than crashing with a cryptic API error later.
 */
import { VERSION } from "@earendil-works/pi-coding-agent";

export const MIN_PI_VERSION = "1.6.0";
export const MAX_PI_MAJOR = 1;

/** Parse "major.minor.patch" (prerelease/build suffixes tolerated, floored to 0). */
export function parseVersion(version: string): [number, number, number] {
	const [major = 0, minor = 0, patch = 0] = version
		.split("-")[0]!
		.split(".")
		.map((part) => Number.parseInt(part, 10))
		.map((n) => (Number.isNaN(n) ? 0 : n));
	return [major, minor, patch];
}

/** -1 / 0 / 1 semver-style compare on [major, minor, patch] tuples. */
export function compareVersions(a: string, b: string): number {
	const pa = parseVersion(a);
	const pb = parseVersion(b);
	for (let i = 0; i < 3; i++) {
		if (pa[i]! !== pb[i]!) return pa[i]! < pb[i]! ? -1 : 1;
	}
	return 0;
}

/**
 * @returns null when the host engine is supported, otherwise a human-readable reason.
 */
export function engineIncompatibility(hostVersion: string): string | null {
	if (compareVersions(hostVersion, MIN_PI_VERSION) < 0) {
		return `requires pi >= ${MIN_PI_VERSION} (found ${hostVersion}); older hosts lack the markdown-transformer and package-metadata APIs this fork uses`;
	}
	if (parseVersion(hostVersion)[0]! > MAX_PI_MAJOR) {
		return `untested on pi ${hostVersion} (verified band: ${MIN_PI_VERSION} <= pi < ${MAX_PI_MAJOR + 1}.0.0); refusing to load instead of failing mid-session`;
	}
	return null;
}

/** Throws (with a clear, actionable message) when the running host is unsupported. */
export function assertCompatibleEngine(): void {
	const problem = engineIncompatibility(VERSION);
	if (problem !== null) {
		throw new Error(`pi-observational-memory-boosted ${problem}`);
	}
}
