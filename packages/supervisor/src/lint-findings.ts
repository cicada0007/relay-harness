/**
 * What a failing lint command reported, read from its output (REPO-11): how many errors, in which files, and the lines
 * that say so. Setup keeps it so a first task can be "fix the 7 lint errors in 3 files" with those errors in its brief.
 *
 * Linters print in a handful of shapes, and none is asked for: setup runs the team's own command as it is. So this reads
 * the shapes the common ones print by default, and gives up quietly on anything else; the command's exit code is still
 * the record of whether it passed.
 * - `path:line:col ...` (tsc --pretty, Biome, ruff, flake8, pylint, rubocop, golangci-lint, go vet, stylelint's unix);
 * - `path(line,col): error ...` (tsc without --pretty);
 * - ESLint's stylish: a line naming the file, then indented `line:col  error  message  rule` lines under it.
 * A summary line (`✖ 12 problems (10 errors, 2 warnings)`, `Found 3 errors`) gives the count when there is one.
 */

import { isAbsolute, join, normalize, relative } from "node:path";

/** What a failing lint command reported. Paths are relative to the repository root. */
export interface LintFindings {
	/** Errors counted: the linter's own summary when it printed one, otherwise the error lines read. */
	errors: number;
	/** The files the errors are in, in the order they were reported. */
	files: string[];
	/** The error lines as printed, with paths made relative, for a task's brief. */
	lines: string[];
}

const MAX_FILES = 50;
const MAX_LINES = 30;
const MAX_LINE_CHARS = 240;

// A path with an extension, then a line (and column): `src/a.ts:1:10`, `src/a.ts(1,10)`.
const LOCATION = /^\s*(?:\.\/)?((?:[^\s:()"'`]+\/)*[^\s:()"'`/]+\.[A-Za-z0-9]{1,8})(?::(\d+)(?::\d+)?|\((\d+),\d+\))/u;
// ESLint stylish: a line that is only a path.
const FILE_HEADER = /^((?:\/|\.\/|[A-Za-z]:\\)?(?:[^\s:()"'`]+[/\\])*[^\s:()"'`/\\]+\.[A-Za-z0-9]{1,8})\s*$/u;
// ESLint stylish: `  12:5  error  'x' is defined but never used  no-unused-vars`.
const STYLISH_ENTRY = /^\s+\d+:\d+\s+(error|warning)\s/u;
const ESLINT_SUMMARY = /\b\d+\s+problems?\s+\((\d+)\s+errors?/u;
const FOUND_SUMMARY = /\bFound\s+(\d+)\s+(?:errors?|problems?|issues?|diagnostics?)\b/iu;
const ANSI = /\x1b\[[0-9;]*[A-Za-z]/gu;

export interface LintPaths {
	/** Where the command ran. Relative paths in its output are relative to it. */
	cwd: string;
	/** The checkout's root, and the same folder with links resolved, which is how some tools print it. */
	roots: readonly string[];
}

/** What the output of a failing lint command says, or undefined when it names no file and gives no count. */
export function parseLintFindings(output: string, paths: LintPaths): LintFindings | undefined {
	const files: string[] = [];
	const lines: string[] = [];
	let counted = 0;
	let summary: number | undefined;
	let header: string | undefined;
	const addFile = (file: string) => {
		if (!files.includes(file) && files.length < MAX_FILES) files.push(file);
	};
	const addLine = (text: string) => {
		if (lines.length < MAX_LINES) lines.push(text.trim().slice(0, MAX_LINE_CHARS));
	};
	for (const raw of output.replace(ANSI, "").split(/\r?\n/u)) {
		const line = raw.replace(/\s+$/u, "");
		const found = line.match(ESLINT_SUMMARY)?.[1] ?? line.match(FOUND_SUMMARY)?.[1];
		if (found !== undefined) {
			summary = Math.max(summary ?? 0, Number(found));
			continue;
		}
		const stylish = line.match(STYLISH_ENTRY);
		if (stylish && header !== undefined) {
			if (stylish[1] === "error") {
				counted++;
				addFile(header);
				addLine(`${header}  ${line.trim()}`);
			}
			continue;
		}
		const fileHeader = line.match(FILE_HEADER)?.[1];
		if (fileHeader !== undefined) {
			header = repoPath(fileHeader, paths);
			continue;
		}
		const location = line.match(LOCATION);
		if (location?.[1]) {
			header = undefined;
			// A line that calls itself a warning, and not an error, is not one of the errors.
			if (/\bwarning\b/iu.test(line) && !/\berror\b/iu.test(line)) continue;
			const file = repoPath(location[1], paths);
			if (file === undefined) continue;
			counted++;
			addFile(file);
			addLine(withRelativePaths(line, paths));
		}
	}
	const errors = summary ?? counted;
	if (files.length === 0 && errors === 0) return undefined;
	return { errors: Math.max(errors, files.length > 0 ? 1 : 0), files, lines };
}

/**
 * A path from a tool's output, relative to the repository root, or undefined when it is outside the checkout or in a
 * dependency folder: an error there is not the repository's to fix.
 */
export function repoPath(path: string, paths: LintPaths): string | undefined {
	const absolute = isAbsolute(path) ? normalize(path) : join(paths.cwd, path);
	for (const root of paths.roots) {
		const inside = relative(root, absolute);
		if (inside && !inside.startsWith("..") && !isAbsolute(inside)) {
			const file = inside.split("\\").join("/");
			return /(^|\/)node_modules\//u.test(file) ? undefined : file;
		}
	}
	return undefined;
}

function withRelativePaths(line: string, paths: LintPaths): string {
	let text = line;
	for (const root of paths.roots) {
		text = text.split(`${root}/`).join("");
	}
	return text;
}
