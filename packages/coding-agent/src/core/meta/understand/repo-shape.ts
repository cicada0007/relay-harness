/**
 * WHAT A REPOSITORY IS WRITTEN IN, AND HOW BIG IT IS (D-100, amended 25 Oct 2026, round 3): two more things Understand
 * says about a task, so the router can choose and learn by them (D-101).
 *
 * Both are read from git at the task's commit, as the rules read the area a task touches (`repo-facts.ts`): only tracked
 * files count, nothing is checked out, and the usual vendored and generated folders and files are left out
 * (`node_modules/`, `vendor/`, `dist/`, `build/`, minified bundles, lockfiles, `*.generated.*`, protobuf output, ...).
 *
 * - **Languages.** Each remaining file's language by its extension (a `.h` header is C, C++ or Objective-C by which of
 *   them the repository has more of), weighed by the file's size, as GitHub weighs a repository's languages. Data and
 *   prose (JSON, YAML, Markdown) are not languages here. The main languages are the largest, and any other with at least
 *   a tenth of the code, at most three.
 * - **Size.** The remaining files and their lines of text (`git grep -c`, binary files left out), bucketed small, medium
 *   or large by relay.arch's `router.repoSizes`: medium from either of medium's edges, large from either of large's.
 *   When git cannot count the lines in time, the files alone decide.
 */

import type { RelayArchRouter } from "../../arch/schema.js";
import type { RepoSize, RepoSizeBucket } from "../types.js";
import type { RepoFacts } from "./rules.js";

/** A language other than the largest is a main one from this share of the code. */
export const MAIN_LANGUAGE_SHARE = 0.1;
/** At most this many main languages. */
export const MAIN_LANGUAGES_MAX = 3;

/** Folders whose files are someone else's code or a build's output, wherever they are in the tree. */
const VENDORED_FOLDERS = new Set([
	"node_modules",
	"bower_components",
	"jspm_packages",
	"vendor",
	"vendors",
	"third_party",
	"third-party",
	"thirdparty",
	"3rdparty",
	"Pods",
	"Carthage",
	".yarn",
	".pnpm-store",
	".venv",
	"venv",
	"site-packages",
	"__pycache__",
	"dist",
	"build",
	"target",
	"coverage",
	".next",
	".nuxt",
	".svelte-kit",
	".turbo",
	".cache",
	"generated",
	"__generated__",
]);

/** Files a tool wrote: bundles, source maps, lockfiles, generated code. */
const GENERATED_FILES: readonly RegExp[] = [
	/\.min\.(?:js|mjs|cjs|css)$/iu,
	/[.-]bundle\.(?:js|mjs|cjs)$/iu,
	/\.map$/iu,
	/\.generated\.[^/]+$/iu,
	/(?:^|\/)zz_generated[^/]*\.go$/u,
	/\.pb\.(?:go|cc|h|swift)$/u,
	/_pb2(?:_grpc)?\.pyi?$/u,
	/\.g\.dart$/u,
	/\.freezed\.dart$/u,
	/\.designer\.cs$/iu,
	/\.lock$/iu,
	/(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|bun\.lockb|go\.sum|packages\.lock\.json)$/u,
];

/** Whether a tracked file is someone else's code or a tool's output, and so is left out of languages and size. */
export function vendoredOrGenerated(path: string): boolean {
	const parts = path.split("/");
	if (parts.slice(0, -1).some((part) => VENDORED_FOLDERS.has(part))) return true;
	return GENERATED_FILES.some((pattern) => pattern.test(path));
}

/** Each extension's language, as a person names it. Data and prose are left out. */
const EXTENSION_LANGUAGE: Record<string, string> = {
	ts: "TypeScript",
	tsx: "TypeScript",
	mts: "TypeScript",
	cts: "TypeScript",
	js: "JavaScript",
	jsx: "JavaScript",
	mjs: "JavaScript",
	cjs: "JavaScript",
	py: "Python",
	pyi: "Python",
	pyw: "Python",
	go: "Go",
	rs: "Rust",
	java: "Java",
	kt: "Kotlin",
	kts: "Kotlin",
	scala: "Scala",
	sc: "Scala",
	groovy: "Groovy",
	swift: "Swift",
	m: "Objective-C",
	mm: "Objective-C++",
	c: "C",
	cc: "C++",
	cpp: "C++",
	cxx: "C++",
	"c++": "C++",
	hpp: "C++",
	hh: "C++",
	hxx: "C++",
	ipp: "C++",
	cs: "C#",
	csx: "C#",
	fs: "F#",
	fsi: "F#",
	fsx: "F#",
	vb: "Visual Basic .NET",
	rb: "Ruby",
	rake: "Ruby",
	php: "PHP",
	pl: "Perl",
	pm: "Perl",
	lua: "Lua",
	r: "R",
	jl: "Julia",
	dart: "Dart",
	ex: "Elixir",
	exs: "Elixir",
	erl: "Erlang",
	hrl: "Erlang",
	hs: "Haskell",
	lhs: "Haskell",
	ml: "OCaml",
	mli: "OCaml",
	clj: "Clojure",
	cljs: "Clojure",
	cljc: "Clojure",
	elm: "Elm",
	zig: "Zig",
	nim: "Nim",
	cr: "Crystal",
	sol: "Solidity",
	sh: "Shell",
	bash: "Shell",
	zsh: "Shell",
	fish: "Shell",
	ps1: "PowerShell",
	psm1: "PowerShell",
	html: "HTML",
	htm: "HTML",
	css: "CSS",
	scss: "SCSS",
	sass: "Sass",
	less: "Less",
	vue: "Vue",
	svelte: "Svelte",
	astro: "Astro",
	sql: "SQL",
	tf: "HCL",
	hcl: "HCL",
	nix: "Nix",
	asm: "Assembly",
	s: "Assembly",
	cu: "CUDA",
	cuh: "CUDA",
	f90: "Fortran",
	f95: "Fortran",
	f03: "Fortran",
	f08: "Fortran",
};

