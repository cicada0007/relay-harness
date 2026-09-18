/**
 * Coverage from a report the repository already has (REPO-11): LCOV (`lcov.info`, which Vitest, Jest, c8, nyc and most
 * JavaScript tools write) and Cobertura XML (`coverage.xml`, which coverage.py, and many Java and .NET tools, write).
 *
 * Relay never runs coverage itself. Running it would mean changing the team's test command and a second full test run
 * during setup; a report that is already there costs nothing to read. Without one, coverage simply does not contribute
 * to the first-task suggestions.
 */

import { readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, normalize, relative } from "node:path";

/** One file's line coverage. The path is relative to the repository root. */
export interface FileCoverage {
	path: string;
	/** Lines the tool instrumented. */
	lines: number;
	/** Of those, the lines a test ran. */
	covered: number;
}

export interface CoverageReport {
	/** The report file, relative to the repository root. */
	report: string;
	/** When the report was written, from the file's time. */
	writtenAt: number;
	files: FileCoverage[];
}

/** Where tools write their reports by default, in the order they are looked for. */
export const COVERAGE_REPORTS: readonly string[] = [
	"coverage/lcov.info",
	"lcov.info",
	"coverage/cobertura-coverage.xml",
	"coverage/cobertura.xml",
	"coverage.xml",
	"coverage/coverage.xml",
	"cobertura.xml",
];

/** A report larger than this is left unread: it is a whole monorepo's, and reading it would hold setup up. */
const MAX_REPORT_BYTES = 32 * 1024 * 1024;

/** The first coverage report found in the repository's main checkout, or undefined when there is none to read. */
export async function readCoverageReport(repo: string): Promise<CoverageReport | undefined> {
	// A tool may write the folder with its links resolved (macOS's /var is /private/var).
	const real = await realpath(repo).catch(() => repo);
	const roots = real === repo ? [repo] : [repo, real];
	for (const report of COVERAGE_REPORTS) {
		const file = join(repo, report);
		const info = await stat(file).catch(() => undefined);
		if (!info?.isFile() || info.size > MAX_REPORT_BYTES) continue;
		const text = await readFile(file, "utf8").catch(() => "");
		const files = report.endsWith(".info") ? parseLcov(text, roots) : parseCobertura(text, roots);
		if (files.length > 0) {
			return { report, writtenAt: info.mtimeMs, files };
		}
	}
	return undefined;
}

/**
 * LCOV: `SF:` names a file, `DA:<line>,<hits>` a line, and `LF`/`LH` total them; `end_of_record` closes the file. The
 * totals are used when the tool wrote them, otherwise the `DA` lines are counted.
 */
export function parseLcov(text: string, roots: Roots): FileCoverage[] {
	const byPath = new Map<string, FileCoverage>();
	let path: string | undefined;
	let found: number | undefined;
	let hit: number | undefined;
	let lines = 0;
	let covered = 0;
	const close = () => {
		if (path !== undefined) {
			merge(byPath, { path, lines: found ?? lines, covered: hit ?? covered });
		}
		path = undefined;
		found = undefined;
		hit = undefined;
		lines = 0;
		covered = 0;
	};
	for (const raw of text.split(/\r?\n/u)) {
		const line = raw.trim();
		if (line.startsWith("SF:")) {
			close();
			path = repoRelative(line.slice(3), roots);
		} else if (line.startsWith("DA:")) {
			const hits = Number(line.slice(3).split(",")[1]);
			lines++;
			if (hits > 0) covered++;
		} else if (line.startsWith("LF:")) {
			found = wholeNumber(line.slice(3));
		} else if (line.startsWith("LH:")) {
			hit = wholeNumber(line.slice(3));
		} else if (line === "end_of_record") {
			close();
		}
	}
	close();
	return [...byPath.values()];
}

const SOURCE = /<source>([^<]*)<\/source>/gu;
const CLASS = /<class\b([^>]*?)(\/?)>/gu;
const LINE = /<line\b([^>]*?)\/?>/gu;
const CLASS_END = "</class>";

/**
 * Cobertura: each `<class filename=...>` holds `<line number= hits=>` elements, and a file may be split over several
 * classes, whose lines are added up. A filename is relative to one of the `<source>` folders.
 */
export function parseCobertura(xml: string, roots: Roots): FileCoverage[] {
	const sources = [...xml.matchAll(SOURCE)].map(([, source]) => (source ?? "").trim()).filter(Boolean);
	const byPath = new Map<string, FileCoverage>();
	for (const match of xml.matchAll(CLASS)) {
		const [whole, attributes = "", selfClosing] = match;
		const filename = attribute(attributes, "filename");
		if (!filename || selfClosing) continue;
		const start = match.index + whole.length;
		const end = xml.indexOf(CLASS_END, start);
		const body = xml.slice(start, end < 0 ? undefined : end);
		let lines = 0;
		let covered = 0;
		for (const [, lineAttributes = ""] of body.matchAll(LINE)) {
			lines++;
			if (Number(attribute(lineAttributes, "hits")) > 0) covered++;
		}
		const path = coberturaPath(filename, sources, roots);
		if (path !== undefined && lines > 0) {
			merge(byPath, { path, lines, covered });
		}
	}
	return [...byPath.values()];
}

/** The file a Cobertura filename means: under the first source folder in the repository, or as it is. */
function coberturaPath(filename: string, sources: readonly string[], roots: Roots): string | undefined {
	if (isAbsolute(filename)) return repoRelative(filename, roots);
	const [repo = ""] = rootList(roots);
	for (const source of sources) {
		const inRepo = repoRelative(join(isAbsolute(source) ? source : join(repo, source), filename), roots);
		if (inRepo !== undefined) return inRepo;
	}
	return repoRelative(filename, roots);
}

function merge(byPath: Map<string, FileCoverage>, entry: FileCoverage): void {
	const existing = byPath.get(entry.path);
	byPath.set(
		entry.path,
		existing
			? { path: entry.path, lines: existing.lines + entry.lines, covered: existing.covered + entry.covered }
			: entry,
	);
}

/** The repository root, or the root and the same folder with its links resolved. */
export type Roots = string | readonly string[];

function rootList(roots: Roots): readonly string[] {
	return typeof roots === "string" ? [roots] : roots;
}

/** A path in a report, relative to the repository root; undefined when it is outside it. */
function repoRelative(path: string, roots: Roots): string | undefined {
	const trimmed = path.trim();
	if (!trimmed) return undefined;
	for (const root of isAbsolute(trimmed) ? rootList(roots) : [""]) {
		const inside = root ? relative(root, normalize(trimmed)) : normalize(trimmed);
		if (inside && !inside.startsWith("..") && !isAbsolute(inside)) return inside.split("\\").join("/");
	}
	return undefined;
}

function attribute(attributes: string, name: string): string | undefined {
	return attributes.match(new RegExp(`\\b${name}\\s*=\\s*"([^"]*)"`, "u"))?.[1];
}

function wholeNumber(text: string): number | undefined {
	const value = Number(text.trim());
	return Number.isInteger(value) && value >= 0 ? value : undefined;
}
