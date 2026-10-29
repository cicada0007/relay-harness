/**
 * TEST INTEGRITY (D-99's amendment of 30 Oct 2026, E5): a deterministic check, no model, that an attempt did not get to
 * green by weakening the tests. Read from its change against the base commit:
 * - **deleted**: an existing test file removed;
 * - **changed**: lines of an existing test file removed or rewritten (lines only moved or re-indented do not count;
 *   new lines added to an existing test file do not either, so a new test case beside the old ones is fine);
 * - **skipped**: a skip marker added to a test, new or old (`it.skip`, `xit`, `describe.only`, `@pytest.mark.skip`,
 *   `t.Skip(`, `#[ignore]`, `@Disabled` and the like), or a test runner told to leave tests out (`--deselect`,
 *   `testPathIgnorePatterns`).
 *
 * An attempt that does any of these is not proven, whatever else passes. Two allowances: a test task (Understand's kind
 * `test`), and a test file the request names by path, may change existing tests; those changes are counted and shown,
 * but fail nothing. Skips and deletions are never allowed.
 */

import type { TestTouch, VerifierCheck } from "../types.js";
import { diffPath } from "./git.js";

/** The check's name, as C07's checklist and the proof show it. */
export const INTEGRITY_CHECK_NAME = "Test integrity";

