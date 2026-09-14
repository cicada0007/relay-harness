import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const USER_AGENT = "relay-queue";
const MAX_ISSUE_PAGES = 5;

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

/** Opens a pull request, or returns the one already open for the branch. */
export async function createPullRequest(
	token: string,
	fullName: string,
	pull: { title: string; head: string; base: string; body: string },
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
		body: pull,
		api,
	});
	return { number: created.number, url: created.html_url };
}
