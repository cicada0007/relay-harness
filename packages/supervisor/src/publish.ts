import { pushBranch } from "./git.js";
import { createPullRequest, ENV_CREDENTIAL_HELPER, markPullRequestReady } from "./github.js";
import { shortTitle } from "./report/format.js";
import {
	type GateResult,
	gateResultPassed,
	type PublishContext,
	type PullRequestRef,
	type Task,
	type TaskPublisher,
} from "./types.js";

export interface GitHubPublisherOptions {
	/** Main checkout that owns the task branches. */
	repo: string;
	/** `owner/name` on GitHub. */
	fullName: string;
	token: () => Promise<string>;
	api?: string;
	/** Opens pull requests as drafts, as the `propose` autonomy level asks. */
	draft?: boolean;
}

/**
 * A follow-up's push was refused because the pull request's branch moved on GitHub while the task ran (D-102): someone
 * pushed to it. Relay does not push over another's commits.
 */
export class PullRequestMovedError extends Error {}

/**
 * Pushes a verified task's branch and opens (or reuses) its pull request.
 *
 * K10 (founder, 1 Nov 2026): every pull request opens as a draft, and is marked ready for review once L1 is proven, that
 * is once Relay's own checks passed on the commit it pushed (`context.gates`). A run that opens drafts (`propose`) or a
 * workflow that asks for one keeps it a draft. Marking it ready is the last step: if GitHub refuses it, the pull request
 * is still there, a draft, and says so (`draft: true`), rather than the task losing its pull request.
 *
 * A follow-up on a pull request Relay opened (D-102, `task.followsUp`) is pushed to that pull request's branch instead,
 * a fast-forward of what it started from, and the pull request it names is the answer: no other one is opened. A push
 * GitHub refuses because the branch moved is `PullRequestMovedError`, never forced.
 */
export class GitHubPublisher implements TaskPublisher {
	constructor(private readonly options: GitHubPublisherOptions) {}

	async publish(task: Task, context: PublishContext): Promise<PullRequestRef> {
		const token = await this.options.token();
		const credential = { helper: ENV_CREDENTIAL_HELPER, env: { RELAY_GITHUB_TOKEN: token } };
		if (task.followsUp) {
			try {
				await pushBranch(this.options.repo, task.followsUp.branch, credential, `refs/heads/${task.branch}`);
			} catch (error) {
				if (
					/non-fast-forward|fetch first|rejected/iu.test(error instanceof Error ? error.message : String(error))
				) {
					throw new PullRequestMovedError(
						`Pull request #${task.followsUp.pullRequest.number}'s branch moved while Relay worked, so Relay did not push over it.`,
					);
				}
				throw error;
			}
			return { ...task.followsUp.pullRequest };
		}
		await pushBranch(this.options.repo, task.branch, credential);
		const opened = await createPullRequest(
			token,
			this.options.fullName,
			{
				title: pullRequestTitle(task),
				head: task.branch,
				base: context.baseBranch.replace(/^origin\//u, ""),
				body: pullRequestBody(task, context, this.options.fullName),
				draft: true,
			},
			this.options.api,
		);
		if (opensAsDraft(task, this.options.draft === true) || !provenL1(context.gates)) {
			return { ...opened, draft: true };
		}
		const ready = await markPullRequestReady(token, this.options.fullName, opened.number, this.options.api).catch(
			() => false,
		);
		return ready ? opened : { ...opened, draft: true };
	}
}

/**
 * Whether a task's pull request opens as a draft: the run's autonomy says so (`propose`), or its saved workflow does
 * (D-97). A workflow can ask for a draft; it cannot turn a run's drafts into pull requests ready for review.
 */
export function opensAsDraft(task: Pick<Task, "workflow">, runOpensDrafts: boolean): boolean {
	return runOpensDrafts || task.workflow?.draft === true;
}

/** L1 (H6): Relay's own checks ran on the commit and every one passed. No checks is not a proof. */
export function provenL1(gates: readonly GateResult[]): boolean {
	return gates.length > 0 && gates.every(gateResultPassed);
}

export function pullRequestTitle(task: Task): string {
	return shortTitle(task.title);
}

/**
 * The task's report as committed on its branch, so the pull request and the report say the same (D-35, D-44), then the
 * meta-harness verifier's proof when there is one (D-99), then the issue it closes, then who opened it. Without a
 * report, the task's title stands in.
 */
export function pullRequestBody(task: Task, context: PublishContext, fullName?: string): string {
	const lines = [context.report ?? `# ${task.title}\n`];
	if (context.proof?.trim()) {
		lines.push(context.proof.trimEnd(), "");
	}
	if (task.source.kind === "issue") {
		const reference =
			task.source.repo === fullName ? `#${task.source.number}` : `${task.source.repo}#${task.source.number}`;
		lines.push(`Closes ${reference}.`, "");
	}
	lines.push("Opened by `relay queue`. Nothing was merged; review before merging.");
	return `${lines.join("\n")}\n`;
}
