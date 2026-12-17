import { describe, expect, it } from "vitest";
import { VERSION } from "@earendil-works/pi-coding-agent";
import {
	assertCompatibleEngine,
	compareVersions,
	engineIncompatibility,
	parseVersion,
} from "../src/engine-version.js";

describe("parseVersion", () => {
	it("splits numeric segments", () => {
		expect(parseVersion("1.6.0")).toEqual([1, 6, 0]);
		expect(parseVersion("0.74.2")).toEqual([0, 74, 2]);
	});
	it("tolerates prerelease suffixes", () => {
		expect(parseVersion("1.6.0-beta.3")).toEqual([1, 6, 0]);
	});
	it("floors malformed segments to 0", () => {
		expect(parseVersion("1")).toEqual([1, 0, 0]);
		expect(parseVersion("x.y.z")).toEqual([0, 0, 0]);
	});
});

describe("compareVersions", () => {
	it("orders tuples", () => {
		expect(compareVersions("1.6.0", "1.6.0")).toBe(0);
		expect(compareVersions("1.5.0", "1.6.0")).toBe(-1);
		expect(compareVersions("2.0.0", "1.9.1")).toBe(1);
		// 10 > 9 numerically, not lexicographically
		expect(compareVersions("1.10.0", "1.9.1")).toBe(1);
	});
});

describe("engineIncompatibility", () => {
	it("accepts the verified band (>=1.6.0, <2.0.0)", () => {
		for (const v of ["1.6.0", "1.6.1", "1.7.0", "1.8.0", "1.9.1", "1.10.0"]) {
			expect(engineIncompatibility(v)).toBeNull();
		}
	});
	it("rejects below the floor with the found version in the message", () => {
		for (const v of ["0.74.2", "1.3.0", "1.5.9"]) {
			const reason = engineIncompatibility(v);
			expect(reason).toContain(v);
		}
	});
	it("rejects future majors loudly", () => {
		const reason = engineIncompatibility("2.0.0");
		expect(reason).toContain("untested");
	});
});

describe("assertCompatibleEngine", () => {
	it("passes on the actual host engine (typecheck band 1.6.0-1.10.0)", () => {
		expect(VERSION).toMatch(/^\d+\.\d+\.\d+/);
		expect(() => assertCompatibleEngine()).not.toThrow();
	});
});
