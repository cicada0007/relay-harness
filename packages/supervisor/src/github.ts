import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { TaskPriority } from "./types.js";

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
	/** Gives up on the request when it fires: a caller that must not wait on GitHub forever passes a timeout. */
	signal?: AbortSignal;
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
		...(options.signal ? { signal: options.signal } : {}),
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
	/** How many comments it has, when GitHub said. */
	comments?: number;
	/** When it was opened, as GitHub gives it. */
	createdAt?: string;
}

interface IssueResponse {
	number: number;
	title: string;
	body: string | null;
	html_url: string;
	labels: Array<{ name?: string } | string>;
	pull_request?: unknown;
	comments?: number;
	created_at?: string;
}

function toIssue(issue: IssueResponse): IssueDetails {
	return {
		number: issue.number,
		title: issue.title,
		body: issue.body ?? "",
		url: issue.html_url,
		labels: issue.labels.map((label) => (typeof label === "string" ? label : (label.name ?? ""))).filter(Boolean),
		...(typeof issue.comments === "number" ? { comments: issue.comments } : {}),
		...(typeof issue.created_at === "string" ? { createdAt: issue.created_at } : {}),
	};
}

/** An imported issue's brief (D-28): the title, the body and the issue's URL. */
export function issueBrief(issue: Pick<IssueDetails, "title" | "body" | "url">): string {
	return [issue.title, issue.body.trim(), `From ${issue.url}`].filter(Boolean).join("\n\n");
}

/** `priority:high` and `priority:low` labels set an imported issue's priority (D-06). */
export function priorityFromLabels(labels: readonly string[]): TaskPriority {
	const names = new Set(labels.map((label) => label.trim().toLowerCase()));
	if (names.has("priority:high")) return "high";
	if (names.has("priority:low")) return "low";
	return "normal";
}

export async function getIssue(token: string, fullName: string, number: number, api?: string): Promise<IssueDetails> {
	const issue = await request<IssueResponse>(token, `/repos/${fullName}/issues/${number}`, { api });
	if (issue.pull_request !== undefined) {
		throw new GitHubError(`#${number} in ${fullName} is a pull request, not an issue.`);
	}
	return toIssue(issue);
}

/**
 * One comment on an issue: its words and who wrote it (D-102). A GitHub task asked with `@relay` reads the comment
 * that asked, so what the person wrote there joins the issue as the request.
 */
export async function getIssueComment(
	token: string,
	fullName: string,
	id: number,
	api?: string,
): Promise<{ body: string; author: string }> {
	const comment = await request<{ body?: string | null; user?: { login?: string } | null }>(
		token,
		`/repos/${fullName}/issues/comments/${id}`,
		{ api },
	);
	return { body: comment.body ?? "", author: comment.user?.login ?? "" };
}

/** A pull request as a follow-up on it needs it (D-102): where it stands, and the branch it is opened from. */
export interface PullRequestDetails {
	number: number;
	title: string;
	url: string;
	state: "open" | "closed";
	merged: boolean;
	/** The branch it is opened from, and the commit that branch is at. */
	headRef: string;
	headSha: string;
	/** The branch is in this same repository, not a fork. */
	sameRepository: boolean;
}

export async function getPullRequest(
	token: string,
	fullName: string,
	number: number,
	api?: string,
): Promise<PullRequestDetails> {
	const pull = await request<{
		number: number;
		title: string;
		html_url: string;
		state: string;
		merged?: boolean;
		merged_at?: string | null;
		head: { ref: string; sha: string; repo?: { full_name?: string } | null };
		base: { repo?: { full_name?: string } | null };
	}>(token, `/repos/${fullName}/pulls/${number}`, { api });
	return {
		number: pull.number,
		title: pull.title,
		url: pull.html_url,
		state: pull.state === "open" ? "open" : "closed",
		merged: pull.merged === true || (typeof pull.merged_at === "string" && pull.merged_at.length > 0),
		headRef: pull.head.ref,
		headSha: pull.head.sha,
		sameRepository:
			typeof pull.head.repo?.full_name === "string" &&
			pull.head.repo.full_name.toLowerCase() === (pull.base.repo?.full_name ?? fullName).toLowerCase(),
	};
}

