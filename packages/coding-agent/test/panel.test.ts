/**
 * `relay panel` (D-54): who gets in, what it reads from the files the engine writes, and that every change it makes
 * goes through the engine and into the audit log. The server runs for real on a loopback port against a scratch
 * queue home; nothing here touches this machine's config.
 */

import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { type ClientRequest, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Script } from "node:vm";
import { emptySetupRecord, HISTORY_FETCH_LOG, orderedTasks, QueueStore, writeSetupRecord } from "@relay/supervisor";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runInitCommand } from "../src/cli/init-command.js";
import { runQueueCommand } from "../src/cli/queue-command.js";
import { APP_NAME, ENV_AGENT_DIR } from "../src/config.js";
import { ANTHROPIC_SIGN_IN_REMOVED } from "../src/core/anthropic-subscription.js";
import { AuthStorage } from "../src/core/auth-storage.js";
import type { RemoteAgentControl } from "../src/core/fleet/remote.js";
import { ModelRegistry } from "../src/core/model-registry.js";
import { verifyBlueprint } from "../src/core/queue/blueprint-verify.js";
import type { DeviceLoginPorts } from "../src/core/relay-account/device-login.js";
import { relayAccountPath, saveRelayAccount } from "../src/core/relay-account/store.js";
import { SettingsManager } from "../src/core/settings-manager.js";
import {
	allowedHost,
	cookieValue,
	createPanelAccess,
	PANEL_COOKIE,
	sameOrigin,
	sameSecret,
} from "../src/panel/access.js";
import type {
	ControlCommandView,
	PanelBoard,
	PanelContractView,
	PanelExperiments,
	PanelFleet,
	PanelIndicators,
	PanelLearning,
	PanelModelsView,
	PanelOverview,
	PanelPolicies,
	PanelQueueDetail,
	PanelRelaySignOut,
	PanelRepoDetail,
	PanelRepoRow,
	PanelRunDetail,
	PanelRunsIndex,
	PanelRunTail,
	PanelSafety,
	PanelSettingsView,
	PanelSetup,
	PanelSuggestions,
	RelaySignInView,
	RepoCloneView,
	RepoJobView,
	VerifyJobView,
} from "../src/panel/api-types.js";
import { CliJobs, type CliJobView, type RelayCommandRunner } from "../src/panel/cli-jobs.js";
import { PANEL_CLIENT_JS } from "../src/panel/client-bundle.generated.js";
import { parseStudy, wilson } from "../src/panel/experiments.js";
import { FleetReader } from "../src/panel/fleet.js";
import { computeIndicators } from "../src/panel/indicators.js";
import { renderReport } from "../src/panel/markdown.js";
import { createPanelServer, type PanelServer } from "../src/panel/server.js";
import { listProviders, ProviderSignIns, RelaySignIn } from "../src/panel/setup.js";
import { computeSpend, PanelState, withRunTotal } from "../src/panel/state.js";
import { cacheRelayPlan } from "./utilities.js";

const RUN_ID = "20260917T090000Z-abcd";
const QUEUE_KEY = "local/tiny-1234abcd";

/**
 * `relay queue …` in this process, where a test can stand in for GitHub. The panel spawns its own entry point instead;
 * either way the command is the terminal's, and what it prints on failure is the job's last line.
 */
const inProcessRelay: RelayCommandRunner = async (args, cwd, line) => {
	const [command, ...rest] = args;
	if (command === "init") {
		// REPO-04's clone job, with every line where the page reads them.
		return runInitCommand(rest, { cwd, io: { out: line, err: line } });
	}
	if (command !== "queue") throw new Error(`These tests run relay queue and relay init, not relay ${command}.`);
	try {
		return await runQueueCommand(rest, cwd);
	} catch (error) {
		line(error instanceof Error ? error.message : String(error));
		return 1;
	}
};

interface Reply {
	status: number;
	headers: Record<string, string | string[] | undefined>;
	text: string;
}

function send(
	port: number,
	method: string,
	path: string,
	options: { headers?: Record<string, string>; body?: unknown } = {},
): Promise<Reply> {
	return new Promise((resolve, reject) => {
		const body = options.body === undefined ? undefined : JSON.stringify(options.body);
		const req = httpRequest(
			{
				host: "127.0.0.1",
				port,
				method,
				path,
				headers: {
					host: `127.0.0.1:${port}`,
					...(body === undefined ? {} : { "content-type": "application/json" }),
					...options.headers,
				},
			},
			(res) => {
				const chunks: Buffer[] = [];
				res.on("data", (chunk: Buffer) => chunks.push(chunk));
				res.on("end", () =>
					resolve({
						status: res.statusCode ?? 0,
						headers: res.headers,
						text: Buffer.concat(chunks).toString("utf8"),
					}),
				);
			},
		);
		req.on("error", reject);
		if (body !== undefined) req.write(body);
		req.end();
	});
}

interface StreamMessage {
	event: string;
	data: string;
	id?: string;
	/** When it arrived, in epoch milliseconds. */
	at: number;
}

interface OpenStream {
	status: number;
	messages: StreamMessage[];
	/** Resolves with the first message that matches, among those after the first `after` (all, by default). */
	next(match: (message: StreamMessage) => boolean, after?: number): Promise<StreamMessage>;
	close(): void;
}

/** Opens one of the panel's server-sent event streams and collects what it sends. */
function openStream(port: number, path: string, headers: Record<string, string> = {}): Promise<OpenStream> {
	return new Promise((resolve, reject) => {
		let request: ClientRequest | undefined;
		request = httpRequest(
			{ host: "127.0.0.1", port, method: "GET", path, headers: { host: `127.0.0.1:${port}`, ...headers } },
			(res) => {
				const messages: StreamMessage[] = [];
				const waiters: Array<() => void> = [];
				let buffer = "";
				res.setEncoding("utf8");
				res.on("data", (chunk: string) => {
					buffer += chunk;
					let end = buffer.indexOf("\n\n");
					while (end >= 0) {
						const frame = buffer.slice(0, end);
						buffer = buffer.slice(end + 2);
						end = buffer.indexOf("\n\n");
						const fields = new Map<string, string>();
						for (const row of frame.split("\n")) {
							const colon = row.indexOf(":");
							if (colon > 0) fields.set(row.slice(0, colon), row.slice(colon + 1).trimStart());
						}
						const event = fields.get("event");
						if (!event) continue;
						messages.push({ event, data: fields.get("data") ?? "", id: fields.get("id"), at: Date.now() });
						for (const wake of waiters.splice(0)) wake();
					}
				});
				resolve({
					status: res.statusCode ?? 0,
					messages,
					next(match, after = 0) {
						return new Promise((found, timeout) => {
							const look = () => {
								const message = messages.slice(after).find(match);
								if (message) found(message);
								else waiters.push(look);
							};
							look();
							setTimeout(() => timeout(new Error(`No matching message on ${path}`)), 8000).unref();
						});
					},
					close: () => request?.destroy(),
				});
			},
		);
		request.on("error", (error) => {
			if ((error as NodeJS.ErrnoException).code !== "ECONNRESET") reject(error);
		});
		request.end();
	});
}

