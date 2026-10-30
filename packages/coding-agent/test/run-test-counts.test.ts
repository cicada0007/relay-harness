/**
 * C08's "Tests 419 passed · 0 failed" (canvas round 2): the counts a test run's own summary prints, kept on the
 * verifier's project check and added up on the proven task's proof.
 */

import { runTestCounts } from "@relay/supervisor";
import { describe, expect, test } from "vitest";

describe("runTestCounts", () => {
	test("reads each runner's summary line", () => {
		expect(
			runTestCounts(" Test Files  1 failed | 52 passed (53)\n      Tests  1 failed | 418 passed (419)\n"),
		).toEqual({
			passed: 418,
			failed: 1,
		});
		expect(runTestCounts("Tests:       2 failed, 417 passed, 419 total")).toEqual({ passed: 417, failed: 2 });
		expect(runTestCounts("===== 418 passed, 1 failed in 3.21s =====")).toEqual({ passed: 418, failed: 1 });
		expect(runTestCounts("  418 passing (3s)\n  1 failing\n")).toEqual({ passed: 418, failed: 1 });
		expect(runTestCounts("test result: ok. 12 passed; 0 failed; 0 ignored")).toEqual({ passed: 12, failed: 0 });
		expect(runTestCounts("# tests 3\n# pass 3\n# fail 0\n")).toEqual({ passed: 3, failed: 0 });
		expect(runTestCounts("exit 0 · 14 passed · 0 failed")).toEqual({ passed: 14, failed: 0 });
		expect(runTestCounts("compiled successfully")).toBeUndefined();
	});
});
