/**
 * What a shared lesson may hold (D-94): no secret, no path, no name. Redact first; refuse when unsure.
 *
 * A lesson goes through this before it can leave the machine, and the receiver on relayevals.com runs its own
 * redaction again (it trusts no client). In order:
 *
 * 1. **A secret is refused, never redacted**: the shapes the local gate knows (D-90), a key this machine holds, and a
 *    long run that looks random (a commit id or a UUID reads as random too, on purpose). The text around a secret is
 *    the likeliest to hold another.
 * 2. **Code is refused**: a fenced block is code, and a shared lesson never carries the code.
 * 3. **What can be found exactly is replaced**: links with `<link>`, email addresses with `<email>`, @handles and this
 *    machine's own names (its user, its owner's name and email from git, its host, the Relay account's GitHub login)
 *    with `<name>`, and the repositories this machine works on (owner, name, `owner/name`) with `<repo>`.
 * 4. **What is left is refused when it may still name someone or somewhere**: a file path of any shape; something that
 *    looks like `owner/repo`; a capitalised word in mid-sentence that is not a well-known tool, language or Relay's own
 *    word (it may be a person's or a company's name); and more than three placeholders, since then most of what the
 *    lesson said was about this machine.
 *
 * Refusing costs one lesson; a name that left the machine cannot be called back.
 */

import { execFileSync } from "node:child_process";
import { homedir, hostname, userInfo } from "node:os";
import { basename } from "node:path";
import { findSecrets } from "../learning/checks.js";
import { loadRelayAccount, relayAccountPath } from "../relay-account/store.js";

/** The lengths a shared lesson may have, after redaction: the local gate's (D-90) and the receiver's. */
export const MAX_SHARED_TITLE = 120;
export const MAX_SHARED_TEXT = 2_000;
/** More placeholders than this and the lesson was mostly about this machine. */
export const MAX_PLACEHOLDERS = 3;

/** Names this machine knows, to replace wherever a lesson says them. */
export interface MachineNames {
	/** People and machines: the user, the git name and email, the host, the Relay account's login. */
	names: string[];
	/** Repositories: owners, names and `owner/name` slugs. */
	repos: string[];
}

export type Screened = { ok: true; title: string; text: string; replaced: string[] } | { ok: false; why: string };

// ── Secrets ──

/** Shapes beyond the gate's: a `pwd=` or `private_key=` written out. */
const MORE_SECRETS: readonly RegExp[] = [
	/\b(?:pwd|private[_-]?key)\b["']?\s*[:=]\s*["']?[^\s"']{8,}/iu,
	/\bgh[pousr]_[A-Za-z0-9]{30,}/u,
];
const KEY_LIKE_RUN = /[A-Za-z0-9+/=_-]{32,}/gu;

function bitsPerChar(run: string): number {
	const counts = new Map<string, number>();
	for (const char of run) counts.set(char, (counts.get(char) ?? 0) + 1);
	let bits = 0;
	for (const count of counts.values()) {
		const share = count / run.length;
		bits -= share * Math.log2(share);
	}
	return bits;
}

/** Whether the text holds a secret: a known shape, a key this machine holds, or a long run that looks random. */
export function holdsSecret(text: string, known: readonly string[] = []): boolean {
	if (findSecrets(text, known).length > 0) return true;
	if (MORE_SECRETS.some((shape) => shape.test(text))) return true;
	for (const run of text.match(KEY_LIKE_RUN) ?? []) {
		if (/[0-9]/u.test(run) && /[A-Za-z]/u.test(run) && bitsPerChar(run) >= 3.5) return true;
	}
	// A hex digest or commit id: long hex is random whatever its letters.
	return (
		/\b[0-9a-f]{32,}\b/iu.test(text) ||
		/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/iu.test(text)
	);
}

// ── Replacements ──

/** Characters a path, link or handle runs over. White space, quotes and brackets end one. */
const RUN = String.raw`[^\s<>"'\x60()\[\]{}]`;
const TRAILING = /[.,;:!?]+$/u;

const LINKS: ReadonlyArray<readonly [RegExp, string]> = [
	[new RegExp(String.raw`\b[a-z][a-z0-9+.-]*:\/\/${RUN}+`, "giu"), "<link>"],
	[new RegExp(String.raw`\bwww\.${RUN}+`, "giu"), "<link>"],
	// scp-style git remotes, `git@host:owner/repo`.
	[new RegExp(String.raw`\b[\w.-]+@[\w.-]+\.[a-z]{2,}:${RUN}+`, "giu"), "<link>"],
	[/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/gu, "<email>"],
	[/(?<![\w.<>@/])@[A-Za-z0-9][A-Za-z0-9_-]{0,38}(?![\w@])/gu, "<name>"],
];

