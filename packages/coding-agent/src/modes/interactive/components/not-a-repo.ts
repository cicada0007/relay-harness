/**
 * LAUNCHED OUTSIDE A REPO (T01; 30 Oct 2026, "match the canvas exactly").
 *
 * `relay` in a folder that is not a git repository has nothing to work on, so instead of an empty chat it says so and
 * offers the repositories this machine already works in, each with where its tasks are:
 *
 *     relay 0.7 · claude ✓ Claude Max · codex ✓ ChatGPT Pro · ~ · not a repo
 *
 *     ~ is not a git repository, so Relay has nothing to work on here. Open a repo below, or press i to set one up in ~.
 *
 *     Recent repos
 *     › ~/code/scriptonia          main         2  need you · ? 1 needs your answer · ✓ 1 proven · ⠼ 1 running
 *       ~/code/relay-bench         main        idle · nothing queued
 *       ~/code/marketing-site      redesign    ◷ 1 waiting · Claude limit resets 21:00
 *
 *     ↑↓ choose   ↵ open   i set up a repo here   ^C^C exit
 *     ───────────────────────────────────────────────────────────────────────────────
 *     ~ · not a repo                                claude 5h 34% · wk 52%  │  codex 5h 18% · wk 30%    ? keys
 *
 * The recent repos are the ones with a Relay queue on this machine, most recently used first; their tasks are read
 * from each queue as the board reads them (core/tasks/from-records.ts `stateOfTask`). "need you" counts what waits on
 * the person: a question to answer, a stop to look at, a proven change to review. ↵ opens the chat in the repo picked;
 * i makes this folder a git repository and opens the chat in it; Ctrl+C twice leaves.
 *
 * With no recent repo there is nothing to offer, and the chat opens as it always has.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { QueueFile } from "@relay/supervisor";
import { truncateToWidth, wrapTextWithAnsi } from "@relay/tui";
import { stateOfTask } from "../../../core/tasks/from-records.js";
import type { PlanUsage } from "../onboarding-agents.js";
import { anchorFoot, ink, majorMinor, meterLine, ruleRow, type ScreenAgent, splitRow } from "./repo-screen-parts.js";

/** How many of a repository's tasks are in each state the row names. */
export interface RepoCounts {
	needsAnswer: number;
	stopped: number;
	proven: number;
	running: number;
	waiting: number;
	queued: number;
}

/** One recent repository. */
export interface RecentRepo {
	/** The checkout's absolute path. */
	path: string;
	branch?: string;
	counts: RepoCounts;
	/** A waiting task's plan limit: whose ("claude") and when it lifts, ms since the epoch. */
	waitingFor?: { provider?: string; resumesAt?: number };
	/** When its queue last changed, ms since the epoch: the order of the list. */
	usedAt: number;
	/** Its repo snapshot is older than its default branch. Nothing on this machine keeps a snapshot yet, so unset. */
	snapshotStale?: boolean;
}

export interface NotARepoData {
	version: string;
	/** The folder relay was started in, as the screen says it: "~". */
	where: string;
	agents: readonly ScreenAgent[];
	repos: readonly RecentRepo[];
	usage: ReadonlyArray<PlanUsage | undefined>;
	home?: string;
	/** Formats a reset time as the clock on this machine says it: "21:00". */
	clock?: (ms: number) => string;
	/**
	 * Relay was started in the home folder (1 Nov 2026): never offer `git init` there (it would make the person's whole
	 * home a repository); offer to open a repo, or to clone one.
	 */
	atHome?: boolean;
}

/** T01's keys in the home folder: no "set up a repo here". */
export const NOT_A_REPO_KEYS_AT_HOME = "↑↓ choose   ↵ open   ^C^C exit";

export interface NotARepoState {
	selected: number;
	/** The first Ctrl+C was pressed; a second leaves. */
	leaving: boolean;
}

export type NotARepoAction = { kind: "open"; path: string } | { kind: "init-here" } | { kind: "exit" };

export const NOT_A_REPO_KEYS = "↑↓ choose   ↵ open   i set up a repo here   ^C^C exit";

