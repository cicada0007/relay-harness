/**
 * The GitHub commands only relayevals.com sends (D-102).
 *
 * - `github.issue` hands this machine an issue to work.
 * - `github.pull_request` (25 Oct 2026) hands it a follow-up on a pull request Relay opened: a comment saying `@relay`
 *   there, or a review asking for changes. It is worked on that pull request's branch and pushed to it.
 * - `github.stop` (25 Oct 2026) tells it to stop a task it took and then went quiet on, which relayevals.com has since
 *   given to another machine (or that another machine finished first).
 * - `github.requirements` (30 Oct 2026) says a reply on the issue corrects the requirements of a task it is working:
 *   which task, which comment, who wrote it. Applying it checks the requirements can still change (the task is not
 *   finished, and Relay is not verifying it yet) and records the correction; the worker reads the comment from GitHub,
 *   adds it to the queue task's brief and has Understand write the requirements again (`worker.ts`), and the snapshot
 *   reports them with the next revision (`replies.ts`). When they cannot change it is refused with one line, which the
 *   issue hears.
 *
 * The first two carry ids only: the task's ref, the repository's `owner/name`, the issue's or pull request's number, the
 * comment or review that asked, and the GitHub login that asked. Applying one only records the task and says so; the
 * work (the repository, the issue's text, the queue, the run) is `worker.ts`'s, on the sync loop's next turns, so a
 * clone never holds up a sync or the commands after it. `github.stop` carries the ref alone; it marks the task stopped
 * at once, and the worker cancels its queue task.
 *
 * Each arrives like every command (D-57): only with control on, only within ten minutes of being sent, and written to
 * the panel's audit log as `remote.<action>`. With the switch off each is refused with one sentence and nothing is
 * written. The same ref twice is the same task, so a command delivered twice is applied once; a task this machine had
 * stopped (told to by `github.stop`, or for a reason of its own) that relayevals.com hands it again is taken afresh.
 */

import { join } from "node:path";
import { changeGitHubTasks, GITHUB_TASK_REF, type GitHubTaskRecord, readGitHubTasks } from "./records.js";
import { readGitHubTaskFacts, viewOfFacts } from "./replies.js";
import { GITHUB_TASKS_OFF_MESSAGE, githubTasksEnabled } from "./switch.js";

/** GitHub's rules for an owner and a repository's name, as `clone.ts` reads them. */
const REPO = /^[A-Za-z0-9][A-Za-z0-9_-]{0,38}\/[A-Za-z0-9._-]{1,100}$/u;
const LOGIN = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}(\[bot\])?$/u;

export interface GitHubIssueArgs {
	ref: string;
	repo: string;
	issue: number;
	comment?: number;
	by: string;
}

export interface GitHubPullRequestArgs {
	ref: string;
	repo: string;
	pullRequest: number;
	comment?: number;
	review?: number;
	by: string;
}

export interface GitHubRequirementsArgs {
	ref: string;
	comment: number;
	by: string;
}

/** What a GitHub command goes through on this machine. */
export interface GitHubCommandDeps {
	agentDir: string;
	/** The supervisor home the queues live under; `<agentDir>/supervisor` unless given. */
	home?: string;
	env?: NodeJS.ProcessEnv;
	now?: () => number;
	/** Says the snapshot changed, so the site hears sooner. */
	nudge?: () => void;
}

export interface GitHubCommandResult {
	status: "applied" | "refused";
	message: string;
}

/** What a task stopped by relayevals.com says, as its reason here. */
export const STOPPED_FROM_SITE =
	"relayevals.com gave this to another machine, because this one had not answered in time.";

const positive = (value: unknown, max: number): value is number =>
	typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= max;

function onlyKeys(args: Readonly<Record<string, unknown>>, keys: readonly string[]): boolean {
	const known = new Set(keys);
	return Object.keys(args).every((key) => known.has(key));
}

/** The command's args when they are a GitHub task's, or a sentence saying what is wrong. */
export function readGitHubIssueArgs(args: Readonly<Record<string, unknown>>): GitHubIssueArgs | string {
	const { ref, repo, issue, comment, by } = args;
	if (!onlyKeys(args, ["ref", "repo", "issue", "comment", "by"])) return "A GitHub task carries only ids.";
	if (typeof ref !== "string" || !GITHUB_TASK_REF.test(ref)) return "The GitHub task has no ref this machine knows.";
	if (typeof repo !== "string" || !REPO.test(repo)) return "The GitHub task names no repository this machine knows.";
	if (!positive(issue, 2_147_483_647)) return "The GitHub task names no issue.";
	if (comment !== undefined && !positive(comment, Number.MAX_SAFE_INTEGER))
		return "The GitHub task's comment is not one.";
	if (typeof by !== "string" || !LOGIN.test(by)) return "The GitHub task does not say who asked.";
	return { ref, repo, issue, ...(comment === undefined ? {} : { comment }), by };
}

