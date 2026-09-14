import { pushBranch } from "./git.js";
import { createPullRequest, ENV_CREDENTIAL_HELPER } from "./github.js";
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

export function pullRequestBody(task: Task, context: PublishContext, fullName?: string): string {
	const attempts = task.history.filter((entry) => entry.outcome !== "interrupted");
	const verified = [...task.history].reverse().find((entry) => entry.outcome === "verified");
	const lines = ["## Task", "", task.brief, ""];
	if (task.source.kind === "issue") {
		const reference =
			task.source.repo === fullName ? `#${task.source.number}` : `${task.source.repo}#${task.source.number}`;
		lines.push(`Closes ${reference}.`, "");
	}
	const where = verified?.commit ? `commit ${verified.commit.slice(0, 12)}` : "the final commit";
	lines.push(
		"## Verified by",
		"",
		`The supervisor ran each command in a clean checkout of ${where}, and each exited 0:`,
		"",
		"| Command | Time |",
		"| --- | --- |",
		...context.gates.map((gate) => `| \`${cell(gate.command)}\` | ${formatDuration(gate.durationMs)} |`),
		"",
		"## Attempts",
		"",
		"| # | Result | Turns | Time |",
		"| --- | --- | --- | --- |",
		...attempts.map(
			(entry) =>
				`| ${entry.attempt} | ${entry.outcome.replace("_", " ")} | ${entry.turns ?? "-"} | ${formatDuration(entry.finishedAt - entry.startedAt)} |`,
		),
		"",
		`Opened by \`relay queue\` for task ${task.id}. Nothing was merged; review before merging.`,
	);
	return lines.join("\n");
}

export function formatDuration(ms: number): string {
	const seconds = Math.max(0, Math.round(ms / 1000));
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
	return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/** Keeps a command from breaking out of its table cell. */
function cell(text: string): string {
	return text.replaceAll("|", "\\|").replaceAll("\n", " ");
}
