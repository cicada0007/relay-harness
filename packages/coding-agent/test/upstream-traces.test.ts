/**
 * Nothing a user reads sends them to the project this was forked from.
 *
 * Relay is a fork. The lineage is real and stays recorded where it belongs: the
 * LICENSE, the READMEs, and CHANGELOG-upstream.md. What it must not do is leak
 * into the running product — a startup warning that links another repository, a
 * refused model switch that names another company's teams, a `$schema` line in
 * a theme file the docs tell people to copy, a doc page explaining how to
 * install something else. That is not attribution. It sends a user somewhere
 * that cannot help them, about a product they are not running.
 *
 * Two exemptions in the source, both deliberate. Comments are for whoever reads
 * the source next, and a comment explaining why a fork does not call an
 * endpoint is useless with the name stripped out. Module specifiers are file
 * paths, not prose — a *path*, never a URL, because a relative path resolves
 * inside this repository and a URL is somewhere a user can be sent.
 *
 * The READMEs get the third exemption, and only they: attribution has to be
 * able to name what it attributes. It is scoped to the part of the file whose
 * subject *is* attribution — a section under an attribution heading, or a block
 * fenced with `<!-- attribution -->` for the notice that sits above the first
 * heading. Outside that, naming the upstream project in a feature bullet is not
 * attribution, it is advertising, and `keeps upstream names in the READMEs
 * inside the attribution sections` below is what checks. What no line may do,
 * inside the exemption or out, is route a reader upstream for help, which
 * `attribution does not route a reader upstream` checks.
 *
 * Three things this guard learned to look at the hard way, each of which had
 * already let something through:
 *
 *   - `.c` was not a readable extension, so a C file in a shipped example was
 *     never opened at all.
 *   - Only file contents were scanned. A name ships with its file, and no
 *     content rule can ever reach it: `doomgeneric_pi.c` read clean inside.
 *   - `pi` as a bare command word matched nothing, which is how forty lines of
 *     `pi --extension …` and an example that spawned the `pi` binary survived
 *     every earlier pass.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join } from "node:path";
import { describe, expect, it } from "vitest";

const PACKAGE_ROOT = join(import.meta.dirname, "..");
const REPO_ROOT = join(PACKAGE_ROOT, "..", "..");
const SRC = join(PACKAGE_ROOT, "src");

/** Names of the upstream project, its hosts, and the people behind it. */
const UPSTREAM = /pi-mono|earendil|PrimeIntellect|prime-agent|Prime Intellect|mariozechner|pi\.dev/iu;

/**
 * `pi` used as a command rather than mentioned as a word.
 *
 * The upstream binary is not on a Relay user's machine, so `pi --extension …`
 * is not a reference to another product, it is an instruction that fails. Two
 * shapes: a bare `pi` followed by a flag, which is what every one of those
 * lines looked like, and a quoted string that is exactly `pi`, which is how an
 * example spawned the binary.
 *
 * A quoted `pi` followed by a colon is the package.json manifest key, which is
 * still read on purpose so third-party extensions keep working (see
 * docs/packages.md). That is a key, not a command, and is not matched.
 */