/** A follow-up's args, or a sentence saying what is wrong. */
export function readGitHubPullRequestArgs(args: Readonly<Record<string, unknown>>): GitHubPullRequestArgs | string {
	const { ref, repo, pullRequest, comment, review, by } = args;
	if (!onlyKeys(args, ["ref", "repo", "pullRequest", "comment", "review", "by"])) {
		return "A GitHub task carries only ids.";
	}
	if (typeof ref !== "string" || !GITHUB_TASK_REF.test(ref)) return "The GitHub task has no ref this machine knows.";
	if (typeof repo !== "string" || !REPO.test(repo)) return "The GitHub task names no repository this machine knows.";
	if (!positive(pullRequest, 2_147_483_647)) return "The GitHub task names no pull request.";
	if (comment !== undefined && !positive(comment, Number.MAX_SAFE_INTEGER))
		return "The GitHub task's comment is not one.";
	if (review !== undefined && !positive(review, Number.MAX_SAFE_INTEGER))
		return "The GitHub task's review is not one.";
	if (typeof by !== "string" || !LOGIN.test(by)) return "The GitHub task does not say who asked.";
	return {
		ref,
		repo,
		pullRequest,
		...(comment === undefined ? {} : { comment }),
		...(review === undefined ? {} : { review }),
		by,
	};
}

/** `github.stop`'s ref, or a sentence saying what is wrong. */
export function readGitHubStopArgs(args: Readonly<Record<string, unknown>>): { ref: string } | string {
	if (!onlyKeys(args, ["ref"])) return "A GitHub task carries only ids.";
	return typeof args.ref === "string" && GITHUB_TASK_REF.test(args.ref)
		? { ref: args.ref }
		: "The GitHub task has no ref this machine knows.";
}

/** `github.requirements`' args, or a sentence saying what is wrong. */
export function readGitHubRequirementsArgs(args: Readonly<Record<string, unknown>>): GitHubRequirementsArgs | string {
	const { ref, comment, by } = args;
	if (!onlyKeys(args, ["ref", "comment", "by"])) return "A GitHub task carries only ids.";
	if (typeof ref !== "string" || !GITHUB_TASK_REF.test(ref)) return "The GitHub task has no ref this machine knows.";
	if (!positive(comment, Number.MAX_SAFE_INTEGER)) return "The correction names no comment.";
	if (typeof by !== "string" || !LOGIN.test(by)) return "The correction does not say who wrote it.";
	return { ref, comment, by };
}

/** How a message names the task: its issue, or the pull request a follow-up is on. */
export function taskWords(record: Pick<GitHubTaskRecord, "issue" | "followUp">): string {
	return record.followUp ? `pull request #${record.issue}` : `issue #${record.issue}`;
}

/**
 * Records a task, once per ref. A ref this machine has as `stopped` is taken afresh: relayevals.com hands a task to a
 * machine only when it is that machine's to work, so one it stopped earlier (it went quiet, or stopped for a reason of
 * its own) is worked again from the start. Never throws.
 */
async function take(
	deps: GitHubCommandDeps,
	fields: Pick<GitHubTaskRecord, "ref" | "repo" | "issue" | "comment" | "review" | "by" | "followUp">,
	words: { took: string; again: string; already: string },
): Promise<GitHubCommandResult> {
	const now = (deps.now ?? Date.now)();
	try {
		const outcome = await changeGitHubTasks(
			deps.agentDir,
			(records) => {
				const fresh: GitHubTaskRecord = { ...fields, state: "accepted", receivedAt: now, updatedAt: now };
				const index = records.findIndex((record) => record.ref === fields.ref);
				if (index === -1) {
					records.unshift(fresh);
					return "took" as const;
				}
				if (records[index]?.state === "stopped") {
					records.splice(index, 1, fresh);
					return "again" as const;
				}
				return "already" as const;
			},
			now,
		);
		deps.nudge?.();
		// The repository is not named: a sentence holding `owner/name` reads as a path to the site, which hides it.
		return { status: "applied", message: words[outcome] };
	} catch (error) {
		return {
			status: "refused",
			message: `The GitHub task could not be recorded: ${error instanceof Error ? error.message : String(error)}`,
		};
	}
}

/** `github.issue`: records the task, once per ref. Never throws. */
export async function applyGitHubIssueCommand(
	args: Readonly<Record<string, unknown>>,
	deps: GitHubCommandDeps,
): Promise<GitHubCommandResult> {
	if (!githubTasksEnabled(deps.env)) return { status: "refused", message: GITHUB_TASKS_OFF_MESSAGE };
	const read = readGitHubIssueArgs(args);
	if (typeof read === "string") return { status: "refused", message: read };
	return take(deps, read, {
		took: `Took issue #${read.issue}; Relay works it here and opens a pull request.`,
		again: `Took issue #${read.issue} again; Relay works it here and opens a pull request.`,
		already: `Already working issue #${read.issue}.`,
	});
}

