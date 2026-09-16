/**
 * `relay panel` (D-54): who gets in, what it reads from the files the engine writes, and that every change it makes
 * goes through the engine and into the audit log. The server runs for real on a loopback port against a scratch
 * queue home; nothing here touches this machine's config.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Script } from "node:vm";
import { QueueStore } from "@relay/supervisor";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ENV_AGENT_DIR } from "../src/config.js";
import { AuthStorage } from "../src/core/auth-storage.js";
import { ModelRegistry } from "../src/core/model-registry.js";
import type { DeviceLoginPorts } from "../src/core/relay-account/device-login.js";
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
	PanelOverview,
	PanelQueueDetail,
	PanelRunDetail,
	PanelSetup,
	RelaySignInView,
} from "../src/panel/api-types.js";
import { PANEL_CLIENT_JS } from "../src/panel/client-bundle.generated.js";
import { renderReport } from "../src/panel/markdown.js";
import { createPanelServer, type PanelServer } from "../src/panel/server.js";
import { listProviders, RelaySignIn } from "../src/panel/setup.js";
import { computeSpend, PanelState } from "../src/panel/state.js";

const RUN_ID = "20260917T090000Z-abcd";
const QUEUE_KEY = "local/tiny-1234abcd";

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
});

describe("panel setup", () => {
	it("lists model providers only, and says what an Anthropic subscription costs before and after signing in", () => {
		const signedOut = AuthStorage.inMemory({
			linear: { type: "oauth", access: "a", refresh: "r", expires: Date.now() + 60_000 },
		});
		const providers = listProviders({ authStorage: signedOut, modelRegistry: ModelRegistry.inMemory(signedOut) });
		expect(providers.map((provider) => provider.id)).not.toContain("linear");
		const anthropic = providers.find((provider) => provider.id === "anthropic");
		expect(anthropic).toMatchObject({ connected: false, recommended: true });
		expect(anthropic?.notice).toContain("billed per token");
		expect(anthropic?.notice).not.toContain("is active");

		const signedIn = AuthStorage.inMemory({
			anthropic: { type: "oauth", access: "a", refresh: "r", expires: Date.now() + 60_000 },
		});
		const connected = listProviders({ authStorage: signedIn, modelRegistry: ModelRegistry.inMemory(signedIn) });
		expect(connected.find((provider) => provider.id === "anthropic")).toMatchObject({
			connected: true,
			via: "subscription",
		});
		expect(connected.find((provider) => provider.id === "anthropic")?.notice).toContain("is active");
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
			auditFile: join(root, "agent", "audit.jsonl"),
			relaySignIn: new RelaySignIn(fakeDevicePorts()),
		});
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
		expect(retry.text).toContain("only a parked task can be retried");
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
		expect(await api("POST", "relay/sign-out")).toEqual({ kind: "signed-out" });
		expect((await api<PanelSetup>("GET", "setup")).relay.signedIn).toBe(false);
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
			return answer(404, {});
		}) as typeof fetch,
	};
}
