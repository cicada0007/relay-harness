/**
 * D-97 on the panel: a queue's page lists its workflows and their last runs, and the Learning page shows a proposed
 * change to one as one line with Keep and Forget, as a held lesson is (D-90). Off, none of it is there and the routes
 * answer 404. A real panel server on loopback over a scratch queue; the pages are the panel's own served script.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { QueueStore } from "@relay/supervisor";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ENV_AGENT_DIR } from "../src/config.js";
import { AuthStorage } from "../src/core/auth-storage.js";
import { ModelRegistry } from "../src/core/model-registry.js";
import { SettingsManager } from "../src/core/settings-manager.js";
import { workflowSha256 } from "../src/core/workflows/format.js";
import { appendWorkflowRun } from "../src/core/workflows/history.js";
import { WORKFLOWS_ENV } from "../src/core/workflows/switch.js";
import { templateText } from "../src/core/workflows/templates.js";
import { createPanelAccess } from "../src/panel/access.js";
import type { PanelLearning, PanelQueueDetail } from "../src/panel/api-types.js";
import { FleetReader } from "../src/panel/fleet.js";
import { createPanelServer, type PanelServer } from "../src/panel/server.js";
import { PanelState } from "../src/panel/state.js";
import { paintPanel, type StubElement } from "./panel-headless.js";
import { cacheRelayPlan } from "./utilities.js";

const QUEUE_KEY = "local/app-1234abcd";

interface Reply {
	status: number;
	text: string;
	headers: Record<string, string | string[] | undefined>;
}

function send(
	port: number,
	method: string,
	path: string,
	options: { headers?: Record<string, string>; body?: unknown } = {},
): Promise<Reply> {
	return new Promise((resolve, reject) => {
		const body = options.body === undefined ? undefined : JSON.stringify(options.body);
		const request = httpRequest(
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
			(response) => {
				const chunks: Buffer[] = [];
				response.on("data", (chunk: Buffer) => chunks.push(chunk));
				response.on("end", () =>
					resolve({
						status: response.statusCode ?? 0,
						headers: response.headers,
						text: Buffer.concat(chunks).toString("utf8"),
					}),
				);
			},
		);
		request.on("error", reject);
		if (body !== undefined) request.write(body);
		request.end();
	});
}

function text(view: StubElement): string {
	return view.textContent;
}

describe("workflows on the panel", () => {
	let root: string;
	let agentDir: string;
	let repo: string;
	let panel: PanelServer;
	let port: number;
	let cookie: string;
	let previousAgentDir: string | undefined;
	let previousSwitch: string | undefined;
	const file = () => join(repo, ".relay", "workflows", "nightly.yaml");

	const api = async <T>(method: string, path: string, body?: unknown): Promise<Reply & { json?: T }> => {
		const reply = await send(port, method, `/api/${path}`, {
			headers: method === "GET" ? { cookie } : { cookie, origin: `http://127.0.0.1:${port}` },
			...(body === undefined ? {} : { body }),
		});
		return reply.status === 200 ? { ...reply, json: JSON.parse(reply.text) as T } : reply;
	};

	beforeEach(async () => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "relay-workflow-panel-")));
		previousAgentDir = process.env[ENV_AGENT_DIR];
		previousSwitch = process.env[WORKFLOWS_ENV];
		agentDir = join(root, "agent");
		process.env[ENV_AGENT_DIR] = agentDir;
		const home = join(agentDir, "supervisor");
		repo = join(root, "app");
		execFileSync("git", ["init", "-q", "-b", "main", repo]);
		const dir = join(home, QUEUE_KEY);
		await QueueStore.init(dir, { repo: { owner: "local", name: "app-1234abcd", path: repo }, baseBranch: "main" });
		mkdirSync(join(repo, ".relay", "workflows"), { recursive: true });
		const nightly = templateText("nightly", "nightly");
		writeFileSync(file(), nightly);
		for (let index = 0; index < 5; index++) {
			await appendWorkflowRun(dir, {
				run: `wf-${index}`,
				workflow: "nightly",
				at: Date.now() - 60_000 + index,
				firedBy: "schedule",
				outcome: "nothing",
				file: workflowSha256(nightly),
				taskIds: [],
				detail: "no open issue has the label relay",
			});
		}
		cacheRelayPlan(agentDir, "pro");
		const authStorage = AuthStorage.inMemory();
		const state = new PanelState(home, agentDir);
		panel = createPanelServer({
			access: createPanelAccess("workflow-token"),
			state,
			setup: {
				authStorage,
				modelRegistry: ModelRegistry.inMemory(authStorage),
				settingsManager: SettingsManager.inMemory(),
				env: {},
			},
			agentDir,
			auditFile: join(agentDir, "audit.jsonl"),
			github: { history: async () => ({ ok: false, reason: "No GitHub in tests." }) },
			fleet: new FleetReader(state, agentDir, async () => []),
			setupAdvisor: () => ({ proposeCommands: async () => [], proposeFix: async () => undefined }),
		});
		port = await panel.listen(0);
		const setCookie = (await send(port, "GET", "/login?token=workflow-token")).headers["set-cookie"];
		cookie = String(Array.isArray(setCookie) ? setCookie[0] : setCookie).split(";")[0] ?? "";
	});

	afterEach(async () => {
		await panel.close();
		if (previousAgentDir === undefined) delete process.env[ENV_AGENT_DIR];
		else process.env[ENV_AGENT_DIR] = previousAgentDir;
		if (previousSwitch === undefined) delete process.env[WORKFLOWS_ENV];
		else process.env[WORKFLOWS_ENV] = previousSwitch;
		rmSync(root, { recursive: true, force: true });
	});

	it("shows nothing of workflows while they are switched off, and reads nothing", async () => {
		delete process.env[WORKFLOWS_ENV];

		const queue = await api<PanelQueueDetail>("GET", `queues/${QUEUE_KEY}`);
		const learning = await api<PanelLearning>("GET", "learning");
		const keep = await api("POST", "learning/keep-workflow", { queue: QUEUE_KEY, id: "wp-x" });

		expect(queue.json?.workflows).toBeUndefined();
		expect(learning.json?.workflowChanges).toBeUndefined();
		expect(keep.status).toBe(404);
		// Not even a schedule or a proposal was written.
		expect(() => readFileSync(join(agentDir, "workflows", "schedules.json"))).toThrow();
		expect(() => readFileSync(join(agentDir, "supervisor", QUEUE_KEY, "workflows", "proposals"))).toThrow();
	});

	it("lists the workflows and their last runs on the queue's page, and the change on the Learning page", async () => {
		process.env[WORKFLOWS_ENV] = "1";

		const queue = await api<PanelQueueDetail>("GET", `queues/${QUEUE_KEY}`);
		const rows = queue.json?.workflows?.rows ?? [];
		expect(rows.map((row) => [row.name, row.trigger, row.runs])).toEqual([
			["nightly", "on the schedule 0 2 * * *", 5],
		]);
		expect(rows[0]?.nextRunAt).toBeDefined();
		expect(rows[0]?.lastRun?.line).toContain("on its schedule · nothing to do (no open issue has the label relay)");
		expect(rows[0]?.waiting).toBe(
			"nightly: run once a week, on Mondays instead of every day: its last 5 runs found nothing to do",
		);
		expect(queue.json?.workflows?.notFiring).toBe(true);

		const { view: queuePage } = await paintPanel({
			port,
			cookie,
			hash: `#/queues/${QUEUE_KEY}`,
			ready: (page) => text(page).includes("Workflows · 1 workflow"),
		});
		expect(text(queuePage)).toContain("Waits for you on the Learning page: nightly: run once a week");

		const learning = await api<PanelLearning>("GET", "learning");
		const [change] = learning.json?.workflowChanges ?? [];
		expect(change).toMatchObject({ queue: QUEUE_KEY, workflow: "nightly" });
		expect(change?.diff).toContain('+  schedule: "0 2 * * 1"');
		const { view: learningPage } = await paintPanel({
			port,
			cookie,
			hash: "#/learning",
			ready: (page) => text(page).includes("Workflow changes · personal"),
		});
		const buttons = learningPage
			.findAll((element) => element.tagName === "BUTTON")
			.map((element) => element.textContent)
			.filter((label) => label === "Keep" || label === "Forget");
		expect(buttons).toEqual(["Keep", "Forget"]);
	});

	it("applies a change on Keep, and drops one on Forget, each written to the audit log", async () => {
		process.env[WORKFLOWS_ENV] = "1";
		const before = readFileSync(file(), "utf8");
		const learning = await api<PanelLearning>("GET", "learning");
		const id = learning.json?.workflowChanges?.[0]?.id ?? "";

		const kept = await api<PanelLearning>("POST", "learning/keep-workflow", { queue: QUEUE_KEY, id });

		expect(kept.status).toBe(200);
		expect(kept.json?.workflowChanges).toEqual([]);
		expect(readFileSync(file(), "utf8")).toBe(before.replace('"0 2 * * *"', '"0 2 * * 1"'));
		expect((await api("POST", "learning/keep-workflow", { queue: QUEUE_KEY, id })).status).toBe(400);

		// The new version of the file needs runs of its own before anything else is proposed: five, verified for little.
		const dir = join(agentDir, "supervisor", QUEUE_KEY);
		const store = new QueueStore(dir);
		const now = readFileSync(file(), "utf8");
		for (let index = 0; index < 5; index++) {
			const { task } = await store.addTask({ title: `Fix ${index}`, brief: `Fix ${index}` });
			await store.update(task.id, (current) => {
				current.status = "verified";
				current.history.push({ attempt: 1, startedAt: 1, finishedAt: 2, outcome: "verified", costUsd: 0.2 });
			});
			await appendWorkflowRun(dir, {
				run: `wf-new-${index}`,
				workflow: "nightly",
				at: Date.now() + 1 + index,
				firedBy: "schedule",
				outcome: "planned",
				file: workflowSha256(now),
				taskIds: [task.id],
			});
		}
		// The runs happened before the person decides.
		await new Promise((resolve) => setTimeout(resolve, 20));
		const next = await api<PanelLearning>("GET", "learning");
		const [lower] = next.json?.workflowChanges ?? [];
		expect(lower?.line).toBe(
			"nightly: lower its budget from $10 to $0.50 a run: its last 5 runs were verified for $0.20 or less",
		);

		const forgotten = await api<PanelLearning>("POST", "learning/forget-workflow", {
			queue: QUEUE_KEY,
			id: lower?.id,
		});

		expect(forgotten.status).toBe(200);
		expect(forgotten.json?.workflowChanges).toEqual([]);
		expect(readFileSync(file(), "utf8")).toBe(now);
		const audit = readFileSync(join(agentDir, "audit.jsonl"), "utf8");
		expect(audit).toContain('"learning.keep-workflow"');
		expect(audit).toContain('"learning.forget-workflow"');
	});
});
