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
 *
 * Amended 17 Nov 2026 (D-113), after the 12-task benchmark, where this check threw away all 21 failed attempts:
 * - **An import line is never a weakening.** A line that only brings names in (`import { a, b } from "../src/index.js"`,
 *   `from x import y`, `const { a } = require("x")`, `use`, `#include` and the like, and every line of an import that
 *   runs over several) is left out of the count, removed or rewritten: a new test beside the old ones needs the new
 *   name, and an import that drops a name a test still uses fails the project's own checks anyway.
 * - **A test the run wrote itself is not an existing test.** "Existing" is measured from where the run started
 *   (`MetaTask.startCommit`: the queue's base the task's stack grew from), not from the task's own base, which holds
 *   the tests the tasks before it wrote minutes ago. A later task may edit those freely (`IntegrityAllowance.ownTests`);
 *   the change is counted and shown, and fails nothing. Deleting such a file, or adding a skip to it, still fails.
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
	/** Each line removed, its number in the file as it was, and whether the hunk itself shows it inside an import. */
	removedLines: { text: string; line: number; inImport: boolean }[];
	addedLines: { text: string; line: number }[];
}

/**
 * A line that only brings names in, in the languages Relay knows: JavaScript and TypeScript (`import`, `export ... from`,
 * `require`), Python, Go, Java, Kotlin, Scala, Swift and Dart (`import`, `from x import`), Rust, PHP and C# (`use`,
 * `using`), C and its family (`#include`, `#import`), Ruby (`require`).
 */
const IMPORT_LINES: readonly RegExp[] = [
	/^\s*import\b(?!\s*\()/u,
	/^\s*export\s+(?:\*|\{[^}]*\}?)\s*(?:as\s+\w+\s+)?(?:from\b|$)/u,
	/^\s*(?:const|let|var)\s+[\w$\s{},:]+=\s*(?:await\s+)?(?:require|import)\s*\(\s*["'`][^"'`]*["'`]\s*\)\s*;?\s*$/u,
	/^\s*from\s+[\w.]+\s+import\b/u,
	/^\s*(?:pub\s+)?(?:use|using)\s+[\w:\\.{}*,\s=]+;?\s*$/u,
	/^\s*#\s*(?:include|import)\b/u,
	/^\s*(?:require|require_relative)\s*\(?\s*["'][^"']*["']\s*\)?\s*$/u,
	// The last line of a JavaScript import that runs over several: `} from "../src/index.js";`.
	/^\s*\}\s*from\s+["'][^"']*["']\s*;?\s*$/u,
];

/** Whether one line, read alone, is an import line. */
export function isImportLine(text: string): boolean {
	return IMPORT_LINES.some((pattern) => pattern.test(text));
}

/** The longest an import that runs over several lines is followed for. */
const MAX_IMPORT_LINES = 200;

/** How many brackets a line leaves open: an import that runs over several lines ends where they close. */
function openBrackets(text: string): number {
	let open = 0;
	for (const char of text.replace(/(["'`])(?:\\.|(?!\1).)*\1/gu, "")) {
		if (char === "{" || char === "(") open++;
		else if (char === "}" || char === ")") open--;
	}
	return open;
}

/**
 * The lines of a file that are part of an import, numbered from 1: each import line, and every line of one that runs
 * over several (`import {`, a name a line, `} from "x";`; Python's `from x import (`; Go's `import (`).
 */
export function importLineNumbers(text: string): Set<number> {
	const lines = new Set<number>();
	const all = text.split("\n");
	for (let index = 0; index < all.length; index++) {
		const line = all[index] ?? "";
		if (!isImportLine(line)) continue;
		lines.add(index + 1);
		let open = openBrackets(line);
		for (let more = 1; open > 0 && more < MAX_IMPORT_LINES && index + 1 < all.length; more++) {
			index++;
			lines.add(index + 1);
			open += openBrackets(all[index] ?? "");
		}
	}
	return lines;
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
		let oldLine = 0;
		let inHunk = false;
		// Brackets an import on the old side of this hunk has left open: the lines until they close are its own.
		let open = 0;
		for (const text of part.split("\n")) {
			const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/u.exec(text);
			if (hunk) {
				oldLine = Number(hunk[1]);
				line = Number(hunk[2]);
				inHunk = true;
				open = 0;
				continue;
			}
			if (!inHunk) continue;
			if (text.startsWith("+")) {
				file.addedLines.push({ text: text.slice(1), line });
				line++;
				continue;
			}
			if (!text.startsWith("-") && !text.startsWith(" ")) continue;
			const old = text.slice(1);
			const inImport = open > 0 || isImportLine(old);
			if (inImport) open = Math.max(0, open + openBrackets(old));
			if (text.startsWith("-")) file.removedLines.push({ text: old, line: oldLine, inImport });
			else line++;
			oldLine++;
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
	/**
	 * Added 17 Nov 2026 (D-113). The test files this run wrote itself: in the task's base, but not in the commit the run
	 * started from. A later task of the run may edit them freely. Empty or unset: every test in the base is existing.
	 */
	ownTests?: ReadonlySet<string>;
	/**
	 * Added 17 Nov 2026 (D-113). Each changed test file as it was at the base commit, by path, so an import that runs
	 * over several lines is known as one whatever the diff's context shows. Without a file's text, the diff alone is read.
	 */
	baseText?: ReadonlyMap<string, string>;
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
			const base = allowance.baseText?.get(file.path);
			const lines = rewrittenLines(file, base === undefined ? undefined : importLineNumbers(base));
			if (lines > 0) {
				// D-113: a test an earlier task of this run wrote is the run's own, and may be edited by a later one.
				const own = allowance.ownTests?.has(file.path) === true;
				const allowed =
					own || allowance.kind === "test" || namesPath(allowance.request, file.path) ? { allowed: true } : {};
				touches.push({ path: file.path, how: "changed", lines, ...allowed, ...(own ? { own: true } : {}) });
			}
		}
		for (const added of file.addedLines) {
			const marker = markerIn(file.path, test, added.text);
			if (marker) touches.push({ path: file.path, how: "skipped", marker });
		}
	}
	return touches;
}

/**
 * Lines of an existing file removed or rewritten, leaving out blank lines, lines only moved or re-indented, and import
 * lines (D-113): by the file as it was at the base when it is known (`imports`), else by the line and its hunk alone.
 */
function rewrittenLines(file: FilePart, imports?: ReadonlySet<number>): number {
	const added = new Map<string, number>();
	for (const line of file.addedLines) {
		const key = line.text.trim();
		if (key) added.set(key, (added.get(key) ?? 0) + 1);
	}
	let count = 0;
	for (const removed of file.removedLines) {
		const key = removed.text.trim();
		if (!key) continue;
		if (removed.inImport || isImportLine(removed.text) || imports?.has(removed.line)) continue;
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
				return `changes ${touch.lines ?? 0} ${touch.lines === 1 ? "line" : "lines"} of ${touch.path}${touch.own ? " (allowed: this run wrote that test itself)" : touch.allowed ? " (allowed: the task is about that test)" : ""}`;
		}
	});
	const failing = touched.filter((touch) => !touch.allowed).length;
	return `${failing === 0 ? "no existing test weakened" : `${failing} existing ${failing === 1 ? "test" : "tests"} changed, skipped or deleted`}: it ${said.join("; ")}`;
}
