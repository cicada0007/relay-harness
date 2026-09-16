import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const USER_AGENT = "relay-queue";
const MAX_ISSUE_PAGES = 5;
/** Pages of 100 read when looking back over merged pull requests or commits. */
const MAX_HISTORY_PAGES = 5;

export const GITHUB_API = "https://api.github.com";

export class GitHubError extends Error {
	constructor(
		message: string,
		readonly status?: number,
	) {
		super(message);
	}
}

export type GitHubTokenSource = "GH_TOKEN" | "GITHUB_TOKEN" | "gh";

/** The token GitHub CLI already holds, if it is installed and logged in. */
export async function ghCliToken(): Promise<string | undefined> {
	try {
		const { stdout } = await execFileAsync("gh", ["auth", "token", "--hostname", "github.com"], { timeout: 10_000 });
		return stdout.trim() || undefined;
	} catch {
		return undefined;
	}
}

/** A GitHub token from `GH_TOKEN`, then `GITHUB_TOKEN`, then `gh auth token` (D-07). */
export async function resolveGitHubToken(
	env: NodeJS.ProcessEnv = process.env,
	ghToken: () => Promise<string | undefined> = ghCliToken,
): Promise<{ token: string; source: GitHubTokenSource } | undefined> {
	if (env.GH_TOKEN) {
		return { token: env.GH_TOKEN, source: "GH_TOKEN" };
	}
	if (env.GITHUB_TOKEN) {
		return { token: env.GITHUB_TOKEN, source: "GITHUB_TOKEN" };
	}
	const token = await ghToken();
	return token ? { token, source: "gh" } : undefined;
}

/** Git credential helper that reads the token from the environment at the moment git asks for it. */
export const ENV_CREDENTIAL_HELPER = `!f() { test "$1" = get || exit 0; echo username=x-access-token; printf 'password=%s\\n' "\${RELAY_GITHUB_TOKEN:-\${GH_TOKEN:-$GITHUB_TOKEN}}"; }; f`;

interface ApiOptions {
	method?: string;
	body?: unknown;
	api?: string;
}

async function request<T>(token: string, path: string, options: ApiOptions = {}): Promise<T> {
	const response = await fetch(`${options.api ?? GITHUB_API}${path}`, {
		method: options.method ?? "GET",
		headers: {
			Accept: "application/vnd.github+json",
			Authorization: `Bearer ${token}`,
			"User-Agent": USER_AGENT,
			"X-GitHub-Api-Version": "2022-11-28",
			...(options.body === undefined ? {} : { "Content-Type": "application/json" }),
		},
		body: options.body === undefined ? undefined : JSON.stringify(options.body),
	});
	if (!response.ok) {
		const detail = (await response.text()).slice(0, 300);
		throw new GitHubError(
			`GitHub ${options.method ?? "GET"} ${path} failed with ${response.status}: ${detail}`,
			response.status,
		);
	}
	return (response.status === 204 ? undefined : await response.json()) as T;
}

export interface IssueDetails {
	number: number;
	title: string;
	body: string;
	url: string;
	labels: string[];
}

interface IssueResponse {
	number: number;
	title: string;
	body: string | null;
	html_url: string;
	labels: Array<{ name?: string } | string>;
	pull_request?: unknown;
}

function toIssue(issue: IssueResponse): IssueDetails {
	return {
		number: issue.number,
		title: issue.title,
		body: issue.body ?? "",
		url: issue.html_url,
		labels: issue.labels.map((label) => (typeof label === "string" ? label : (label.name ?? ""))).filter(Boolean),
	};
}

export async function getIssue(token: string, fullName: string, number: number, api?: string): Promise<IssueDetails> {
	const issue = await request<IssueResponse>(token, `/repos/${fullName}/issues/${number}`, { api });
	if (issue.pull_request !== undefined) {
		throw new GitHubError(`#${number} in ${fullName} is a pull request, not an issue.`);
	}
	return toIssue(issue);
}

/** Open issues carrying a label, oldest first, so an import keeps the order they were filed in. Pull requests are left out. */
export async function listOpenIssuesWithLabel(
	token: string,
	fullName: string,
	label: string,
	api?: string,
): Promise<IssueDetails[]> {
	const issues: IssueDetails[] = [];
	for (let page = 1; page <= MAX_ISSUE_PAGES; page++) {
		const data = await request<IssueResponse[]>(
			token,
			`/repos/${fullName}/issues?state=open&labels=${encodeURIComponent(label)}&sort=created&direction=asc&per_page=100&page=${page}`,
			{ api },
		);
		issues.push(...data.filter((issue) => issue.pull_request === undefined).map(toIssue));
		if (data.length < 100) {
			break;
		}
	}
	return issues;
}

