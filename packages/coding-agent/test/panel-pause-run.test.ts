/**
 * DASH-10: draining a queue and pausing a live run from the panel (D-64: pausing a live run is a `pause` on the control
 * channel; the queue's own pause stays a drain, and its running attempt finishes).
 *
 * The run header's Pause, Resume, Message and Stop, and the queue's own Drain and Resume, against a real panel server on
 * loopback over a scratch queue. A live run is this test's own process, or a child that sleeps when the test must stop
 * one; what the run does with a pause is `queue-task-runner.test.ts`'s to show. The page's controls are drawn by the
 * panel's own served script over a stand-in document (`panel-headless.ts`). Nothing here reaches the network or this
 * machine's config.
 */

import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ControlCommand, pauseQueueNow, QueueStore, readControl } from "@relay/supervisor";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ENV_AGENT_DIR } from "../src/config.js";
import { AuthStorage } from "../src/core/auth-storage.js";
import { ModelRegistry } from "../src/core/model-registry.js";
import { SettingsManager } from "../src/core/settings-manager.js";
import { createPanelAccess, PANEL_COOKIE } from "../src/panel/access.js";
import type {
	PanelEvent,
	PanelQueueDetail,
	PanelRunDetail,
	PanelRunPause,
	PanelRunResume,
	PanelRunTail,
} from "../src/panel/api-types.js";
import { FleetReader } from "../src/panel/fleet.js";
import { createPanelServer, type PanelServer } from "../src/panel/server.js";
import { PanelState } from "../src/panel/state.js";
import { paintPanel, type StubElement } from "./panel-headless.js";
import { cacheRelayPlan } from "./utilities.js";

const QUEUE_KEY = "local/tiny-1234abcd";
const RUN_ID = "20260919T090000Z-live";
const RUN_PATH = `queues/${QUEUE_KEY}/runs/${RUN_ID}`;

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

/** The first `records` message of a run's stream that `match` accepts, within four seconds of opening it. */
function nextRecords(
	port: number,
	cookie: string,
	path: string,
	match: (tail: PanelRunTail) => boolean,
): Promise<PanelRunTail> {
	return new Promise((resolve, reject) => {
		const request = httpRequest(
			{ host: "127.0.0.1", port, method: "GET", path, headers: { host: `127.0.0.1:${port}`, cookie } },
			(response) => {
				let buffer = "";
				response.setEncoding("utf8");
				response.on("data", (chunk: string) => {
					buffer += chunk;
					let end = buffer.indexOf("\n\n");
					while (end >= 0) {
						const frame = buffer.slice(0, end);
						buffer = buffer.slice(end + 2);
						end = buffer.indexOf("\n\n");
						if (!frame.includes("event: records")) continue;
						const data = frame.split("\n").find((line) => line.startsWith("data: "));
						const tail = data ? (JSON.parse(data.slice("data: ".length)) as PanelRunTail) : undefined;
						if (tail && match(tail)) {
							clearTimeout(timer);
							request.destroy();
							resolve(tail);
						}
					}
				});
			},
		);
		const timer = setTimeout(() => {
			request.destroy();
			reject(new Error(`No matching records on ${path}`));
		}, 4_000);
		request.on("error", (error) => {
			if ((error as NodeJS.ErrnoException).code !== "ECONNRESET") reject(error);
		});
		request.end();
	});
}

function findButton(view: StubElement, label: string): StubElement | undefined {
	return view.findAll((element) => element.tagName === "BUTTON" && element.textContent === label)[0];
}

/** A button on the drawn page, by its label, with what the page set on it. */
function button(view: StubElement, label: string): { disabled: boolean; title: string } {
	const found = findButton(view, label);
	if (!found) throw new Error(`No ${label} button on the page: ${view.textContent.slice(0, 300)}`);
	const shown = found as unknown as { disabled?: boolean; title?: string };
	return { disabled: shown.disabled === true, title: shown.title ?? "" };
}