/** "~/code/scriptonia". */
export function displayPath(path: string, home: string = homedir()): string {
	if (home && (path === home || path.startsWith(`${home}/`))) return `~${path.slice(home.length)}`;
	return path;
}

function hhmm(ms: number): string {
	const at = new Date(ms);
	return `${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;
}

/** "Claude" for "claude". */
function providerName(provider: string): string {
	return provider.charAt(0).toUpperCase() + provider.slice(1);
}

/** The words after the branch: " 2  need you · ? 1 needs your answer · ✓ 1 proven · ⠼ 1 running", styled. */
export function repoStateWords(repo: RecentRepo, clock: (ms: number) => string = hhmm): string {
	const c = repo.counts;
	const parts: string[] = [];
	const needYou = c.needsAnswer + c.stopped + c.proven;
	if (needYou > 0) parts.push(`${ink.inverse(` ${needYou} `)} ${ink.text("need you")}`);
	if (c.needsAnswer > 0) parts.push(`${ink.inverse("?")} ${ink.text(`${c.needsAnswer} needs your answer`)}`);
	if (c.stopped > 0) parts.push(`${ink.red("✗")} ${ink.text(`${c.stopped} stopped`)}`);
	if (c.proven > 0) parts.push(`${ink.green("✓")} ${ink.text(`${c.proven} proven`)}`);
	if (c.running > 0) parts.push(ink.text(`⠼ ${c.running} running`));
	if (c.waiting > 0) {
		const limit =
			repo.waitingFor?.provider && repo.waitingFor.resumesAt !== undefined
				? ` · ${providerName(repo.waitingFor.provider)} limit resets ${clock(repo.waitingFor.resumesAt)}`
				: "";
		parts.push(`${ink.dim("◷")} ${ink.text(`${c.waiting} waiting${limit}`)}`);
	}
	if (c.queued > 0) parts.push(`${ink.dim("○")} ${ink.text(`${c.queued} queued`)}`);
	if (repo.snapshotStale) parts.push(ink.text("snapshot out of date"));
	if (parts.length === 0) return ink.text("idle · nothing queued");
	return parts.join(ink.text(" · "));
}

const PATH_COLUMN = 27;
const BRANCH_COLUMN = 12;

/** One repository's row, `selected` marked with › on the selected background. */
export function repoRow(repo: RecentRepo, selected: boolean, width: number, data: NotARepoData): string {
	const path = displayPath(repo.path, data.home);
	const pathCell = path.length + 2 > PATH_COLUMN ? `${path}  ` : path.padEnd(PATH_COLUMN);
	const branch = repo.branch ?? "";
	const branchCell = branch.length + 2 > BRANCH_COLUMN ? `${branch}  ` : branch.padEnd(BRANCH_COLUMN);
	const words = repoStateWords(repo, data.clock);
	const row = `${selected ? "›" : " "} ${ink.text(pathCell)}${ink.text(branchCell)}${words}`;
	if (!selected) return truncateToWidth(row, width, "…");
	// The selected row's background runs a little past its words, as drawn.
	const padded = `${row}   `;
	return ink.selected(truncateToWidth(padded, width, "…"));
}

/** The screen below the command line: `rows` is the terminal's height, the last row kept for the cursor. */
export function renderNotARepo(data: NotARepoData, state: NotARepoState, width: number, rows: number): string[] {
	const agentWords = data.agents.map((agent) =>
		agent.installed && agent.signedIn ? `${agent.name} ✓${agent.plan ? ` ${agent.plan}` : ""}` : `${agent.name} ✗`,
	);
	const header = [`relay ${majorMinor(data.version)}`, ...agentWords, data.where, "not a repo"].join(" · ");
	const sentence = data.atHome
		? `${data.where} is your home folder, not a project. Open a repo below, or cd into one (or git clone it) and run relay there.`
		: `${data.where} is not a git repository, so Relay has nothing to work on here. Open a repo below, or press i to set one up in ${data.where}.`;
	const lines = [
		"",
		ink.dim(truncateToWidth(header, width, "…")),
		"",
		...wrapTextWithAnsi(sentence, width).map((line) => ink.text(line)),
		"",
		ink.white("Recent repos"),
		...data.repos.map((repo, index) => repoRow(repo, index === state.selected, width, data)),
		"",
		ink.dim(
			state.leaving
				? truncateToWidth("^C again to exit", width)
				: truncateToWidth(data.atHome ? NOT_A_REPO_KEYS_AT_HOME : NOT_A_REPO_KEYS, width, "…"),
		),
	];
	const meter = meterLine(data.usage);
	const foot = [
		ruleRow(width),
		splitRow(`${ink.white(data.where)} ${ink.dim("· not a repo")}`, [ink.dim(meter), ink.dim("? keys")], width),
	];
	return anchorFoot(lines, foot, rows - 2);
}

/** A key on the screen: the new state, and what to do when the key decides it. */
export function notARepoKey(
	state: NotARepoState,
	key: string,
	repos: readonly RecentRepo[],
	options: { atHome?: boolean } = {},
): { state: NotARepoState; action?: NotARepoAction } {
	if (key === "\u0003") {
		if (state.leaving) return { state, action: { kind: "exit" } };
		return { state: { ...state, leaving: true } };
	}
	const calm = { ...state, leaving: false };
	if (key === "\u001b[A" || key === "k") {
		return { state: { ...calm, selected: (state.selected + repos.length - 1) % Math.max(1, repos.length) } };
	}
	if (key === "\u001b[B" || key === "j") {
		return { state: { ...calm, selected: (state.selected + 1) % Math.max(1, repos.length) } };
	}
	if (key === "\r" || key === "\n") {
		const repo = repos[state.selected];
		return repo ? { state: calm, action: { kind: "open", path: repo.path } } : { state: calm };
	}
	if (key === "i" && !options.atHome) return { state: calm, action: { kind: "init-here" } };
	return { state: calm };
}

/* ── reading the recent repos ───────────────────────────────────────────── */

/** A queue file's tasks as the row counts them. */
export function countsOf(queue: Pick<QueueFile, "tasks">): {
	counts: RepoCounts;
	waitingFor?: RecentRepo["waitingFor"];
} {
	const counts: RepoCounts = { needsAnswer: 0, stopped: 0, proven: 0, running: 0, waiting: 0, queued: 0 };
	let waitingFor: RecentRepo["waitingFor"];
	for (const task of queue.tasks) {
		if (task.status === "removed") continue;
		const state = stateOfTask(task);
		if (state === "needs-answer") counts.needsAnswer++;
		else if (state === "stopped") counts.stopped++;
		else if (state === "proven") counts.proven++;
		else if (state === "running") counts.running++;
		else if (state === "waiting") {
			counts.waiting++;
			waitingFor ??= {
				...(task.waiting?.provider ? { provider: task.waiting.provider } : {}),
				...(task.waiting?.resumesAt !== undefined ? { resumesAt: task.waiting.resumesAt } : {}),
			};
		} else counts.queued++;
	}
	return { counts, ...(waitingFor ? { waitingFor } : {}) };
}

/**
 * The repositories with a Relay queue on this machine (`<supervisor home>/<owner>/<name>/queue.json`), whose checkout
 * is still there, most recently used first. `branchOf` reads a checkout's branch.
 */
export function readRecentRepos(
	supervisorHome: string,
	branchOf: (path: string) => string | undefined,
	limit = 8,
): RecentRepo[] {
	const found: RecentRepo[] = [];
	const seen = new Set<string>();
	const list = (dir: string) => {
		try {
			return readdirSync(dir);
		} catch {
			return [];
		}
	};
	for (const owner of list(supervisorHome)) {
		for (const name of list(join(supervisorHome, owner))) {
			const file = join(supervisorHome, owner, name, "queue.json");
			try {
				const queue = JSON.parse(readFileSync(file, "utf8")) as QueueFile;
				const path = queue.repo?.path;
				if (!path || seen.has(path) || !statSync(join(path, ".git"), { throwIfNoEntry: false })) continue;
				seen.add(path);
				const branch = branchOf(path);
				found.push({
					path,
					...(branch ? { branch } : {}),
					...countsOf(queue),
					usedAt: statSync(file).mtimeMs,
				});
			} catch {
				// Not a queue this version can read.
			}
		}
	}
	return found.sort((left, right) => right.usedAt - left.usedAt).slice(0, limit);
}
