/**
 * What GitHub says about the pull requests the queue opened: which were merged, and which of those were reverted
 * (D-56), and which were closed without a merge (D-77). Read with the token the publisher uses, cached for ten minutes
 * per repository, and never required: without a token or a network, the indicators that need it say so instead of
 * showing a number.
 */

import {
	type ClosedPullRequest,
	listClosedPullRequests,
	listRevertCommits,
	type MergedPullRequest,
	type RevertCommit,
	resolveGitHubToken,
} from "@relay/supervisor";

const CACHE_MS = 10 * 60 * 1000;

export type GitHubHistory =
	| {
			ok: true;
			merged: MergedPullRequest[];
			/** Closed without a merge. */
			closed: ClosedPullRequest[];
			reverts: RevertCommit[];
			readAt: number;
	  }
	| { ok: false; reason: string };

export interface GitHubHistorySource {
	history(fullName: string, sinceMs: number): Promise<GitHubHistory>;
}

export class GitHubReader implements GitHubHistorySource {
	private readonly cache = new Map<string, { at: number; sinceMs: number; value: Promise<GitHubHistory> }>();

	constructor(private readonly now: () => number = Date.now) {}

	history(fullName: string, sinceMs: number): Promise<GitHubHistory> {
		const cached = this.cache.get(fullName);
		if (cached && this.now() - cached.at < CACHE_MS && cached.sinceMs <= sinceMs) {
			return cached.value;
		}
		const value = this.read(fullName, sinceMs);
		this.cache.set(fullName, { at: this.now(), sinceMs, value });
		return value;
	}

	private async read(fullName: string, sinceMs: number): Promise<GitHubHistory> {
		const token = await resolveGitHubToken().catch(() => undefined);
		if (!token) {
			return {
				ok: false,
				reason: "No GitHub token: set GH_TOKEN or GITHUB_TOKEN, or run `gh auth login`.",
			};
		}
		try {
			const [{ merged, closed }, reverts] = await Promise.all([
				listClosedPullRequests(token.token, fullName, sinceMs),
				listRevertCommits(token.token, fullName, sinceMs),
			]);
			return { ok: true, merged, closed, reverts, readAt: this.now() };
		} catch (error) {
			// A failed read is retried on the next request rather than cached.
			this.cache.delete(fullName);
			return {
				ok: false,
				reason: `GitHub could not be read: ${error instanceof Error ? error.message : String(error)}`,
			};
		}
	}
}