async function until(check: () => boolean, timeoutMs = 3000): Promise<void> {
	const start = Date.now();
	while (!check()) {
		if (Date.now() - start > timeoutMs) throw new Error("Timed out waiting.");
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
}

describe("panel access", () => {
	it("derives the cookie from the token, compares secrets whole, and names only its own loopback host", () => {
		const access = createPanelAccess("token-1");
		expect(access.session).not.toContain("token-1");
		expect(createPanelAccess("token-1").session).toBe(access.session);
		expect(sameSecret("token-1", "token-1")).toBe(true);
		expect(sameSecret("token-2", "token-1")).toBe(false);
		expect(sameSecret(undefined, "token-1")).toBe(false);
		expect(cookieValue(`a=1; ${PANEL_COOKIE}=abc%3D; b=2`, PANEL_COOKIE)).toBe("abc=");
		expect(allowedHost("127.0.0.1:4417", 4417)).toBe(true);
		expect(allowedHost("localhost:4417", 4417)).toBe(true);
		expect(allowedHost("evil.example:4417", 4417)).toBe(false);
		expect(allowedHost("127.0.0.1:4418", 4417)).toBe(false);
		expect(sameOrigin("http://127.0.0.1:4417", "127.0.0.1:4417")).toBe(true);
		expect(sameOrigin("http://evil.example", "127.0.0.1:4417")).toBe(false);
		expect(sameOrigin(undefined, "127.0.0.1:4417")).toBe(false);
	});
});

describe("panel reports", () => {
	it("shows a report's HTML as text, keeps only safe links, and never loads an image", () => {
		const html = renderReport(
			"# Report\n\n<script>alert(1)</script>\n\n[bad](javascript:alert(1)) [good](https://github.com/x) ![pixel](http://tracker.example/p.png)\n\n| a | b |\n| - | - |\n| 1 | 2 |",
		);
		expect(html).not.toContain("<script");
		expect(html).toContain("&lt;script&gt;");
		expect(html).not.toContain("javascript:");
		expect(html).toContain('<a href="https://github.com/x" rel="noreferrer noopener" target="_blank">good</a>');
		expect(html).not.toContain("<img");
		expect(html).not.toContain("tracker.example");
		expect(html).toContain("<table>");
	});
});

describe("panel spend", () => {
	it("sums worker and Decider spend by day, repository and model, and ignores what is older than 30 days", () => {
		const now = Date.parse("2026-09-17T12:00:00Z");
		const queue = { name: "tiny" } as Parameters<typeof computeSpend>[0][number]["queue"];
		const spend = computeSpend(
			[
				{
					queue,
					events: [
						{ ts: "2026-09-17T09:00:00Z", type: "run.started", model: "p/default" },
						{
							ts: "2026-09-17T09:00:01Z",
							type: "route.assigned",
							taskId: "t1",
							model: "p/worker",
							decider: "p/decider",
							costUsd: 0.1,
						},
						{ ts: "2026-09-17T09:10:00Z", type: "attempt.finished", taskId: "t1", costUsd: 1.5 },
						{ ts: "2026-09-12T09:10:00Z", type: "attempt.finished", taskId: "t2", costUsd: 2 },
						{ ts: "2026-07-01T09:10:00Z", type: "attempt.finished", taskId: "t3", costUsd: 100 },
						{ ts: "2026-09-17T09:20:00Z", type: "run.finished", costUsd: 99 },
					],
				},
			],
			now,
		);
		expect(spend.todayUsd).toBeCloseTo(1.6);
		expect(spend.weekUsd).toBeCloseTo(3.6);
		expect(spend.monthUsd).toBeCloseTo(3.6);
		expect(spend.byModel).toEqual({ "p/decider": 0.1, "p/worker": 1.5, "p/default": 2 });
		expect(spend.byRepo).toEqual({ tiny: 3.6 });
		expect(spend.daily).toHaveLength(30);
		expect(spend.daily.at(-1)).toEqual({ day: "2026-09-17", usd: 1.6 });
	});

	it("counts a run's total when its log itemizes nothing, as runs logged before attempt costs did", () => {
		const now = Date.parse("2026-09-17T12:00:00Z");
		const queue = { name: "old" } as Parameters<typeof computeSpend>[0][number]["queue"];
		const legacy = withRunTotal([
			{ ts: "2026-09-14T09:00:00Z", type: "run.started", model: "p/old" },
			{ ts: "2026-09-14T09:05:00Z", type: "attempt.progress", taskId: "t1", costUsd: 5 },
			{ ts: "2026-09-14T09:10:00Z", type: "run.finished", costUsd: 2.25 },
		]);
		const itemized = withRunTotal([
			{ ts: "2026-09-15T09:00:00Z", type: "run.started", model: "p/new" },
			{ ts: "2026-09-15T09:10:00Z", type: "attempt.finished", taskId: "t2", costUsd: 0.5 },
			{ ts: "2026-09-15T09:20:00Z", type: "run.finished", costUsd: 0.5 },
		]);
		const stopped = withRunTotal([{ ts: "2026-09-16T09:00:00Z", type: "run.started", model: "p/new" }]);

		expect(itemized.map((event) => event.type)).not.toContain("run.cost");
		expect(stopped).toHaveLength(1);
		const spend = computeSpend([{ queue, events: [...legacy, ...itemized, ...stopped] }], now);
		expect(spend.monthUsd).toBeCloseTo(2.75);
		expect(spend.byModel).toEqual({ "p/old": 2.25, "p/new": 0.5 });
	});
});

describe("panel setup", () => {
	it("lists model providers only, no longer offers the Claude sign-in, and tells a machine that still has it", () => {
		const signedOut = AuthStorage.inMemory({
			linear: { type: "oauth", access: "a", refresh: "r", expires: Date.now() + 60_000 },
		});
		const providers = listProviders({ authStorage: signedOut, modelRegistry: ModelRegistry.inMemory(signedOut) });
		expect(providers.map((provider) => provider.id)).not.toContain("linear");
		// The page offers a sign-in on every recommended row; the removed Claude sign-in is not one of them.
		expect(providers.filter((provider) => provider.recommended).map((provider) => provider.id)).toEqual([
			"openai-codex",
			"github-copilot",
		]);
		expect(providers.find((provider) => provider.id === "anthropic")?.notice).toBeUndefined();

		const withKey = AuthStorage.inMemory({ anthropic: { type: "api_key", key: "test-anthropic-key" } });
		const keyed = listProviders({ authStorage: withKey, modelRegistry: ModelRegistry.inMemory(withKey) });
		expect(keyed.find((provider) => provider.id === "anthropic")).toMatchObject({ connected: true, via: "key" });
		expect(keyed.find((provider) => provider.id === "anthropic")?.notice).toBeUndefined();

		const signedIn = AuthStorage.inMemory({
			anthropic: { type: "oauth", access: "a", refresh: "r", expires: Date.now() + 60_000 },
		});
		const connected = listProviders({ authStorage: signedIn, modelRegistry: ModelRegistry.inMemory(signedIn) });
		const anthropic = connected.find((provider) => provider.id === "anthropic");
		expect(anthropic).toMatchObject({ connected: true, via: "subscription", recommended: false });
		// A sign-in left over from before 0.6.103 (the startup migration deletes it) carries no notice of its own.
		expect(anthropic?.notice).toBeUndefined();
	});

	it("refuses to start the removed Claude sign-in", () => {
		const signIns = new ProviderSignIns(AuthStorage.inMemory(), () => {});
		expect(() => signIns.start("anthropic")).toThrow(ANTHROPIC_SIGN_IN_REMOVED);
	});
});

describe("relay panel server", () => {
	let root: string;
	let home: string;
	let repo: string;
	let panel: PanelServer;
	let port: number;
	let cookie: string;
	let previousAgentDir: string | undefined;
	const access = createPanelAccess("test-token");
	const remoteCalls: string[] = [];
	// What GitHub says about pushing, for the contract's result (REPO-12): never the real one.
	let pushAnswer: boolean | undefined = true;
	const pushAsked: string[] = [];
	const remoteAgent: RemoteAgentControl = {
		start: async (dir) => {
			remoteCalls.push(`start ${dir}`);
			return { pid: 4242, logFile: join(dir, "remote.log") };
		},
		stop: async (dir) => {
			remoteCalls.push(`stop ${dir}`);
			return undefined;
		},
	};

	const writes = (extra: Record<string, string> = {}) => ({ cookie, origin: `http://127.0.0.1:${port}`, ...extra });
	const api = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
		const reply = await send(port, method, `/api/${path}`, {
			headers: method === "GET" ? { cookie } : writes(),
			body,
		});
		if (reply.status !== 200) throw new Error(`${method} ${path}: ${reply.status} ${reply.text}`);
		return JSON.parse(reply.text) as T;
	};

	beforeEach(async () => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "relay-panel-")));
		previousAgentDir = process.env[ENV_AGENT_DIR];
		process.env[ENV_AGENT_DIR] = join(root, "agent");
		home = join(root, "agent", "supervisor");
		repo = join(root, "tiny");
		mkdirSync(repo, { recursive: true });
		const dir = join(home, QUEUE_KEY);
		const store = await QueueStore.init(dir, {
			repo: { owner: "local", name: "tiny-1234abcd", path: repo },
			baseBranch: "main",
		});
		await store.addTask({ title: "Add a health route", brief: "Add a health route" });
		await store.addTask({ title: "Left mid-attempt", brief: "Left mid-attempt" });
		await store.update("t0002", (task) => {
			task.status = "running";
			task.attempts = 0;
		});
		const at = (minute: number) => `2026-09-17T09:${String(minute).padStart(2, "0")}:00.000Z`;
		const events = [
			{ ts: at(0), run: RUN_ID, type: "run.started", model: "p/worker", base: "origin/main", sandboxChecks: false },
			{
				ts: at(1),
				run: RUN_ID,
				type: "attempt.started",
				taskId: "t0002",
				attempt: 1,
				branch: "relay/left-mid-attempt",
				model: "p/worker",
			},
			{
				ts: at(2),
				run: RUN_ID,
				type: "attempt.progress",
				taskId: "t0002",
				attempt: 1,
				turn: 1,
				costUsd: 0.2,
				toolCalls: 1,
			},
			{
				ts: at(3),
				run: RUN_ID,
				type: "attempt.progress",
				taskId: "t0002",
				attempt: 1,
				turn: 2,
				costUsd: 0.4,
				toolCalls: 2,
			},
			{
				ts: at(4),
				run: RUN_ID,
				type: "run.finished",
				verified: 0,
				parked: 0,
				retried: 0,
				interrupted: 1,
				costUsd: 0.4,
				stopReason: "stopped",
			},
		];
		mkdirSync(join(dir, "runs", RUN_ID), { recursive: true });
		writeFileSync(
			join(dir, "runs", RUN_ID, "events.jsonl"),
			`${events.map((event) => JSON.stringify(event)).join("\n")}\n`,
		);
		mkdirSync(join(dir, "reports"), { recursive: true });
		writeFileSync(
			join(dir, "reports", `2026-09-17-run-${RUN_ID}.md`),
			"# Run report\n\n<img src=x onerror=alert(1)>\n",
		);

		const authStorage = AuthStorage.inMemory();
		panel = createPanelServer({
			access,
			state: new PanelState(home),
			setup: {
				authStorage,
				modelRegistry: ModelRegistry.inMemory(authStorage),
				settingsManager: SettingsManager.inMemory(),
				env: {},
			},
			agentDir: join(root, "agent"),
			auditFile: join(root, "agent", "audit.jsonl"),
			relaySignIn: new RelaySignIn(fakeDevicePorts()),
			cliJobs: new CliJobs(inProcessRelay),
			github: { history: async () => ({ ok: false, reason: "No GitHub in tests." }) },
			fleet: new FleetReader(new PanelState(home), join(root, "agent"), async () => []),
			remoteAgent,
			// REPO-05: setup's model pass is stubbed, so adding a repository never reaches a real provider.
			setupAdvisor: () => ({ proposeCommands: async () => [], proposeFix: async () => undefined }),
			push: {
				token: async () => ({ token: "tok" }),
				canPush: async (_token, fullName) => {
					pushAsked.push(fullName);
					return pushAnswer;
				},
			},
		});
		remoteCalls.length = 0;
		pushAsked.length = 0;
		pushAnswer = true;
		port = await panel.listen(0);
		const login = await send(port, "GET", "/login?token=test-token");
		const setCookie = login.headers["set-cookie"];
		cookie = String(Array.isArray(setCookie) ? setCookie[0] : setCookie).split(";")[0] ?? "";
	});

	afterEach(async () => {
		await panel.close();
		if (previousAgentDir === undefined) delete process.env[ENV_AGENT_DIR];
		else process.env[ENV_AGENT_DIR] = previousAgentDir;
		rmSync(root, { recursive: true, force: true });
	});

	it("keeps a browser out until it opens the printed link, and answers only on its own loopback name", async () => {
		expect((await send(port, "GET", "/")).status).toBe(401);
		expect((await send(port, "GET", "/api/overview")).status).toBe(401);
		expect((await send(port, "GET", "/assets/panel.js")).status).toBe(401);
		expect((await send(port, "GET", "/login?token=wrong")).status).toBe(403);

		const login = await send(port, "GET", "/login?token=test-token");
		expect(login.status).toBe(303);
		expect(String(login.headers["set-cookie"])).toContain("HttpOnly; SameSite=Strict");
		expect(cookie.startsWith(`${PANEL_COOKIE}=`)).toBe(true);

		const page = await send(port, "GET", "/", { headers: { cookie } });
		expect(page.status).toBe(200);
		expect(page.headers["content-security-policy"]).toContain("default-src 'none'");
		expect(page.headers["x-frame-options"]).toBe("DENY");
		expect((await send(port, "GET", "/assets/panel.js", { headers: { cookie } })).status).toBe(200);

		const rebound = await send(port, "GET", "/api/overview", { headers: { cookie, host: `evil.example:${port}` } });
		expect(rebound.status).toBe(421);
	});

	it("refuses a change that does not come from its own page", async () => {
		const noOrigin = await send(port, "POST", `/api/queues/${QUEUE_KEY}/pause`, { headers: { cookie }, body: {} });
		expect(noOrigin.status).toBe(403);
		const otherOrigin = await send(port, "POST", `/api/queues/${QUEUE_KEY}/pause`, {
			headers: { cookie, origin: "http://evil.example" },
			body: {},
		});
		expect(otherOrigin.status).toBe(403);
		expect((await api<PanelQueueDetail>("GET", `queues/${QUEUE_KEY}`)).queue.paused).toBeUndefined();
	});

	it("reads the queue, its runs, the stopped attempt and the report from the engine's files", async () => {
		const detail = await api<PanelQueueDetail>("GET", `queues/${QUEUE_KEY}`);
		expect(detail.queue).toMatchObject({
			key: QUEUE_KEY,
			name: "tiny",
			counts: { queued: 1, running: 1 },
			blueprint: false,
		});
		expect(detail.tasks.map((task) => [task.id, task.status, task.stopped ?? false])).toEqual([
			["t0001", "queued", false],
			["t0002", "running", true],
		]);
		expect(detail.runs).toEqual([
			expect.objectContaining({ id: RUN_ID, costUsd: 0.4, stopReason: "stopped", report: true }),
		]);

		const overview = await api<PanelOverview>("GET", "overview");
		expect(overview.running).toEqual([]);
		expect(overview.stopped.map((entry) => entry.task.id)).toEqual(["t0002"]);

		const run = await api<PanelRunDetail>("GET", `queues/${QUEUE_KEY}/runs/${RUN_ID}`);
		expect(run.queueName).toBe("tiny");
		expect(run.events.map((event) => event.type)).toEqual([
			"run.started",
			"attempt.started",
			"attempt.progress",
			"attempt.progress",
			"run.finished",
		]);
		expect(run.next).toBe(5);
		expect(run.reportHtml).toContain("&lt;img");
		expect(run.reportHtml).not.toContain("<img");
		const later = await api<PanelRunDetail>("GET", `queues/${QUEUE_KEY}/runs/${RUN_ID}?from=3`);
		expect(later.events.map((event) => event.type)).toEqual(["attempt.progress", "run.finished"]);

		expect((await send(port, "GET", "/api/queues/local/..%2F..%2Fetc", { headers: { cookie } })).status).toBe(404);
		expect((await send(port, "GET", `/api/queues/${QUEUE_KEY}/runs/..%2Fx`, { headers: { cookie } })).status).toBe(
			404,
		);
	});

	it("refuses every live stream without the session, and a queue or run it does not hold", async () => {
		const streams = [
			"/api/stream",
			`/api/queues/${QUEUE_KEY}/stream`,
			`/api/queues/${QUEUE_KEY}/runs/${RUN_ID}/stream`,
		];
		for (const path of streams) {
			expect((await send(port, "GET", path)).status).toBe(401);
			expect((await send(port, "GET", path, { headers: { cookie: `${PANEL_COOKIE}=forged` } })).status).toBe(401);
			expect((await send(port, "GET", path, { headers: { cookie, host: `evil.example:${port}` } })).status).toBe(
				421,
			);
		}
		expect((await send(port, "GET", "/api/queues/local/nope/stream", { headers: { cookie } })).status).toBe(404);
		expect(
			(
				await send(port, "GET", `/api/queues/${QUEUE_KEY}/runs/20260101T000000Z-none/stream`, {
					headers: { cookie },
				})
			).status,
		).toBe(404);
		expect(
			(await send(port, "GET", `/api/queues/${QUEUE_KEY}/runs/..%2F..%2Fx/stream`, { headers: { cookie } })).status,
		).toBe(404);
		expect(panel.openStreams()).toBe(0);
	});

	it("pushes a run's appended records within two seconds, as its GET would answer them", async () => {
		const file = join(home, QUEUE_KEY, "runs", RUN_ID, "events.jsonl");
		const stream = await openStream(port, `/api/queues/${QUEUE_KEY}/runs/${RUN_ID}/stream?from=5`, { cookie });
		expect(stream.status).toBe(200);
		// It starts with the run as it stands: nothing new, and the report the page may not have yet.
		const first = JSON.parse((await stream.next((message) => message.event === "records")).data) as PanelRunTail;
		expect(first).toEqual({
			...(await api<PanelRunDetail>("GET", `queues/${QUEUE_KEY}/runs/${RUN_ID}?from=5`)),
			from: 5,
		});
		expect(first).toMatchObject({ from: 5, next: 5, events: [], state: "finished" });
		expect(panel.openStreams()).toBe(1);

		const written = Date.now();
		appendFileSync(
			file,
			`${JSON.stringify({ ts: "2026-09-17T09:05:00.000Z", type: "review.final", costUsd: 0.05, summary: "Looks right" })}\n`,
		);
		const arrived = await stream.next(
			(message) => message.event === "records" && message.data.includes("review.final"),
		);
		expect(arrived.at - written).toBeLessThan(2000);
		const tail = JSON.parse(arrived.data) as PanelRunTail;
		expect(tail).toMatchObject({ from: 5, next: 6, events: [{ type: "review.final", summary: "Looks right" }] });
		// The report came once; it is not sent again with each record.
		expect(tail.reportHtml).toBeUndefined();
		// The id names the log's generation and its record count, for a browser that reconnects.
		expect(arrived.id).toBe("0.6");
		expect(tail.run.costUsd).toBe(0.4);

		// A log that starts over comes whole, from 0.
		writeFileSync(file, `${JSON.stringify({ ts: "2026-09-17T10:00:00.000Z", type: "run.started", model: "p/x" })}\n`);
		const reset = JSON.parse(
			(await stream.next((message) => message.event === "records" && message.data.includes('"from":0'))).data,
		) as PanelRunTail;
		expect(reset).toMatchObject({ from: 0, next: 1, events: [{ type: "run.started", model: "p/x" }] });
		// A browser that reconnects with an id from before the log started over gets it whole, not old indexes, even
		// once the new log is longer than the old one was.
		appendFileSync(
			file,
			[1, 2, 3, 4, 5, 6]
				.map((turn) => `${JSON.stringify({ ts: "2026-09-17T10:01:00.000Z", type: "attempt.progress", turn })}\n`)
				.join(""),
		);
		await stream.next((message) => message.event === "records" && message.data.includes('"next":7'));
		const again = await openStream(port, `/api/queues/${QUEUE_KEY}/runs/${RUN_ID}/stream?from=0`, {
			cookie,
			"last-event-id": "0.6",
		});
		const whole = JSON.parse((await again.next((message) => message.event === "records")).data) as PanelRunTail;
		expect(whole).toMatchObject({ from: 0, next: 7 });
		expect(whole.events.map((event) => event.type)).toEqual(["run.started", ...Array(6).fill("attempt.progress")]);
		again.close();

		// Closing the page ends the stream on the server too.
		stream.close();
		await until(() => panel.openStreams() === 0);
	});

	it("resumes a run's stream from the last record the browser saw", async () => {
		const stream = await openStream(port, `/api/queues/${QUEUE_KEY}/runs/${RUN_ID}/stream?from=0`, {
			cookie,
			"last-event-id": "0.3",
		});
		const first = JSON.parse((await stream.next((message) => message.event === "records")).data) as PanelRunTail;
		expect(first.from).toBe(3);
		expect(first.events.map((event) => event.type)).toEqual(["attempt.progress", "run.finished"]);
		stream.close();
	});

	it("pushes a queue's view and its commands when they change, as their GETs would answer them", async () => {
		const stream = await openStream(port, `/api/queues/${QUEUE_KEY}/stream`, { cookie });
		expect(stream.status).toBe(200);
		const first = await stream.next((message) => message.event === "queue");
		expect(JSON.parse(first.data)).toEqual(await api<PanelQueueDetail>("GET", `queues/${QUEUE_KEY}`));
		const control = await stream.next((message) => message.event === "control");
		expect(JSON.parse(control.data)).toEqual(await api("GET", `queues/${QUEUE_KEY}/control`));
		// Every stream also says that something changed, so a page holds one connection.
		await stream.next((message) => message.event === "change");

		const written = Date.now();
		await new QueueStore(join(home, QUEUE_KEY)).pause("lunch");
		const paused = await stream.next(
			(message) => message.event === "queue" && message.data.includes('"reason":"lunch"'),
			stream.messages.length,
		);
		expect(paused.at - written).toBeLessThan(2000);
		expect((JSON.parse(paused.data) as PanelQueueDetail).queue.paused?.reason).toBe("lunch");
		stream.close();
		await until(() => panel.openStreams() === 0);
	});

	it("changes the queue only through the engine, refuses what the engine refuses, and audits each change", async () => {
		const added = await api<{ id: string; priority: string }>("POST", `queues/${QUEUE_KEY}/tasks`, {
			text: "Document the API",
			priority: "high",
			turns: 20,
		});
		expect(added).toMatchObject({ id: "t0003", priority: "high" });
		expect(await api("POST", `queues/${QUEUE_KEY}/pause`, { reason: "lunch" })).toMatchObject({ reason: "lunch" });
		const refusedRun = await send(port, "POST", `/api/queues/${QUEUE_KEY}/run`, { headers: writes(), body: {} });
		expect(refusedRun.status).toBe(409);
		expect(await api("POST", `queues/${QUEUE_KEY}/resume`)).toEqual({ resumed: true });
		expect(await api("POST", `queues/${QUEUE_KEY}/tasks/t0001/priority`, { priority: "low" })).toMatchObject({
			priority: "low",
		});
		expect(await api("DELETE", `queues/${QUEUE_KEY}/tasks/t0001`)).toMatchObject({ status: "removed" });

		const retry = await send(port, "POST", `/api/queues/${QUEUE_KEY}/tasks/t0003/retry`, {
			headers: writes(),
			body: {},
		});
		expect(retry.status).toBe(400);
		expect(retry.text).toContain("only a task that was set aside can be retried");
		const running = await send(port, "DELETE", `/api/queues/${QUEUE_KEY}/tasks/t0002`, { headers: writes() });
		expect(running.status).toBe(400);
		expect(await api("POST", `queues/${QUEUE_KEY}/stop`)).toEqual({ pid: null });
		const badRepo = await send(port, "POST", "/api/repos", {
			headers: writes(),
			body: { path: join(root, "missing") },
		});
		expect(badRepo.status).toBe(400);
		expect(badRepo.text).toContain("is not a folder on this machine");

		const store = new QueueStore(join(home, QUEUE_KEY));
		const queue = await store.read();
		expect(queue.paused).toBeUndefined();
		expect(queue.tasks.map((task) => [task.id, task.status, task.priority])).toEqual([
			["t0001", "removed", "low"],
			["t0002", "running", "normal"],
			["t0003", "queued", "high"],
		]);

		const audit = await api<{ entries: Array<{ action: string; target?: string }>; intact: boolean }>("GET", "audit");
		expect(audit.intact).toBe(true);
		expect(audit.entries.map((entry) => entry.action).reverse()).toEqual([
			"task.add",
			"queue.pause",
			"queue.resume",
			"task.priority",
			"task.remove",
			"queue.stop",
		]);
		const lines = readFileSync(join(root, "agent", "audit.jsonl"), "utf8")
			.trim()
			.split("\n");
		writeFileSync(join(root, "agent", "audit.jsonl"), `${lines.slice(1).join("\n")}\n`);
		expect((await api<{ intact: boolean }>("GET", "audit")).intact).toBe(false);
	});

	it("offers first tasks from what setup found, and adds the one chosen with its brief, starting nothing (REPO-11)", async () => {
		await writeSetupRecord(join(home, QUEUE_KEY), {
			...emptySetupRecord("2026-09-19T10:00:00.000Z"),
			base: "main",
			unverified: [
				{
					field: "test",
					command: "npm test",
					reason: "exit 1, 1 passed, 1 failed",
					at: "2026-09-19T10:00:00.000Z",
					failing: [
						{
							suite: "cart",
							name: "takes the discount off once",
							file: "test/cart.test.js",
							message: "8.1 !== 9",
						},
					],
				},
			],
		});

		const view = await api<PanelSuggestions>("GET", `queues/${QUEUE_KEY}/suggestions`);

		expect(view.name).toBe(QUEUE_KEY);
		expect(view.suggestions.map((suggestion) => [suggestion.id, suggestion.title, suggestion.why])).toEqual([
			[
				"tests:npm test",
				"Fix the failing test in test/cart.test.js",
				"found during setup, failing under `npm test`",
			],
		]);
		expect(view.notes).toEqual(["open issues are not among these: origin is not a GitHub repository"]);

		const task = await api<{ id: string; title: string; brief: string; status: string; fixes?: unknown }>(
			"POST",
			`queues/${QUEUE_KEY}/suggestions`,
			{ id: "tests:npm test" },
		);

		expect(task).toMatchObject({ id: "t0003", title: "Fix the failing test in test/cart.test.js", status: "queued" });
		expect(task.brief).toContain("- takes the discount off once: 8.1 !== 9");
		expect(task.brief).toContain("Run `npm test` to check: the task is done when it passes as a whole.");
		// REPO-06: the task carries the command it is to make pass, as `relay queue suggest` adds it.
		expect(task.fixes).toEqual({ field: "test", command: "npm test" });
		const audit = await api<{ entries: Array<{ action: string; target?: string }> }>("GET", "audit");
		expect(audit.entries.map((entry) => [entry.action, entry.target])).toEqual([["task.add", `${QUEUE_KEY} t0003`]]);
		expect(remoteCalls).toEqual([]);
		// Once it is in the queue it is no longer offered, and a page still showing it is told so.
		const after = await api<PanelSuggestions>("GET", `queues/${QUEUE_KEY}/suggestions`);
		expect(after.suggestions).toEqual([]);
		expect(after.empty).toBe(
			`Nothing new to suggest for ${QUEUE_KEY}: everything found is left out (1 already in the queue).`,
		);
		const stale = await send(port, "POST", `/api/queues/${QUEUE_KEY}/suggestions`, {
			headers: writes(),
			body: { id: "tests:npm test" },
		});
		expect(stale.status).toBe(409);
		expect((await new QueueStore(join(home, QUEUE_KEY)).read()).tasks.map((each) => each.status)).toEqual([
			"queued",
			"running",
			"queued",
		]);
	});

	it("shows a queue's first task its contract, with only the gates verified here, and edits its brief (REPO-12)", async () => {
		// A second repository whose queue has one task and has never run: its first task.
		const firstRepo = join(root, "first");
		mkdirSync(join(firstRepo, ".relay"), { recursive: true });
		writeFileSync(join(firstRepo, ".relay", "blueprint.yaml"), 'lint:\n  - "true"\n');
		const firstDir = join(home, "local", "first-5678");
		const first = await QueueStore.init(firstDir, {
			repo: { owner: "local", name: "first-5678", path: firstRepo },
			baseBranch: "main",
		});
		await first.addTask({
			title: "Fix the failing test in test/cart.test.js",
			brief: "Fix the failing test in test/cart.test.js\n\nRun `npm test` to check.",
			fixes: { field: "test", command: "npm test" },
		});
		// Setup verified lint; `npm test` failed, so it is no gate, but it is what this task fixes.
		await writeSetupRecord(firstDir, {
			...emptySetupRecord("2026-09-19T10:00:00.000Z"),
			verified: [{ field: "lint", command: "true", at: "2026-09-19T10:00:00.000Z", how: "passed" }],
			unverified: [{ field: "test", command: "npm test", reason: "exit 1", at: "2026-09-19T10:00:00.000Z" }],
		});

		const view = await api<PanelContractView>("GET", "queues/local/first-5678/contract");

		expect(view.contract).toMatchObject({
			taskId: "t0001",
			attached: true,
			checkable: true,
			gates: ["true"],
			fixes: { field: "test", command: "npm test" },
			result: { kind: "branch", why: "origin is not a GitHub repository" },
			lifetime:
				"On Free, this run works while the panel is open. Closing the panel stops it and puts its task back in the queue.",
		});
		expect(view.contract?.rows).toEqual([
			{ label: "Task", value: "Fix the failing test in test/cart.test.js" },
			{
				label: "Done when",
				value: "`true` passes; `npm test` passes (this is what the task fixes); no changes to .git/**, .relay/blueprint.yaml, **/.env, **/.env.*, **/*.pem or **/*.key",
			},
			{ label: "Budget", value: "80 turns, which bind first; 12 h per attempt; no spend cap" },
			{ label: "Branch", value: "relay/fix-the-failing-test-in-test-cart-test" },
			{ label: "Result", value: "a branch only: origin is not a GitHub repository" },
		]);
		// Only the first task has one, and a queue that has run, or holds more than one task, has none.
		expect(await api<PanelContractView>("GET", "queues/local/first-5678/contract?task=t0002")).toEqual({});
		expect(await api<PanelContractView>("GET", `queues/${QUEUE_KEY}/contract`)).toEqual({});
		expect(pushAsked).toEqual([]);

		const edited = await api<{ brief: string; title: string; status: string }>(
			"POST",
			"queues/local/first-5678/tasks/t0001/brief",
			{ brief: "Fix the failing test in test/cart.test.js\n\nThe discount is taken twice in src/cart.js." },
		);
		expect(edited).toMatchObject({
			title: "Fix the failing test in test/cart.test.js",
			brief: "Fix the failing test in test/cart.test.js\n\nThe discount is taken twice in src/cart.js.",
			status: "queued",
		});
		const audit = await api<{ entries: Array<{ action: string; target?: string; detail?: unknown }> }>(
			"GET",
			"audit",
		);
		expect(audit.entries.map((entry) => [entry.action, entry.target])).toEqual([
			["task.brief", "local/first-5678 t0001"],
		]);
		// Reading and editing the contract started nothing.
		expect((await first.read()).tasks.map((task) => [task.status, task.attempts, task.history.length])).toEqual([
			["queued", 0, 0],
		]);
		// A task that has started keeps its brief.
		const running = await send(port, "POST", `/api/queues/${QUEUE_KEY}/tasks/t0002/brief`, {
			headers: writes(),
			body: { brief: "Something else" },
		});
		expect(running.status).toBe(400);
		expect(running.text).toContain("only a queued task's brief can change");
	});

	it("promises a pull request only when the person's token can push to the repository (REPO-12)", async () => {
		const githubRepo = join(root, "api");
		mkdirSync(join(githubRepo, ".relay"), { recursive: true });
		writeFileSync(join(githubRepo, ".relay", "blueprint.yaml"), 'test:\n  - "true"\n');
		const dir = join(home, "acme", "api");
		const queue = await QueueStore.init(dir, {
			repo: { owner: "acme", name: "api", path: githubRepo, github: "acme/api" },
			baseBranch: "main",
		});
		await queue.addTask({ title: "Add a health route", brief: "Add a health route" });

		const pushes = await api<PanelContractView>("GET", "queues/acme/api/contract");
		pushAnswer = false;
		const cannot = await api<PanelContractView>("GET", "queues/acme/api/contract");

		expect(pushes.contract?.rows.at(-1)).toEqual({ label: "Result", value: "a pull request on acme/api" });
		expect(cannot.contract?.rows.at(-1)).toEqual({
			label: "Result",
			value: "a branch only: your GitHub token cannot push to acme/api",
		});
		expect(pushAsked).toEqual(["acme/api", "acme/api"]);
	});

	it("offers no Run for a first task nothing on this machine can check (REPO-12, D-09)", async () => {
		const bare = join(root, "bare");
		mkdirSync(join(bare, ".relay"), { recursive: true });
		// Setup left every command out: none passed here.
		writeFileSync(join(bare, ".relay", "blueprint.yaml"), "runtime: node 22\n");
		const queue = await QueueStore.init(join(home, "local", "bare-9999"), {
			repo: { owner: "local", name: "bare-9999", path: bare },
			baseBranch: "main",
		});
		await queue.addTask({ title: "Write the changelog", brief: "Write the changelog" });

		const view = await api<PanelContractView>("GET", "queues/local/bare-9999/contract");

		expect(view.contract?.checkable).toBe(false);
		expect(view.contract?.rows[1]).toEqual({
			label: "Done when",
			value: "nothing on this machine can check it yet: no test, lint or build command passed here",
		});
	});

	it("pauses every queue with one brake", async () => {
		expect(await api("POST", "brakes/pause-all")).toEqual({ paused: 1 });
		expect((await api<PanelQueueDetail>("GET", `queues/${QUEUE_KEY}`)).queue.paused?.reason).toBe(
			"paused from the panel: pause all",
		);
		expect(await api("POST", "brakes/stop-all")).toEqual({ paused: 1, stopped: [] });
	});

	it("walks a Relay sign-in to the end and then counts the step as done", async () => {
		const before = await api<PanelSetup>("GET", "setup");
		expect(before.relay.signedIn).toBe(false);
		// Connecting a model can also be done by a key in the environment, so only the steps this test controls are pinned.
		expect(before.steps.map((step) => step.id)).toEqual(["connect", "model", "relay", "repo", "task", "run"]);
		expect(
			before.steps
				.filter((step) => step.id !== "connect" && step.id !== "model")
				.map((step) => [step.id, step.done]),
		).toEqual([
			["relay", false],
			["repo", true],
			["task", true],
			["run", true],
		]);
		expect(before.steps.find((step) => step.id === "relay")?.optional).toBe(true);

		expect((await api<RelaySignInView>("POST", "relay/sign-in")).phase).toBe("starting");
		let view = await api<RelaySignInView>("GET", "relay/sign-in");
		for (let tries = 0; tries < 50 && view.phase !== "linked" && view.phase !== "failed"; tries++) {
			await new Promise((resolve) => setTimeout(resolve, 10));
			view = await api<RelaySignInView>("GET", "relay/sign-in");
		}
		expect(view).toMatchObject({ phase: "linked", account: "octo" });

		const after = await api<PanelSetup>("GET", "setup");
		expect(after.relay).toMatchObject({ signedIn: true, githubLogin: "octo" });
		expect(after.steps.find((step) => step.id === "relay")?.done).toBe(true);
		/* The terminal's sign-out, not a second one: the fake server is asked to
		   revoke the token first, and the page is handed the same sentence. */
		const signedOut = await api<PanelRelaySignOut>("POST", "relay/sign-out");
		expect(signedOut).toMatchObject({ kind: "signed-out", revoked: true });
		expect(signedOut.message).toContain("revoked on the server");
		expect((await api<PanelSetup>("GET", "setup")).relay.signedIn).toBe(false);
	});

	it("reads every page of the control room from the engine's files, and says what it cannot measure", async () => {
		const indicators = await api<PanelIndicators>("GET", "indicators");
		expect(indicators.tiles.map((tile) => [tile.id, tile.status])).toEqual([
			["horizon", "not_measurable"],
			["unattended", "unavailable"],
			["learning", "not_measurable"],
			["cost", "unavailable"],
		]);
		expect(indicators.tiles.every((tile) => tile.counter.title.length > 0)).toBe(true);
		expect(indicators.tiles.find((tile) => tile.id === "horizon")?.value).toBeUndefined();

		const board = await api<PanelBoard>("GET", "board");
		expect(board.tasks.map((entry) => [entry.task.id, entry.task.status, entry.task.stopped ?? false])).toEqual([
			["t0001", "queued", false],
			["t0002", "running", true],
		]);

		const runs = await api<PanelRunsIndex>("GET", "runs");
		expect(runs.runs.map((run) => [run.id, run.state, run.models])).toEqual([[RUN_ID, "finished", ["p/worker"]]]);
		expect(runs.sessions).toEqual([]);

		const repos = await api<PanelRepoRow[]>("GET", "repos");
		expect(repos).toEqual([expect.objectContaining({ key: QUEUE_KEY, autonomy: "deliver", running: false })]);
		expect(repos[0]?.blueprint.state).toBe("missing");
		const repoDetail = await api<PanelRepoDetail>("GET", `repo/${QUEUE_KEY}`);
		expect(repoDetail.triggers.map((trigger) => [trigger.name, trigger.available])).toEqual([
			["Import issues by label", false],
			["Run on a schedule", false],
			["Run on failing CI", false],
			["Run on a pull request comment", false],
		]);
		expect((await send(port, "POST", `/api/repo/${QUEUE_KEY}/verify`, { headers: writes() })).status).toBe(400);

		const fleet = await api<PanelFleet>("GET", "fleet");
		expect(fleet.queueRuns).toEqual([]);
		expect(fleet.daemons).toEqual([]);
		expect(fleet.disk.map((place) => place.label)).toHaveLength(3);

		const models = await api<PanelModelsView>("GET", "models");
		expect(models.scoreboard).toEqual([]);
		expect(models.suitability.map((row) => row.row)).toContain("high-risk");

		const policies = await api<PanelPolicies>("GET", "policies");
		expect(policies.org).toEqual({});
		expect(policies.repos[0]?.effective.autonomy).toEqual({ value: "deliver", from: "default" });
		expect(policies.autonomyLevels.map((level) => [level.level, level.enforced])).toEqual([
			["observe", false],
			["propose", true],
			["deliver", true],
			["merge", false],
		]);

		const learning = await api<PanelLearning>("GET", "learning");
		expect(learning.ablation.status).toBe("not_measurable");
		expect(learning.entries).toEqual([]);
		const snapshotted = await api<PanelLearning>("POST", "learning/snapshot", { label: "before trying" });
		expect(snapshotted.snapshots.map((snapshot) => snapshot.label)).toEqual(["before trying"]);

		expect((await api<PanelExperiments>("GET", "experiments")).note).toContain("Settings");
		const bench = join(root, "bench", "study-1");
		mkdirSync(bench, { recursive: true });
		writeFileSync(join(bench, "results.jsonl"), benchRows());
		await api("PUT", "settings/bench", { benchDir: join(root, "bench") });
		const experiments = await api<PanelExperiments>("GET", "experiments");
		expect(
			experiments.studies.map((study) => [study.id, study.arms.map((arm) => [arm.arm, arm.resolved, arm.scored])]),
		).toEqual([
			[
				"study-1",
				[
					["off", 1, 10],
					["on", 9, 10],
				],
			],
		]);
		expect(experiments.studies[0]?.separated).toEqual([["off", "on"]]);
		expect(experiments.studies[0]?.rerun).toContain("--reps 1");

		const safety = await api<PanelSafety>("GET", "safety");
		expect(safety.highestAutonomy).toEqual([expect.objectContaining({ key: QUEUE_KEY, level: "deliver" })]);
		const settings = await api<PanelSettingsView>("GET", "settings");
		expect(settings.benchDir).toBe(join(root, "bench"));
		expect(settings.notifications.some((notification) => !notification.available)).toBe(true);
	});

	it("saves a blueprint with unknown fields as written and names them, and refuses a wrong type (D-64)", async () => {
		const path = join(repo, ".relay", "blueprint.yaml");
		const text = "# from a newer relay\nversion: 2\ntest: npm test\nscope:\n  owner: platform-team\n";

		const detail = await api<PanelRepoDetail>("PUT", `repo/${QUEUE_KEY}/blueprint`, { text });

		expect(readFileSync(path, "utf8")).toBe(text);
		expect(detail.blueprintError).toBeUndefined();
		expect(detail.commands?.test).toEqual(["npm test"]);
		expect(detail.blueprintWarning).toContain("is version 2, and this relay reads version 1");
		expect(detail.blueprintWarning).toContain('ignored the unknown field "scope.owner"');

		const wrongType = await send(port, "PUT", `/api/repo/${QUEUE_KEY}/blueprint`, {
			headers: writes(),
			body: { text: "version: 3\ntest: 3\n" },
		});
		expect(wrongType.status).toBe(400);
		expect((JSON.parse(wrongType.text) as { error: string }).error).toBe(
			'.relay/blueprint.yaml: "test" must be a string or a list of strings.',
		);
		expect(readFileSync(path, "utf8")).toBe(text);
	});

	it("moves, budgets, splits and cancels tasks, and reaches a live attempt only through its control channel", async () => {
		const third = await api<{ id: string }>("POST", `queues/${QUEUE_KEY}/tasks`, { text: "Write the changelog" });
		expect(third.id).toBe("t0003");
		await api("POST", `queues/${QUEUE_KEY}/tasks/t0003/move`, { before: "t0001" });
		const store = new QueueStore(join(home, QUEUE_KEY));
		expect(orderedTasks((await store.read()).tasks).map((task) => task.id)).toEqual(["t0003", "t0001", "t0002"]);

		expect(await api("POST", `queues/${QUEUE_KEY}/tasks/t0001/budget`, { turns: 30 })).toMatchObject({
			task: { budgets: { turns: 30 } },
		});
		// t0002 stopped mid-attempt: its budget is saved, and a message or cancel is refused, because no run would read it.
		expect(await api("POST", `queues/${QUEUE_KEY}/tasks/t0002/budget`, { turns: 90 })).not.toHaveProperty("command");
		const stoppedMessage = await send(port, "POST", `/api/queues/${QUEUE_KEY}/tasks/t0002/message`, {
			headers: writes(),
			body: { text: "hello" },
		});
		expect(stoppedMessage.status).toBe(409);
		expect(stoppedMessage.text).toContain("Start the run first");
		// A live run: this process stands in for it.
		writeFileSync(join(home, QUEUE_KEY, "supervisor.pid"), `${process.pid}\n`);
		const live = await api<{ command: { id: string; action: string } }>(
			"POST",
			`queues/${QUEUE_KEY}/tasks/t0002/budget`,
			{
				usd: 2,
			},
		);
		expect(live.command.action).toBe("budget");
		expect(
			(
				await api<{ command: { action: string } }>("POST", `queues/${QUEUE_KEY}/tasks/t0002/message`, {
					text: "use the fixture",
				})
			).command.action,
		).toBe("message");
		const notRunning = await send(port, "POST", `/api/queues/${QUEUE_KEY}/tasks/t0001/message`, {
			headers: writes(),
			body: { text: "hello" },
		});
		expect(notRunning.status).toBe(409);
		expect(
			(await api<{ command: { action: string } }>("POST", `queues/${QUEUE_KEY}/tasks/t0002/cancel`, {})).command
				.action,
		).toBe("cancel");

		const split = await api<{ tasks: Array<{ id: string; dependsOn?: string }> }>(
			"POST",
			`queues/${QUEUE_KEY}/tasks/t0003/split`,
			{
				parts: ["Collect the changes", "Write the entries"],
			},
		);
		expect(split.tasks.map((task) => [task.id, task.dependsOn])).toEqual([
			["t0004", undefined],
			["t0005", "t0004"],
		]);
		expect(await api("POST", `queues/${QUEUE_KEY}/tasks/t0001/cancel`, { note: "not needed" })).toMatchObject({
			task: { status: "removed" },
		});

		const control = await api<{ commands: ControlCommandView[] }>("GET", `queues/${QUEUE_KEY}/control`);
		expect(control.commands.map((command) => [command.action, command.taskId, command.appliedAt])).toEqual([
			["cancel", "t0002", undefined],
			["message", "t0002", undefined],
			["budget", "t0002", undefined],
		]);
		const queue = await store.read();
		expect(queue.tasks.find((task) => task.id === "t0002")?.status).toBe("running");
		expect(queue.tasks.find((task) => task.id === "t0003")).toMatchObject({ status: "removed" });
		expect(queue.tasks.find((task) => task.id === "t0003")?.removedReason).toContain("split into t0004, t0005");

		const audit = await api<{ entries: Array<{ action: string }> }>("GET", "audit");
		expect(audit.entries.map((entry) => entry.action).reverse()).toEqual([
			"task.add",
			"task.move",
			"task.budget",
			"task.budget",
			"task.budget",
			"task.message",
			"task.cancel",
			"task.split",
			"task.cancel",
		]);
	});

	it("holds budgets under the ceilings, and keeps a quarantined repository from running", async () => {
		await api("PUT", "policies/org", { maxTurnsPerTask: 50, autonomy: "propose" });
		const tooMany = await send(port, "POST", `/api/queues/${QUEUE_KEY}/tasks`, {
			headers: writes(),
			body: { text: "Big task", turns: 80 },
		});
		expect(tooMany.status).toBe(400);
		expect(tooMany.text).toContain("50");
		expect(await api("POST", `queues/${QUEUE_KEY}/tasks`, { text: "Small task", turns: 40 })).toMatchObject({
			budgets: { turns: 40 },
		});
		const merge = await send(port, "PUT", "/api/policies/org", { headers: writes(), body: { autonomy: "merge" } });
		expect(merge.status).toBe(400);
		const above = await send(port, "PUT", `/api/queues/${QUEUE_KEY}/policy`, {
			headers: writes(),
			body: { maxTurnsPerTask: 60 },
		});
		expect(above.status).toBe(400);
		expect(await api("PUT", `queues/${QUEUE_KEY}/policy`, { maxTurnsPerTask: 30 })).toEqual({
			policy: { maxTurnsPerTask: 30 },
		});
		const policies = await api<PanelPolicies>("GET", "policies");
		expect(policies.repos[0]?.effective.turns).toEqual({ org: 50, repo: 30, effective: 30, from: "repo" });
		expect(policies.repos[0]?.effective.autonomy).toEqual({ value: "propose", from: "org" });

		expect(await api("POST", "brakes/quarantine", { key: QUEUE_KEY, reason: "a leaked key" })).toMatchObject({
			stopped: null,
		});
		const run = await send(port, "POST", `/api/queues/${QUEUE_KEY}/run`, { headers: writes(), body: {} });
		expect(run.status).toBe(409);
		expect(run.text).toContain("quarantined");
		expect(
			(await send(port, "POST", `/api/queues/${QUEUE_KEY}/resume`, { headers: writes(), body: {} })).status,
		).toBe(400);
		expect(await api("DELETE", `queues/${QUEUE_KEY}/quarantine`)).toEqual({ lifted: true });
		const signOut = await send(port, "POST", "/api/brakes/sign-out", {
			headers: writes(),
			body: { provider: "nobody" },
		});
		expect(signOut.status).toBe(400);
		const audit = await api<{ entries: Array<{ action: string; detail?: Record<string, unknown> }> }>("GET", "audit");
		const orgChange = audit.entries.find((entry) => entry.action === "policy.org");
		expect(orgChange?.detail).toMatchObject({
			before: { version: 1 },
			after: { maxTurnsPerTask: 50, autonomy: "propose" },
		});
	});

	it("says a sign-out brake that could not be written to auth.json, instead of reporting it done", async () => {
		const has = vi.spyOn(AuthStorage.prototype, "has").mockReturnValue(true);
		const logout = vi
			.spyOn(AuthStorage.prototype, "logout")
			.mockReturnValue({ saved: false, error: new Error("EACCES: permission denied") });
		try {
			const signOut = await send(port, "POST", "/api/brakes/sign-out", {
				headers: writes(),
				body: { provider: "anthropic" },
			});
			expect(logout).toHaveBeenCalledWith("anthropic");
			expect(signOut.status).toBe(500);
			expect(signOut.text).toContain(
				"Relay couldn't remove the saved sign-in: EACCES: permission denied. It's signed out for this session only",
			);
		} finally {
			has.mockRestore();
			logout.mockRestore();
		}
	});

	it("holds a Free machine to one repository's queue, and answers the plan's refusal as 402 (D-63)", async () => {
		const other = await QueueStore.init(join(home, "acme", "other"), {
			repo: { owner: "acme", name: "other", path: join(root, "other"), github: "acme/other" },
			baseBranch: "main",
		});
		await other.addTask({ title: "Elsewhere", brief: "Elsewhere" });
		cacheRelayPlan(join(root, "agent"), "free");

		const add = await send(port, "POST", `/api/queues/${QUEUE_KEY}/tasks`, {
			headers: writes(),
			body: { text: "Document the API" },
		});
		expect(add.status).toBe(402);
		const { error } = JSON.parse(add.text) as { error: string };
		expect(error).toContain(
			"This plan works one repository's queue at a time, and acme/other (1 queued) has work in it.",
		);
		expect(error).toContain("Run `relay upgrade`");
		await other.update("t0001", (task) => {
			task.status = "running";
		});
		const run = await send(port, "POST", `/api/queues/${QUEUE_KEY}/run`, { headers: writes(), body: {} });
		expect(run.status).toBe(402);
		expect(run.text).toContain("acme/other (1 running) is being worked now.");
		expect((await new QueueStore(join(home, QUEUE_KEY)).read()).tasks).toHaveLength(2);

		cacheRelayPlan(join(root, "agent"), "pro");
		expect(await api("POST", `queues/${QUEUE_KEY}/tasks`, { text: "Document the API" })).toMatchObject({
			id: "t0003",
		});
	});

	it("imports `#123` by running `relay queue add '#123'`, held to the same plan (D-28, D-63)", async () => {
		const agentDir = join(root, "agent");
		const hub = join(root, "hub");
		execFileSync("git", ["init", "-q", "-b", "main", hub]);
		const git = (...args: string[]) => execFileSync("git", args, { cwd: hub, stdio: "pipe" });
		git("config", "user.name", "Test");
		git("config", "user.email", "test@example.com");
		writeFileSync(join(hub, "README.md"), "hub\n");
		git("add", "README.md");
		git("-c", "commit.gpgsign=false", "commit", "-q", "-m", "base");
		git("remote", "add", "origin", "https://github.com/acme/hub.git");
		const store = await QueueStore.init(join(home, "acme", "hub"), {
			repo: { owner: "acme", name: "hub", path: hub, github: "acme/hub" },
			baseBranch: "main",
		});
		const issueUrl = "https://api.github.com/repos/acme/hub/issues/123";
		const asked: string[] = [];
		vi.stubGlobal("fetch", async (input: string | URL | Request) => {
			asked.push(String(input));
			return String(input) === issueUrl
				? Response.json({
						number: 123,
						title: "Sessions expire an hour early",
						body: "Sign in, wait 59 minutes, reload.",
						html_url: "https://github.com/acme/hub/issues/123",
						labels: [{ name: "priority:high" }],
					})
				: new Response("{}", { status: 404 });
		});
		const previousToken = process.env.GH_TOKEN;
		process.env.GH_TOKEN = "test-token";
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		const finished = async (id: string): Promise<CliJobView> => {
			for (let tries = 0; tries < 200; tries++) {
				const job = await api<CliJobView>("GET", `jobs/${id}`);
				if (job.phase !== "working") return job;
				await new Promise((resolve) => setTimeout(resolve, 25));
			}
			throw new Error(`job ${id} did not finish`);
		};
		try {
			// On Free, with local/tiny's tasks waiting, the command refuses as it would in a terminal, before GitHub is asked.
			cacheRelayPlan(agentDir, "free");
			const refusedJob = await api<CliJobView>("POST", "queues/acme/hub/tasks", { text: " #123 " });
			expect(refusedJob.label).toBe("Import issue #123");
			const refusal = await finished(refusedJob.id);
			expect(refusal.phase).toBe("failed");
			expect(refusal.lines.at(-1)).toContain("local/tiny-1234abcd (1 running, 1 queued) has work in it.");
			expect(asked).toEqual([]);

			cacheRelayPlan(agentDir, "pro");
			const job = await api<CliJobView>("POST", "queues/acme/hub/tasks", { text: "#123" });
			expect(await finished(job.id)).toMatchObject({ phase: "done", exitCode: 0 });
			expect(asked).toEqual([issueUrl]);
			expect((await store.read()).tasks).toEqual([
				expect.objectContaining({
					id: "t0001",
					title: "Sessions expire an hour early",
					brief: "Sessions expire an hour early\n\nSign in, wait 59 minutes, reload.\n\nFrom https://github.com/acme/hub/issues/123",
					priority: "high",
					source: { kind: "issue", repo: "acme/hub", number: 123, url: "https://github.com/acme/hub/issues/123" },
				}),
			]);
		} finally {
			logSpy.mockRestore();
			vi.unstubAllGlobals();
			if (previousToken === undefined) delete process.env.GH_TOKEN;
			else process.env.GH_TOKEN = previousToken;
		}

		// A repository with no GitHub origin has no issues, and the text is not kept as a task instead.
		const local = await send(port, "POST", `/api/queues/${QUEUE_KEY}/tasks`, {
			headers: writes(),
			body: { text: "#123" },
		});
		expect(local.status).toBe(400);
		expect(local.text).toContain("no GitHub origin");
		expect((await new QueueStore(join(home, QUEUE_KEY)).read()).tasks).toHaveLength(2);
		const audit = await api<{
			entries: Array<{ action: string; target?: string; detail?: Record<string, unknown> }>;
		}>("GET", "audit");
		expect(audit.entries.map((entry) => [entry.action, entry.target, entry.detail])).toEqual([
			["queue.import", "acme/hub", { issue: 123 }],
			["queue.import", "acme/hub", { issue: 123 }],
		]);
	});

	it("turns remote sync and control on and off from Settings, through the CLI's function, and audits each", async () => {
		const agentDir = join(root, "agent");
		const before = await api<PanelSettingsView>("GET", "settings");
		expect(before.remote).toEqual({
			enabled: false,
			control: false,
			shareChats: false,
			server: "https://relayevals.com",
			signedIn: false,
			running: false,
			pendingAcks: 0,
		});
		const signedOut = await send(port, "PUT", "/api/settings/remote", { headers: writes(), body: { enabled: true } });
		expect(signedOut.status).toBe(400);
		expect(signedOut.text).toContain("not signed in to Relay");
		const empty = await send(port, "PUT", "/api/settings/remote", { headers: writes(), body: { enabled: "yes" } });
		expect(empty.status).toBe(400);
		expect(remoteCalls).toEqual([]);

		saveRelayAccount(
			{ server: "https://relay.test", producerId: "p1", token: "t", githubLogin: "octo", linkedAt: "" },
			relayAccountPath(agentDir),
		);
		const on = await api<PanelSettingsView>("PUT", "settings/remote", { enabled: true });
		expect(on.remote).toMatchObject({ enabled: true, control: false, signedIn: true, server: "https://relay.test" });
		const control = await api<PanelSettingsView>("PUT", "settings/remote", { control: true });
		expect(control.remote).toMatchObject({ enabled: true, control: true });
		const off = await api<PanelSettingsView>("PUT", "settings/remote", { enabled: false, control: false });
		expect(off.remote).toMatchObject({ enabled: false, control: false });
		expect(remoteCalls).toEqual([`start ${agentDir}`, `start ${agentDir}`, `stop ${agentDir}`]);
		expect(JSON.parse(readFileSync(join(agentDir, "remote.json"), "utf8"))).toEqual({
			version: 1,
			enabled: false,
			control: false,
		});

		const audit = await api<{ entries: Array<{ action: string; detail?: Record<string, unknown> }> }>("GET", "audit");
		expect(audit.entries.map((entry) => [entry.action, entry.detail]).reverse()).toEqual([
			["settings.remote", { before: { enabled: false, control: false }, after: { enabled: true, control: false } }],
			["settings.remote", { before: { enabled: true, control: false }, after: { enabled: true, control: true } }],
			["settings.remote", { before: { enabled: true, control: true }, after: { enabled: false, control: false } }],
		]);
	});

	it("exports the audit log as a download", async () => {
		await api("POST", `queues/${QUEUE_KEY}/pause`, { reason: 'lunch, then "review"' });
		const csv = await send(port, "GET", "/api/audit/export?format=csv", { headers: { cookie } });
		expect(csv.status).toBe(200);
		expect(String(csv.headers["content-disposition"])).toMatch(
			/^attachment; filename="relay-audit-\d{4}-\d{2}-\d{2}\.csv"$/,
		);
		const lines = csv.text.trim().split("\n");
		expect(lines[0]).toBe("at,actor,action,target,detail,hash");
		expect(lines[1]).toContain(",queue.pause,");
		expect(lines[1]).toContain('""review\\""');
		const jsonl = await send(port, "GET", "/api/audit/export?format=jsonl", { headers: { cookie } });
		expect(JSON.parse(jsonl.text.trim())).toMatchObject({ action: "queue.pause" });
		expect((await send(port, "GET", "/api/audit/export?format=csv")).status).toBe(401);
	});

	it("clones a public GitHub repository by its address as a job, then adds the clone as a folder (REPO-04)", async () => {
		// GitHub is a scratch folder of bare repositories, and git may use nothing but files.
		const remotes = join(root, "remotes");
		const work = gitRepo(join(root, "work"), {
			Makefile: makefile({ install: "true", test: "true", lint: "true", build: "true" }),
		});
		execFileSync("git", ["commit", "-q", "--allow-empty", "-m", "second"], { cwd: work });
		mkdirSync(join(remotes, "acme"), { recursive: true });
		execFileSync("git", ["clone", "-q", "--bare", work, join(remotes, "acme", "shop.git")]);
		const gitEnv = ["GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0", "GIT_ALLOW_PROTOCOL"] as const;
		const saved = gitEnv.map((name) => process.env[name]);
		Object.assign(process.env, {
			GIT_CONFIG_COUNT: "1",
			GIT_CONFIG_KEY_0: `url.file://${remotes}/.insteadOf`,
			GIT_CONFIG_VALUE_0: "https://github.com/",
			GIT_ALLOW_PROTOCOL: "file",
		});
		try {
			// What was typed is read before anything runs: a refusal answers at once and starts no job.
			for (const [repo, words] of [
				["https://user:ghp_secret123@github.com/acme/shop.git", "user name or a token"],
				["--upload-pack=touch pwned", 'cannot start with "-"'],
				["https://gitlab.com/acme/shop", "Only repositories on github.com"],
				[join(root, "work"), "folder on this machine"],
			] as const) {
				const refusal = await send(port, "POST", "/api/repos/clone", { headers: writes(), body: { repo } });
				expect(refusal.status, repo).toBe(400);
				expect((JSON.parse(refusal.text) as { error: string }).error, repo).toContain(words);
				expect(refusal.text, repo).not.toContain("secret123");
			}

			const started = await api<RepoCloneView>("POST", "repos/clone", { repo: "https://github.com/acme/shop.git" });
			const clone = join(root, "agent", "repos", "acme", "shop");
			expect(started).toMatchObject({ label: "Clone acme/shop", repo: "acme/shop", path: clone });
			let job: CliJobView = started;
			for (let tries = 0; tries < 400 && job.phase === "working"; tries++) {
				await new Promise((resolve) => setTimeout(resolve, 25));
				job = await api<CliJobView>("GET", `jobs/${started.id}`);
			}
			expect(job.phase).toBe("done");
			expect(job.lines).toContain(`cloned acme/shop into ${clone}`);
			expect(execFileSync("git", ["config", "remote.origin.url"], { cwd: clone, encoding: "utf8" }).trim()).toBe(
				"https://github.com/acme/shop.git",
			);
			const audit = await api<{ entries: Array<{ action: string; target?: string }> }>("GET", "audit");
			expect(audit.entries.map((entry) => [entry.action, entry.target])).toEqual([["repo.clone", "acme/shop"]]);

			// The page then adds the clone as a folder: the setup screen, as for any repository.
			const added = await api<RepoJobView>("POST", "repos", { path: clone });
			let setup = added;
			for (let tries = 0; tries < 400 && setup.phase === "working"; tries++) {
				await new Promise((resolve) => setTimeout(resolve, 25));
				setup = await api<RepoJobView>("GET", `repos/jobs/${added.id}`);
			}
			expect(setup.phase).toBe("done");
			expect(setup.setup.map((line) => line.state)).toEqual(["passed", "passed", "passed", "passed"]);

			// The history came in the background; nothing here waited for it.
			const log = join(clone, ".git", HISTORY_FETCH_LOG);
			for (let tries = 0; tries < 400 && !readFileSync(log, "utf8").includes("finished"); tries++) {
				await new Promise((resolve) => setTimeout(resolve, 25));
			}
			expect(readFileSync(log, "utf8")).toContain("git fetch --unshallow origin: finished");
		} finally {
			gitEnv.forEach((name, index) => {
				const value = saved[index];
				if (value === undefined) delete process.env[name];
				else process.env[name] = value;
			});
		}
	});

	it("adds a repository as the setup screen, and tries one edited command again in its line (REPO-03)", async () => {
		const shop = gitRepo(join(root, "shop"), {
			Makefile: makefile({
				install: "true",
				test: "true",
				lint: "@echo lint is broken on main; false",
				"lint-fixed": "true",
				build: "true",
			}),
		});
		const settled = async (id: string): Promise<RepoJobView> => {
			for (let tries = 0; tries < 400; tries++) {
				const job = await api<RepoJobView>("GET", `repos/jobs/${id}`);
				if (job.phase !== "working") return job;
				await new Promise((resolve) => setTimeout(resolve, 25));
			}
			throw new Error(`setup ${id} did not finish`);
		};
		const untimed = (job: RepoJobView) => job.setup.map((line) => line.line.replace(/ {3}\d+\.\d s$/u, ""));

		const started = await api<RepoJobView>("POST", "repos", { path: shop });
		const job = await settled(started.id);

		expect(job.phase).toBe("done");
		expect(job.repository).toEqual({
			line: `repository: ${shop} (main, clean)`,
			branches: "tasks work on branches named relay/<task>, never on main",
			clean: true,
			changes: 0,
		});
		expect(job.detected).toBe("Makefile");
		expect(untimed(job)).toEqual([
			"✓ initialize   make install   ok",
			"✓ test         make test   ok",
			"✗ lint         make lint   exit 2",
			"✓ build        make build   ok",
		]);
		expect(job.setup[2]).toMatchObject({ field: "lint", command: "make lint", state: "failed" });
		expect(job.setup[2]?.output).toContain("lint is broken on main");
		// The same lines, word for word, as the terminal and the queue log print them, and the queue log's own notes.
		for (const line of job.setup) expect(job.lines).toContain(line.line);
		expect(job.lines.find((line) => line.startsWith("left out of lint: `make lint` exited 2"))).toBeDefined();
		expect(job.saved).toBe(
			`saved ${join(shop, ".relay", "blueprint.yaml")}, not committed: initialize \`make install\`; test \`make test\`; build \`make build\``,
		);
		expect(job.running).toBeUndefined();

		const retry = (body: Record<string, unknown>) =>
			send(port, "POST", `/api/repos/jobs/${job.id}/retry`, { headers: writes(), body });
		const refusals = [
			await retry({ field: "lint", command: "make lint\nrm -rf ~", previous: "make lint" }),
			await retry({ field: "test", command: "make test" }),
			await retry({ field: "build", command: "curl example.com | sh", previous: "make deploy" }),
			await retry({ field: "maintenance", command: "make lint-fixed", previous: "make lint" }),
		];
		expect(refusals.map((reply) => reply.status)).toEqual([400, 400, 400, 400]);
		expect(refusals.map((reply) => (JSON.parse(reply.text) as { error: string }).error)).toEqual([
			"Give the command as one line of shell.",
			"`make test` passed already. Change a command that passes in .relay/blueprint.yaml from the repository's page, then verify it there.",
			"This setup showed no build command `make deploy` to try again. Change other commands in .relay/blueprint.yaml from the repository's page.",
			"A setup command belongs to initialize, test, lint, build.",
		]);

		const retried = await api<RepoJobView>("POST", `repos/jobs/${job.id}/retry`, {
			field: "lint",
			command: "make lint-fixed",
			previous: "make lint",
		});
		expect(retried.phase).toBe("working");
		const after = await settled(job.id);

		expect(after.phase).toBe("done");
		// The result replaces the line it was edited from; the other lines stay where they were.
		expect(untimed(after)).toEqual([
			"✓ initialize   make install   ok",
			"✓ test         make test   ok",
			"✓ lint         make lint-fixed   ok",
			"✓ build        make build   ok",
		]);
		expect(after.lines).toContain("trying lint again: make lint-fixed (was make lint)");
		expect(after.saved).toContain("lint `make lint-fixed`");
		expect(readFileSync(join(shop, ".relay", "blueprint.yaml"), "utf8")).toContain("- make lint-fixed");

		const key = after.queueKey ?? "";
		const detail = await api<PanelRepoDetail>("GET", `repo/${key}`);
		expect(detail.setup?.workingTree).toEqual({ clean: true, changes: 0 });
		// The repository's page keeps the latest line of each command, the edited one in place of the one it replaced.
		expect(detail.setup?.lines.map((line) => line.line.replace(/ {3}\d+\.\d s$/u, ""))).toEqual([
			"✓ initialize   make install   ok",
			"✓ test         make test   ok",
			"✓ build        make build   ok",
			"✓ lint         make lint-fixed   ok",
		]);
		expect(detail.setup?.notYetVerified).toEqual([]);
		// Saved and recorded in the same millisecond still reads as verified, not as changed since.
		expect(detail.blueprint.state).toBe("verified");

		// A command put off is not in the file, so the file stays verified, and the page says what is waiting.
		const recordFile = join(home, key, "setup.json");
		const record = JSON.parse(readFileSync(recordFile, "utf8")) as { notYetVerified: unknown[] };
		record.notYetVerified = [{ field: "build", command: "make dist", reason: "put off because setup ran long" }];
		writeFileSync(recordFile, JSON.stringify(record));
		const waiting = (await api<PanelRepoRow[]>("GET", "repos")).find((row) => row.key === key)?.blueprint;
		expect(waiting?.state).toBe("verified");
		expect(waiting?.note).toContain("Not yet verified here: build `make dist`. The next queue run tries it first.");
		const put = await api<PanelRepoDetail>("GET", `repo/${key}`);
		expect(put.setup?.notYetVerified.map((line) => [line.line, line.reason])).toEqual([
			["· build        make dist   not yet verified", "put off because setup ran long"],
		]);
		// A command changed in the file that has not passed here is no gate yet, so the file is not verified as written.
		const text = readFileSync(join(shop, ".relay", "blueprint.yaml"), "utf8").replace("- make test", "- make lint");
		const edited = await api<PanelRepoDetail>("PUT", `repo/${key}/blueprint`, { text });
		expect(edited.blueprint.state).toBe("stale");
		expect(edited.blueprint.note).toBe(
			"The blueprint has commands that have not passed on this machine. Not yet verified here: test `make lint`, build `make dist`. The next queue run tries them first.",
		);
		const audit = await api<{
			entries: Array<{ action: string; target?: string; detail?: Record<string, unknown> }>;
		}>("GET", "audit");
		expect(audit.entries.map((entry) => [entry.action, entry.target, entry.detail]).reverse()).toEqual([
			["repo.add", shop, undefined],
			["blueprint.retry", key, { field: "lint", command: "make lint-fixed", previous: "make lint" }],
			["blueprint.write", key, { bytes: text.length }],
		]);
	});

	it("offers once to commit the blueprint setup wrote, commits only that file, and never pushes (REPO-07)", async () => {
		const shop = gitRepo(join(root, "committing"), {
			Makefile: makefile({ install: "true", test: "true", build: "true" }),
		});
		const git = (...args: string[]) => execFileSync("git", args, { cwd: shop, encoding: "utf8" }).trim();
		git("config", "commit.gpgsign", "false");
		const origin = join(root, "committing-origin.git");
		execFileSync("git", ["init", "-q", "--bare", origin]);
		git("remote", "add", "origin", origin);
		git("push", "-q", "origin", "main");
		const pushed = git("rev-parse", "main");
		// Someone else's work in progress, staged and not: the commit must leave both alone.
		writeFileSync(join(shop, "staged.txt"), "mine\n");
		git("add", "staged.txt");
		const settled = async (id: string): Promise<RepoJobView> => {
			for (let tries = 0; tries < 400; tries++) {
				const job = await api<RepoJobView>("GET", `repos/jobs/${id}`);
				if (job.phase !== "working") return job;
				await new Promise((resolve) => setTimeout(resolve, 25));
			}
			throw new Error(`setup ${id} did not finish`);
		};

		const job = await settled((await api<RepoJobView>("POST", "repos", { path: shop })).id);

		expect(job.phase).toBe("done");
		expect(job.commitOffer).toMatchObject({ branch: "main", newFile: true });
		expect(job.commitOffer?.question).toBe(
			"Commit .relay/blueprint.yaml on main, so teammates and CI use the same commands? Only that file is committed, and nothing is pushed.",
		);
		expect(job.commitOffer?.diff).toContain("+version: 1");
		expect(job.commitOffer?.later).toBe(`Asked once. ${APP_NAME} blueprint commit commits it later.`);
		// A file changed since the offer was shown is shown again before anything is committed.
		const file = join(shop, ".relay", "blueprint.yaml");
		const written = readFileSync(file, "utf8");
		writeFileSync(file, `${written}# edited after the offer\n`);
		const stale = await send(port, "POST", `/api/repos/jobs/${job.id}/commit`, {
			headers: writes(),
			body: { commit: true },
		});
		expect(stale.status).toBe(400);
		expect(git("log", "-1", "--format=%s")).not.toBe("Add .relay/blueprint.yaml");
		const reshown = await api<RepoJobView>("GET", `repos/jobs/${job.id}`);
		expect(reshown.commitOffer?.diff).toContain("+# edited after the offer");
		// Put back, it differs from the change last shown, so it is shown once more before the answer below.
		writeFileSync(file, written);
		await send(port, "POST", `/api/repos/jobs/${job.id}/commit`, { headers: writes(), body: { commit: true } });
		const unclear = await send(port, "POST", `/api/repos/jobs/${job.id}/commit`, {
			headers: writes(),
			body: { commit: "yes" },
		});
		expect(unclear.status).toBe(400);

		const answered = await api<RepoJobView>("POST", `repos/jobs/${job.id}/commit`, { commit: true });

		expect(answered.commitOffer).toBeUndefined();
		expect(answered.commitAnswer).toMatchObject({ answer: "yes" });
		const commit = answered.commitAnswer?.commit ?? "";
		expect(answered.commitAnswer?.line).toBe(
			`committed .relay/blueprint.yaml on main as ${commit.slice(0, 10)}; nothing was pushed`,
		);
		expect(git("rev-parse", "HEAD")).toBe(commit);
		expect(git("show", "--name-only", "--format=%s", "HEAD").split("\n")).toEqual([
			"Add .relay/blueprint.yaml",
			"",
			".relay/blueprint.yaml",
		]);
		expect(git("diff", "--cached", "--name-only")).toBe("staged.txt");
		expect(git("ls-remote", origin, "refs/heads/main").split("\t")[0]).toBe(pushed);
		const key = answered.queueKey ?? "";
		const record = JSON.parse(readFileSync(join(home, key, "setup.json"), "utf8")) as {
			commitOffer?: { answer: string; commit?: string };
		};
		expect(record.commitOffer).toMatchObject({ answer: "yes", commit });

		// Answered once, it is not asked again: not on this job, and not when the repository is set up again.
		const again = await send(port, "POST", `/api/repos/jobs/${job.id}/commit`, {
			headers: writes(),
			body: { commit: true },
		});
		expect(again.status).toBe(400);
		const second = await settled((await api<RepoJobView>("POST", "repos", { path: shop })).id);
		expect(second.commitOffer).toBeUndefined();
		const audit = await api<{
			entries: Array<{ action: string; target?: string; detail?: Record<string, unknown> }>;
		}>("GET", "audit");
		expect(audit.entries.find((entry) => entry.action === "blueprint.commit")).toMatchObject({
			target: key,
			detail: { answer: "yes", commit },
		});
	});

	it("shows the last verification kept beside the queue once it is newer than the panel's own (REPO-07)", async () => {
		const kept = gitRepo(join(root, "kept"), { Makefile: makefile({ test: "true", lint: "false" }) });
		const queueDir = join(home, "acme", "kept");
		await QueueStore.init(queueDir, {
			repo: { owner: "acme", name: "kept", path: kept, github: "acme/kept" },
			baseBranch: "main",
		});
		mkdirSync(join(kept, ".relay"), { recursive: true });
		writeFileSync(join(kept, ".relay", "blueprint.yaml"), "test: make test\nbuild: make test\n");

		const started = await api<VerifyJobView>("POST", "repo/acme/kept/verify");
		let job = started;
		for (let tries = 0; tries < 400 && job.phase === "working"; tries++) {
			await new Promise((resolve) => setTimeout(resolve, 25));
			job = await api<VerifyJobView>("GET", `repos/verify/${started.id}`);
		}
		expect(job.phase).toBe("passed");
		expect((await api<PanelRepoDetail>("GET", "repo/acme/kept")).verify).toMatchObject({ id: started.id });

		// `relay blueprint verify` runs where the panel cannot see it, and fails: its result is what the page shows.
		writeFileSync(join(kept, ".relay", "blueprint.yaml"), "test: make test\nlint: make lint\n");
		const cli = await verifyBlueprint({ repoPath: kept, baseBranch: "main", queueDir });
		expect(cli.passed).toBe(false);

		const detail = await api<PanelRepoDetail>("GET", "repo/acme/kept");
		expect(detail.verify).toMatchObject({
			id: "setup.json",
			phase: "failed",
			kept: true,
			message: "make lint failed on main.",
		});
		expect(detail.verify?.steps.map((step) => step.line.replace(/ {3}\d+\.\d s$/u, ""))).toEqual([
			"✓ test         make test   ok",
			"✗ lint         make lint   exit 2",
		]);
	});

	it("names blueprint warnings in Verify now and on Policies, with a timed line and JUnit counts (D-64, REPO-03)", async () => {
		const junit = '<testsuite name="s"><testcase name="a"/><testcase name="b"/></testsuite>';
		const checked = gitRepo(join(root, "checked"), {
			"junit.sh": `mkdir -p out\nprintf '%s' '${junit}' > out/t.xml\n`,
		});
		await QueueStore.init(join(home, "acme", "checked"), {
			repo: { owner: "acme", name: "checked", path: checked, github: "acme/checked" },
			baseBranch: "main",
		});
		mkdirSync(join(checked, ".relay"), { recursive: true });
		writeFileSync(
			join(checked, ".relay", "blueprint.yaml"),
			"version: 2\ntest: sh junit.sh\njunit:\n  sh junit.sh: out/t.xml\n",
		);
		const warning =
			".relay/blueprint.yaml is version 2, and this relay reads version 1: it loaded the fields it knows. Update relay to read the file as it was written.";

		const started = await api<VerifyJobView>("POST", "repo/acme/checked/verify");
		let verify = started;
		for (let tries = 0; tries < 400 && verify.phase === "working"; tries++) {
			await new Promise((resolve) => setTimeout(resolve, 25));
			verify = await api<VerifyJobView>("GET", `repos/verify/${started.id}`);
		}

		expect(verify.phase).toBe("passed");
		expect(verify.warnings).toEqual([warning]);
		expect(verify.steps).toEqual([
			expect.objectContaining({ field: "test", command: "sh junit.sh", tests: { tests: 2, failed: 0, skipped: 0 } }),
		]);
		expect(verify.steps[0]?.line).toMatch(/^✓ test {9}sh junit\.sh {3}2 passed, 0 failed {3}\d+\.\d s$/u);

		const policies = await api<PanelPolicies>("GET", "policies");
		expect(policies.scope.find((row) => row.key === "acme/checked")).toMatchObject({ warning });
		expect(policies.scope.find((row) => row.key === QUEUE_KEY)).toBeUndefined();

		writeFileSync(join(checked, ".relay", "blueprint.yaml"), "tests: sh junit.sh\n");
		const refused = (await api<PanelPolicies>("GET", "policies")).scope.find((row) => row.key === "acme/checked");
		expect(refused).toMatchObject({ allow: [], deny: [] });
		expect(refused?.error).toContain('"tests" is not a field, and looks like a misspelling of "test"');
	});
});

