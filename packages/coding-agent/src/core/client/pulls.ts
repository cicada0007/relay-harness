/**
 * Learning from pull requests (D-96): what the person did with the pull requests Relay opened.
 *
 * - **Merged as Relay left it**: the facts in force when the task started are confirmed.
 * - **Merged after edits**: what changed between Relay's commit and what merged is read for what it says about the
 *   person: comments taken out, the package manager swapped, names renamed to another case, emojis removed, a test
 *   framework replaced, indentation changed, Markdown notes deleted (`factsFromEditDiff`).
 * - **Closed without a merge** and **reverted within 14 days** (the revert rate's rule, D-56): the project gets a
 *   dislike naming the task.
 *
 * Edits, closes and reverts by anyone but the person, and titles taken from an issue, are someone else's words: what
 * they teach is held for the person's Keep or Forget (D-90's taint). Each pull request is read until its outcome is
 * final, and a merged one until its 14 days are over. Only GitHub is asked, with the token the publisher uses, and
 * nothing is sent to it but the reads.
 */

import { type QueueFile, resolveGitHubToken, type Task } from "@relay/supervisor";
import {
	type ClientCandidate,
	type ClientFactSource,
	type ClientProjectRef,
	clip,
	type LearnResult,
	learnClientFacts,
	readClientModel,
	storedFacts,
	writeClientModel,
} from "./model.js";

const DAY_MS = 24 * 60 * 60 * 1000;
/** A revert counts within 14 days of the merge, as the revert rate counts it (D-56). */
export const PULL_REVERT_WINDOW_MS = 14 * DAY_MS;
const MAX_PULLS_PER_PASS = 20;

/** One file of what changed after Relay's commit, as GitHub's compare lists it. */
export interface PullFile {
	filename: string;
	status: string;
	patch?: string;
}

/** What GitHub says about one of Relay's pull requests. */
export interface PullState {
	state: "open" | "merged" | "closed";
	headSha?: string;
	mergeSha?: string;
	mergedAt?: number;
	closedAt?: number;
	mergedBy?: string;
	closedBy?: string;
}

/** What one pull request taught, before it is learned. */
export interface PullLesson {
	outcome?: "merged" | "edited" | "closed";
	reverted?: number;
	candidates: ClientCandidate[];
	/** Merged as Relay left it: the facts in force then are confirmed. */
	confirms: boolean;
}

export interface PullInput {
	task: Pick<Task, "id" | "title" | "commit" | "startedAt" | "source">;
	repo: string;
	number: number;
	url?: string;
	pull: PullState;
	/** The commits and files after Relay's commit, when the pull request's head moved on from it. */
	after?: { authors: string[]; files: PullFile[] };
	/** The revert of its merge, within 14 days, and who made it. */
	revert?: { at: number; by?: string };
	/** The person's GitHub login: anyone else's edits, closes and reverts are held. */
	me?: string;
}