const UPSTREAM_COMMAND = /(?<![\w$./-])pi(?=\s+-{1,2}[A-Za-z])|(?<![\w$./-])(["'])pi\1(?!\s*:)/u;

/**
 * `@mariozechner/clipboard` is a published npm package Relay depends on. A
 * dependency's name is not a claim about what this product is.
 */
const DEPENDENCY = /@mariozechner\/clipboard/gu;

/** Link into the upstream repository, wherever it has been hosted. */
const UPSTREAM_LINK = /github\.com\/(?:PrimeIntellect-ai|earendil-works|badlogic)/iu;

/** Someone else's contributor credit, as the upstream changelog formats it. */
const FOREIGN_CREDIT = / by \[@/u;

/** Words that turn a mention into a direction: go there, ask there, get it there. */
const ROUTES_A_READER = /issue|discussion|bug|report|support|contribut|install|download|pull request|tracker/iu;

/**
 * A line that names the upstream project in order to tell the reader *not* to
 * go there is the rule being kept, not broken — SECURITY.md's "Do not report
 * Relay issues to Prime Intellect" is the point of that file. The exemption is
 * a phrase match and so is fooled by a sentence that negates something else in
 * the same line; that is a cheaper failure than banning the sentence that
 * actually keeps users away from someone else's tracker.
 */
const POINTS_AWAY = /\bdo not\b|\bdon't\b|\bnever\b|\bcannot\b|\bis not\b|\bare not\b/iu;

const STRING_LITERALS = /"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`/gsu;

/**
 * A file this repository resolves on disk. A URL is not one, and the two are
 * easy to confuse because both can end in `.md`: `./extensions.md` is a path,
 * and `https://github.com/someone/repo/blob/main/docs/extensions.md` is a place
 * a user can be sent. The scheme is what tells them apart, so exempting on the
 * extension alone exempts every upstream link that happens to end in one.
 */
const MODULE_EXTENSION = /\.(?:js|ts|json|png|md)["'`]$/u;

function isModuleSpecifier(literal: string): boolean {
	return MODULE_EXTENSION.test(literal) && !literal.includes("://");
}

const SKIPPED_DIRECTORIES = new Set(["node_modules", "__pycache__", "dist", ".venv"]);

function filesUnder(dir: string, keep: (name: string) => boolean): string[] {
	const out: string[] = [];
	for (const entry of readdirSync(dir)) {
		if (SKIPPED_DIRECTORIES.has(entry)) continue;
		const full = join(dir, entry);
		if (statSync(full).isDirectory()) out.push(...filesUnder(full, keep));
		else if (keep(entry)) out.push(full);
	}
	return out;
}

function sourceFiles(dir: string): string[] {
	return filesUnder(dir, (name) => name.endsWith(".ts") && !name.endsWith(".d.ts"));
}

/**
 * Text a reader opens directly, rather than compiled output. `.c` and `.h` are
 * on the list because a shipped example carries a C platform file, and an
 * extension this set does not know about is a file the guard never opens.
 */
const READABLE_EXTENSIONS = new Set([
	".md",
	".txt",
	".json",
	".ts",
	".js",
	".py",
	".toml",
	".yml",
	".yaml",
	".sh",
	".c",
	".h",
]);

function readableFiles(dir: string): string[] {
	return filesUnder(dir, (name) => READABLE_EXTENSIONS.has(extname(name)));
}

/** Every file under a directory, whatever its extension — names ship too. */
function allFiles(dir: string): string[] {
	return filesUnder(dir, () => true);
}

function withoutComments(source: string): string {
	return source.replace(/\/\*[\s\S]*?\*\//gu, " ").replace(/^\s*\/\/.*$/gmu, " ");
}

/** Every literal in the file that is not a path to another file. */
function userFacingLiterals(source: string): string[] {
	return (withoutComments(source).match(STRING_LITERALS) ?? [])
		.filter((literal) => !isModuleSpecifier(literal))
		.map((literal) => literal.replace(DEPENDENCY, " "));
}

function relative(file: string): string {
	return file.slice(REPO_ROOT.length + 1);
}

/** Text that names the upstream project, or tells the reader to run its binary. */
function isTrace(text: string): boolean {
	const stripped = text.replace(DEPENDENCY, " ");
	return UPSTREAM.test(stripped) || UPSTREAM_COMMAND.test(stripped);
}

/** Files whose printed strings name the upstream project. */
function namedIn(files: string[]): string[] {
	const offenders: string[] = [];
	for (const file of files) {
		const named = userFacingLiterals(readFileSync(file, "utf8")).filter((literal) => UPSTREAM.test(literal));
		if (named.length > 0) offenders.push(`${relative(file)}: ${named[0]}`);
	}
	return offenders;
}

/** Lines of a prose file that trace back to the upstream project, located for the reader. */
function upstreamLines(file: string): string[] {
	return readFileSync(file, "utf8")
		.split("\n")
		.map((line, index) => `${relative(file)}:${index + 1}: ${line.trim()}`)
		.filter(isTrace);
}

/** A heading that opens a section whose whole subject is what this is built from. */
const ATTRIBUTION_HEADING = /^#{1,6}\s+(?:acknowledge?ments?|attribution|credits?|licen[cs]e|upstream)\b/iu;
const HEADING = /^#{1,6}\s/u;
const ATTRIBUTION_OPEN = /^<!--\s*attribution\s*-->$/u;
const ATTRIBUTION_CLOSE = /^<!--\s*\/attribution\s*-->$/u;

/**
 * For each line of a prose file, whether it sits in a region whose subject is
 * attribution: a section under an attribution heading, or a block fenced with
 * `<!-- attribution -->` for a notice that comes before the first heading.
 */
function attributionRegion(lines: string[]): boolean[] {
	const inside: boolean[] = [];
	let sectionIsAttribution = false;
	let fenced = false;
	for (const line of lines) {
		if (ATTRIBUTION_OPEN.test(line.trim())) {
			fenced = true;
			inside.push(true);
			continue;
		}
		if (ATTRIBUTION_CLOSE.test(line.trim())) {
			fenced = false;
			inside.push(true);
			continue;
		}
		if (HEADING.test(line)) sectionIsAttribution = ATTRIBUTION_HEADING.test(line);
		inside.push(fenced || sectionIsAttribution);
	}
	return inside;
}

/** Lines that trace back to the upstream project from outside a file's attribution regions. */
function upstreamLinesOutsideAttribution(file: string): string[] {
	const lines = readFileSync(file, "utf8").split("\n");
	const inside = attributionRegion(lines);
	return lines
		.map((line, index) => ({ located: `${relative(file)}:${index + 1}: ${line.trim()}`, index }))
		.filter((entry) => isTrace(entry.located) && !inside[entry.index])
		.map((entry) => entry.located);
}

/** The files allowed to name the upstream project at all, and only where they attribute it. */
const ATTRIBUTION_FILES = [
	join(REPO_ROOT, "README.md"),
	join(REPO_ROOT, "CONTRIBUTING.md"),
	join(REPO_ROOT, "SECURITY.md"),
	join(PACKAGE_ROOT, "README.md"),
];

/** `docs`, `examples` and `skills` go into the tarball whole, by `files` in package.json. */
const SHIPPED_DIRECTORIES = ["docs", "examples", "skills"].map((dir) => join(PACKAGE_ROOT, dir));

describe("user-visible text does not name the upstream project", () => {
	it("keeps upstream names out of the strings the shipped source prints", () => {
		const offenders = namedIn(sourceFiles(SRC));
		expect(offenders, `these strings name the upstream project: ${offenders.join(" | ")}`).toEqual([]);
	});

	it("keeps upstream names out of the other packages the CLI is built from", () => {
		const others = ["ai", "agent", "tui"].map((name) => join(REPO_ROOT, "packages", name, "src"));
		const offenders = others.flatMap((dir) => namedIn(sourceFiles(dir)));
		expect(offenders, `these strings name the upstream project: ${offenders.join(" | ")}`).toEqual([]);
	});

	it("keeps upstream names out of the bundled themes, which the docs tell users to copy", () => {
		// theme-schema.json is included, and was the reason this test needed
		// widening: it was skipped here while `copy-assets` shipped it to dist
		// twice, so its title read "Pi Coding Agent Theme" in every editor that
		// resolved a copied theme's $schema. A schema is as user-visible as the
		// themes that point at it.
		const themeDir = join(SRC, "modes", "interactive", "theme");
		const offenders = readdirSync(themeDir)
			.filter((name) => name.endsWith(".json"))
			.filter((name) => UPSTREAM.test(readFileSync(join(themeDir, name), "utf8")));
		expect(offenders).toEqual([]);
	});

	it("keeps upstream names out of the docs, examples and skills the package ships", () => {
		// `files` in package.json puts docs, examples and skills into the tarball
		// whole, so every line of them is a line a user can read. Prose has no
		// comments to exempt: a `#` line in a shipped doc is the doc.
		const offenders = SHIPPED_DIRECTORIES.flatMap((dir) => readableFiles(dir).flatMap(upstreamLines));
		expect(offenders, `these shipped lines name the upstream project:\n${offenders.join("\n")}`).toEqual([]);
	});

	it("keeps upstream names out of the file names the package ships", () => {
		// A file name is read by anyone who lists the directory, and no widening of
		// a content regex will ever reach it. `pi` is matched as a whole name
		// segment, so `pirate.ts` and `09-api-keys-and-oauth.ts` stay legal.
		const offenders = SHIPPED_DIRECTORIES.flatMap(allFiles)
			.map(relative)
			.filter(
				(path) => UPSTREAM.test(path) || path.split(/[^A-Za-z0-9]+/u).some((part) => part.toLowerCase() === "pi"),
			);
		expect(offenders, `these shipped file names carry the upstream name:\n${offenders.join("\n")}`).toEqual([]);
	});

	it("keeps upstream links and other people's credits out of the changelog `/changelog` reads", () => {
		// Relay's own notes may say what Relay did about the fork; that is history,
		// and released sections are immutable. What must not be here is a link a
		// user can click into someone else's tracker, or someone else's byline.
		const changelog = readFileSync(join(PACKAGE_ROOT, "CHANGELOG.md"), "utf8");
		expect(UPSTREAM_LINK.test(changelog)).toBe(false);
		expect(FOREIGN_CREDIT.test(changelog)).toBe(false);
	});

	it("keeps the shipped changelog from pointing at a file the tarball does not contain", () => {
		// CHANGELOG-upstream.md stays in the repository and is deliberately absent
		// from `files`. A reference to it from CHANGELOG.md is a dead end for
		// anyone reading the installed package.
		expect(readFileSync(join(PACKAGE_ROOT, "CHANGELOG.md"), "utf8")).not.toContain("CHANGELOG-upstream");
	});

	it("keeps upstream names in the READMEs inside the attribution sections", () => {
		// Attribution has to name what it attributes, so these files may say the
		// upstream name — in the part of the file that is *doing* the attributing.
		// A link to the upstream company from a feature bullet is not a licence
		// obligation being met, it is a plug for someone else, and it is caught
		// here.
		//
		// A line that names the upstream in order to send a reader away from it
		// belongs wherever it is needed: SECURITY.md telling people not to file
		// Relay bugs upstream is the rule, not an exception to it.
		const stray = ATTRIBUTION_FILES.flatMap(upstreamLinesOutsideAttribution).filter(
			(line) => !POINTS_AWAY.test(line),
		);
		expect(stray, `these lines name the upstream outside an attribution section:\n${stray.join("\n")}`).toEqual([]);
	});

	it("attribution does not route a reader upstream for help", () => {
		// The READMEs, CONTRIBUTING and SECURITY may name the upstream project —
		// that is what attribution is. What no line may do is name it and, in the
		// same breath, tell someone to file, ask, or install there.
		const routing = ATTRIBUTION_FILES.flatMap(upstreamLines).filter(
			(line) => ROUTES_A_READER.test(line) && !POINTS_AWAY.test(line),
		);
		expect(routing, `these lines send a reader upstream:\n${routing.join("\n")}`).toEqual([]);
	});
});
