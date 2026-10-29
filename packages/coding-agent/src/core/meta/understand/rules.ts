/**
 * UNDERSTAND'S RULES (D-100): what kind of change a task asks for, and how hard it is, from its request and the
 * repository, with no model.
 *
 * The rules read, in this order:
 *
 * - **What routing already knows.** A queue task the planner profiled (D-46) has a size, a risk and a kind; the rules
 *   take them as they are rather than guess again. A task made to make a failing check pass (REPO-06) is a fix.
 * - **The request's words.** How it starts ("Fix ...", "Add tests for ...", `feat:`) counts most; words such as crash,
 *   regression, README or bump count too.
 * - **The area it touches.** The files and folders it names, and the files that mention the names it gives (`QueueRouter`,
 *   `max_depth`), with their sizes, read from the repository at the task's commit.
 *
 * Each answer says whether the rules are sure. Understand asks a fast model only about what they are not sure of, and
 * every answer carries its reason in plain words.
 */

import { type TaskProfile as RouteProfile, requestParts } from "@relay/supervisor";
import type { TaskDifficulty, TaskKind } from "../types.js";

/** What the rules know about the repository at the task's commit. */
export interface RepoFacts {
	/** Every tracked file at the commit, with its size in bytes. */
	files(): Promise<ReadonlyMap<string, number>>;
	/** The tracked files that mention `word` as a whole word, at most `limit` of them. */
	mentioning(word: string, limit: number): Promise<string[]>;
	/**
	 * Each tracked text file's lines, by path (amended 25 Oct 2026, round 3: the repository's size, `repo-shape.ts`). Left
	 * out, the size is decided by the files alone.
	 */
	lines?(): Promise<ReadonlyMap<string, number>>;
	/**
	 * A tracked file's text, or undefined when there is none (amended 30 Oct 2026, E4: the files the task's requirements
	 * are written from, `contract.ts`). Left out, the requirements are written from the request alone.
	 */
	read?(path: string): Promise<string | undefined>;
}

/** One answer of the rules: the value, whether they are sure of it, and why, in plain words. */
export interface RuleGuess<T> {
	value: T;
	sure: boolean;
	why: string;
}

/** What the queue knows about the task already. */
export interface RuleHints {
	/** The planner's profile of the task, when routing made one (D-46). */
	profile?: RouteProfile;
	/** The task was made to make a failing check pass (REPO-06). */
	fixesCheck?: string;
}

const KINDS: readonly TaskKind[] = ["bug", "feature", "refactor", "test", "docs", "chore", "other"];

/** `fix:`, `feat(api)!:`: a conventional commit's type, at the start of a request. */
const CONVENTIONAL =
	/^(fix|bugfix|hotfix|feat|feature|refactor|perf|test|tests|docs?|chore|build|ci|style)(\([^)]*\))?!?:/u;

/** `[bug]`, `[docs]`: a tag at the start of a request. */
const TAG = /^\[(bug|fix|feat|feature|refactor|test|tests|docs?|chore)\]/u;

const PREFIX_KIND: Record<string, TaskKind> = {
	fix: "bug",
	bugfix: "bug",
	hotfix: "bug",
	bug: "bug",
	feat: "feature",
	feature: "feature",
	refactor: "refactor",
	perf: "refactor",
	style: "chore",
	test: "test",
	tests: "test",
	doc: "docs",
	docs: "docs",
	chore: "chore",
	build: "chore",
	ci: "chore",
};