function benchRows(): string {
	const row = (fields: Record<string, unknown>) =>
		JSON.stringify({ schema: "relay.bench.reliability/1", study_id: "study-1", ...fields });
	const runs = (arm: string, resolved: number) =>
		Array.from({ length: 10 }, (_, index) =>
			row({
				kind: "run",
				arm,
				status: "scored",
				resolved: index < resolved,
				task: { id: `task-${index}` },
				usage: { costTotal: 0.5 },
			}),
		);
	return `${[
		row({
			kind: "study.start",
			started_at: "2026-09-16T10:00:00Z",
			tasks: Array.from({ length: 10 }, (_, index) => ({ id: `task-${index}` })),
			reps: 1,
		}),
		...runs("on", 9),
		...runs("off", 1),
		"not json",
		row({ kind: "study.end", finished_at: "2026-09-16T11:00:00Z" }),
	].join("\n")}\n`;
}

describe("panel measurements", () => {
	it("puts a Wilson interval around a rate", () => {
		const interval = wilson(8, 10);
		expect(interval?.low).toBeCloseTo(0.4902, 3);
		expect(interval?.high).toBeCloseTo(0.9433, 3);
		expect(wilson(0, 0)).toBeUndefined();
		const study = parseStudy("/x/s/results.jsonl", benchRows());
		expect(study?.corrupt).toBe(1);
		expect(study?.tasks).toBe(10);
	});

	it("counts unattended merges and their reverts from GitHub, and cost per resolved task from the logs", async () => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "relay-indicators-")));
		try {
			const repo = join(root, "repo");
			mkdirSync(repo);
			const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
			git("init", "-q", "-b", "main");
			git("-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "base");
			git("branch", "relay/fix-it");
			const tip = git("rev-parse", "relay/fix-it");
			const now = Date.parse("2026-09-17T12:00:00Z");
			const day = 24 * 60 * 60 * 1000;
			const home = join(root, "supervisor");
			const dir = join(home, "octo", "app");
			const store = await QueueStore.init(dir, {
				repo: { owner: "octo", name: "app", path: repo, github: "octo/app" },
				baseBranch: "main",
			});
			await store.addTask({ title: "Fix it", brief: "Fix it" });
			await store.update("t0001", (task) => {
				task.status = "verified";
				task.branch = "relay/fix-it";
				task.finishedAt = now - day;
				task.pullRequest = { number: 7, url: "https://github.com/octo/app/pull/7" };
				task.route = {
					tier: "fast",
					row: "r",
					reviewAtDone: false,
					model: "p/fast",
					decider: "p/d",
					policyVersion: "v",
					routedAt: now - day,
				};
			});
			mkdirSync(join(dir, "runs", RUN_ID), { recursive: true });
			writeFileSync(
				join(dir, "runs", RUN_ID, "events.jsonl"),
				`${[
					{ ts: new Date(now - day).toISOString(), type: "run.started", model: "p/fast" },
					{ ts: new Date(now - day).toISOString(), type: "attempt.finished", taskId: "t0001", costUsd: 2 },
					{
						ts: new Date(now - day).toISOString(),
						type: "review.final",
						taskId: "t0001",
						decider: "p/d",
						costUsd: 1,
					},
					{ ts: new Date(now - day + 1000).toISOString(), type: "run.finished", costUsd: 3 },
				]
					.map((event) => JSON.stringify(event))
					.join("\n")}\n`,
			);
			const indicators = await computeIndicators({
				state: new PanelState(home),
				now,
				learningWrites: 3,
				github: {
					history: async () => ({
						ok: true,
						readAt: now,
						closed: [],
						merged: [
							{
								number: 7,
								url: "u7",
								title: "Fix it",
								headRef: "relay/fix-it",
								headSha: tip,
								mergeSha: "m7",
								mergedAt: now - day,
							},
							{
								number: 8,
								url: "u8",
								title: "A person's change",
								headRef: "feature",
								headSha: "abc",
								mergeSha: "m8",
								mergedAt: now - 2 * day,
							},
						],
						reverts: [{ sha: "r1", reverts: ["m7"], date: now - day / 2 }],
					}),
				},
			});
			const unattended = indicators.tiles.find((tile) => tile.id === "unattended");
			expect(unattended).toMatchObject({ status: "measured", value: 0.5, counter: { value: 0.5 } });
			const cost = indicators.tiles.find((tile) => tile.id === "cost");
			expect(cost).toMatchObject({ status: "measured", value: 3, counter: { value: 1 } });
			expect(cost?.breakdown).toEqual([{ label: "p/fast", value: 2, resolved: 1 }]);
			expect(cost?.series.at(-1)).toBe(3);
			expect(indicators.tiles.find((tile) => tile.id === "learning")?.counter.value).toBe(3);
			expect(indicators.tiles.find((tile) => tile.id === "horizon")?.counter).toMatchObject({ value: 0 });
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("panel browser code", () => {
	it("is one script with no imports, and matches its source", () => {
		expect(PANEL_CLIENT_JS.length).toBeGreaterThan(10_000);
		expect(() => new Script(PANEL_CLIENT_JS)).not.toThrow();
		expect(PANEL_CLIENT_JS).not.toMatch(/\bimport\s*\(/);
		const packageDir = dirname(dirname(fileURLToPath(import.meta.url)));
		expect(() =>
			execFileSync(process.execPath, [join(packageDir, "scripts", "bundle-panel.mjs"), "--check"], {
				cwd: packageDir,
				stdio: "pipe",
			}),
		).not.toThrow();
	});
});

function fakeDevicePorts(): DeviceLoginPorts {
	const answer = (status: number, body: unknown) =>
		new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
	return {
		env: { RELAY_SERVER: "https://relay.test" },
		now: Date.now,
		sleep: () => Promise.resolve(),
		fetch: (async (input: string | URL | Request) => {
			const url = String(input);
			if (url.endsWith("/api/device/challenge")) return answer(200, { nonce: "n1" });
			if (url.endsWith("/api/device/start")) {
				return answer(200, {
					device_code: "dc",
					user_code: "RLAY-TEST-CODE",
					verification_uri: "https://relay.test/device",
					expires_in: 600,
					interval: 1,
				});
			}
			if (url.endsWith("/api/device/token")) {
				return answer(200, { access_token: "tok", producer_id: "p1", github_login: "octo" });
			}
			if (url.endsWith("/api/cli/logout")) return answer(200, { revoked: true });
			return answer(404, {});
		}) as typeof fetch,
	};
}

/** A git repository on `main` with these files committed, for the setup and Verify tests. */
function gitRepo(path: string, files: Record<string, string>): string {
	mkdirSync(path, { recursive: true });
	const git = (...args: string[]) => execFileSync("git", args, { cwd: path, stdio: "pipe" });
	git("init", "-q", "-b", "main");
	git("config", "user.name", "Test");
	git("config", "user.email", "test@example.com");
	for (const [name, text] of Object.entries(files)) writeFileSync(join(path, name), text);
	git("add", ...Object.keys(files));
	git("-c", "commit.gpgsign=false", "commit", "-q", "-m", "base");
	return path;
}

function makefile(targets: Record<string, string>): string {
	return Object.entries(targets)
		.flatMap(([target, recipe]) => [`${target}:`, `\t${recipe}`, ""])
		.join("\n");
}