/** Paths, in every shape the receiver also knows. Any one of them refuses the lesson. */
const PATHS: readonly RegExp[] = [
	new RegExp(String.raw`\b[A-Za-z]:\\${RUN}*`, "u"),
	new RegExp(String.raw`\\\\${RUN}+`, "u"),
	new RegExp(String.raw`(?<![\w<>])~[A-Za-z0-9._-]*\/${RUN}*`, "u"),
	new RegExp(String.raw`(?<![\w<>.])\.{1,2}\/${RUN}*`, "u"),
	/(?<![\w<>.~/:])\/[A-Za-z0-9._@%+-]+(?:\/[A-Za-z0-9._@%+-]+)+\/?/u,
	/(?<![\w<>.~/:])\/(?:Users|home|root|tmp|private|var|etc|opt|usr|mnt|Volumes|srv|workspaces?)\b\/?/u,
	/(?<![\w<>.~/:@-])[A-Za-z0-9._@-]+(?:\/[A-Za-z0-9._@-]+){2,}\/?/u,
	/(?<![\w<>.~/:@-])[A-Za-z0-9._-]+\/[A-Za-z0-9_-]+\.[A-Za-z0-9]{1,8}\b/u,
];

/** `owner/repo`: two parts where either has a hyphen, an underscore, a dot or a digit. `read/write` is not one. */
const SLUG = /(?<![\w<>.~/:@-])[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?![\w/])/gu;

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function replaceAll(text: string, values: readonly string[], placeholder: string): { text: string; count: number } {
	let count = 0;
	let out = text;
	// Longest first, so `owner/name` goes before `name`.
	for (const value of [...new Set(values)].sort((left, right) => right.length - left.length)) {
		const pattern = new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(value)}(?![A-Za-z0-9_])`, "giu");
		out = out.replace(pattern, () => {
			count++;
			return placeholder;
		});
	}
	return { text: out, count };
}

// ── Names left behind ──

/**
 * Capitalised words that are not a person's or a company's name: tools, languages, services, models, Relay's own words,
 * and words a sentence can carry capitalised after a bracket or a bullet. Anything else capitalised in mid-sentence
 * refuses the lesson.
 */
const KNOWN_WORDS = new Set(
	`
	relay decider learning keep forget home settings queue panel window task tasks plan blueprint
	git github gitlab bitbucket actions copilot node npm pnpm yarn bun deno python pip poetry conda uv rust cargo clippy
	go java kotlin gradle maven ruby rails swift xcode android studio code vim emacs zed cursor
	docker podman kubernetes helm terraform ansible nginx apache linux unix windows ubuntu debian fedora alpine homebrew
	bash zsh fish shell terminal finder mac macos
	postgres sqlite mysql redis mongo kafka elasticsearch neon drizzle prisma supabase firebase
	react vue angular svelte next nuxt vite vitest jest mocha pytest ruff mypy black biome prettier eslint webpack rollup
	esbuild tsx typescript javascript markdown storybook playwright cypress puppeteer selenium tailwind zod express
	fastify hono django flask pandas numpy jupyter
	cloudflare workers wrangler vercel netlify heroku stripe polar slack linear notion jira discord google gmail chrome
	firefox safari edge electron sentry datadog grafana prometheus
	claude opus sonnet haiku fable codex gemini llama mistral anthropic openai
	monday tuesday wednesday thursday friday saturday sunday january february march april may june july august
	september october november december
	english unicode
	pro max free team enterprise
	pull request requests issue issues release releases branch commit main master note notes warning error errors
	true false none null promise array object string number boolean map set date buffer
	use run do don't never always before after first then when if also otherwise instead prefer avoid check make see
	the a an and or but for in on at to of with without from by it this that these those each every all only not no
	`
		.split(/\s+/u)
		.filter(Boolean),
);

const TITLE_WORD = /^[A-Z][a-z]+(?:['’][a-z]+)?$/u;

/** Spans inside backticks: a command's own words are not read as names. */
function codeSpans(text: string): Array<[number, number]> {
	const spans: Array<[number, number]> = [];
	for (const match of text.matchAll(/`[^`\n]*`/gu)) spans.push([match.index, match.index + match[0].length]);
	return spans;
}