/** Openings that name the kind better than their first word does: "add tests for", "update the README". */
const OPENINGS: readonly { kind: TaskKind; pattern: RegExp; what: string }[] = [
	{
		kind: "test",
		pattern:
			/^(?:add|write|create|improve|increase|expand|extend)\b(?:\s+\S+){0,4}?\s+(?:unit |integration |e2e |end-to-end |regression |snapshot )?(?:tests?|specs?|test coverage|coverage)\b/u,
		what: "it asks for tests",
	},
	{
		kind: "docs",
		pattern:
			/^(?:add|write|update|improve|expand|extend|fix|clarify|rewrite|correct)\b(?:\s+\S+){0,4}?\s+(?:docs?|documentation|readme(?:\.md)?|docstrings?|jsdoc|comments?|changelog|guide|tutorial)\b/u,
		what: "it asks for documentation",
	},
	{
		kind: "chore",
		pattern:
			/^(?:update|upgrade|bump)\b(?:\s+\S+){0,4}?\s+(?:dependency|dependencies|deps|packages?|versions?|lockfile|node|typescript|python|go|rust)\b/u,
		what: "it updates dependencies or versions",
	},
	{
		kind: "chore",
		pattern:
			/^(?:set up|setup|configure|add)\b(?:\s+\S+){0,4}?\s+(?:ci|linting|linter|formatter|prettier|eslint|biome|pipeline|pre-commit|husky|dependabot|renovate)\b/u,
		what: "it sets up the project's tooling",
	},
	{
		kind: "refactor",
		pattern: /^(?:remove|delete|drop)\b(?:\s+\S+){0,3}?\s+(?:unused|dead|deprecated|obsolete|stale|duplicated?)\b/u,
		what: "it removes code nothing uses",
	},
	{ kind: "refactor", pattern: /^clean(?:\s+|-)?up\b/u, what: "it asks for a clean-up" },
];

/** A request's first word, and the kind it asks for. */
const LEADING: Record<string, TaskKind> = {
	fix: "bug",
	repair: "bug",
	resolve: "bug",
	patch: "bug",
	debug: "bug",
	correct: "bug",
	hotfix: "bug",
	add: "feature",
	implement: "feature",
	support: "feature",
	create: "feature",
	introduce: "feature",
	build: "feature",
	allow: "feature",
	enable: "feature",
	expose: "feature",
	integrate: "feature",
	refactor: "refactor",
	rename: "refactor",
	extract: "refactor",
	simplify: "refactor",
	restructure: "refactor",
	reorganize: "refactor",
	reorganise: "refactor",
	consolidate: "refactor",
	deduplicate: "refactor",
	dedupe: "refactor",
	decouple: "refactor",
	modularize: "refactor",
	modularise: "refactor",
	tidy: "refactor",
	inline: "refactor",
	test: "test",
	cover: "test",
	document: "docs",
	bump: "chore",
	upgrade: "chore",
	pin: "chore",
	configure: "chore",
	format: "chore",
};

/** Words anywhere in a request, and how much each says. A strong word counts twice. */
const KIND_WORDS: Record<Exclude<TaskKind, "other">, { strong: readonly string[]; weak: readonly string[] }> = {
	bug: {
		strong: [
			"bug",
			"bugs",
			"crash",
			"crashes",
			"crashed",
			"crashing",
			"regression",
			"regressed",
			"broken",
			"traceback",
			"stack trace",
			"stacktrace",
			"exception",
			"segfault",
			"panic",
			"panics",
			"doesn't work",
			"does not work",
			"not working",
			"no longer works",
			"does nothing",
			"off-by-one",
			"off by one",
		],
		weak: [
			"error",
			"errors",
			"fails",
			"failing",
			"failure",
			"failed",
			"incorrect",
			"incorrectly",
			"wrong",
			"leak",
			"leaks",
			"hang",
			"hangs",
			"freezes",
			"flaky",
			"throws",
			"unexpected",
			"nan",
		],
	},
	feature: {
		strong: ["new feature", "ability to", "users can", "user can", "should be able to", "allow users"],
		weak: [
			"feature",
			"new",
			"support",
			"option",
			"flag",
			"endpoint",
			"command",
			"page",
			"screen",
			"button",
			"setting",
		],
	},
	refactor: {
		strong: [
			"refactor",
			"refactoring",
			"no behaviour change",
			"no behavior change",
			"without changing behaviour",
			"without changing behavior",
			"dead code",
		],
		weak: [
			"rename",
			"extract",
			"cleanup",
			"clean up",
			"simplify",
			"restructure",
			"reorganize",
			"duplicate",
			"duplicated",
			"duplication",
			"unused",
			"readability",
			"maintainability",
			"decouple",
		],
	},
	test: {
		strong: [
			"unit test",
			"unit tests",
			"test coverage",
			"integration test",
			"integration tests",
			"test case",
			"test cases",
		],
		weak: ["test", "tests", "coverage", "spec", "specs", "e2e", "fixture", "fixtures"],
	},
	docs: {
		strong: ["documentation", "readme", "docstring", "docstrings", "jsdoc", "tsdoc", "changelog"],
		weak: ["docs", "doc", "comment", "comments", "guide", "tutorial", "typo", "typos", "wording"],
	},
	chore: {
		strong: ["dependabot", "renovate", "lockfile", "github actions"],
		weak: [
			"dependency",
			"dependencies",
			"deps",
			"bump",
			"upgrade",
			"ci",
			"pipeline",
			"eslint",
			"prettier",
			"biome",
			"dockerfile",
			"license",
			"gitignore",
			"release",
			"tooling",
		],
	},
};

