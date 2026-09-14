import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	createPullRequest,
	DeviceLoginError,
	envGitHubToken,
	fetchViewer,
	fileCredentialHelper,
	type GitHubEndpoints,
	listOpenIssues,
	listRepositories,
	pollDeviceToken,
	requestDeviceCode,
} from "../src/onboarding/github.js";
import { formatDuration, pullRequestBody, pullRequestTitle } from "../src/onboarding/publish.js";
import type { Task } from "../src/types.js";

type Handler = (request: IncomingMessage, body: string, response: ServerResponse) => void;

function json(response: ServerResponse, status: number, data: unknown, headers: Record<string, string> = {}) {
	response.writeHead(status, { "Content-Type": "application/json", ...headers });
	response.end(JSON.stringify(data));
}

describe("GitHub client", () => {
	let server: Server;
	let endpoints: GitHubEndpoints;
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
		const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
		endpoints = { api: base, web: base };
	});

	afterEach(async () => {
		await new Promise<void>((resolve) => server.close(() => resolve()));
	});

	it("completes device login through pending and slow_down responses", async () => {
		const tokenResponses = [
			{ error: "authorization_pending" },
			{ error: "slow_down", interval: 7 },
			{ access_token: "gho_ok" },
		];
		handler = (request, _body, response) => {
			if (request.url === "/login/device/code") {
				json(response, 200, {
					device_code: "dc-1",
					user_code: "WDJB-MJHT",
					verification_uri: "https://github.com/login/device",
					interval: 5,
					expires_in: 900,
				});
				return;
			}
			json(response, 200, tokenResponses.shift());
		};
		const waits: number[] = [];

		const device = await requestDeviceCode("client-123", ["repo", "read:org"], endpoints);
		const token = await pollDeviceToken("client-123", device, {
			endpoints,
			wait: async (ms) => {
				waits.push(ms);
			},
		});

		expect(device.userCode).toBe("WDJB-MJHT");
		expect(seen[0].body).toContain("scope=repo+read%3Aorg");
		expect(token).toBe("gho_ok");
		expect(waits).toEqual([5000, 5000, 7000]);
	});

	it.each([
		["expired_token", "expired"],
		["access_denied", "denied"],
		["incorrect_client_credentials", "failed"],
	])("maps %s to a %s device login error", async (error, code) => {
		handler = (_request, _body, response) => json(response, 200, { error });
		const device = {
			deviceCode: "dc",
			userCode: "X",
			verificationUri: "u",
			intervalSeconds: 1,
			expiresInSeconds: 60,
		};

		const failure = await pollDeviceToken("client", device, { endpoints, wait: async () => {} }).catch(
			(caught: unknown) => caught,
		);

		expect(failure).toBeInstanceOf(DeviceLoginError);
		expect((failure as DeviceLoginError).code).toBe(code);
	});

	it("reads the viewer and its classic scopes", async () => {
		handler = (_request, _body, response) =>
			json(response, 200, { login: "octocat", name: null }, { "x-oauth-scopes": "repo, read:org" });

		const viewer = await fetchViewer("tok", endpoints);

		expect(viewer).toEqual({ login: "octocat", name: undefined, scopes: ["repo", "read:org"] });
		expect(seen[0].authorization).toBe("Bearer tok");
	});

	it("pages through repositories, drops archived ones, and sorts by last push", async () => {
		const repo = (index: number, pushed: string, extra: Record<string, unknown> = {}) => ({
			full_name: `acme/repo-${index}`,
			private: index % 2 === 0,
			archived: false,
			language: "TypeScript",
			description: null,
			pushed_at: pushed,
			default_branch: "main",
			open_issues_count: index,
			permissions: { push: true },
			...extra,
		});
		handler = (request, _body, response) => {
			const page = new URL(request.url ?? "", "http://x").searchParams.get("page");
			if (page === "1") {
				const items = Array.from({ length: 100 }, (_, index) =>
					repo(index, `2026-01-${String((index % 28) + 1).padStart(2, "0")}`),
				);
				items[3] = repo(3, "2026-09-01", { archived: true });
				json(response, 200, items);
			} else {
				json(response, 200, [repo(100, "2026-09-13")]);
			}
		};

		const repos = await listRepositories("tok", endpoints);

		expect(seen.map((request) => new URL(request.url, "http://x").searchParams.get("page"))).toEqual(["1", "2"]);
		expect(repos).toHaveLength(100);
		expect(repos[0].fullName).toBe("acme/repo-100");
		expect(repos.some((item) => item.fullName === "acme/repo-3")).toBe(false);
	});

	it("lists issues without pull requests", async () => {
		handler = (_request, _body, response) =>
			json(response, 200, [
				{ number: 1, title: "Bug", labels: [{ name: "bug" }], comments: 2, updated_at: "t", html_url: "u1" },
				{ number: 2, title: "PR", labels: [], comments: 0, updated_at: "t", html_url: "u2", pull_request: {} },
			]);

		const issues = await listOpenIssues("tok", "acme/app", endpoints);

		expect(issues).toEqual([{ number: 1, title: "Bug", labels: ["bug"], comments: 2, updatedAt: "t", url: "u1" }]);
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
			{ title: "t", head: "supervisor/t0001", base: "main", body: "b" },
			endpoints,
		);

		expect(pull).toEqual({ number: 5, url: "https://github.com/acme/app/pull/5" });
		expect(seen.map((request) => request.method)).toEqual(["GET"]);
		expect(decodeURIComponent(seen[0].url)).toContain("head=acme:supervisor/t0001");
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

		expect(await createPullRequest("tok", "acme/app", pull, endpoints)).toEqual({
			number: 7,
			url: "https://github.com/acme/app/pull/7",
		});
		await expect(createPullRequest("tok", "acme/app", pull, endpoints)).rejects.toThrow("422");
		expect(JSON.parse(seen[1].body)).toEqual(pull);
	});
});