function extensionOf(path: string): string {
	const name = path.slice(path.lastIndexOf("/") + 1);
	const dot = name.lastIndexOf(".");
	return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}

/**
 * Each file's language, or none. A `.h` header goes with whichever of C, C++ and Objective-C has the most source files
 * here (C when none has).
 */
export function languagesByFile(paths: readonly string[]): Map<string, string> {
	const counts = { C: 0, "C++": 0, "Objective-C": 0 } as Record<string, number>;
	for (const path of paths) {
		const language = EXTENSION_LANGUAGE[extensionOf(path)];
		if (language && language in counts) counts[language] = (counts[language] ?? 0) + 1;
	}
	const header = Object.entries(counts).sort((left, right) => right[1] - left[1])[0];
	const headerLanguage = header && header[1] > 0 ? header[0] : "C";
	const found = new Map<string, string>();
	for (const path of paths) {
		const extension = extensionOf(path);
		const language = extension === "h" ? headerLanguage : EXTENSION_LANGUAGE[extension];
		if (language) found.set(path, language);
	}
	return found;
}

/** The main languages of these files (path to size in bytes), the largest first, and each one's share of the code. */
export function mainLanguages(files: ReadonlyMap<string, number>): { name: string; share: number }[] {
	const bytes = new Map<string, number>();
	for (const [path, language] of languagesByFile([...files.keys()])) {
		bytes.set(language, (bytes.get(language) ?? 0) + Math.max(1, files.get(path) ?? 0));
	}
	const total = [...bytes.values()].reduce((sum, each) => sum + each, 0);
	if (total === 0) return [];
	const sorted = [...bytes.entries()]
		.map(([name, size]) => ({ name, share: size / total }))
		.sort((left, right) => right.share - left.share || left.name.localeCompare(right.name));
	return sorted.filter((each, index) => index === 0 || each.share >= MAIN_LANGUAGE_SHARE).slice(0, MAIN_LANGUAGES_MAX);
}

/** The bucket for a repository of this many files and lines: medium from either of medium's edges, large from large's. */
export function sizeBucket(
	files: number,
	lines: number | undefined,
	edges: NonNullable<RelayArchRouter["repoSizes"]>,
): RepoSizeBucket {
	const reaches = (edge: { files: number; lines: number }) =>
		files >= edge.files || (lines !== undefined && lines >= edge.lines);
	if (reaches(edges.large)) return "large";
	if (reaches(edges.medium)) return "medium";
	return "small";
}

/** What Understand says of the repository itself. */
export interface RepoShape {
	languages: string[];
	/** Unset when relay.arch gives no size edges. */
	repoSize?: RepoSize;
	/** Why, in plain words, for the profile's reason. */
	words: string;
}

/** The repository's main languages and its size at the task's commit, from what git has. Throws when git cannot list it. */
export async function repoShape(facts: RepoFacts, edges: RelayArchRouter["repoSizes"] | undefined): Promise<RepoShape> {
	const all = await facts.files();
	const counted = new Map([...all].filter(([path]) => !vendoredOrGenerated(path)));
	const main = mainLanguages(counted);
	let lines: number | undefined;
	if (facts.lines) {
		try {
			const byFile = await facts.lines();
			lines = [...counted.keys()].reduce((sum, path) => sum + (byFile.get(path) ?? 0), 0);
		} catch {
			lines = undefined;
		}
	}
	const repoSize: RepoSize | undefined = edges
		? {
				bucket: sizeBucket(counted.size, lines, edges),
				files: counted.size,
				...(lines === undefined ? {} : { lines }),
			}
		: undefined;
	return {
		languages: main.map((each) => each.name),
		...(repoSize ? { repoSize } : {}),
		words: shapeWords(main, repoSize, counted.size, lines, all.size - counted.size),
	};
}

function shapeWords(
	main: readonly { name: string; share: number }[],
	repoSize: RepoSize | undefined,
	files: number,
	lines: number | undefined,
	leftOut: number,
): string {
	const [first, ...rest] = main;
	const percent = (share: number) => `${Math.round(share * 100)}%`;
	const written = first
		? rest.length === 0
			? `The repository is written in ${first.name}`
			: `The repository is written mostly in ${first.name} (${percent(first.share)}), then ${joined(rest.map((each) => `${each.name} (${percent(each.share)})`))}`
		: "No tracked file of the repository is in a language Relay names";
	const counts = `${count(files, "file")}${lines === undefined ? ", its lines not counted in time" : `, ${count(lines, "line")}`}${leftOut > 0 ? `, with ${count(leftOut, "vendored or generated file")} left out` : ""}`;
	return repoSize ? `${written}, and it is ${repoSize.bucket}: ${counts}.` : `${written}: ${counts}.`;
}

function count(amount: number, noun: string): string {
	return `${amount.toLocaleString("en-US")} ${noun}${amount === 1 ? "" : "s"}`;
}

function joined(items: readonly string[]): string {
	if (items.length <= 1) return items[0] ?? "";
	return `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}