/** Words in a request that mark work as large or risky. */
const HARD_WORDS = [
	"rewrite",
	"redesign",
	"rearchitect",
	"re-architect",
	"architecture",
	"overhaul",
	"migrate",
	"migration",
	"across the codebase",
	"across the code base",
	"throughout the codebase",
	"every file",
	"all files",
	"everywhere",
	"concurrency",
	"race condition",
	"deadlock",
	"thread safety",
	"thread-safe",
	"performance",
	"optimize",
	"optimise",
	"memory leak",
	"security",
	"vulnerability",
	"authentication",
	"authorization",
	"oauth",
	"payment",
	"payments",
	"billing",
	"encryption",
	"database schema",
	"schema change",
	"backwards compatible",
	"backward compatible",
	"breaking change",
	"public api",
	"distributed",
	"cache invalidation",
	"from scratch",
	"multi-tenant",
];

/** Words in a request that mark work as small. */
const EASY_WORDS = [
	"typo",
	"typos",
	"spelling",
	"wording",
	"one line",
	"one-line",
	"small",
	"simple",
	"tiny",
	"trivial",
	"quick",
	"minor",
	"whitespace",
	"log message",
	"copy change",
	"broken link",
	"dead link",
];

/** Requests longer than this many words read as large work. */
const LONG_REQUEST_WORDS = 300;
/** At most this many named files and names are looked up. */
const MAX_NAMES = 8;
/** At most this many files are counted for one name. */
const MAX_FILES_PER_NAME = 40;
/** Named files together under this many bytes are a small area. */
const SMALL_AREA_BYTES = 40_000;

