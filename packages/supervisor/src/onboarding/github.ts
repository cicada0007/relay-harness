import { execFile } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const USER_AGENT = "relay-supervisor";
const MAX_REPO_PAGES = 5;

export interface GitHubEndpoints {
	api: string;
	web: string;
}

export const GITHUB_COM: GitHubEndpoints = { api: "https://api.github.com", web: "https://github.com" };

export type GitHubTokenSource = "gh" | "env" | "device" | "token";

export interface GitHubViewer {
	login: string;
	name?: string;
	/** Classic OAuth scopes. Empty for fine-grained and GitHub App tokens, which carry permissions instead. */
	scopes: string[];
}

export interface RepoSummary {
	fullName: string;
	private: boolean;
	language?: string;
	description?: string;
	pushedAt?: string;
	defaultBranch: string;
	openIssues: number;
	canPush: boolean;
}

export interface IssueSummary {
	number: number;
	title: string;
	labels: string[];
	comments: number;
	updatedAt: string;
	url: string;
}

export class GitHubError extends Error {
	constructor(
		message: string,
		readonly status?: number,
	) {
		super(message);
	}
}

export class DeviceLoginError extends Error {
	constructor(
		readonly code: "expired" | "denied" | "failed",
		message: string,
	) {
		super(message);
	}
}

/** The token GitHub CLI already holds, if it is installed and logged in. */
export async function ghCliToken(): Promise<string | undefined> {
	try {
		const { stdout } = await execFileAsync("gh", ["auth", "token", "--hostname", "github.com"], { timeout: 10_000 });
		return stdout.trim() || undefined;
	} catch {
		return undefined;
	}
}

export function envGitHubToken(env: NodeJS.ProcessEnv = process.env): string | undefined {
	return env.RELAY_GITHUB_TOKEN || env.GH_TOKEN || env.GITHUB_TOKEN || undefined;
}

interface ApiOptions {
	method?: string;
	body?: unknown;
	endpoints?: GitHubEndpoints;
}