/** Opens a pull request, or returns the one already open for the branch. A draft is opened only when `draft` is true. */
export async function createPullRequest(
	token: string,
	fullName: string,
	pull: { title: string; head: string; base: string; body: string; draft?: boolean },
	api?: string,
): Promise<{ number: number; url: string }> {
	const [owner] = fullName.split("/");
	const existing = await request<Array<{ number: number; html_url: string }>>(
		token,
		`/repos/${fullName}/pulls?state=open&head=${encodeURIComponent(`${owner}:${pull.head}`)}`,
		{ api },
	);
	const open = existing[0];
	if (open) {
		return { number: open.number, url: open.html_url };
	}
	const created = await request<{ number: number; html_url: string }>(token, `/repos/${fullName}/pulls`, {
		method: "POST",
		body: {
			title: pull.title,
			head: pull.head,
			base: pull.base,
			body: pull.body,
			...(pull.draft ? { draft: true } : {}),
		},
		api,
	});
	return { number: created.number, url: created.html_url };
}

export interface MergedPullRequest {
	number: number;
	url: string;
	title: string;
	/** The branch the pull request was opened from. */
	headRef: string;
	headSha: string;
	/** The commit the merge made on the base branch. */
	mergeSha: string;
	mergedAt: number;
}

interface PullResponse {
	number: number;
	html_url: string;
	title: string;
	updated_at: string;
	merged_at: string | null;
	merge_commit_sha: string | null;
	head: { ref: string; sha: string };
}

/**
 * Pull requests merged at or after `sinceMs`, most recently updated first. A merged pull request's last update is at or
 * after its merge, so the listing stops at the first one last updated before `sinceMs`.
 */
export async function listMergedPullRequests(
	token: string,
	fullName: string,
	sinceMs: number,
	api?: string,
): Promise<MergedPullRequest[]> {
	const merged: MergedPullRequest[] = [];
	for (let page = 1; page <= MAX_HISTORY_PAGES; page++) {
		const data = await request<PullResponse[]>(
			token,
			`/repos/${fullName}/pulls?state=closed&sort=updated&direction=desc&per_page=100&page=${page}`,
			{ api },
		);
		let older = false;
		for (const pull of data) {
			if (Date.parse(pull.updated_at) < sinceMs) {
				older = true;
				break;
			}
			const mergedAt = pull.merged_at === null ? Number.NaN : Date.parse(pull.merged_at);
			if (!(mergedAt >= sinceMs)) {
				continue;
			}
			merged.push({
				number: pull.number,
				url: pull.html_url,
				title: pull.title,
				headRef: pull.head.ref,
				headSha: pull.head.sha,
				mergeSha: pull.merge_commit_sha ?? "",
				mergedAt,
			});
		}
		if (older || data.length < 100) {
			break;
		}
	}
	return merged;
}

export interface RevertCommit {
	sha: string;
	/** The commits it says it reverts. */
	reverts: string[];
	date: number;
}

interface CommitResponse {
	sha: string;
	commit: {
		message: string;
		committer: { date?: string } | null;
		author: { date?: string } | null;
	};
}

/** Commits on the default branch since `sinceMs` whose message says "This reverts commit <sha>". */
export async function listRevertCommits(
	token: string,
	fullName: string,
	sinceMs: number,
	api?: string,
): Promise<RevertCommit[]> {
	const since = encodeURIComponent(new Date(sinceMs).toISOString());
	const reverts: RevertCommit[] = [];
	for (let page = 1; page <= MAX_HISTORY_PAGES; page++) {
		// Without `sha`, GitHub lists the default branch.
		const data = await request<CommitResponse[]>(
			token,
			`/repos/${fullName}/commits?since=${since}&per_page=100&page=${page}`,
			{ api },
		);
		for (const item of data) {
			const shas = [...item.commit.message.matchAll(/This reverts commit ([0-9a-f]{7,40})/giu)].flatMap((match) =>
				match[1] ? [match[1].toLowerCase()] : [],
			);
			if (shas.length === 0) {
				continue;
			}
			const date = Date.parse(item.commit.committer?.date ?? item.commit.author?.date ?? "");
			reverts.push({ sha: item.sha, reverts: [...new Set(shas)], date: Number.isFinite(date) ? date : 0 });
		}
		if (data.length < 100) {
			break;
		}
	}
	return reverts;
}
