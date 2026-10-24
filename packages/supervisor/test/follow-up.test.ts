/**
 * A follow-up on a pull request Relay opened (D-102, amended 25 Oct 2026): the task starts from that pull request's
 * branch as GitHub has it, and its verified commit is pushed there, so the same pull request carries it. Real git
 * repositories in a scratch folder, a bare one playing GitHub's copy, and a fake GitHub API that must not be asked to
 * open anything.
 */

import { rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fetchRemoteBranch } from "../src/git.js";
import { getPullRequest, getPullRequestReview, listReviewComments } from "../src/github.js";
import { GitHubPublisher, PullRequestMovedError } from "../src/publish.js";
import { QueueStore } from "../src/store.js";
import type { Task } from "../src/types.js";
import { branchBaseOf, taskBase } from "../src/upstreams.js";
import { configureGit, git, initRepo, scratch } from "./helpers.js";

const FOLLOW_UP = {
	pullRequest: { number: 31, url: "https://github.com/octo/app/pull/31" },
	branch: "relay/fix-export",
};

describe("where a follow-up starts", () => {
	it("is the pull request's branch as GitHub has it, whatever the task builds on", () => {
		const queue = { baseBranch: "origin/main", tasks: [] };
		expect(taskBase(queue, { followsUp: FOLLOW_UP })).toEqual({
			ref: "origin/relay/fix-export",
			pullRequestBase: "relay/fix-export",
			words: "pull request #31's branch relay/fix-export",
			fromQueueBase: false,
		});
		expect(branchBaseOf(queue, { followsUp: FOLLOW_UP })).toBe("origin/relay/fix-export");
		expect(branchBaseOf(queue, {})).toBe("origin/main");
	});

	it("is kept on the task the queue adds", async () => {
		const dir = scratch("relay-follow-up-store-");
		try {
			const store = await QueueStore.init(join(dir, "queue"), {
				repo: { owner: "octo", name: "app", path: dir, github: "octo/app" },
				baseBranch: "origin/main",
			});
			const { task } = await store.addTask({
				title: "Follow up on pull request #31",
				brief: "Keep the header row.",
				followsUp: FOLLOW_UP,
			});
			expect(task.followsUp).toEqual(FOLLOW_UP);
			expect(task.branch).not.toBe(FOLLOW_UP.branch);
			expect((await store.read()).tasks[0]?.followsUp).toEqual(FOLLOW_UP);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("publishing a follow-up", () => {
	let root: string;
	let origin: string;
	let repo: string;
	let server: Server;
	let api: string;
	const asked: string[] = [];

	beforeEach(async () => {
		root = scratch("relay-follow-up-");
		origin = join(root, "origin.git");
		repo = join(root, "app");
		initRepo(repo);
		git(root, "init", "-q", "--bare", origin);
		git(repo, "remote", "add", "origin", origin);
		git(repo, "push", "-q", "origin", "main");
		// The pull request Relay opened: its branch on GitHub, one commit past main.
		git(repo, "checkout", "-q", "-b", FOLLOW_UP.branch);
		writeFileSync(join(repo, "export.ts"), "export const rows = [];\n");
		git(repo, "add", "export.ts");
		git(repo, "commit", "-q", "-m", "the first change");
		git(repo, "push", "-q", "origin", FOLLOW_UP.branch);
		git(repo, "checkout", "-q", "main");
		git(repo, "branch", "-q", "-D", FOLLOW_UP.branch);
		asked.length = 0;
		server = createServer((request: IncomingMessage, response: ServerResponse) => {
			asked.push(`${request.method} ${request.url}`);
			response.writeHead(500, { "Content-Type": "application/json" });
			response.end("{}");
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		api = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	});

	afterEach(async () => {
		await new Promise<void>((resolve) => server.close(() => resolve()));
		rmSync(root, { recursive: true, force: true });
	});

	/** The follow-up's own branch, made from the fetched pull request branch as the queue makes it, with one commit. */
	async function followUpBranch(): Promise<Task> {
		const head = await fetchRemoteBranch(repo, FOLLOW_UP.branch);
		expect(head).toBe(git(origin, "rev-parse", `refs/heads/${FOLLOW_UP.branch}`));
		git(repo, "checkout", "-q", "-b", "relay/keep-the-header-row", `origin/${FOLLOW_UP.branch}`);
		configureGit(repo);
		writeFileSync(join(repo, "export.ts"), "export const rows = ['header'];\n");
		git(repo, "commit", "-q", "-am", "the follow-up");
		git(repo, "checkout", "-q", "main");
		return {
			id: "t0002",
			slug: "keep-the-header-row",
			title: "Follow up on pull request #31",
			brief: "Keep the header row.",
			source: { kind: "text" },
			priority: "normal",
			seq: 2,
			status: "verified",
			attempts: 1,
			maxAttempts: 3,
			branch: "relay/keep-the-header-row",
			budgets: { turns: 10 },
			history: [],
			followsUp: FOLLOW_UP,
			createdAt: 0,
			updatedAt: 0,
		};
	}

	const publisher = () => new GitHubPublisher({ repo, fullName: "octo/app", token: async () => "ghs_fake", api });

	it("pushes the follow-up to the pull request's branch and answers with that pull request, opening none", async () => {
		const task = await followUpBranch();
		const pushed = git(repo, "rev-parse", task.branch);
		const answer = await publisher().publish(task, { gates: [], baseBranch: "origin/main", changedFiles: [] });
		expect(answer).toEqual(FOLLOW_UP.pullRequest);
		expect(git(origin, "rev-parse", `refs/heads/${FOLLOW_UP.branch}`)).toBe(pushed);
		expect(git(origin, "branch", "--list", task.branch)).toBe("");
		expect(asked).toEqual([]);
	});

	it("does not push over a branch someone moved while it worked", async () => {
		const task = await followUpBranch();
		// Someone pushes to the pull request meanwhile.
		const other = join(root, "other");
		git(root, "clone", "-q", "--branch", FOLLOW_UP.branch, origin, other);
		configureGit(other);
		writeFileSync(join(other, "NOTES.md"), "a person's fix\n");
		git(other, "add", "NOTES.md");
		git(other, "commit", "-q", "-m", "a person's push");
		git(other, "push", "-q", "origin", FOLLOW_UP.branch);
		const theirs = git(origin, "rev-parse", `refs/heads/${FOLLOW_UP.branch}`);

		const refused = await publisher()
			.publish(task, { gates: [], baseBranch: "origin/main", changedFiles: [] })
			.catch((error: unknown) => error);
		expect(refused).toBeInstanceOf(PullRequestMovedError);
		expect((refused as Error).message).toBe(
			"Pull request #31's branch moved while Relay worked, so Relay did not push over it.",
		);
		expect(git(origin, "rev-parse", `refs/heads/${FOLLOW_UP.branch}`)).toBe(theirs);
	});
});

describe("reading a pull request, and the review that asked", () => {
	let server: Server;
	let api: string;
	const seen: string[] = [];

	beforeEach(async () => {
		seen.length = 0;
		server = createServer((request, response) => {
			seen.push(`${request.method} ${request.url} ${request.headers.authorization}`);
			response.writeHead(200, { "Content-Type": "application/json" });
			if (request.url === "/repos/octo/app/pulls/31") {
				response.end(
					JSON.stringify({
						number: 31,
						title: "The export button does nothing",
						html_url: "https://github.com/octo/app/pull/31",
						state: "open",
						merged: false,
						head: { ref: "relay/fix-export", sha: "abc123", repo: { full_name: "octo/app" } },
						base: { repo: { full_name: "octo/app" } },
					}),
				);
				return;
			}
			if (request.url === "/repos/octo/app/pulls/32") {
				response.end(
					JSON.stringify({
						number: 32,
						title: "From a fork",
						html_url: "https://github.com/octo/app/pull/32",
						state: "closed",
						merged_at: "2026-10-24T10:00:00Z",
						head: { ref: "main", sha: "def456", repo: { full_name: "someone/app" } },
						base: { repo: { full_name: "octo/app" } },
					}),
				);
				return;
			}
			if (request.url === "/repos/octo/app/pulls/31/reviews/5501") {
				response.end(
					JSON.stringify({
						body: "Keep the header row.",
						user: { login: "maintainer" },
						state: "CHANGES_REQUESTED",
					}),
				);
				return;
			}
			if (request.url === "/repos/octo/app/pulls/31/reviews/5501/comments?per_page=100") {
				response.end(
					JSON.stringify([
						{ path: "src/export.ts", line: 12, body: "This drops row 0." },
						{ path: "README.md", line: null, body: "Say so here too." },
					]),
				);
				return;
			}
			response.writeHead(404);
			response.end("{}");
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		api = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	});

	afterEach(async () => {
		await new Promise<void>((resolve) => server.close(() => resolve()));
	});

	it("says where the pull request stands and the branch it is opened from, and whether that is a fork's", async () => {
		expect(await getPullRequest("ghs_fake", "octo/app", 31, api)).toEqual({
			number: 31,
			title: "The export button does nothing",
			url: "https://github.com/octo/app/pull/31",
			state: "open",
			merged: false,
			headRef: "relay/fix-export",
			headSha: "abc123",
			sameRepository: true,
		});
		expect(await getPullRequest("ghs_fake", "octo/app", 32, api)).toMatchObject({
			state: "closed",
			merged: true,
			sameRepository: false,
		});
		expect(seen[0]).toBe("GET /repos/octo/app/pulls/31 Bearer ghs_fake");
	});

	it("reads the review's words and its comments on lines", async () => {
		expect(await getPullRequestReview("ghs_fake", "octo/app", 31, 5501, api)).toEqual({
			body: "Keep the header row.",
			author: "maintainer",
			state: "CHANGES_REQUESTED",
		});
		expect(await listReviewComments("ghs_fake", "octo/app", 31, 5501, api)).toEqual([
			{ path: "src/export.ts", line: 12, body: "This drops row 0." },
			{ path: "README.md", body: "Say so here too." },
		]);
	});
});
