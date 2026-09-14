import { readFileSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { newRunId, RunEventLog } from "../src/events.js";
import { createPullRequest, getIssue, listOpenIssuesWithLabel, resolveGitHubToken } from "../src/github.js";
import { pullRequestBody, pullRequestTitle } from "../src/publish.js";
import { formatDuration } from "../src/report.js";
import type { Task } from "../src/types.js";
import { scratch } from "./helpers.js";

type Handler = (request: IncomingMessage, body: string, response: ServerResponse) => void;

function json(response: ServerResponse, status: number, data: unknown) {
	response.writeHead(status, { "Content-Type": "application/json" });
	response.end(JSON.stringify(data));
}

describe("GitHub client", () => {
	let server: Server;
	let api: string;
	let handler: Handler;
	const seen: Array<{ method: string; url: string; body: string; authorization?: string }> = [];

	beforeEach(async () => {
		seen.length = 0;
		server = createServer((request, response) => {
			let body = "";
			request.on("data", (chunk) => {
				body += chunk;
			});
			request.on("end", () => {
				seen.push({
					method: request.method ?? "",
					url: request.url ?? "",
					body,
					authorization: request.headers.authorization,
				});
				handler(request, body, response);
			});
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		api = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	});

	afterEach(async () => {
		await new Promise<void>((resolve) => server.close(() => resolve()));
	});

	it("reads one issue with its body and labels, and refuses a pull request", async () => {
		handler = (request, _body, response) => {
			if (request.url?.endsWith("/9")) {
				json(response, 200, { number: 9, title: "A PR", body: null, html_url: "u9", labels: [], pull_request: {} });
				return;
			}
			json(response, 200, {
				number: 42,
				title: "Session expiry is a minute early",
				body: "Steps to reproduce",
				html_url: "https://github.com/acme/app/issues/42",
				labels: [{ name: "priority:high" }, "bug"],
			});
		};

		expect(await getIssue("tok", "acme/app", 42, api)).toEqual({
			number: 42,
			title: "Session expiry is a minute early",
			body: "Steps to reproduce",
			url: "https://github.com/acme/app/issues/42",
			labels: ["priority:high", "bug"],
		});
		expect(seen[0]?.authorization).toBe("Bearer tok");
		await expect(getIssue("tok", "acme/app", 9, api)).rejects.toThrow("is a pull request");
	});

	it("pages through the open issues with a label, oldest first, leaving pull requests out", async () => {
		const issue = (number: number, extra: Record<string, unknown> = {}) => ({
			number,
			title: `Issue ${number}`,
			body: "",
			html_url: `u${number}`,
			labels: [{ name: "needs relay" }],
			...extra,
		});
		handler = (request, _body, response) => {
			const page = new URL(request.url ?? "", "http://x").searchParams.get("page");
			if (page === "1") {
				const items = Array.from({ length: 100 }, (_, index) => issue(index + 1));
				items[4] = issue(5, { pull_request: {} });
				json(response, 200, items);
			} else {
				json(response, 200, [issue(101)]);
			}
		};

		const issues = await listOpenIssuesWithLabel("tok", "acme/app", "needs relay", api);

		expect(issues).toHaveLength(100);
		expect(issues.some((item) => item.number === 5)).toBe(false);
		expect(issues.at(-1)?.number).toBe(101);
		const query = new URL(seen[0]?.url ?? "", "http://x").searchParams;
		expect(query.get("labels")).toBe("needs relay");
		expect(query.get("state")).toBe("open");
		expect(query.get("direction")).toBe("asc");
	});

	it("reuses an open pull request for the branch instead of opening a duplicate", async () => {
		handler = (request, _body, response) => {
			if (request.method === "GET") {
				json(response, 200, [{ number: 5, html_url: "https://github.com/acme/app/pull/5" }]);
				return;
			}
			json(response, 201, { number: 99, html_url: "never" });
		};

		const pull = await createPullRequest(
			"tok",
			"acme/app",
			{ title: "t", head: "relay/fix-it", base: "main", body: "b" },
			api,
		);

		expect(pull).toEqual({ number: 5, url: "https://github.com/acme/app/pull/5" });
		expect(seen.map((request) => request.method)).toEqual(["GET"]);
		expect(decodeURIComponent(seen[0]?.url ?? "")).toContain("head=acme:relay/fix-it");
	});

	it("opens a pull request when none exists and surfaces API errors", async () => {
		let posts = 0;
		handler = (request, _body, response) => {
			if (request.method === "GET") {
				json(response, 200, []);
				return;
			}
			posts++;
			if (posts === 1) {
				json(response, 201, { number: 7, html_url: "https://github.com/acme/app/pull/7" });
			} else {
				json(response, 422, { message: "Validation Failed" });
			}
		};
		const pull = { title: "t", head: "h", base: "main", body: "b" };

		expect(await createPullRequest("tok", "acme/app", pull, api)).toEqual({
			number: 7,
			url: "https://github.com/acme/app/pull/7",
		});
		await expect(createPullRequest("tok", "acme/app", pull, api)).rejects.toThrow("422");
		expect(JSON.parse(seen[1]?.body ?? "")).toEqual(pull);
	});
});

describe("resolveGitHubToken", () => {
	it("takes GH_TOKEN, then GITHUB_TOKEN, then GitHub CLI's token", async () => {
		const gh = async () => "from-gh";
		const none = async () => undefined;

		expect(await resolveGitHubToken({ GH_TOKEN: "a", GITHUB_TOKEN: "b" }, gh)).toEqual({
			token: "a",
			source: "GH_TOKEN",
		});
		expect(await resolveGitHubToken({ GITHUB_TOKEN: "b" }, gh)).toEqual({ token: "b", source: "GITHUB_TOKEN" });
		expect(await resolveGitHubToken({}, gh)).toEqual({ token: "from-gh", source: "gh" });
		expect(await resolveGitHubToken({}, none)).toBeUndefined();
	});
});

describe("pull request text", () => {
	const task: Task = {
		id: "t0003",
		slug: "fix-the-session-expiry-off-by-one",
		title: "Fix the session expiry off-by-one",
		brief: "Fix the session expiry off-by-one\n\nUsers are logged out a minute early.",
		source: { kind: "issue", repo: "acme/app", number: 42, url: "https://github.com/acme/app/issues/42" },
		priority: "high",
		seq: 3,
		status: "verified",
		attempts: 2,
		maxAttempts: 2,
		branch: "relay/fix-the-session-expiry-off-by-one",
		budgets: { turns: 80 },
		commit: "0123456789abcdef",
		createdAt: 0,
		updatedAt: 0,
		history: [
			{ attempt: 1, startedAt: 0, finishedAt: 125_000, outcome: "gate_failed", turns: 31 },
			{ attempt: 2, startedAt: 0, finishedAt: 1000, outcome: "interrupted" },
			{
				attempt: 2,
				startedAt: 0,
				finishedAt: 3_780_000,
				outcome: "verified",
				commit: "0123456789abcdef",
				turns: 12,
			},
		],
	};
	const context = {
		baseBranch: "origin/main",
		changedFiles: ["src/session.ts", "test/session.test.ts"],
		gates: [
			{ command: "npm test", exitCode: 0, timedOut: false, durationMs: 42_000 },
			{ command: "npm run lint | tee lint.log", exitCode: 0, timedOut: false, durationMs: 3_000 },
		],
	};

	it("titles with the task title, is the task's report, and closes the issue it came from", () => {
		const body = pullRequestBody(task, context, "acme/app");

		expect(pullRequestTitle(task)).toBe("Fix the session expiry off-by-one");
		expect(body.startsWith("# Fix the session expiry off-by-one\n")).toBe(true);
		expect(body).toContain("| Status | verified |");
		expect(body).toContain("Closes #42.");
		expect(body.endsWith("Opened by `relay queue`. Nothing was merged; review before merging.\n")).toBe(true);
		expect(pullRequestBody(task, context, "someone/else")).toContain("Closes acme/app#42.");
	});

	it("lists the gates the supervisor ran, every counted attempt, and the changed files", () => {
		const body = pullRequestBody(task, context, "acme/app");

		expect(body).toContain("The supervisor ran each command in a clean checkout of commit 0123456789ab:");
		expect(body).toContain("| `npm test` | passed | 42s |");
		expect(body).toContain("| `npm run lint \\| tee lint.log` | passed | 3s |");
		expect(body).toContain("| 1 | gate failed | 31 | - | 2m 5s |");
		expect(body).toContain("| 2 | verified | 12 | - | 1h 3m |");
		expect(body).toContain("- `src/session.ts`\n- `test/session.test.ts`");
		expect(body).not.toContain("interrupted");
	});

	it("formats durations", () => {
		expect(formatDuration(0)).toBe("0s");
		expect(formatDuration(59_400)).toBe("59s");
		expect(formatDuration(61_000)).toBe("1m 1s");
		expect(formatDuration(7_260_000)).toBe("2h 1m");
	});
});

describe("run events", () => {
	let dir: string;

	beforeEach(() => {
		dir = scratch("run-events-");
	});

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	it("names a run by when it started", () => {
		expect(newRunId(Date.parse("2026-09-15T07:30:05.123Z"))).toMatch(/^20260915T073005Z-[0-9a-f]{4}$/u);
	});

	it("appends one JSON line per event, stamped with the time and the run", async () => {
		const log = new RunEventLog(join(dir, "runs", "r1"), "r1", () => Date.parse("2026-09-15T07:30:00.000Z"));

		await log.append({ type: "run.started", model: "faux/model" });
		await log.append({ type: "task.parked", taskId: "t0001", reason: "upstream t0000 parked" });

		const lines = readFileSync(log.file, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as unknown);
		expect(lines).toEqual([
			{ ts: "2026-09-15T07:30:00.000Z", run: "r1", type: "run.started", model: "faux/model" },
			{
				ts: "2026-09-15T07:30:00.000Z",
				run: "r1",
				type: "task.parked",
				taskId: "t0001",
				reason: "upstream t0000 parked",
			},
		]);
	});
});
