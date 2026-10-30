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
