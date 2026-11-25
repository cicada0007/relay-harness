/**
 * WHICH TESTS FAILED, READ FROM A TEST COMMAND'S OUTPUT (the redesign's E6: the red-main baseline and allowed failures,
 * the canvas's T22 "3 tests fail on your main, before any agent ran").
 *
 * A test command that exits non-zero says which tests failed in its own words. The runners read here, by the lines
 * they print for a failed test:
 * - vitest and jest: `FAIL  tests/auth.spec.ts > refreshes an expired session`, `× refreshes an expired session`,
 *   `✕ …` and `● suite › test`;
 * - pytest: `FAILED tests/test_auth.py::test_refresh - AssertionError`;
 * - go test: `--- FAIL: TestRefresh (0.00s)`;
 * - cargo test: `test auth::refresh ... FAILED`;
 * - mocha and node's test runner: `not ok 3 - refreshes an expired session`.
 * Output that names no failed test the way these do gives `undefined`: Relay cannot say which tests failed, so a
 * failure in it is never taken to be an allowed one.
 *
 * An allowed failure is written as the test's name as the runner printed it (`tests/auth.spec.ts > refreshes an expired
 * session`), or any part of it a person would recognise (`refreshes an expired session`): a failed test is allowed when
 * one entry is the whole name or is found in it. A run whose every failed test is allowed is not a failure of the
 * change it checked; nothing else is.
 */

/** At most this many failed tests are read from one run; a longer list is cut. */
export const MAX_FAILING_TEST_NAMES = 50;