/** Whether a path is a test file: a test folder, or a test file name in any language Relay knows. */
export function isTestPath(path: string): boolean {
	const lower = path.toLowerCase();
	const own = path.slice(path.lastIndexOf("/") + 1);
	const name = own.toLowerCase();
	if (/(^|\/)(tests?|__tests__|specs?|e2e)\//u.test(lower)) return true;
	return (
		/\.(test|spec)\.[a-z0-9]+$/u.test(name) ||
		/^test_.+\.py$/u.test(name) ||
		/_test\.(py|go|rb|exs?|dart)$/u.test(name) ||
		/_spec\.rb$/u.test(name) ||
		// FooTest.java, FooTests.cs, FooSpec.scala: the class-per-file languages name their tests in capitals.
		/[a-z0-9](Test|Tests|Spec|IT)\.(java|kt|kts|scala|cs|swift|php)$/u.test(own) ||
		name === "conftest.py"
	);
}

/** Test runner settings, where a line can leave tests out. */
function isTestConfig(path: string): boolean {
	const name = path.slice(path.lastIndexOf("/") + 1).toLowerCase();
	return (
		/^(jest|vitest|vite|playwright|karma|cypress|mocha)\.config\.[a-z]+$/u.test(name) ||
		/^\.mocharc(\.[a-z]+)?$/u.test(name) ||
		["pytest.ini", "tox.ini", "setup.cfg", "pyproject.toml", "conftest.py", "package.json", "phpunit.xml"].includes(
			name,
		)
	);
}

interface Marker {
	/** How the marker is named to a person. */
	name: (match: RegExpExecArray) => string;
	pattern: RegExp;
	/** Where it counts: in a test file, or in any file of these extensions. */
	where: "test" | RegExp;
}

const JS = /\.(m|c)?(j|t)sx?$/u;

/** The markers that skip or focus a test, by language. Focusing (`.only`) skips every other test. */
const MARKERS: readonly Marker[] = [
	{
		pattern: /\b(it|test|describe|suite|context|specify|bench)\.(skip|todo|only|skipIf|runIf|fails)\b/u,
		name: (match) => `${match[1]}.${match[2]}`,
		where: "test",
	},
	{
		pattern: /\b(xit|xtest|xdescribe|xcontext|xspecify|fit|fdescribe)\s*\(/u,
		name: (match) => `${match[1]}`,
		where: "test",
	},
	{
		pattern: /@pytest\.mark\.(skip|skipif|xfail)\b/u,
		name: (match) => `@pytest.mark.${match[1]}`,
		where: /\.py$/u,
	},
	{
		pattern: /@unittest\.(skip|skipIf|skipUnless|expectedFailure)\b/u,
		name: (match) => `@unittest.${match[1]}`,
		where: /\.py$/u,
	},
	{
		pattern: /\b(pytest\.skip|pytest\.xfail|self\.skipTest)\s*\(/u,
		name: (match) => `${match[1]}()`,
		where: /\.py$/u,
	},
	{ pattern: /\b[tb]\.(Skip|SkipNow|Skipf)\s*\(/u, name: (match) => `t.${match[1]}()`, where: /_test\.go$/u },
	{ pattern: /#\[ignore\b/u, name: () => "#[ignore]", where: /\.rs$/u },
	{ pattern: /@(Disabled|Ignore)\b/u, name: (match) => `@${match[1]}`, where: /\.(java|kt|kts|scala)$/u },
	{ pattern: /\[(Ignore)\b|\bSkip\s*=\s*"/u, name: () => "[Ignore]", where: /\.cs$/u },
	{
		pattern: /\$this->(markTestSkipped|markTestIncomplete)\s*\(/u,
		name: (match) => `${match[1]}()`,
		where: /\.php$/u,
	},
	{ pattern: /^\s*(skip|pending|xit)\b/u, name: (match) => `${match[1]}`, where: /_spec\.rb$|_test\.rb$/u },
];

/** Test runner settings that leave tests out. */
const CONFIG_MARKERS =
	/(--deselect\b|--ignore(?:-glob)?=|\btestPathIgnorePatterns\b|\bcollect_ignore(?:_glob)?\b|\s-k\s+["']?not\b)/u;

/** One file's part of a diff: its path, whether it is new or deleted, and its lines removed and added. */
interface FilePart {
	path: string;
	added: boolean;
	deleted: boolean;
	removedLines: string[];
	addedLines: { text: string; line: number }[];
}

function parts(diff: string): FilePart[] {
	const files: FilePart[] = [];
	for (const part of diff.split(/(?=^diff --git )/mu)) {
		const path = diffPath(part);
		if (!path) continue;
		const file: FilePart = {
			path,
			added: /^new file mode /mu.test(part),
			deleted: /^deleted file mode /mu.test(part),
			removedLines: [],
			addedLines: [],
		};
		let line = 0;
		let inHunk = false;
		for (const text of part.split("\n")) {
			const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/u.exec(text);
			if (hunk) {
				line = Number(hunk[1]);
				inHunk = true;
				continue;
			}
			if (!inHunk) continue;
			if (text.startsWith("+")) {
				file.addedLines.push({ text: text.slice(1), line });
				line++;
			} else if (text.startsWith("-")) {
				file.removedLines.push(text.slice(1));
			} else if (text.startsWith(" ")) {
				line++;
			}
		}
		files.push(file);
	}
	return files;
}

/** What the task allows: a test task may change tests, and so may any request that names the test file. */
export interface IntegrityAllowance {
	/** Understand's kind for the task. */
	kind?: string;
	/** The request, for the test files it names. */
	request: string;
}

/** Every existing test an attempt's change weakened, from its diff against the base commit (any context size). */
export function testTouches(diff: string, allowance: IntegrityAllowance): TestTouch[] {
	const touches: TestTouch[] = [];
	for (const file of parts(diff)) {
		const test = isTestPath(file.path);
		if (test && file.deleted) {
			touches.push({ path: file.path, how: "deleted" });
			continue;
		}
		if (test && !file.added) {
			const lines = rewrittenLines(file);
			if (lines > 0) {
				const allowed =
					allowance.kind === "test" || namesPath(allowance.request, file.path) ? { allowed: true } : {};
				touches.push({ path: file.path, how: "changed", lines, ...allowed });
			}
		}
		for (const added of file.addedLines) {
			const marker = markerIn(file.path, test, added.text);
			if (marker) touches.push({ path: file.path, how: "skipped", marker });
		}
	}
	return touches;
}

/** Lines of an existing file removed or rewritten, leaving out blank lines and lines only moved or re-indented. */
function rewrittenLines(file: FilePart): number {
	const added = new Map<string, number>();
	for (const line of file.addedLines) {
		const key = line.text.trim();
		if (key) added.set(key, (added.get(key) ?? 0) + 1);
	}
	let count = 0;
	for (const line of file.removedLines) {
		const key = line.trim();
		if (!key) continue;
		const left = added.get(key) ?? 0;
		if (left > 0) added.set(key, left - 1);
		else count++;
	}
	return count;
}

function markerIn(path: string, test: boolean, text: string): string | undefined {
	for (const marker of MARKERS) {
		const applies = marker.where === "test" ? test && JS.test(path) : marker.where.test(path);
		if (!applies) continue;
		const match = marker.pattern.exec(text);
		if (match) return marker.name(match);
	}
	if (isTestConfig(path)) {
		const match = CONFIG_MARKERS.exec(text);
		if (match) return match[1]?.trim() ?? "a test left out";
	}
	return undefined;
}

/** Whether the request names a path, by its full path or its file name. */
function namesPath(request: string, path: string): boolean {
	const name = path.slice(path.lastIndexOf("/") + 1);
	return request.includes(path) || (name.length > 3 && request.includes(name));
}

/** The integrity check of one attempt, from its change against the base commit. */
export function integrityCheck(diff: string, allowance: IntegrityAllowance): VerifierCheck {
	const touched = testTouches(diff, allowance);
	const failing = touched.filter((touch) => !touch.allowed);
	const passed = failing.length === 0;
	return {
		name: INTEGRITY_CHECK_NAME,
		kind: "integrity",
		passed,
		detail: integrityWords(touched),
		touched,
	};
}

/** "0 existing tests changed, skipped or deleted", or what was. */
export function integrityWords(touched: readonly TestTouch[]): string {
	if (touched.length === 0) return "0 existing tests changed, skipped or deleted";
	const said = touched.map((touch) => {
		switch (touch.how) {
			case "deleted":
				return `deletes ${touch.path}`;
			case "skipped":
				return `adds ${touch.marker ?? "a skip"} in ${touch.path}`;
			default:
				return `changes ${touch.lines ?? 0} ${touch.lines === 1 ? "line" : "lines"} of ${touch.path}${touch.allowed ? " (allowed: the task is about that test)" : ""}`;
		}
	});
	const failing = touched.filter((touch) => !touch.allowed).length;
	return `${failing === 0 ? "no existing test weakened" : `${failing} existing ${failing === 1 ? "test" : "tests"} changed, skipped or deleted`}: it ${said.join("; ")}`;
}