async function request<T>(
	token: string,
	path: string,
	options: ApiOptions = {},
): Promise<{ data: T; headers: Headers }> {
	const endpoints = options.endpoints ?? GITHUB_COM;
	const response = await fetch(`${endpoints.api}${path}`, {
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
	const data = (response.status === 204 ? undefined : await response.json()) as T;
	return { data, headers: response.headers };
}

export async function fetchViewer(token: string, endpoints?: GitHubEndpoints): Promise<GitHubViewer> {
	const { data, headers } = await request<{ login: string; name: string | null }>(token, "/user", { endpoints });
	const scopes = (headers.get("x-oauth-scopes") ?? "")
		.split(",")
		.map((scope) => scope.trim())
		.filter(Boolean);
	return { login: data.login, name: data.name ?? undefined, scopes };
}

interface RepoResponse {
	full_name: string;
	private: boolean;
	archived: boolean;
	language: string | null;
	description: string | null;
	pushed_at: string | null;
	default_branch: string;
	open_issues_count: number;
	permissions?: { push?: boolean };
}

/** Repositories the user owns, collaborates on, or can reach through an org, most recently pushed first. */
export async function listRepositories(token: string, endpoints?: GitHubEndpoints): Promise<RepoSummary[]> {
	const repos: RepoSummary[] = [];
	for (let page = 1; page <= MAX_REPO_PAGES; page++) {
		const { data } = await request<RepoResponse[]>(
			token,
			`/user/repos?per_page=100&page=${page}&sort=pushed&direction=desc&affiliation=owner,collaborator,organization_member`,
			{ endpoints },
		);
		for (const repo of data) {
			if (repo.archived) continue;
			repos.push({
				fullName: repo.full_name,
				private: repo.private,
				language: repo.language ?? undefined,
				description: repo.description ?? undefined,
				pushedAt: repo.pushed_at ?? undefined,
				defaultBranch: repo.default_branch,
				openIssues: repo.open_issues_count,
				canPush: repo.permissions?.push ?? false,
			});
		}
		if (data.length < 100) break;
	}
	return repos.sort((left, right) => (right.pushedAt ?? "").localeCompare(left.pushedAt ?? ""));
}

interface IssueResponse {
	number: number;
	title: string;
	labels: Array<{ name?: string } | string>;
	comments: number;
	updated_at: string;
	html_url: string;
	pull_request?: unknown;
}

export async function listOpenIssues(
	token: string,
	fullName: string,
	endpoints?: GitHubEndpoints,
): Promise<IssueSummary[]> {
	const { data } = await request<IssueResponse[]>(
		token,
		`/repos/${fullName}/issues?state=open&sort=updated&direction=desc&per_page=50`,
		{ endpoints },
	);
	return data
		.filter((issue) => issue.pull_request === undefined)
		.map((issue) => ({
			number: issue.number,
			title: issue.title,
			labels: issue.labels.map((label) => (typeof label === "string" ? label : (label.name ?? ""))).filter(Boolean),
			comments: issue.comments,
			updatedAt: issue.updated_at,
			url: issue.html_url,
		}));
}

export async function getRepository(
	token: string,
	fullName: string,
	endpoints?: GitHubEndpoints,
): Promise<RepoSummary> {
	const { data } = await request<RepoResponse>(token, `/repos/${fullName}`, { endpoints });
	return {
		fullName: data.full_name,
		private: data.private,
		language: data.language ?? undefined,
		description: data.description ?? undefined,
		pushedAt: data.pushed_at ?? undefined,
		defaultBranch: data.default_branch,
		openIssues: data.open_issues_count,
		canPush: data.permissions?.push ?? false,
	};
}

/** Git credential helper that reads the environment token at the moment git asks for it. */
export const ENV_CREDENTIAL_HELPER = `!f() { test "$1" = get || exit 0; echo username=x-access-token; printf 'password=%s\\n' "\${RELAY_GITHUB_TOKEN:-\${GH_TOKEN:-$GITHUB_TOKEN}}"; }; f`;

export async function getIssue(
	token: string,
	fullName: string,
	issueNumber: number,
	endpoints?: GitHubEndpoints,
): Promise<{ title: string; body: string; url: string }> {
	const { data } = await request<{ title: string; body: string | null; html_url: string }>(
		token,
		`/repos/${fullName}/issues/${issueNumber}`,
		{ endpoints },
	);
	return { title: data.title, body: data.body ?? "", url: data.html_url };
}

export async function createPullRequest(
	token: string,
	fullName: string,
	pull: { title: string; head: string; base: string; body: string; draft?: boolean },
	endpoints?: GitHubEndpoints,
): Promise<{ number: number; url: string }> {
	const [owner] = fullName.split("/");
	const existing = await request<Array<{ number: number; html_url: string }>>(
		token,
		`/repos/${fullName}/pulls?state=open&head=${encodeURIComponent(`${owner}:${pull.head}`)}`,
		{ endpoints },
	);
	if (existing.data.length > 0) {
		return { number: existing.data[0].number, url: existing.data[0].html_url };
	}
	const { data } = await request<{ number: number; html_url: string }>(token, `/repos/${fullName}/pulls`, {
		method: "POST",
		body: pull,
		endpoints,
	});
	return { number: data.number, url: data.html_url };
}

export interface DeviceAuthorization {
	deviceCode: string;
	userCode: string;
	verificationUri: string;
	intervalSeconds: number;
	expiresInSeconds: number;
}

async function postForm(url: string, form: Record<string, string>): Promise<Record<string, unknown>> {
	const response = await fetch(url, {
		method: "POST",
		headers: {
			Accept: "application/json",
			"Content-Type": "application/x-www-form-urlencoded",
			"User-Agent": USER_AGENT,
		},
		body: new URLSearchParams(form),
	});
	if (!response.ok) {
		throw new DeviceLoginError("failed", `GitHub device login failed with ${response.status}`);
	}
	return (await response.json()) as Record<string, unknown>;
}

export async function requestDeviceCode(
	clientId: string,
	scopes: string[],
	endpoints: GitHubEndpoints = GITHUB_COM,
): Promise<DeviceAuthorization> {
	const data = await postForm(`${endpoints.web}/login/device/code`, { client_id: clientId, scope: scopes.join(" ") });
	if (
		typeof data.device_code !== "string" ||
		typeof data.user_code !== "string" ||
		typeof data.verification_uri !== "string"
	) {
		throw new DeviceLoginError(
			"failed",
			`GitHub did not start device login: ${String(data.error_description ?? data.error ?? "unexpected response")}`,
		);
	}
	return {
		deviceCode: data.device_code,
		userCode: data.user_code,
		verificationUri: data.verification_uri,
		intervalSeconds: typeof data.interval === "number" ? data.interval : 5,
		expiresInSeconds: typeof data.expires_in === "number" ? data.expires_in : 900,
	};
}

export async function pollDeviceToken(
	clientId: string,
	device: DeviceAuthorization,
	options: { signal?: AbortSignal; endpoints?: GitHubEndpoints; wait?: (ms: number) => Promise<void> } = {},
): Promise<string> {
	const endpoints = options.endpoints ?? GITHUB_COM;
	const wait = options.wait ?? ((ms: number) => sleep(ms, undefined, { signal: options.signal }));
	const deadline = Date.now() + device.expiresInSeconds * 1000;
	let intervalMs = Math.max(1, device.intervalSeconds) * 1000;
	while (Date.now() < deadline) {
		await wait(intervalMs);
		const data = await postForm(`${endpoints.web}/login/oauth/access_token`, {
			client_id: clientId,
			device_code: device.deviceCode,
			grant_type: "urn:ietf:params:oauth:grant-type:device_code",
		});
		if (typeof data.access_token === "string") {
			return data.access_token;
		}
		switch (data.error) {
			case "authorization_pending":
				continue;
			case "slow_down":
				intervalMs = typeof data.interval === "number" ? data.interval * 1000 : intervalMs + 5000;
				continue;
			case "expired_token":
				throw new DeviceLoginError("expired", "The login code expired before it was entered.");
			case "access_denied":
				throw new DeviceLoginError("denied", "The login was cancelled on GitHub.");
			default:
				throw new DeviceLoginError(
					"failed",
					`GitHub device login failed: ${String(data.error_description ?? data.error ?? "unknown error")}`,
				);
		}
	}
	throw new DeviceLoginError("expired", "The login code expired before it was entered.");
}

/** Git credential helper backed by GitHub CLI, the same one `gh auth setup-git` installs. */
export const GH_CREDENTIAL_HELPER = "!gh auth git-credential";

/** Git credential helper that answers from a token file, so the token never lands in argv, remote URLs, or git config. */
export function fileCredentialHelper(tokenFile: string): string {
	const quoted = `'${tokenFile.replaceAll("'", `'\\''`)}'`;
	return `!f() { test "$1" = get || exit 0; echo username=x-access-token; printf 'password=%s\\n' "$(cat ${quoted})"; }; f`;
}
