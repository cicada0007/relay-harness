/**
 * K10 (founder, 1 Nov 2026): Relay opens every pull request as a draft, and marks it ready for review once L1 is
 * proven, that is once Relay's own checks passed on the commit it pushed. Real git in a scratch folder, a bare
 * repository playing GitHub's copy, and a fake GitHub API that records what it was asked.
 */

import { rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { markPullRequestReady } from "../src/github.js";
import { GitHubPublisher, provenL1 } from "../src/publish.js";
import type { GateResult, Task } from "../src/types.js";
import { git, initRepo, scratch } from "./helpers.js";

const passed: GateResult = { command: "pnpm test", exitCode: 0, timedOut: false, durationMs: 10 };
const failed: GateResult = { command: "pnpm lint", exitCode: 1, timedOut: false, durationMs: 10 };

describe("L1 is proven", () => {
	it("only when Relay's own checks ran and every one passed", () => {
		expect(provenL1([passed])).toBe(true);
		expect(provenL1([passed, failed])).toBe(false);
		expect(provenL1([{ ...passed, timedOut: true }])).toBe(false);
		expect(provenL1([])).toBe(false);
	});
});

describe("a pull request opens as a draft, and is ready once L1 is proven", () => {
	let root: string;
	let repo: string;
	let server: Server;
	let api: string;
	let draft: boolean;
	let refuseReady: boolean;
	const asked: Array<{ method: string; url: string; body: unknown }> = [];

	beforeEach(async () => {
		root = scratch("relay-draft-ready-");
		const origin = join(root, "origin.git");
		repo = join(root, "app");
		initRepo(repo);
		git(root, "init", "-q", "--bare", origin);
		git(repo, "remote", "add", "origin", origin);
		git(repo, "push", "-q", "origin", "main");
		git(repo, "checkout", "-q", "-b", "relay/upload-limits");
		writeFileSync(join(repo, "limit.ts"), "export const limit = 10;\n");
		git(repo, "add", "limit.ts");
		git(repo, "commit", "-q", "-m", "limit uploads");
		git(repo, "checkout", "-q", "main");
		asked.length = 0;
		draft = false;
		refuseReady = false;
		server = createServer((request: IncomingMessage, response: ServerResponse) => {
			let text = "";
			request.on("data", (chunk) => {
				text += chunk;
			});
			request.on("end", () => {
				const body = text ? JSON.parse(text) : undefined;
				asked.push({ method: request.method ?? "", url: request.url ?? "", body });
				const send = (status: number, data: unknown) => {
					response.writeHead(status, { "Content-Type": "application/json" });
					response.end(JSON.stringify(data));
				};
				if (request.method === "GET" && request.url?.startsWith("/repos/octo/app/pulls?")) return send(200, []);
				if (request.method === "POST" && request.url === "/repos/octo/app/pulls") {
					draft = body.draft === true;
					return send(201, { number: 231, html_url: "https://github.com/octo/app/pull/231" });
				}
				if (request.method === "GET" && request.url === "/repos/octo/app/pulls/231")
					return send(200, { node_id: "PR_231", draft, state: "open" });
				if (request.method === "POST" && request.url === "/graphql") {
					if (refuseReady) return send(200, { errors: [{ message: "not allowed" }] });
					draft = false;
					return send(200, { data: { markPullRequestReadyForReview: { pullRequest: { isDraft: false } } } });
				}
				send(404, {});
			});
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		api = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	});

	afterEach(async () => {
		await new Promise<void>((resolve) => server.close(() => resolve()));
		rmSync(root, { recursive: true, force: true });
	});

	const task = (workflowDraft = false): Task =>
		({
			id: "t0001",
			slug: "upload-limits",
			title: "Add rate limiting to uploads",
			brief: "Add rate limiting to uploads.",
			source: { kind: "text" },
			priority: "normal",
			seq: 1,
			status: "verified",
			attempts: 1,
			maxAttempts: 3,
			branch: "relay/upload-limits",
			budgets: { turns: 10 },
			history: [],
			createdAt: 0,
			updatedAt: 0,
			...(workflowDraft ? { workflow: { name: "w", run: "r", draft: true } } : {}),
		}) as Task;
	const context = (gates: GateResult[]) => ({ gates, baseBranch: "origin/main", changedFiles: ["limit.ts"] });
	const publisher = (options: { draft?: boolean } = {}) =>
		new GitHubPublisher({ repo, fullName: "octo/app", token: async () => "ghs_fake", api, ...options });
	const opened = () => asked.find((request) => request.method === "POST" && request.url === "/repos/octo/app/pulls");
	const markedReady = () => asked.some((request) => request.url === "/graphql");

	it("opens a draft, then marks it ready when Relay's checks passed", async () => {
		const answer = await publisher().publish(task(), context([passed]));
		expect((opened()?.body as { draft?: boolean }).draft).toBe(true);
		expect(markedReady()).toBe(true);
		expect(answer).toEqual({ number: 231, url: "https://github.com/octo/app/pull/231" });
		expect(draft).toBe(false);
	});

	it("keeps it a draft when no check of Relay's ran, or one failed", async () => {
		expect(await publisher().publish(task(), context([]))).toMatchObject({ number: 231, draft: true });
		expect(markedReady()).toBe(false);
		asked.length = 0;
		expect(await publisher().publish(task(), context([passed, failed]))).toMatchObject({ draft: true });
		expect(markedReady()).toBe(false);
	});

	it("keeps it a draft when the run (propose) or its workflow asks for drafts", async () => {
		expect(await publisher({ draft: true }).publish(task(), context([passed]))).toMatchObject({ draft: true });
		expect(await publisher().publish(task(true), context([passed]))).toMatchObject({ draft: true });
		expect(markedReady()).toBe(false);
	});

	it("still answers with the pull request, a draft, when GitHub refuses to mark it ready", async () => {
		refuseReady = true;
		expect(await publisher().publish(task(), context([passed]))).toEqual({
			number: 231,
			url: "https://github.com/octo/app/pull/231",
			draft: true,
		});
	});

	it("leaves a pull request that is already ready alone", async () => {
		draft = false;
		expect(await markPullRequestReady("ghs_fake", "octo/app", 231, api)).toBe(true);
		expect(markedReady()).toBe(false);
	});
});
