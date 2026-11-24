/**
 * 24 Nov 2026, from a customer's clean machine: `python3 -m unittest` over pytest-style tests printed "Ran 0 tests in
 * 0.000s / OK" and exited 0. Setup said "main is green" and a queued task was "proven" while two tests failed. A run
 * that ran no tests does not pass, and says why.
 */

import { commandSucceeded, gateResultPassed, ranNoTests, runEnding } from "@relay/supervisor";
import { describe, expect, test } from "vitest";

const UNITTEST_EMPTY =
	"\n----------------------------------------------------------------------\nRan 0 tests in 0.000s\n\nOK\n";

describe("a test run that ran no tests", () => {
	test("is read from each runner's own words", () => {
		expect(ranNoTests(UNITTEST_EMPTY)).toBe(true);
		expect(ranNoTests("Ran 0 tests in 0.000s\n\nNO TESTS RAN\n")).toBe(true);
		expect(ranNoTests("============================ no tests ran in 0.01s =============================")).toBe(true);
		expect(ranNoTests("No tests found, exiting with code 0")).toBe(true);
		expect(ranNoTests("No test files found, exiting with code 0")).toBe(true);
	});

	test("is not one where tests ran, even beside an empty suite", () => {
		expect(ranNoTests("Ran 3 tests in 0.002s\n\nOK\n")).toBe(false);
		expect(ranNoTests(`${UNITTEST_EMPTY}\n===== 4 passed in 0.03s =====\n`)).toBe(false);
		expect(ranNoTests(`${UNITTEST_EMPTY}\nRan 2 tests in 0.001s\n\nOK\n`)).toBe(false);
		expect(ranNoTests("compiled successfully")).toBe(false);
		expect(ranNoTests("")).toBe(false);
	});

	test("does not pass, and says it ran no tests", () => {
		const run = {
			command: "python3 -m unittest",
			exitCode: 0,
			timedOut: false,
			durationMs: 5,
			output: UNITTEST_EMPTY,
		};
		expect(commandSucceeded(run)).toBe(false);
		expect(runEnding(run)).toBe("ran no tests");
		expect(commandSucceeded({ ...run, output: "Ran 1 test in 0.001s\n\nOK\n" })).toBe(true);
		expect(runEnding({ ...run, exitCode: 1, output: "FAILED (failures=1)" })).toBe("exited 1");
	});

	test("a recorded check marked as running no tests did not pass", () => {
		expect(gateResultPassed({ exitCode: 0, timedOut: false })).toBe(true);
		expect(gateResultPassed({ exitCode: 0, timedOut: false, noTests: true })).toBe(false);
		expect(gateResultPassed({ exitCode: 1, timedOut: false })).toBe(false);
	});
});
