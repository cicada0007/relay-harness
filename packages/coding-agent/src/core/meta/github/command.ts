/**
 * `github.issue` (D-102): relayevals.com hands this machine an issue to work.
 *
 * The command carries ids only: the task's ref, the repository's `owner/name`, the issue's number, the comment that
 * asked (for a mention) and the GitHub login that asked. Applying it only records the task and says so; the work (the
 * repository, the issue's text, the queue, the run) is `worker.ts`'s, on the sync loop's next turns, so a clone never
 * holds up a sync or the commands after it.
 *
 * It arrives like every command (D-57): only with control on, only within ten minutes of being sent, and written to
 * the panel's audit log as `remote.github.issue`. With the switch off it is refused with one sentence and nothing is
 * written. The same ref twice is the same task, so a command delivered twice is applied once.
 */

import { changeGitHubTasks, GITHUB_TASK_REF, type GitHubTaskRecord } from "./records.js";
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

/** What a `github.issue` command goes through on this machine. */
export interface GitHubCommandDeps {
	agentDir: string;
	env?: NodeJS.ProcessEnv;
	now?: () => number;
	/** Says the snapshot changed, so the site hears sooner. */
	nudge?: () => void;
}

export interface GitHubCommandResult {
	status: "applied" | "refused";
	message: string;
}

const positive = (value: unknown, max: number): value is number =>
	typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= max;

/** The command's args when they are a GitHub task's, or a sentence saying what is wrong. */
export function readGitHubIssueArgs(args: Readonly<Record<string, unknown>>): GitHubIssueArgs | string {
	const { ref, repo, issue, comment, by } = args;
	const known = new Set(["ref", "repo", "issue", "comment", "by"]);
	if (Object.keys(args).some((key) => !known.has(key))) return "A GitHub task carries only ids.";
	if (typeof ref !== "string" || !GITHUB_TASK_REF.test(ref)) return "The GitHub task has no ref this machine knows.";
	if (typeof repo !== "string" || !REPO.test(repo)) return "The GitHub task names no repository this machine knows.";
	if (!positive(issue, 2_147_483_647)) return "The GitHub task names no issue.";
	if (comment !== undefined && !positive(comment, Number.MAX_SAFE_INTEGER))
		return "The GitHub task's comment is not one.";
	if (typeof by !== "string" || !LOGIN.test(by)) return "The GitHub task does not say who asked.";
	return { ref, repo, issue, ...(comment === undefined ? {} : { comment }), by };
}

/** Records the task, once per ref. Never throws. */
export async function applyGitHubIssueCommand(
	args: Readonly<Record<string, unknown>>,
	deps: GitHubCommandDeps,
): Promise<GitHubCommandResult> {
	if (!githubTasksEnabled(deps.env)) return { status: "refused", message: GITHUB_TASKS_OFF_MESSAGE };
	const read = readGitHubIssueArgs(args);
	if (typeof read === "string") return { status: "refused", message: read };
	const now = (deps.now ?? Date.now)();
	try {
		const created = await changeGitHubTasks(
			deps.agentDir,
			(records) => {
				if (records.some((record) => record.ref === read.ref)) return false;
				const record: GitHubTaskRecord = { ...read, state: "accepted", receivedAt: now, updatedAt: now };
				records.unshift(record);
				return true;
			},
			now,
		);
		deps.nudge?.();
		// The repository is not named: a sentence holding `owner/name` reads as a path to the site, which hides it.
		return {
			status: "applied",
			message: created
				? `Took issue #${read.issue}; Relay works it here and opens a pull request.`
				: `Already working issue #${read.issue}.`,
		};
	} catch (error) {
		return {
			status: "refused",
			message: `The GitHub task could not be recorded: ${error instanceof Error ? error.message : String(error)}`,
		};
	}
}