/** What one of Relay's pull requests says about the person. Pure: everything it reads is passed in. */
export function lessonsFromPull(input: PullInput): PullLesson {
	const { pull, task, me } = input;
	const pr = { repo: input.repo, number: input.number, ...(input.url ? { url: input.url } : {}) };
	const fromIssue =
		task.source.kind === "issue"
			? `its title came from issue #${task.source.number}, which anyone can write`
			: undefined;
	const byOther = (who: string | undefined, act: string) =>
		!me || !who
			? `nobody can say who ${act} it`
			: who.toLowerCase() === me.toLowerCase()
				? undefined
				: `${who} ${act} it, not you`;
	if (pull.state === "closed") {
		const held = byOther(pull.closedBy, "closed") ?? fromIssue;
		return {
			outcome: "closed",
			confirms: false,
			candidates: [
				{
					text: `Closed Relay's pull request #${input.number} without merging: "${clip(task.title, 80)}"`,
					kind: "dislike",
					topic: `pr-closed:${input.number}`,
					value: "closed",
					scope: "project",
					confidence: 0.4,
					explicit: false,
					...(held ? { held } : {}),
					source: { kind: "pr", words: `pull request #${input.number} was closed without a merge`, pr },
				},
			],
		};
	}
	if (pull.state !== "merged") return { confirms: false, candidates: [] };
	const candidates: ClientCandidate[] = [];
	const edited = editedAfterRelay(pull, task.commit) && input.after !== undefined;
	if (edited && input.after) {
		const others = input.after.authors.filter((author) => !me || author.toLowerCase() !== me.toLowerCase());
		const held =
			input.after.authors.length === 0 || others.length > 0
				? others.length > 0
					? `commits by ${[...new Set(others)].slice(0, 3).join(", ")}, not you, changed it`
					: "nobody can say who changed it"
				: undefined;
		const source: ClientFactSource = {
			kind: "pr",
			words: `you changed Relay's work before merging #${input.number}`,
			pr,
		};
		for (const found of factsFromEditDiff(input.after.files)) {
			candidates.push({
				...found,
				explicit: false,
				...(held ? { held } : {}),
				source: { ...source, words: `${source.words}: ${found.what}` },
			});
		}
	}
	if (input.revert) {
		const held = byOther(input.revert.by, "reverted") ?? fromIssue;
		candidates.push({
			text: `Reverted Relay's pull request #${input.number} within 14 days: "${clip(task.title, 80)}"`,
			kind: "dislike",
			topic: `pr-reverted:${input.number}`,
			value: "reverted",
			scope: "project",
			confidence: 0.5,
			explicit: false,
			...(held ? { held } : {}),
			source: { kind: "pr", words: `pull request #${input.number} was reverted after it merged`, pr },
		});
	}
	return {
		outcome: edited ? "edited" : "merged",
		...(input.revert ? { reverted: input.revert.at } : {}),
		confirms: !edited && !input.revert,
		candidates,
	};
}

/**
 * Whether a merged pull request was changed after Relay's commit before it merged: its head moved on from it. The
 * router's own read of a pull request (D-101) counts it merged after edits by this same rule.
 */
export function editedAfterRelay(pull: PullState, commit: string | undefined): boolean {
	return pull.state === "merged" && Boolean(pull.headSha && commit && pull.headSha !== commit);
}

/** A commit on the default branch that says it reverts others: the commits it names, when, and who made it. */
export interface RevertCommit {
	reverts: string[];
	at: number;
	by?: string;
}

/** The revert of a merged pull request within 14 days of its merge (D-56's rule), among the default branch's. */
export function revertOf<T extends RevertCommit>(pull: PullState, reverts: readonly T[]): T | undefined {
	const mergedAt = pull.mergedAt;
	if (mergedAt === undefined) return undefined;
	return reverts.find(
		(each) =>
			each.reverts.some((sha) => matchesSha(sha, pull.mergeSha) || matchesSha(sha, pull.headSha)) &&
			each.at >= mergedAt &&
			each.at - mergedAt <= PULL_REVERT_WINDOW_MS,
	);
}

type DiffFinding = Omit<ClientCandidate, "source" | "explicit" | "held"> & { what: string };