const PATTERNS: readonly RegExp[] = [
	// vitest / jest file-and-test lines: " FAIL  tests/auth.spec.ts > refreshes an expired session"
	/^\s*FAIL\s+(\S.*?\s(?:>|›)\s.+?)\s*(?:\d+m?s)?$/u,
	// vitest / jest per-test marks: " × refreshes an expired session 12ms", " ✕ rejects a revoked token (3 ms)"
	/^\s*[×✕✗]\s+(.+?)(?:\s+\(?\d+(?:\.\d+)?\s?m?s\)?)?$/u,
	// jest's failure headers: "  ● auth › refreshes an expired session"
	/^\s*●\s+(.+?\s›\s.+?)\s*$/u,
	// pytest's short summary: "FAILED tests/test_auth.py::test_refresh - AssertionError: …"
	/^FAILED\s+(\S+::\S+)/u,
	// go test: "--- FAIL: TestRefresh (0.00s)"
	/^\s*--- FAIL:\s+(\S+)/u,
	// cargo test: "test auth::tests::refresh ... FAILED"
	/^test\s+(\S+)\s+\.\.\.\s+FAILED\s*$/u,
	// TAP (node --test, mocha's tap reporter): "not ok 3 - refreshes an expired session"
	/^\s*not ok\s+\d+\s+-?\s*(.+?)\s*(?:#.*)?$/u,
];

/** Escape codes a terminal-coloured runner leaves in its output. */
const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[A-Za-z]`, "gu");

/**
 * The tests a run's output says failed, each once, in the order printed; `undefined` when it names none the way the
 * runners above do. A file line and a per-test mark of the same test are one test: the longer name stands.
 */
export function failingTestNames(output: string): string[] | undefined {
	const found: string[] = [];
	for (const raw of output.replace(ANSI, "").split(/\r?\n/u)) {
		const line = raw.trimEnd();
		for (const pattern of PATTERNS) {
			const match = pattern.exec(line);
			const name = match?.[1]?.trim();
			if (!name) continue;
			// A summary line of counts ("× 3 failed") is no test's name.
			if (/^\d+\s+(?:failed|failing|tests?)\b/u.test(name)) break;
			const same = found.findIndex((each) => each.includes(name) || name.includes(each));
			if (same < 0) found.push(name);
			else if (name.length > (found[same]?.length ?? 0)) found[same] = name;
			break;
		}
		if (found.length >= MAX_FAILING_TEST_NAMES) break;
	}
	return found.length > 0 ? found : undefined;
}

/** Whether `test` is matched by an allowed entry: the whole name, or a part of it. */
export function isAllowedFailure(test: string, allowed: readonly string[]): boolean {
	return allowed.some((entry) => {
		const want = entry.trim();
		return want.length > 0 && (test === want || test.includes(want));
	});
}

/**
 * The failed tests of a run whose every failed test is allowed, or `undefined` when a run passed, timed out, names no
 * failed test Relay can read, or failed a test that is not allowed.
 */
export function onlyAllowedFailures(
	run: { exitCode: number | null; timedOut: boolean; output: string },
	allowed: readonly string[] | undefined,
): string[] | undefined {
	if (!allowed || allowed.length === 0) return undefined;
	if (run.timedOut || run.exitCode === 0 || run.exitCode === null) return undefined;
	const failing = failingTestNames(run.output);
	if (!failing) return undefined;
	return failing.every((test) => isAllowedFailure(test, allowed)) ? failing : undefined;
}

/** How many tests a run passed and failed, as its summary line says. */
export interface TestCounts {
	passed: number;
	failed: number;
}

/**
 * Added 31 Oct 2026 (canvas round 2, C08's "Tests 419 passed · 0 failed"). The counts a test run's own summary prints,
 * from its last line that says how many passed: vitest ("Tests  1 failed | 418 passed (419)"), jest ("Tests: 1 failed,
 * 418 passed, 419 total"), pytest ("418 passed, 1 failed in 3.2s"), mocha ("418 passing", "1 failing"), cargo ("test
 * result: ok. 12 passed; 0 failed") and TAP ("# pass 12", "# fail 0"). `undefined` when no line says it.
 */
export function runTestCounts(output: string): TestCounts | undefined {
	let counts: TestCounts | undefined;
	let tapPass: number | undefined;
	let tapFail: number | undefined;
	let mochaFailing: number | undefined;
	for (const raw of output.replace(ANSI, "").split(/\r?\n/u)) {
		const line = raw.trim();
		const tap = /^#\s+(pass|fail)\s+(\d+)\s*$/u.exec(line);
		if (tap) {
			if (tap[1] === "pass") tapPass = Number(tap[2]);
			else tapFail = Number(tap[2]);
			continue;
		}
		const passed = /(\d+)\s+(?:passed|passing)\b/u.exec(line);
		const failed = /(\d+)\s+(?:failed|failing)\b/u.exec(line);
		if (passed) {
			counts = { passed: Number(passed[1]), failed: failed ? Number(failed[1]) : 0 };
			mochaFailing = undefined;
		} else if (failed && counts && /failing/u.test(line)) mochaFailing = Number(failed[1]);
	}
	if (counts && mochaFailing !== undefined) counts = { ...counts, failed: mochaFailing };
	if (!counts && tapPass !== undefined) counts = { passed: tapPass, failed: tapFail ?? 0 };
	return counts;
}

/** The lines a runner prints when it found no tests and still exits 0. */
const NO_TESTS_LINES = [
	// unittest: "Ran 0 tests in 0.000s" then "OK"; 3.12+ also prints "NO TESTS RAN" (and exits 5).
	/^Ran 0 tests in /mu,
	/^NO TESTS RAN\b/mu,
	// pytest exits 5 here already; kept so the words below read right whatever the exit code.
	/^=*\s*no tests ran in /mu,
	// jest and vitest with --passWithNoTests.
	/No tests found, exiting with code 0/u,
	/No test files found, exiting with code 0/u,
];

/**
 * Whether a test run ran no tests (24 Nov 2026). A customer's proof command, `python3 -m unittest` over pytest-style
 * test functions, printed "Ran 0 tests in 0.000s / OK" and exited 0: setup said "main is green" and a task was
 * "proven" while two tests failed. A run like that proves nothing, so it does not pass.
 *
 * Only when nothing else in the output says tests ran: a command that runs several suites, one of them empty, still
 * ran the others.
 */
export function ranNoTests(output: string): boolean {
	const text = output.replace(ANSI, "");
	if (!NO_TESTS_LINES.some((line) => line.test(text))) return false;
	if (/^Ran [1-9]\d* tests? in /mu.test(text)) return false;
	return (runTestCounts(text)?.passed ?? 0) === 0 && (runTestCounts(text)?.failed ?? 0) === 0;
}
