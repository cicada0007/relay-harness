/**
 * The e2e of 20 Nov 2026: the proven card said "How  Relay ran `python3 -m unittest` on commit 2455771 in a clean copy ·
 * exit 0" and, under it, "Not verified  python3 -m unittest actually runs and passes". What Relay ran and saw pass is
 * never listed as not verified.
 */

import { describe, expect, it } from "vitest";
import { restatesPassedCheck, withoutPassedChecks } from "../src/core/tasks/not-verified.js";

const checks = [
	{ name: "python3 -m unittest", kind: "project", passed: true },
	{ name: "ruff check", kind: "project", passed: null },
	{ name: "modulo by zero raises ZeroDivisionError", kind: "requirement", passed: true },
	{ name: "R2", kind: "requirement", passed: false },
];

describe("not verified, without what Relay ran", () => {
	it("drops an item that names a project check Relay ran and saw pass, or restates a met requirement", () => {
		expect(restatesPassedCheck("python3 -m unittest actually runs and passes", checks)).toBe(true);
		expect(restatesPassedCheck("`python3  -m unittest` passes", checks)).toBe(true);
		expect(restatesPassedCheck("Modulo by zero raises ZeroDivisionError", checks)).toBe(true);
	});

	it("keeps what did not run, what failed, and everything else", () => {
		expect(restatesPassedCheck("ruff check (did not run: no ruff)", checks)).toBe(false);
		expect(restatesPassedCheck("R2 behaviour on floats", checks)).toBe(false);
		expect(restatesPassedCheck("behaviour with very large integers", checks)).toBe(false);
		expect(
			withoutPassedChecks(
				[
					"python3 -m unittest actually runs and passes",
					"behaviour with very large integers",
					"your approval (L3)",
				],
				checks,
			),
		).toEqual(["behaviour with very large integers", "your approval (L3)"]);
	});
});