/** Whether the word at `index` starts a sentence, a line, a bullet or a bracket. */
function startsSentence(text: string, index: number): boolean {
	const before = text.slice(0, index);
	return /(?:^|[.!?:;]|\n|\d[.)])[\s("'“‘*•#>-]*$/u.test(before);
}

/** The first capitalised word in mid-sentence that is not one Relay knows, or undefined. */
export function unknownName(text: string): string | undefined {
	const spans = codeSpans(text);
	for (const match of text.matchAll(/[A-Za-z][A-Za-z'’]*/gu)) {
		const word = match[0];
		if (!TITLE_WORD.test(word)) continue;
		if (spans.some(([start, end]) => match.index >= start && match.index < end)) continue;
		if (startsSentence(text, match.index)) continue;
		if (KNOWN_WORDS.has(word.toLowerCase())) continue;
		return word;
	}
	return undefined;
}

// ── The screen ──

/**
 * One lesson as it may leave the machine, or why it may not. `known` are secret values this machine holds; they are
 * compared and never written anywhere.
 */
export function screenLesson(
	lesson: { title: string; text: string },
	names: MachineNames,
	known: readonly string[] = [],
): Screened {
	if (holdsSecret(lesson.title, known) || holdsSecret(lesson.text, known)) {
		return { ok: false, why: "it holds something that looks like a secret" };
	}
	if (/```|~~~/u.test(lesson.text)) return { ok: false, why: "it holds code" };
	const replaced = new Set<string>();
	let placeholders = 0;
	const clean = (raw: string): string => {
		let text = raw;
		for (const [pattern, placeholder] of LINKS) {
			text = text.replace(pattern, (match) => {
				replaced.add(placeholder);
				placeholders++;
				return `${placeholder}${match.match(TRAILING)?.[0] ?? ""}`;
			});
		}
		const repos = replaceAll(text, names.repos, "<repo>");
		const people = replaceAll(repos.text, names.names, "<name>");
		if (repos.count > 0) replaced.add("<repo>");
		if (people.count > 0) replaced.add("<name>");
		placeholders += repos.count + people.count;
		return people.text.replace(/[ \t]+/gu, " ").trim();
	};
	const title = clean(lesson.title);
	const text = clean(lesson.text);
	for (const value of [title, text]) {
		if (PATHS.some((pattern) => pattern.test(value))) return { ok: false, why: "it holds a file path" };
		for (const match of value.matchAll(SLUG)) {
			if (/[-_.0-9]/u.test(match[0])) return { ok: false, why: `it may name a repository (${match[0]})` };
		}
		const name = unknownName(value);
		if (name) return { ok: false, why: `it may name a person or a company ("${name}")` };
	}
	if (placeholders > MAX_PLACEHOLDERS) return { ok: false, why: "most of it was about this machine" };
	if (!title || !text) return { ok: false, why: "nothing is left of it" };
	// Counted as the receiver's schema counts, in UTF-16 units, so a lesson that passes here is never a 400 there.
	if (title.length > MAX_SHARED_TITLE || text.length > MAX_SHARED_TEXT) {
		return { ok: false, why: "it is too long to share" };
	}
	return { ok: true, title, text, replaced: [...replaced].sort() };
}

// ── This machine's names ──

function gitConfig(key: string): string | undefined {
	try {
		const value = execFileSync("git", ["config", "--global", "--get", key], {
			encoding: "utf8",
			timeout: 2_000,
			stdio: ["ignore", "pipe", "ignore"],
			env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
		}).trim();
		return value || undefined;
	} catch {
		return undefined;
	}
}

function safely(read: () => string | undefined): string | undefined {
	try {
		return read();
	} catch {
		return undefined;
	}
}

/** A value worth replacing: three characters or more, so a name like `al` does not eat every "also". */
function usable(values: Array<string | null | undefined>): string[] {
	return [
		...new Set(values.map((value) => value?.trim()).filter((value): value is string => !!value && value.length >= 3)),
	];
}

/**
 * The names this machine would give away: its user, its home folder's name, its host, the git name (each part of it)
 * and email, and the Relay account's GitHub login; and the repositories it works on, given by the caller (the queues
 * the lessons were used in). Every read that fails is skipped.
 */
export function machineNames(
	agentDir: string,
	repos: ReadonlyArray<{ owner?: string; name?: string; github?: string; path?: string }> = [],
	extraNames: readonly string[] = [],
): MachineNames {
	const host = safely(() => hostname());
	const gitName = gitConfig("user.name");
	const account = safely(() => loadRelayAccount(relayAccountPath(agentDir))?.githubLogin ?? undefined);
	const names = usable([
		safely(() => userInfo().username),
		safely(() => basename(homedir())),
		host,
		host?.split(".")[0]?.replace(/\.local$/u, ""),
		gitName,
		...(gitName?.split(/\s+/u) ?? []),
		gitConfig("user.email"),
		account,
		...extraNames,
	]);
	const repoValues = usable(
		repos.flatMap((repo) => [
			repo.github,
			repo.owner && repo.owner !== "local" ? repo.owner : undefined,
			repo.name,
			repo.path ? basename(repo.path) : undefined,
		]),
	);
	return { names, repos: repoValues };
}