/** The kind of change, by the rules. Sure when the request says it clearly, or routing already knows. */
export function kindByRules(request: string, hints: RuleHints = {}): RuleGuess<TaskKind> {
	if (hints.fixesCheck) {
		return { value: "bug", sure: true, why: `it was made to make a failing check pass (\`${hints.fixesCheck}\`)` };
	}
	if (hints.profile?.kind === "tests") {
		return { value: "test", sure: true, why: "the planner profiled it as writing tests" };
	}
	if (hints.profile?.kind === "research") {
		return { value: "other", sure: true, why: "the planner profiled it as research, which writes a note" };
	}
	const text = normalize(request);
	const scores = new Map<TaskKind, number>(KINDS.map((kind) => [kind, 0]));
	const reasons = new Map<TaskKind, string[]>();
	const add = (kind: TaskKind, points: number, reason: string) => {
		scores.set(kind, (scores.get(kind) ?? 0) + points);
		reasons.set(kind, [...(reasons.get(kind) ?? []), reason]);
	};
	// A Markdown heading, quote or bullet, then an issue number such as "#42:", come before the words that say it.
	const opening = text.replace(/^(?:#{1,6}\s+|[>*-]\s*)+/u, "").replace(/^#\d+\s*[:-]?\s*/u, "");
	const marked = CONVENTIONAL.exec(opening) ?? TAG.exec(opening);
	const prefix = marked?.[1];
	const prefixKind = prefix ? PREFIX_KIND[prefix] : undefined;
	if (prefix && prefixKind) {
		add(prefixKind, 4, `it is marked ${prefix}`);
	}
	const lead = leadingText(marked ? opening.slice(marked[0].length) : opening);
	const phrase = OPENINGS.find((candidate) => candidate.pattern.test(lead));
	if (phrase) {
		add(phrase.kind, 3, phrase.what);
	} else {
		const word = /^[a-z][a-z-]*/u.exec(lead)?.[0] ?? "";
		const kind = LEADING[word];
		if (kind) add(kind, 3, `the request starts with "${word}"`);
	}
	for (const [kind, words] of Object.entries(KIND_WORDS) as [TaskKind, (typeof KIND_WORDS)["bug"]][]) {
		const strong = words.strong.filter((word) => hasWord(text, word));
		const weak = words.weak.filter((word) => hasWord(text, word) && !strong.some((each) => each.includes(word)));
		if (strong.length + weak.length === 0) continue;
		add(kind, strong.length * 2 + weak.length, `it says ${quoteList([...strong, ...weak].slice(0, 3))}`);
	}
	if (hints.profile?.kind === "code") {
		// The planner says it changes behaviour: not a docs-only or tests-only change.
		scores.set("docs", 0);
		scores.set("test", 0);
	}
	const ranked = KINDS.filter((kind) => kind !== "other")
		.map((kind) => ({ kind, score: scores.get(kind) ?? 0 }))
		.sort((left, right) => right.score - left.score);
	const [top, second] = ranked;
	if (!top || top.score === 0) {
		return { value: "other", sure: false, why: "nothing in the request says what kind of change it is" };
	}
	const runnerUp = second?.score ?? 0;
	const sure = top.score >= 2 && top.score >= 2 * runnerUp;
	const why = (reasons.get(top.kind) ?? []).join(", and ");
	return {
		value: top.kind,
		sure,
		why: sure ? why : `${why}, but it also reads as ${second?.kind ?? "something else"}`,
	};
}

/** The size of the area a request touches, as the rules read it from the repository. */
export interface TouchedArea {
	/** The files the request names that the repository has, and those its names are mentioned in. */
	files: string[];
	/** The files it names by path or file name, which it is most likely to change. */
	named: string[];
	/** The named files' size together, in bytes. */
	namedBytes: number;
	/** The names it gives that some file mentions, with how many files. */
	symbols: { name: string; files: number }[];
	/** The folders it names that the repository has, with how many files each holds. */
	folders: { path: string; files: number }[];
}

/** How hard the task is, by the rules. Sure when routing already sized it, or the area and the words agree. */
export async function difficultyByRules(
	request: string,
	kind: TaskKind,
	facts: RepoFacts | undefined,
	hints: RuleHints = {},
): Promise<RuleGuess<TaskDifficulty> & { area?: TouchedArea }> {
	const profile = hints.profile;
	if (profile) {
		const base: TaskDifficulty = profile.size === "S" ? "easy" : profile.size === "M" ? "medium" : "hard";
		const value = profile.risk === "high" ? harder(base) : base;
		return {
			value,
			sure: true,
			why: `the planner sized it ${profile.size} with ${profile.risk} risk${value !== base ? ", and high risk makes it harder" : ""}`,
		};
	}
	const text = normalize(request);
	const signals: { points: number; why: string }[] = [];
	const area = facts ? await touchedArea(request, facts).catch(() => undefined) : undefined;
	if (area && area.files.length > 0) {
		const named = area.named.length;
		const count = area.files.length;
		if (count <= 2 && area.namedBytes <= SMALL_AREA_BYTES && area.symbols.every((symbol) => symbol.files <= 2)) {
			signals.push({
				points: -1,
				why:
					named > 0
						? `it names ${named === 1 ? `one file, ${area.named[0]}` : `${named} files`} (${sizeText(area.namedBytes)})`
						: `the names it gives are in ${count === 1 ? "one file" : "two files"}`,
			});
		} else if (count <= 8) {
			signals.push({ points: 0, why: `it touches about ${count} files` });
		} else {
			signals.push({ points: 1, why: `it touches about ${count} files` });
		}
	}
	const hard = HARD_WORDS.filter((word) => hasWord(text, word));
	if (hard.length > 0) {
		signals.push({ points: Math.min(2, hard.length), why: `it says ${quoteList(hard.slice(0, 3))}` });
	}
	const easy = EASY_WORDS.filter((word) => hasWord(text, word));
	if (easy.length > 0) {
		signals.push({ points: -Math.min(2, easy.length), why: `it says ${quoteList(easy.slice(0, 3))}` });
	}
	const parts = requestParts(request);
	if (parts >= 4) {
		signals.push({ points: 1, why: `it has ${parts} numbered parts` });
	} else if (parts >= 2) {
		signals.push({ points: 0.5, why: `it has ${parts} numbered parts` });
	}
	const words = text.split(/\s+/u).filter(Boolean).length;
	if (words > LONG_REQUEST_WORDS) {
		signals.push({ points: 1, why: `the request is long (${words} words)` });
	}
	if ((kind === "docs" || kind === "chore") && hard.length === 0) {
		signals.push({ points: -0.5, why: `${kind === "docs" ? "documentation" : "a chore"} is seldom large` });
	}
	if (signals.length === 0) {
		return { value: "medium", sure: false, why: "the request names no file and no size", ...(area ? { area } : {}) };
	}
	const score = signals.reduce((sum, signal) => sum + signal.points, 0);
	const value: TaskDifficulty = score <= -1 ? "easy" : score >= 1 ? "hard" : "medium";
	const conflict = signals.some((signal) => signal.points < 0) && signals.some((signal) => signal.points > 0);
	const areaKnown = area !== undefined && area.files.length > 0;
	const sure = !conflict && (areaKnown || Math.abs(score) >= 2);
	const why = signals.map((signal) => signal.why).join(", ");
	return {
		value,
		sure,
		why: sure ? why : `${why}${areaKnown ? "" : ", but it names nothing the repository has"}`,
		...(area ? { area } : {}),
	};
}

/** The files, folders and names a request gives that the repository has. */
export async function touchedArea(request: string, facts: RepoFacts): Promise<TouchedArea> {
	const all = await facts.files();
	const paths = [...all.keys()];
	const files = new Set<string>();
	const named = new Set<string>();
	const folders: TouchedArea["folders"] = [];
	for (const name of namedPaths(request).slice(0, MAX_NAMES)) {
		if (name.endsWith("/")) {
			const prefix = name.replace(/^\.\//u, "");
			const inside = paths.filter((path) => path.startsWith(prefix));
			if (inside.length > 0) {
				folders.push({ path: prefix.replace(/\/$/u, ""), files: inside.length });
				for (const path of inside.slice(0, MAX_FILES_PER_NAME)) files.add(path);
			}
			continue;
		}
		const bare = name.replace(/^\.\//u, "");
		const matches = all.has(bare)
			? [bare]
			: paths.filter((path) => path.endsWith(`/${bare}`) || (!bare.includes("/") && sameFileName(path, bare)));
		// A file name many files share (index.ts) says little about which one: count it once.
		for (const path of matches.length > 3 ? matches.slice(0, 1) : matches) {
			files.add(path);
			named.add(path);
		}
	}
	const symbols: TouchedArea["symbols"] = [];
	for (const name of namedSymbols(request).slice(0, MAX_NAMES)) {
		const mentioning = await facts.mentioning(name, MAX_FILES_PER_NAME).catch(() => []);
		if (mentioning.length === 0) continue;
		symbols.push({ name, files: mentioning.length });
		for (const path of mentioning) files.add(path);
	}
	const namedBytes = [...named].reduce((sum, path) => sum + (all.get(path) ?? 0), 0);
	return { files: [...files], named: [...named], namedBytes, symbols, folders };
}

/** Paths and file names in a request: `src/queue/router.ts`, `README.md`, `Makefile`, and folders such as `src/core/`. */
export function namedPaths(request: string): string[] {
	const found = new Set<string>();
	const file =
		/(?:^|[\s`'"([])((?:\.{0,2}\/)?(?:[\w@.-]+\/)*[\w@-][\w@.-]*\.(?:tsx?|jsx?|mjs|cjs|mts|cts|py|go|rs|rb|java|kt|swift|c|h|cc|cpp|hpp|cs|php|scala|md|mdx|json|ya?ml|toml|css|scss|less|html|vue|svelte|sql|sh|ex|exs|dart|lua|proto|graphql))(?=$|[\s`'"),\]:;!?]|\.(?:\s|$))/gu;
	for (const match of request.matchAll(file)) {
		if (match[1]) found.add(match[1]);
	}
	const folder = /(?:^|[\s`'"([])((?:\.\/)?(?:[\w@.-]+\/)+)(?=$|[\s`'"),\]:;!?])/gu;
	for (const match of request.matchAll(folder)) {
		if (match[1] && !/^https?:/u.test(match[1])) found.add(match[1]);
	}
	for (const match of request.matchAll(/\b(README|Makefile|Dockerfile|LICENSE|CHANGELOG|CONTRIBUTING|Justfile)\b/gu)) {
		if (match[1]) found.add(match[1]);
	}
	return [...found];
}

/** Code names in a request: `quoted`, CamelCase with two capitals or more, snake_case, and calls such as `run()`. */
export function namedSymbols(request: string): string[] {
	const found = new Set<string>();
	for (const match of request.matchAll(/`([^`\s]{3,80})`/gu)) {
		const name = match[1] ?? "";
		const bare = name.replace(/\(\)$/u, "");
		if (/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/u.test(bare) && !looksLikePath(bare)) {
			found.add(bare.split(".").at(-1) ?? bare);
		}
	}
	for (const match of request.matchAll(/\b([a-z]+[A-Z][A-Za-z0-9]*|[A-Z][a-z0-9]+(?:[A-Z][a-z0-9]*)+)\b/gu)) {
		if (match[1]) found.add(match[1]);
	}
	for (const match of request.matchAll(/\b([a-z][a-z0-9]*(?:_[a-z0-9]+)+)\b/gu)) {
		if (match[1]) found.add(match[1]);
	}
	for (const match of request.matchAll(/\b([A-Za-z_][\w]{2,})\(\)/gu)) {
		if (match[1]) found.add(match[1]);
	}
	return [...found].filter((name) => name.length >= 3);
}

function looksLikePath(name: string): boolean {
	return /\.(?:tsx?|jsx?|py|go|rs|rb|md|json|ya?ml|toml)$/u.test(name);
}

function sameFileName(path: string, name: string): boolean {
	const base = path.split("/").at(-1) ?? path;
	return base === name || base.replace(/\.[^.]+$/u, "") === name;
}

function harder(difficulty: TaskDifficulty): TaskDifficulty {
	return difficulty === "easy" ? "medium" : "hard";
}

/** Lowercase, one space between words, and typographic apostrophes as plain ones. */
function normalize(text: string): string {
	return text.replace(/[‘’]/gu, "'").replace(/\s+/gu, " ").trim().toLowerCase();
}

/** The request's opening with the polite words before its verb taken out: "please", "can you", "we need to". */
function leadingText(text: string): string {
	return text
		.replace(/^(?:please|pls|kindly)\s+/u, "")
		.replace(/^(?:can|could|would) you\s+(?:please\s+)?/u, "")
		.replace(/^(?:we|i) (?:need|want|have|would like|'d like) to\s+/u, "")
		.replace(/^(?:we should|let's|lets|let us|try to|go and)\s+/u, "")
		.trim();
}

/** Whether `phrase` is in `text` as whole words. */
function hasWord(text: string, phrase: string): boolean {
	const escaped = phrase.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
	return new RegExp(`(?:^|[^a-z0-9])${escaped}(?:$|[^a-z0-9])`, "u").test(text);
}

function quoteList(words: readonly string[]): string {
	const quoted = words.map((word) => `"${word}"`);
	return quoted.length <= 1 ? quoted.join("") : `${quoted.slice(0, -1).join(", ")} and ${quoted.at(-1)}`;
}

export function sizeText(bytes: number): string {
	if (bytes < 1024) return `${bytes} bytes`;
	if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
