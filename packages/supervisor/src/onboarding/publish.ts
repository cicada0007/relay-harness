import { pushBranch } from "../git.js";
import type { PullRequestRef, Task, TaskPublisher } from "../types.js";
import { createPullRequest, type GitHubEndpoints } from "./github.js";

export interface GitHubPublisherOptions {
	/** Local clone that owns the task branches. */
	repo: string;
	/** `owner/name` on GitHub. */
	fullName: string;
	baseBranch: string;
	token: () => Promise<string>;
	endpoints?: GitHubEndpoints;
}

/** Pushes a done task's branch and opens (or reuses) its pull request. */
export class GitHubPublisher implements TaskPublisher {
	constructor(private readonly options: GitHubPublisherOptions) {}

	async publish(task: Task, gates: string[]): Promise<PullRequestRef> {
		await pushBranch(this.options.repo, task.branch);
		return createPullRequest(
			await this.options.token(),
			this.options.fullName,
			{
				title: pullRequestTitle(task),
				head: task.branch,
				base: this.options.baseBranch.replace(/^origin\//, ""),
				body: pullRequestBody(task, gates),
			},
			this.options.endpoints,
		);
	}
}

export function pullRequestTitle(task: Task): string {
	const line = task.prompt.split("\n", 1)[0].trim();
	return line.length > 72 ? `${line.slice(0, 69)}...` : line;
}

export function pullRequestBody(task: Task, gates: string[]): string {
	const attempts = task.history.filter((entry) => entry.outcome !== "interrupted");
	const rows = attempts.map(
		(entry) =>
			`| ${entry.attempt} | ${entry.outcome.replace("_", " ")} | ${formatDuration(entry.finishedAt - entry.startedAt)} |`,
	);
	return [
		"## Task",
		"",
		task.prompt,
		"",
		"## Verified by",
		"",
		"The supervisor ran each command in a clean checkout of the branch's final commit, and each exited 0:",
		"",
		...gates.map((gate) => `- \`${gate}\``),
		"",
		"## Attempts",
		"",
		"| # | Result | Time |",
		"| --- | --- | --- |",
		...rows,
		"",
		`Opened by relay-supervisor for task ${task.id}. Nothing here was merged; review before merging.`,
	].join("\n");
}

export function formatDuration(ms: number): string {
	const seconds = Math.max(0, Math.round(ms / 1000));
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
	return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}