/** One review on a pull request (D-102): its words, who wrote it, and what it asked. */
export interface PullRequestReview {
	body: string;
	author: string;
	/** As GitHub's REST API spells it: `CHANGES_REQUESTED`, `COMMENTED`, `APPROVED`... */
	state: string;
}

export async function getPullRequestReview(
	token: string,
	fullName: string,
	number: number,
	id: number,
	api?: string,
): Promise<PullRequestReview> {
	const review = await request<{ body?: string | null; user?: { login?: string } | null; state?: string }>(
		token,
		`/repos/${fullName}/pulls/${number}/reviews/${id}`,
		{ api },
	);
	return { body: review.body ?? "", author: review.user?.login ?? "", state: review.state ?? "" };
}

/** A review's comments on lines of the change, in the order GitHub gives them (D-102). */
export interface ReviewComment {
	path: string;
	/** The line it is on, when GitHub says. */
	line?: number;
	body: string;
}

export async function listReviewComments(
	token: string,
	fullName: string,
	number: number,
	reviewId: number,
	api?: string,
): Promise<ReviewComment[]> {
	const comments = await request<Array<{ path?: string; line?: number | null; body?: string | null }>>(
		token,
		`/repos/${fullName}/pulls/${number}/reviews/${reviewId}/comments?per_page=100`,
		{ api },
	);
	return comments.map((comment) => ({
		path: comment.path ?? "",
		...(typeof comment.line === "number" ? { line: comment.line } : {}),
		body: comment.body ?? "",
	}));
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

/**
 * The open issues carrying a label that were active most recently, one page of them, for suggesting a first task
 * (REPO-11): a suggestion needs a few good candidates, not the whole backlog an import reads. Pull requests are left out.
 */
export async function listRecentIssuesWithLabel(
	token: string,
	fullName: string,
	label: string,
	options: { api?: string; limit?: number; signal?: AbortSignal } = {},
): Promise<IssueDetails[]> {
	const limit = Math.min(100, Math.max(1, options.limit ?? 30));
	const data = await request<IssueResponse[]>(
		token,
		`/repos/${fullName}/issues?state=open&labels=${encodeURIComponent(label)}&sort=updated&direction=desc&per_page=${limit}`,
		{ api: options.api, ...(options.signal ? { signal: options.signal } : {}) },
	);
	return data.filter((issue) => issue.pull_request === undefined).map(toIssue);
}

/** A pull request linked to an issue: its number when a cross-reference names it. */
export interface LinkedPullRequest {
	number?: number;
}

interface TimelineEvent {
	event?: string;
	source?: { issue?: { number?: number; state?: string; pull_request?: unknown } };
}

/**
 * The open pull request linked to an issue, if there is one (REPO-11): someone is already working on it, so it is no
 * first task. Read from the issue's timeline:
 * - a cross-reference from a pull request that is still open (a PR whose body says "fixes #12", or that mentions it);
 * - a link made in the issue's Development box ("connected"), not since undone. GitHub's REST timeline does not say
 *   which pull request that is, or whether it is open, so it counts as linked: suggesting work someone may be doing is
 *   the worse mistake.
 */
export async function linkedPullRequest(
	token: string,
	fullName: string,
	number: number,
	options: { api?: string; signal?: AbortSignal } = {},
): Promise<LinkedPullRequest | undefined> {
	const events = await request<TimelineEvent[]>(token, `/repos/${fullName}/issues/${number}/timeline?per_page=100`, {
		api: options.api,
		...(options.signal ? { signal: options.signal } : {}),
	});
	let connected = 0;
	for (const event of events) {
		const source = event.source?.issue;
		if (event.event === "cross-referenced" && source?.pull_request !== undefined && source.state === "open") {
			return typeof source.number === "number" ? { number: source.number } : {};
		}
		if (event.event === "connected") connected++;
		if (event.event === "disconnected") connected = Math.max(0, connected - 1);
	}
	return connected > 0 ? {} : undefined;
}

/**
 * Whether the token's account may push to the repository, as GitHub's answer for it says (REPO-12): the contract
 * screen promises a pull request only then. Undefined when the answer does not say, as for a token GitHub gives no
 * permissions for. A fine-grained token is read as its account's permission, which its own scopes may narrow; the
 * push itself is the final word, and a failed one leaves the task verified on its branch.
 */
export async function canPushTo(
	token: string,
	fullName: string,
	options: { api?: string; signal?: AbortSignal } = {},
): Promise<boolean | undefined> {
	const repo = await request<{ permissions?: { push?: unknown } }>(token, `/repos/${fullName}`, {
		api: options.api,
		...(options.signal ? { signal: options.signal } : {}),
	});
	const push = repo.permissions?.push;
	return typeof push === "boolean" ? push : undefined;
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

/**
 * Marks a draft pull request ready for review (K10: Relay opens a draft, and marks it ready once L1 is proven). GitHub's
 * REST API cannot do this, so it is the GraphQL mutation on the pull request's node id. True when the pull request is
 * ready afterwards, including one that already was; a closed or merged one is left alone.
 */
export async function markPullRequestReady(
	token: string,
	fullName: string,
	number: number,
	api?: string,
): Promise<boolean> {
	const pull = await request<{ node_id?: string; draft?: boolean; state?: string }>(
		token,
		`/repos/${fullName}/pulls/${number}`,
		{ api },
	);
	if (pull.draft !== true) return pull.state !== "closed";
	if (!pull.node_id) return false;
	const answer = await request<{
		data?: { markPullRequestReadyForReview?: { pullRequest?: { isDraft?: boolean } } };
		errors?: Array<{ message?: string }>;
	}>(token, "/graphql", {
		method: "POST",
		body: {
			query: "mutation($id: ID!) { markPullRequestReadyForReview(input: { pullRequestId: $id }) { pullRequest { isDraft } } }",
			variables: { id: pull.node_id },
		},
		api,
	});
	if (answer.errors?.length) {
		throw new GitHubError(
			`GitHub could not mark pull request #${number} ready: ${answer.errors.map((error) => error.message ?? "").join("; ")}`,
			422,
		);
	}
	return answer.data?.markPullRequestReadyForReview?.pullRequest?.isDraft === false;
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

/** A pull request closed without being merged. */
export interface ClosedPullRequest {
	number: number;
	url: string;
	title: string;
	/** The branch the pull request was opened from. */
	headRef: string;
	closedAt: number;
}

interface PullResponse {
	number: number;
	html_url: string;
	title: string;
	updated_at: string;
	closed_at?: string | null;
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
	return (await listClosedPullRequests(token, fullName, sinceMs, api)).merged;
}

/**
 * Pull requests merged, and those closed without a merge, at or after `sinceMs`, from one listing of the closed ones,
 * most recently updated first. A pull request is last updated at or after it closed, so the listing stops at the first
 * one last updated before `sinceMs`.
 */
export async function listClosedPullRequests(
	token: string,
	fullName: string,
	sinceMs: number,
	api?: string,
): Promise<{ merged: MergedPullRequest[]; closed: ClosedPullRequest[] }> {
	const merged: MergedPullRequest[] = [];
	const closed: ClosedPullRequest[] = [];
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
			if (pull.merged_at === null) {
				const closedAt = pull.closed_at ? Date.parse(pull.closed_at) : Number.NaN;
				if (closedAt >= sinceMs) {
					closed.push({
						number: pull.number,
						url: pull.html_url,
						title: pull.title,
						headRef: pull.head.ref,
						closedAt,
					});
				}
				continue;
			}
			const mergedAt = Date.parse(pull.merged_at);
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
	return { merged, closed };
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