const CODE_FILE = /\.(?:[cm]?[jt]sx?|py|rb|go|rs|java|kt|swift|php|cs|cpp|cc|c|h|hpp|scala|dart|ex|exs|sh|lua)$/iu;
const COMMENT_LINE = /^\s*(?:\/\/|\/\*|\*(?!\*?\/)|#(?!!)|--\s|<!--)/u;
const PM_COMMAND = /\b(npm|pnpm|yarn|bun)\s+(?:run|install|i|add|test|ci|exec|x|dlx)\b|\b(npx|pnpx|bunx)\b/gu;
const LOCKFILES: Record<string, string> = {
	"package-lock.json": "npm",
	"pnpm-lock.yaml": "pnpm",
	"yarn.lock": "yarn",
	"bun.lockb": "bun",
	"bun.lock": "bun",
};
const EMOJI = /\p{Extended_Pictographic}/u;
const JEST = /from\s+["'](?:@jest\/globals|jest)["']|require\(["']jest["']\)/u;
const VITEST = /from\s+["']vitest["']/u;
const MOCHA = /from\s+["'](?:mocha|chai)["']/u;
const MARKDOWN_KEPT = /(?:^|\/)(?:readme|changelog|license|contributing|agents|claude|security)\.md$/iu;

/** What the person's edits to Relay's work say about them: at most one finding per topic. */
export function factsFromEditDiff(files: readonly PullFile[]): DiffFinding[] {
	const found: DiffFinding[] = [];
	const add = (finding: DiffFinding) => {
		if (!found.some((each) => each.topic === finding.topic)) found.push(finding);
	};
	let removedComments = 0;
	let addedComments = 0;
	let emojisRemoved = 0;
	let camelToSnake = 0;
	let snakeToCamel = 0;
	let tabsToSpaces = 0;
	let spacesToTabs = 0;
	const pmRemoved = new Map<string, number>();
	const pmAdded = new Map<string, number>();
	let jestOut = false;
	let vitestIn = false;
	let mochaOut = false;
	const deletedNotes: string[] = [];
	const lockRemoved: string[] = [];
	const lockAdded: string[] = [];
	for (const file of files) {
		const base = file.filename.split("/").pop() ?? file.filename;
		const lock = LOCKFILES[base];
		if (lock && file.status === "removed") lockRemoved.push(lock);
		if (lock && file.status === "added") lockAdded.push(lock);
		if (/\.mdx?$/iu.test(file.filename) && file.status === "removed" && !MARKDOWN_KEPT.test(file.filename)) {
			deletedNotes.push(file.filename);
		}
		if (!file.patch) continue;
		const code = CODE_FILE.test(file.filename);
		const { removed, added, changes } = linesOf(file.patch);
		for (const line of removed) {
			if (code && COMMENT_LINE.test(line)) removedComments++;
			countCommands(line, pmRemoved);
			if (JEST.test(line)) jestOut = true;
			if (MOCHA.test(line)) mochaOut = true;
		}
		for (const line of added) {
			if (code && COMMENT_LINE.test(line)) addedComments++;
			countCommands(line, pmAdded);
			if (VITEST.test(line)) vitestIn = true;
		}
		for (const [before, after] of changes) {
			if (EMOJI.test(before) && !EMOJI.test(after) && stripEmoji(before) === stripEmoji(after)) emojisRemoved++;
			const renamed = renames(before, after);
			camelToSnake += renamed.camelToSnake;
			snakeToCamel += renamed.snakeToCamel;
			if (before.trim() === after.trim() && before !== after) {
				if (/^\t/u.test(before) && /^ +/u.test(after)) tabsToSpaces++;
				if (/^ +/u.test(before) && /^\t/u.test(after)) spacesToTabs++;
			}
		}
	}
	if (removedComments >= 3 && addedComments * 4 <= removedComments) {
		add({
			text: "Write few code comments",
			kind: "preference",
			topic: "comments",
			value: "fewer",
			scope: "person",
			confidence: 0.5,
			what: `took out ${removedComments} comment lines`,
		});
	} else if (addedComments >= 5 && removedComments <= 1) {
		add({
			text: "Comment the code well",
			kind: "preference",
			topic: "comments",
			value: "more",
			scope: "person",
			confidence: 0.5,
			what: `added ${addedComments} comment lines`,
		});
	}
	const pm = lockAdded.find((each) => !lockRemoved.includes(each)) ?? swapped(pmRemoved, pmAdded);
	if (pm) {
		add({
			text: `Use ${pm} for packages`,
			kind: "preference",
			topic: "package-manager",
			value: pm,
			scope: "project",
			confidence: 0.55,
			what: `switched commands or the lockfile to ${pm}`,
		});
	}
	if (camelToSnake >= 2 && camelToSnake > snakeToCamel) {
		add({
			text: "Use snake_case names",
			kind: "preference",
			topic: "naming",
			value: "snake_case",
			scope: "project",
			confidence: 0.5,
			what: `renamed ${camelToSnake} names to snake_case`,
		});
	} else if (snakeToCamel >= 2) {
		add({
			text: "Use camelCase names",
			kind: "preference",
			topic: "naming",
			value: "camelCase",
			scope: "project",
			confidence: 0.5,
			what: `renamed ${snakeToCamel} names to camelCase`,
		});
	}
	if (emojisRemoved >= 2) {
		add({
			text: "Avoid emojis",
			kind: "dislike",
			topic: "dislike:emojis",
			value: "avoid",
			scope: "person",
			confidence: 0.5,
			what: `took the emojis out of ${emojisRemoved} lines`,
		});
	}
	if ((jestOut || mochaOut) && vitestIn) {
		add({
			text: "Write tests with vitest",
			kind: "preference",
			topic: "test-framework",
			value: "vitest",
			scope: "project",
			confidence: 0.55,
			what: "moved the tests to vitest",
		});
	}
	if (tabsToSpaces >= 5 || spacesToTabs >= 5) {
		const tabs = spacesToTabs > tabsToSpaces;
		add({
			text: `Indent with ${tabs ? "tabs" : "spaces"}`,
			kind: "preference",
			topic: "indentation",
			value: tabs ? "tabs" : "spaces",
			scope: "project",
			confidence: 0.5,
			what: `re-indented ${Math.max(tabsToSpaces, spacesToTabs)} lines with ${tabs ? "tabs" : "spaces"}`,
		});
	}
	if (deletedNotes.length > 0) {
		add({
			text: "Avoid extra Markdown notes",
			kind: "dislike",
			topic: "dislike:extra-notes",
			value: "avoid",
			scope: "person",
			confidence: 0.45,
			what: `deleted ${deletedNotes.slice(0, 2).join(" and ")}`,
		});
	}
	return found;
}

/**
 * The removed and added lines of a patch, and each change: a run of removed lines and the run of added lines right
 * after it, paired line by line, as an edit in place reads.
 */
function linesOf(patch: string): { removed: string[]; added: string[]; changes: Array<[string, string]> } {
	const removed: string[] = [];
	const added: string[] = [];
	const changes: Array<[string, string]> = [];
	let before: string[] = [];
	let after: string[] = [];
	const settle = () => {
		for (let index = 0; index < Math.min(before.length, after.length); index++) {
			const was = before[index];
			const now = after[index];
			if (was !== undefined && now !== undefined) changes.push([was, now]);
		}
		before = [];
		after = [];
	};
	for (const line of patch.split("\n")) {
		if (line.startsWith("---") || line.startsWith("+++")) continue;
		if (line.startsWith("-")) {
			if (after.length > 0) settle();
			removed.push(line.slice(1));
			before.push(line.slice(1));
		} else if (line.startsWith("+")) {
			added.push(line.slice(1));
			after.push(line.slice(1));
		} else {
			settle();
		}
	}
	settle();
	return { removed, added, changes };
}

function countCommands(line: string, into: Map<string, number>): void {
	for (const match of line.matchAll(PM_COMMAND)) {
		const name = match[1] ?? { npx: "npm", pnpx: "pnpm", bunx: "bun" }[match[2] ?? ""];
		if (name) into.set(name, (into.get(name) ?? 0) + 1);
	}
}

/** The package manager the edits moved commands to: one that only the added lines use. */
function swapped(removed: Map<string, number>, added: Map<string, number>): string | undefined {
	const gone = [...removed.keys()].filter((name) => !added.has(name));
	if (gone.length === 0) return undefined;
	return [...added.entries()].filter(([name]) => !removed.has(name)).sort((a, b) => b[1] - a[1])[0]?.[0];
}

function stripEmoji(text: string): string {
	return text
		.replace(/\p{Extended_Pictographic}|\u{FE0F}|\u{200D}/gu, "")
		.replace(/\s+/gu, " ")
		.trim();
}

/** How many names in `before` became the same name in another case in `after`. */
function renames(before: string, after: string): { camelToSnake: number; snakeToCamel: number } {
	const words = (text: string) => new Set(text.match(/\b[A-Za-z_][A-Za-z0-9_]*\b/gu) ?? []);
	const was = words(before);
	const now = words(after);
	let camelToSnake = 0;
	let snakeToCamel = 0;
	for (const name of was) {
		if (now.has(name)) continue;
		if (/[a-z][A-Z]/u.test(name)) {
			const snake = name.replace(/([a-z0-9])([A-Z])/gu, "$1_$2").toLowerCase();
			if (now.has(snake)) camelToSnake++;
		} else if (/[a-z]_[a-z]/u.test(name)) {
			const camel = name.replace(/_([a-z])/gu, (_, letter: string) => letter.toUpperCase());
			if (now.has(camel)) snakeToCamel++;
		}
	}
	return { camelToSnake, snakeToCamel };
}

// ── Reading GitHub ──

/** The reads learning from pull requests makes. Tests stand in for GitHub with their own. */
export interface PullReader {
	/** The person's GitHub login, from the token. */
	me(): Promise<string | undefined>;
	pull(fullName: string, number: number): Promise<PullState>;
	compare(fullName: string, base: string, head: string): Promise<{ authors: string[]; files: PullFile[] }>;
	/** Commits on the default branch since `since` that say they revert a commit, with who made them. */
	reverts(fullName: string, since: number): Promise<RevertCommit[]>;
}

/** What one pass learned, for the run's log. */
export interface PullsLearned extends LearnResult {
	read: number;
}

/**
 * Reads what happened to Relay's pull requests in one repository since the last pass, and learns from it. A pull
 * request whose outcome is final, and whose 14 days are over when it merged, is not read again.
 */
export async function learnFromPullRequests(input: {
	agentDir: string;
	project: ClientProjectRef;
	queue: QueueFile;
	reader?: PullReader;
	now?: number;
}): Promise<PullsLearned> {
	const now = input.now ?? Date.now();
	const fullName = input.queue.repo.github;
	const empty: PullsLearned = { learned: [], confirmed: [], held: [], replaced: [], read: 0 };
	if (!fullName) return empty;
	const model = readClientModel(input.agentDir, now);
	const pulls = model.projects[input.project.key]?.pulls ?? {};
	const due = input.queue.tasks
		.filter((task) => task.pullRequest && task.commit)
		.filter((task) => {
			const seen = task.pullRequest ? pulls[String(task.pullRequest.number)] : undefined;
			return !seen || (seen.watchUntil !== undefined && seen.watchUntil > now && seen.reverted === undefined);
		})
		.slice(0, MAX_PULLS_PER_PASS);
	if (due.length === 0) return empty;
	const reader = input.reader ?? (await gitHubPullReader());
	if (!reader) return empty;
	const me = await reader.me().catch(() => undefined);
	const states = await Promise.all(
		due.map(async (task) => ({
			task,
			state: await reader.pull(fullName, task.pullRequest?.number ?? 0).catch(() => undefined),
		})),
	);
	const merged = states.flatMap((each) => (each.state?.mergedAt !== undefined ? [each.state.mergedAt] : []));
	const reverts = merged.length > 0 ? await reader.reverts(fullName, Math.min(...merged)).catch(() => []) : [];
	const result: PullsLearned = { ...empty };
	for (const { task, state } of states) {
		const number = task.pullRequest?.number;
		if (!state || number === undefined || state.state === "open") continue;
		const after =
			editedAfterRelay(state, task.commit) && task.commit && state.headSha
				? await reader.compare(fullName, task.commit, state.headSha).catch(() => undefined)
				: undefined;
		const revert = revertOf(state, reverts);
		const lesson = lessonsFromPull({
			task,
			repo: fullName,
			number,
			...(task.pullRequest?.url ? { url: task.pullRequest.url } : {}),
			pull: state,
			...(after ? { after } : {}),
			...(revert ? { revert: { at: revert.at, ...(revert.by ? { by: revert.by } : {}) } } : {}),
			...(me ? { me } : {}),
		});
		const project = model.projects[input.project.key] ?? {
			name: input.project.name,
			path: input.project.path,
			facts: [],
		};
		model.projects[input.project.key] = project;
		project.pulls ??= {};
		const previous = project.pulls[String(number)];
		if (lesson.outcome) {
			project.pulls[String(number)] = {
				outcome: lesson.outcome,
				at: state.mergedAt ?? state.closedAt ?? now,
				...(lesson.reverted !== undefined ? { reverted: lesson.reverted } : {}),
				...(state.mergedAt !== undefined ? { watchUntil: state.mergedAt + PULL_REVERT_WINDOW_MS } : {}),
			};
		}
		// A merge seen before was learned from already; a second look only adds its revert.
		const fresh = previous
			? lesson.candidates.filter((each) => each.topic.startsWith("pr-reverted:"))
			: lesson.candidates;
		const learned = learnClientFacts(model, fresh, { project: input.project, now });
		result.learned.push(...learned.learned);
		result.held.push(...learned.held);
		result.replaced.push(...learned.replaced);
		result.confirmed.push(...learned.confirmed);
		if (lesson.confirms && !previous) {
			const startedAt = task.startedAt ?? 0;
			for (const { fact, project: key } of storedFacts(model)) {
				if (fact.held || fact.at > startedAt || (key !== undefined && key !== input.project.key)) continue;
				fact.confirmedAt = Math.max(fact.confirmedAt, state.mergedAt ?? now);
				result.confirmed.push(fact);
			}
		}
		result.read += 1;
	}
	writeClientModel(input.agentDir, model);
	return result;
}

function matchesSha(short: string, full: string | undefined): boolean {
	return Boolean(full && short.length >= 7 && full.toLowerCase().startsWith(short.toLowerCase()));
}

const API = "https://api.github.com";
const REQUEST_TIMEOUT_MS = 4_000;

/** Where the reads go and how the token is found; tests stand in for GitHub with them. */
export interface GitHubPullReaderOptions {
	/** The environment the token is read from (`GH_TOKEN`, `GITHUB_TOKEN`), as the publisher reads it. */
	env?: NodeJS.ProcessEnv;
	/** The `gh` CLI's token, when the environment has none. */
	ghToken?: () => Promise<string | undefined>;
	fetch?: typeof fetch;
	api?: string;
}

/** Reads GitHub with the token the publisher uses, or undefined without one. */
export async function gitHubPullReader(options: GitHubPullReaderOptions = {}): Promise<PullReader | undefined> {
	const token = await resolveGitHubToken(options.env, options.ghToken).catch(() => undefined);
	if (!token) return undefined;
	const request = options.fetch ?? fetch;
	const api = options.api ?? API;
	const get = async <T>(path: string): Promise<T> => {
		const response = await request(`${api}${path}`, {
			headers: {
				Accept: "application/vnd.github+json",
				Authorization: `Bearer ${token.token}`,
				"X-GitHub-Api-Version": "2022-11-28",
			},
			redirect: "error",
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
		});
		if (!response.ok) throw new Error(`GitHub answered ${response.status} for ${path}`);
		return (await response.json()) as T;
	};
	return {
		async me() {
			return (await get<{ login?: string }>("/user")).login;
		},
		async pull(fullName, number) {
			const pull = await get<{
				state: string;
				merged_at: string | null;
				closed_at: string | null;
				merge_commit_sha: string | null;
				head: { sha: string };
				merged_by?: { login?: string } | null;
			}>(`/repos/${fullName}/pulls/${number}`);
			const mergedAt = pull.merged_at ? Date.parse(pull.merged_at) : undefined;
			const closedAt = pull.closed_at ? Date.parse(pull.closed_at) : undefined;
			if (mergedAt !== undefined) {
				return {
					state: "merged",
					headSha: pull.head.sha,
					...(pull.merge_commit_sha ? { mergeSha: pull.merge_commit_sha } : {}),
					mergedAt,
					...(pull.merged_by?.login ? { mergedBy: pull.merged_by.login } : {}),
				};
			}
			if (pull.state !== "closed") return { state: "open", headSha: pull.head.sha };
			const issue = await get<{ closed_by?: { login?: string } | null }>(
				`/repos/${fullName}/issues/${number}`,
			).catch(() => undefined);
			return {
				state: "closed",
				headSha: pull.head.sha,
				...(closedAt !== undefined ? { closedAt } : {}),
				...(issue?.closed_by?.login ? { closedBy: issue.closed_by.login } : {}),
			};
		},
		async compare(fullName, base, head) {
			const compare = await get<{
				commits?: Array<{ author?: { login?: string } | null }>;
				files?: Array<{ filename: string; status: string; patch?: string }>;
			}>(`/repos/${fullName}/compare/${base}...${head}`);
			return {
				authors: (compare.commits ?? []).flatMap((commit) => (commit.author?.login ? [commit.author.login] : [])),
				files: (compare.files ?? []).map((file) => ({
					filename: file.filename,
					status: file.status,
					...(file.patch ? { patch: file.patch } : {}),
				})),
			};
		},
		async reverts(fullName, since) {
			const commits = await get<
				Array<{
					commit: { message: string; committer?: { date?: string } | null };
					author?: { login?: string } | null;
				}>
			>(`/repos/${fullName}/commits?since=${encodeURIComponent(new Date(since).toISOString())}&per_page=100`);
			return commits.flatMap((item) => {
				const shas = [...item.commit.message.matchAll(/This reverts commit ([0-9a-f]{7,40})/giu)].flatMap(
					(match) => (match[1] ? [match[1].toLowerCase()] : []),
				);
				const at = Date.parse(item.commit.committer?.date ?? "");
				return shas.length > 0 && Number.isFinite(at)
					? [{ reverts: shas, at, ...(item.author?.login ? { by: item.author.login } : {}) }]
					: [];
			});
		},
	};
}