async function until(check: () => boolean, what: string): Promise<void> {
	const start = Date.now();
	while (!check()) {
		if (Date.now() - start > 4_000) throw new Error(`Timed out waiting for ${what}.`);
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
}

describe("pausing a live run from the panel (DASH-10)", () => {
	let root: string;
	let agentDir: string;
	let dir: string;
	let store: QueueStore;
	let panel: PanelServer;
	let port: number;
	let cookie: string;
	let previousAgentDir: string | undefined;
	let sleeper: ChildProcess | undefined;

	const writes = () => ({ cookie, origin: `http://127.0.0.1:${port}` });
	const api = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
		const reply = await send(port, method, `/api/${path}`, {
			headers: method === "GET" ? { cookie } : writes(),
			body,
		});
		if (reply.status !== 200) throw new Error(`${method} ${path}: ${reply.status} ${reply.text}`);
		return JSON.parse(reply.text) as T;
	};
	const refused = async (path: string, body: unknown = {}): Promise<Reply> =>
		send(port, "POST", `/api/${path}`, { headers: writes(), body });
	const commands = (): Promise<ControlCommand[]> => readControl(dir);
	/** A live run working the queue: this process stands in for it, and nothing signals it. */
	const liveRun = () => writeFileSync(join(dir, "supervisor.pid"), `${process.pid}\n`);
	const paint = (view: string) =>
		paintPanel({
			port,
			cookie,
			hash: `#/${view}`,
			ready: (page) => page.findAll((element) => element.className === "timeline").length === 1,
		});

	beforeEach(async () => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "relay-panel-pause-")));
		previousAgentDir = process.env[ENV_AGENT_DIR];
		agentDir = join(root, "agent");
		process.env[ENV_AGENT_DIR] = agentDir;
		const home = join(agentDir, "supervisor");
		const repo = join(root, "tiny");
		mkdirSync(repo, { recursive: true });
		dir = join(home, QUEUE_KEY);
		store = await QueueStore.init(dir, {
			repo: { owner: "local", name: "tiny-1234abcd", path: repo },
			baseBranch: "main",
		});
		await store.addTask({ title: "Add a health route", brief: "Add a health route" });
		await store.addTask({ title: "Write the changelog", brief: "Write the changelog" });
		await store.update("t0001", (task) => {
			task.status = "running";
			task.startedAt = Date.now() - 60_000;
		});
		// The run as its log stands mid-attempt: started, and a turn into t0001.
		const started = Date.now() - 60_000;
		const events: PanelEvent[] = [
			{ ts: new Date(started).toISOString(), type: "run.started", model: "p/worker", base: "main" },
			{
				ts: new Date(started + 1_000).toISOString(),
				type: "attempt.started",
				taskId: "t0001",
				attempt: 1,
				branch: "relay/add-a-health-route",
			},
			{
				ts: new Date(started + 2_000).toISOString(),
				type: "attempt.progress",
				taskId: "t0001",
				attempt: 1,
				turn: 1,
				costUsd: 0.1,
				toolCalls: 2,
			},
		];
		mkdirSync(join(dir, "runs", RUN_ID), { recursive: true });
		writeFileSync(
			join(dir, "runs", RUN_ID, "events.jsonl"),
			events.map((event) => `${JSON.stringify(event)}\n`).join(""),
		);
		cacheRelayPlan(agentDir, "pro");

		const authStorage = AuthStorage.inMemory();
		const state = new PanelState(home, agentDir);
		panel = createPanelServer({
			access: createPanelAccess("pause-token"),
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
		const setCookie = (await send(port, "GET", "/login?token=pause-token")).headers["set-cookie"];
		cookie = String(Array.isArray(setCookie) ? setCookie[0] : setCookie).split(";")[0] ?? "";
	});

	afterEach(async () => {
		sleeper?.kill("SIGKILL");
		sleeper = undefined;
		await panel.close();
		if (previousAgentDir === undefined) delete process.env[ENV_AGENT_DIR];
		else process.env[ENV_AGENT_DIR] = previousAgentDir;
		rmSync(root, { recursive: true, force: true });
	});

	it("takes no pause, drain, resume or run control without the panel's session, or from another page", async () => {
		liveRun();
		const paths = [
			...["pause", "resume", "message", "stop"].map((action) => `${RUN_PATH}/${action}`),
			`queues/${QUEUE_KEY}/pause`,
			`queues/${QUEUE_KEY}/resume`,
			"brakes/pause-all",
		];
		for (const route of paths) {
			const path = `/api/${route}`;
			const body = { text: "hello" };
			expect((await send(port, "POST", path, { body })).status).toBe(401);
			const forged = { cookie: `${PANEL_COOKIE}=forged`, origin: `http://127.0.0.1:${port}` };
			expect((await send(port, "POST", path, { headers: forged, body })).status).toBe(401);
			expect((await send(port, "POST", path, { headers: { cookie }, body })).status).toBe(403);
			const elsewhere = { cookie, origin: "http://evil.example" };
			expect((await send(port, "POST", path, { headers: elsewhere, body })).status).toBe(403);
		}
		// Nothing reached the queue or the run.
		expect((await store.read()).paused).toBeUndefined();
		expect(await commands()).toEqual([]);
		expect((await api<{ entries: unknown[] }>("GET", "audit")).entries).toEqual([]);
	});

	it("pauses a live run now from its page: the queue pauses, its attempt is sent a pause, and the page shows it pausing", async () => {
		liveRun();
		const before = await api<PanelRunDetail>("GET", RUN_PATH);
		expect(before.state).toBe("running");
		expect(before.controls).toEqual({
			working: [{ taskId: "t0001", title: "Add a health route" }],
			queued: 1,
			idle: false,
		});

		const paused = await api<PanelRunPause>("POST", `${RUN_PATH}/pause`);
		expect(paused).toEqual({
			paused: { at: expect.any(Number), reason: "paused from the panel" },
			pausing: ["t0001"],
		});
		expect((await store.read()).paused?.reason).toBe("paused from the panel");
		const [pause] = await commands();
		expect(pause).toMatchObject({ action: "pause", taskId: "t0001", reason: "paused from the panel" });
		const pausing = await api<PanelRunDetail>("GET", RUN_PATH);
		expect(pausing.controls).toMatchObject({
			queuePaused: { reason: "paused from the panel" },
			working: [{ taskId: "t0001", pausing: { at: pause?.at } }],
		});
		// A message now would reach a session about to stop, so it is refused rather than lost.
		const message = await refused(`${RUN_PATH}/message`, { text: "use the fixture" });
		expect(message.status).toBe(409);
		expect(message.text).toContain("t0001 is pausing");

		// Resume before the turn ends: the pause is called off and the attempt goes on.
		const resumed = await api<PanelRunResume>("POST", `${RUN_PATH}/resume`);
		expect(resumed).toEqual({ resumed: true, carriedOn: ["t0001"], idle: false, queued: 1 });
		expect((await store.read()).paused).toBeUndefined();
		expect((await commands()).map((command) => [command.action, command.taskId])).toEqual([
			["pause", "t0001"],
			["resume", "t0001"],
		]);
		expect((await api<PanelRunDetail>("GET", RUN_PATH)).controls.working).toEqual([
			{ taskId: "t0001", title: "Add a health route" },
		]);

		const audit = await api<{ entries: Array<{ action: string; target?: string; detail?: unknown }> }>(
			"GET",
			"audit",
		);
		expect(audit.entries.map((entry) => [entry.action, entry.target, entry.detail]).reverse()).toEqual([
			["run.pause", `${QUEUE_KEY} ${RUN_ID}`, { reason: "paused from the panel", pausing: ["t0001"] }],
			["run.resume", `${QUEUE_KEY} ${RUN_ID}`, { resumed: true, carriedOn: ["t0001"] }],
		]);
	});

	it("drains from the queue page and Pause all: the running attempt is sent nothing, and still takes messages", async () => {
		liveRun();
		// The queue page's Drain: the queue's own pause, as before DASH-10. Nothing is sent to the attempt.
		expect(await api("POST", `queues/${QUEUE_KEY}/pause`, { reason: "lunch" })).toEqual({
			at: expect.any(Number),
			reason: "lunch",
		});
		expect((await store.read()).paused?.reason).toBe("lunch");
		expect(await commands()).toEqual([]);
		const draining = await api<PanelRunDetail>("GET", RUN_PATH);
		expect(draining.controls).toMatchObject({
			queuePaused: { reason: "lunch" },
			working: [{ taskId: "t0001", title: "Add a health route" }],
		});
		expect(draining.controls.working[0]?.pausing).toBeUndefined();
		// The attempt goes on to its end, so it still reads a message, from the drawer or the run header.
		const drawer = await api<{ command: ControlCommand }>("POST", `queues/${QUEUE_KEY}/tasks/t0001/message`, {
			text: "use the fixture",
		});
		expect(drawer.command).toMatchObject({ action: "message", taskId: "t0001" });
		expect(await api("POST", `${RUN_PATH}/message`, { text: "and the second one" })).toMatchObject({
			command: { action: "message", taskId: "t0001" },
		});
		// Resume lifts the drain and sends no resume: there is no pause to call off.
		expect(await api("POST", `queues/${QUEUE_KEY}/resume`)).toEqual({ resumed: true });
		// Pause all drains every queue the same way.
		expect(await api("POST", "brakes/pause-all")).toEqual({ paused: 1 });
		expect((await store.read()).paused?.reason).toBe("paused from the panel: pause all");
		expect((await commands()).map((command) => command.action)).toEqual(["message", "message"]);

		// A drained run's Pause is pause now: the attempt stops at the end of its turn instead of finishing.
		expect(await api<PanelRunPause>("POST", `${RUN_PATH}/pause`)).toMatchObject({ pausing: ["t0001"] });
		// Then the queue page's Resume calls that pause off too.
		expect(await api("POST", `queues/${QUEUE_KEY}/resume`)).toEqual({ resumed: true, carriedOn: ["t0001"] });
		expect((await commands()).map((command) => [command.action, command.taskId])).toEqual([
			["message", "t0001"],
			["message", "t0001"],
			["pause", "t0001"],
			["resume", "t0001"],
		]);
		const audit = await api<{ entries: Array<{ action: string; detail?: unknown }> }>("GET", "audit");
		expect(audit.entries.map((entry) => [entry.action, entry.detail]).reverse()).toEqual([
			["queue.pause", { reason: "lunch" }],
			["task.message", expect.anything()],
			["run.message", expect.anything()],
			["queue.resume", undefined],
			["brake.pause-all", { queues: 1 }],
			["run.pause", { reason: "paused from the panel: pause all", pausing: ["t0001"] }],
			["queue.resume", { carriedOn: ["t0001"] }],
		]);
	});

	it("drains from the queue page's Drain button, whose title says the running attempt finishes", async () => {
		liveRun();
		const { view } = await paintPanel({
			port,
			cookie,
			hash: `#/queues/${QUEUE_KEY}`,
			ready: (page) => findButton(page, "Drain") !== undefined,
		});
		expect(button(view, "Drain").title).toBe(
			"Pause the queue after the running attempt: it finishes, and no new task starts. To stop it at the end of its current turn instead, use Pause on its run page.",
		);
		findButton(view, "Drain")?.click();
		findButton(view, "Click again to drain")?.click();
		await until(() => findButton(view, "Resume") !== undefined, "the queue page to show Resume");
		expect((await store.read()).paused?.reason).toBe("paused from the panel");
		expect(await commands()).toEqual([]);
	});

	it("sends a message to the run's attempt, and refuses one it would not deliver", async () => {
		liveRun();
		const sent = await api<{ command: ControlCommand }>("POST", `${RUN_PATH}/message`, { text: "use the fixture" });
		expect(sent.command).toMatchObject({ action: "message", taskId: "t0001", text: "use the fixture" });
		const notWorked = await refused(`${RUN_PATH}/message`, { taskId: "t0002", text: "hello" });
		expect(notWorked.status).toBe(409);
		expect(notWorked.text).toContain("not working t0002");
		expect((await refused(`${RUN_PATH}/message`, { text: " " })).status).toBe(400);
		expect((await commands()).map((command) => command.action)).toEqual(["message"]);
		const audit = await api<{ entries: Array<{ action: string; target?: string }> }>("GET", "audit");
		expect(audit.entries.map((entry) => [entry.action, entry.target])).toEqual([
			["run.message", `${QUEUE_KEY} t0001`],
		]);
	});

	it("refuses to pause, message or stop a run that is not working, and resumes its queue for a run to start", async () => {
		// No run holds the queue: the run stopped mid-attempt.
		await store.pause("reviewing spend");
		const detail = await api<PanelRunDetail>("GET", RUN_PATH);
		expect(detail.state).toBe("stopped");
		expect(detail.controls).toEqual({
			queuePaused: { at: expect.any(Number), reason: "reviewing spend" },
			working: [],
			queued: 1,
			idle: true,
		});
		for (const action of ["pause", "message", "stop"]) {
			const reply = await refused(`${RUN_PATH}/${action}`, { text: "hello" });
			expect(reply.status, action).toBe(409);
			expect(reply.text).toContain("This run is not working now");
		}
		// Resume says no run works the queue, so the page offers to start one.
		expect(await api<PanelRunResume>("POST", `${RUN_PATH}/resume`)).toEqual({
			resumed: true,
			carriedOn: [],
			idle: true,
			queued: 1,
		});
		expect(await api<PanelRunResume>("POST", `${RUN_PATH}/resume`)).toMatchObject({ resumed: false });
		expect((await refused("queues/local/tiny-1234abcd/runs/20260101T000000Z-none/pause")).status).toBe(404);

		// A quarantined queue cannot be resumed from here either.
		await store.quarantine("a leaked key");
		const quarantined = await refused(`${RUN_PATH}/resume`);
		expect(quarantined.status).toBe(400);
		expect(quarantined.text).toContain("quarantined");
	});

	it("stops a live run with its queue's stop", async () => {
		sleeper = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60_000)"], { stdio: "ignore" });
		const pid = sleeper.pid ?? 0;
		const exited = new Promise<NodeJS.Signals | null>((resolve) =>
			sleeper?.once("exit", (_code, signal) => resolve(signal)),
		);
		writeFileSync(join(dir, "supervisor.pid"), `${pid}\n`);

		expect(await api("POST", `${RUN_PATH}/stop`)).toEqual({ pid });
		expect(await exited).toBe("SIGTERM");
		const audit = await api<{ entries: Array<{ action: string; detail?: unknown }> }>("GET", "audit");
		expect(audit.entries.map((entry) => [entry.action, entry.detail])).toEqual([["run.stop", { pid }]]);
	});

	it("pushes the run's controls to its page when the queue is paused, within two seconds", async () => {
		liveRun();
		const path = `/api/${RUN_PATH}/stream?from=3`;
		const pushed = nextRecords(port, cookie, path, (tail) => tail.controls.working[0]?.pausing !== undefined);
		// The stream opens with the page as it stands, then follows the queue and its channel.
		await new Promise((resolve) => setTimeout(resolve, 300));
		const sent = Date.now();
		await pauseQueueNow(store, "from the terminal");
		const tail = await pushed;
		expect(Date.now() - sent).toBeLessThan(2_000);
		expect(tail.controls.queuePaused?.reason).toBe("from the terminal");
		expect(tail.events).toEqual([]);
	});

	it("draws the header's controls on and off for a running, draining and pausing run, each off one saying why", async () => {
		liveRun();
		const running = (await paint(RUN_PATH)).view;
		expect(running.textContent).toContain("running");
		expect(button(running, "Pause")).toEqual({
			disabled: false,
			title: "Pause now: the queue takes no new task, and each running attempt stops at the end of its current turn; the next run resumes its session. The queue page's Drain lets it finish instead.",
		});
		expect(button(running, "Resume")).toEqual({ disabled: true, title: "Nothing is paused." });
		expect(button(running, "Message")).toMatchObject({ disabled: false });
		expect(button(running, "Stop the run")).toMatchObject({ disabled: false });

		// Draining: the queue was paused somewhere else (the queue page, Pause all, `relay queue pause`, relayevals.com).
		// The attempt finishes, so it still reads messages, and Pause here would stop it sooner.
		await store.pause("lunch");
		const draining = (await paint(RUN_PATH)).view;
		expect(draining.textContent).toContain("draining: the running attempt finishes");
		expect(draining.textContent).toContain(
			"The queue is draining (lunch): the running attempt finishes, then the run stops. Pause stops it at the end of the current turn instead; Resume lets the run go on.",
		);
		expect(draining.textContent).not.toContain("pausing at the end of the turn");
		expect(button(draining, "Pause")).toEqual({
			disabled: false,
			title: "Pause now: the running attempt stops at the end of its current turn instead of finishing, and the next run resumes its session.",
		});
		expect(button(draining, "Resume")).toEqual({
			disabled: false,
			title: "Call off the drain: the run goes on to the queue's next task.",
		});
		expect(button(draining, "Message")).toMatchObject({ disabled: false });
		expect(button(draining, "Stop the run")).toMatchObject({ disabled: false });

		// Pausing: paused now, and waiting for the attempt's turn to end.
		await pauseQueueNow(store, "lunch");
		const pausing = (await paint(RUN_PATH)).view;
		expect(pausing.textContent).toContain("pausing at the end of the turn");
		expect(pausing.textContent).toContain(
			"Pausing t0001 (lunch): it stops at the end of the current turn and goes back to the queue, and the run stops.",
		);
		expect(button(pausing, "Pause")).toEqual({
			disabled: true,
			title: "Pausing: the attempt stops at the end of its current turn.",
		});
		expect(button(pausing, "Resume")).toEqual({
			disabled: false,
			title: "Call off the pause: the attempt goes on without stopping.",
		});
		expect(button(pausing, "Message")).toEqual({
			disabled: true,
			title: "The attempt is pausing and would stop before reading a message. Resume first.",
		});
		expect(button(pausing, "Stop the run")).toMatchObject({ disabled: false });

		// The attempt stopped and went back to the queue, and so did the run: nothing is live to pause or stop.
		rmSync(join(dir, "supervisor.pid"));
		await store.update("t0001", (task) => {
			task.status = "queued";
		});
		const stopped = (await paint(RUN_PATH)).view;
		expect(stopped.textContent).toContain("The queue is paused (lunch). Resume it, then start a run to go on.");
		expect(button(stopped, "Pause")).toEqual({
			disabled: true,
			title: "The run is not working now. Pause its queue on the queue page.",
		});
		expect(button(stopped, "Resume")).toMatchObject({ disabled: false });
		expect(button(stopped, "Message")).toMatchObject({ disabled: true });
		expect(button(stopped, "Stop the run")).toEqual({ disabled: true, title: "The run is not working now." });

		// Resumed with no run working the queue, the page offers to start one: on Free, one attached to the panel (D-64).
		cacheRelayPlan(agentDir, "free");
		const resumable = (await paint(RUN_PATH)).view;
		findButton(resumable, "Resume")?.click();
		await until(() => findButton(resumable, "Start a run") !== undefined, "the offer to start a run");
		expect((await store.read()).paused).toBeUndefined();
		expect(resumable.textContent).toContain("No run is working the queue, and 2 tasks wait.");
		expect(resumable.textContent).toContain("On Free, this run works while the panel is open.");
		expect(button(resumable, "Resume")).toEqual({ disabled: true, title: "Nothing is paused." });

		await store.quarantine("a leaked key");
		const quarantined = (await paint(RUN_PATH)).view;
		expect(button(quarantined, "Resume")).toEqual({
			disabled: true,
			title: "The repository is quarantined. Lift the quarantine on its queue page first.",
		});
		const queue = await api<PanelQueueDetail>("GET", `queues/${QUEUE_KEY}`);
		expect(queue.queue.quarantined?.reason).toBe("a leaked key");
	});
});
