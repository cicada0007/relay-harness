import { pushBranch } from "./git.js";
import { createPullRequest, ENV_CREDENTIAL_HELPER } from "./github.js";
import { renderTaskReport } from "./report.js";
import type { PublishContext, PullRequestRef, Task, TaskPublisher } from "./types.js";

export interface GitHubPublisherOptions {
	/** Main checkout that owns the task branches. */
	repo: string;
	/** `owner/name` on GitHub. */
	fullName: string;
	token: () => Promise<string>;
	api?: string;
}

/** Pushes a verified task's branch and opens (or reuses) its pull request. */
export class GitHubPublisher implements TaskPublisher {
	constructor(private readonly options: GitHubPublisherOptions) {}

	async publish(task: Task, context: PublishContext): Promise<PullRequestRef> {
		const token = await this.options.token();
		await pushBranch(this.options.repo, task.branch, {
			helper: ENV_CREDENTIAL_HELPER,
			env: { RELAY_GITHUB_TOKEN: token },
		});
		return createPullRequest(
			token,
			this.options.fullName,
			{
				title: pullRequestTitle(task),
				head: task.branch,
				base: context.baseBranch.replace(/^origin\//u, ""),
				body: pullRequestBody(task, context, this.options.fullName),
			},
			this.options.api,
		);
	}
}

export function pullRequestTitle(task: Task): string {
	return task.title.length > 72 ? `${task.title.slice(0, 69)}...` : task.title;
}

/** The task's report, then the issue it closes, then who opened it (D-35). */
export function pullRequestBody(task: Task, context: PublishContext, fullName?: string): string {
	const report = renderTaskReport(task, {
		base: context.baseBranch,
		changedFiles: context.changedFiles,
		gates: context.gates,
		...(fullName ? { fullName } : {}),
	});
	const lines = [report];
	if (task.source.kind === "issue") {
		const reference =
			task.source.repo === fullName ? `#${task.source.number}` : `${task.source.repo}#${task.source.number}`;
		lines.push(`Closes ${reference}.`, "");
	}
	lines.push("Opened by `relay queue`. Nothing was merged; review before merging.");
	return `${lines.join("\n")}\n`;
}