describe("GitHub credentials", () => {
	it("prefers RELAY_GITHUB_TOKEN, then GH_TOKEN, then GITHUB_TOKEN", () => {
		expect(envGitHubToken({ GITHUB_TOKEN: "c", GH_TOKEN: "b", RELAY_GITHUB_TOKEN: "a" })).toBe("a");
		expect(envGitHubToken({ GITHUB_TOKEN: "c", GH_TOKEN: "b" })).toBe("b");
		expect(envGitHubToken({ GITHUB_TOKEN: "c" })).toBe("c");
		expect(envGitHubToken({})).toBeUndefined();
	});

	it("builds a credential helper git can use without the token in config", () => {
		const dir = mkdtempSync(join(tmpdir(), "cred-o'brien "));
		try {
			const tokenFile = join(dir, "token");
			writeFileSync(tokenFile, "ghp_secret\n");
			execFileSync("git", ["init", "-q", dir]);
			execFileSync("git", ["-C", dir, "config", "credential.helper", ""]);
			execFileSync("git", ["-C", dir, "config", "--add", "credential.helper", fileCredentialHelper(tokenFile)]);

			const filled = execFileSync("git", ["-C", dir, "credential", "fill"], {
				input: "protocol=https\nhost=github.com\n\n",
				encoding: "utf8",
				env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
			});

			expect(filled).toContain("username=x-access-token");
			expect(filled).toContain("password=ghp_secret");
			expect(execFileSync("git", ["-C", dir, "config", "--list", "--local"], { encoding: "utf8" })).not.toContain(
				"ghp_secret",
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("pull request text", () => {
	const task: Task = {
		id: "t0003",
		prompt: "Fix the session expiry off-by-one\n\nUsers are logged out a minute early.",
		gates: [],
		status: "done",
		attempts: 2,
		maxAttempts: 4,
		branch: "supervisor/t0003",
		createdAt: 0,
		updatedAt: 0,
		history: [
			{ attempt: 1, startedAt: 0, finishedAt: 125_000, outcome: "gate_failed" },
			{ attempt: 2, startedAt: 0, finishedAt: 1000, outcome: "interrupted" },
			{ attempt: 2, startedAt: 0, finishedAt: 3_780_000, outcome: "passed" },
		],
	};

	it("titles with the first line and lists gates and counted attempts", () => {
		const body = pullRequestBody(task, ["pnpm run test", "pnpm run lint"]);

		expect(pullRequestTitle(task)).toBe("Fix the session expiry off-by-one");
		expect(body).toContain("- `pnpm run test`\n- `pnpm run lint`");
		expect(body).toContain("| 1 | gate failed | 2m 5s |");
		expect(body).toContain("| 2 | passed | 1h 3m |");
		expect(body).not.toContain("interrupted");
	});

	it("formats durations", () => {
		expect(formatDuration(0)).toBe("0s");
		expect(formatDuration(59_400)).toBe("59s");
		expect(formatDuration(61_000)).toBe("1m 1s");
		expect(formatDuration(7_260_000)).toBe("2h 1m");
	});
});