/** `github.pull_request`: records the follow-up, once per ref. Never throws. */
export async function applyGitHubPullRequestCommand(
	args: Readonly<Record<string, unknown>>,
	deps: GitHubCommandDeps,
): Promise<GitHubCommandResult> {
	if (!githubTasksEnabled(deps.env)) return { status: "refused", message: GITHUB_TASKS_OFF_MESSAGE };
	const read = readGitHubPullRequestArgs(args);
	if (typeof read === "string") return { status: "refused", message: read };
	const { pullRequest, ...rest } = read;
	return take(
		deps,
		{ ...rest, issue: pullRequest, followUp: true },
		{
			took: `Took pull request #${pullRequest}; Relay works the follow-up here and pushes it to the pull request.`,
			again: `Took pull request #${pullRequest} again; Relay works the follow-up here and pushes it to the pull request.`,
			already: `Already working pull request #${pullRequest}.`,
		},
	);
}

/**
 * `github.stop`: the task is stopped here at once, with `cancel` set so the worker cancels its queue task on its next
 * turn. A task already finished here, or one this machine never had, is left as it is. Never throws.
 */
export async function applyGitHubStopCommand(
	args: Readonly<Record<string, unknown>>,
	deps: GitHubCommandDeps,
): Promise<GitHubCommandResult> {
	if (!githubTasksEnabled(deps.env)) return { status: "refused", message: GITHUB_TASKS_OFF_MESSAGE };
	const read = readGitHubStopArgs(args);
	if (typeof read === "string") return { status: "refused", message: read };
	const now = (deps.now ?? Date.now)();
	try {
		const outcome = await changeGitHubTasks(
			deps.agentDir,
			(records) => {
				const current = records.find((record) => record.ref === read.ref);
				if (!current) return undefined;
				if (current.state === "opened" || current.state === "stopped") return { record: current, finished: true };
				current.state = "stopped";
				current.reason = STOPPED_FROM_SITE;
				current.cancel = true;
				current.updatedAt = now;
				return { record: current, finished: false };
			},
			now,
		);
		if (!outcome) return { status: "applied", message: "This machine has no such GitHub task." };
		deps.nudge?.();
		const words = taskWords(outcome.record);
		return {
			status: "applied",
			message: outcome.finished
				? `${words[0]?.toUpperCase()}${words.slice(1)} was already finished here.`
				: `Stopped ${words}: relayevals.com gave it to another machine.`,
		};
	} catch (error) {
		return {
			status: "refused",
			message: `The GitHub task could not be stopped: ${error instanceof Error ? error.message : String(error)}`,
		};
	}
}

/** Why the requirements of a task can no longer change, in one line for the issue; undefined while they can. */
async function settled(record: GitHubTaskRecord, home: string): Promise<string | undefined> {
	const words = taskWords(record);
	if (record.state === "opened" || record.state === "stopped") {
		return `Relay already finished ${words}, so its requirements can no longer change.`;
	}
	if (record.correction) {
		return "Relay is still writing the requirements again from the last reply. Reply again once the issue shows them.";
	}
	const facts = record.state === "queued" ? await readGitHubTaskFacts(home, record) : undefined;
	if (!facts?.understanding || facts.understanding.requirements.length === 0) {
		return `Relay has not written the requirements of ${words} yet, so there are none to correct.`;
	}
	if (facts.task.status !== "queued" && facts.task.status !== "running") {
		return `Relay already finished ${words}, so its requirements can no longer change.`;
	}
	if (viewOfFacts(facts).phase === "verifying") {
		return "Relay is already verifying the work against these requirements, so they can no longer change. Comment @relay on the pull request to ask for more.";
	}
	return undefined;
}

/**
 * `github.requirements`: records the correction for the worker, once the requirements can still change; refused with
 * one line when they cannot. Never throws.
 */
export async function applyGitHubRequirementsCommand(
	args: Readonly<Record<string, unknown>>,
	deps: GitHubCommandDeps,
): Promise<GitHubCommandResult> {
	if (!githubTasksEnabled(deps.env)) return { status: "refused", message: GITHUB_TASKS_OFF_MESSAGE };
	const read = readGitHubRequirementsArgs(args);
	if (typeof read === "string") return { status: "refused", message: read };
	const home = deps.home ?? join(deps.agentDir, "supervisor");
	const now = (deps.now ?? Date.now)();
	try {
		const record = (await readGitHubTasks(deps.agentDir)).find((each) => each.ref === read.ref);
		if (!record) return { status: "refused", message: "This machine has no such GitHub task." };
		const why = await settled(record, home);
		if (why) return { status: "refused", message: why };
		const taken = await changeGitHubTasks(
			deps.agentDir,
			(records) => {
				const current = records.find((each) => each.ref === read.ref);
				// Checked again under the lock: the task may have moved on while its queue was read.
				if (!current || current.state !== "queued" || current.correction) return false;
				current.correction = { comment: read.comment, by: read.by, at: now };
				current.updatedAt = now;
				return true;
			},
			now,
		);
		if (!taken) {
			return {
				status: "refused",
				message: `Relay already finished ${taskWords(record)}, so its requirements can no longer change.`,
			};
		}
		deps.nudge?.();
		return {
			status: "applied",
			message: `Relay writes the requirements of ${taskWords(record)} again with the reply by @${read.by}.`,
		};
	} catch (error) {
		return {
			status: "refused",
			message: `The correction could not be recorded: ${error instanceof Error ? error.message : String(error)}`,
		};
	}
}
