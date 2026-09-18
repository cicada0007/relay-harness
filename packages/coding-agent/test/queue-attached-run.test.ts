/**
 * A FREE RUN STARTED FROM THE PANEL LIVES AS LONG AS THE PANEL (D-64).
 *
 * On a paid plan the panel's Run starts a detached run, as it always has. On Free the run is attached to the panel:
 * the panel stops it as it shuts down, and the run stops itself once the panel is gone however it went. Either way
 * its running attempt goes back to the queue, as after `relay queue stop`.
 *
 * The runs here are the supervisor itself in a child process (fixtures/attached-run-child.ts), started by the real
 * startUnattendedRun and stopping through the same stopWhenAsked `relay queue run` uses, so "back in the queue" is what
 * the engine did, not what a fake said. The panel that ends by a signal is a process of its own
 * (fixtures/attached-run-panel.ts) running the panel's own server and shutdown. Nothing here reaches the network or
 * this machine's config.
 */

import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { QueueStore } from "@relay/supervisor";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runQueueCommand } from "../src/cli/queue-command.js";
import { ENV_AGENT_DIR } from "../src/config.js";
import { AuthStorage } from "../src/core/auth-storage.js";
import { ATTACHED_UNCONFIRMED, openQueueScope, runQueue } from "../src/core/fleet/actions.js";
import { ModelRegistry } from "../src/core/model-registry.js";
import { AttachedRuns, attachedProcessAlive, startUnattendedRun } from "../src/core/queue/control.js";
import { SettingsManager } from "../src/core/settings-manager.js";
import { createPanelAccess } from "../src/panel/access.js";
import type { PanelQueueDetail, PanelRunStart } from "../src/panel/api-types.js";
import { FleetReader } from "../src/panel/fleet.js";
import { createPanelServer, type PanelServer } from "../src/panel/server.js";
import { PanelState } from "../src/panel/state.js";
import { cacheRelayPlan } from "./utilities.js";

const QUEUE_KEY = "local/repo";
const runFixture = resolve(__dirname, "fixtures/attached-run-child.ts");
const panelFixture = resolve(__dirname, "fixtures/attached-run-panel.ts");
// The loader runs each fixture in one process, so a signal reaches the panel or the run itself, not a wrapper.
const tsxLoader = pathToFileURL(resolve(__dirname, "../../../node_modules/tsx/dist/esm/index.mjs")).href;
const tsconfigPath = resolve(__dirname, "../../../tsconfig.json");

/** What the panel's run prints when a signal stops it: `relay queue stop`'s path, which the panel's shutdown takes. */
const STOPPED_BY_SIGNAL = "stopping: running attempts go back to the queue";
/** What it prints when its own watch finds the panel gone. */
const STOPPED_BY_WATCH = (pid: number) => `the panel this run is attached to (pid ${pid}) has closed`;

type StartInput = Parameters<typeof startUnattendedRun>[0];

interface Scratch {
	root: string;
	agentDir: string;
	home: string;
	dir: string;
	store: QueueStore;
}

/** A git repository with one commit, and its queue with one task waiting, on the Free plan. */
async function scratchQueue(): Promise<Scratch> {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "relay-attached-run-")));
	const repo = join(root, "repo");
	execFileSync("git", ["init", "-q", "-b", "main", repo]);
	const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "pipe" });
	git("config", "user.name", "Test");
	git("config", "user.email", "test@example.com");
	git("config", "commit.gpgsign", "false");
	writeFileSync(join(repo, "README.md"), "base\n");
	git("add", "README.md");
	git("commit", "-q", "-m", "base");
	const agentDir = join(root, "agent");
	const home = join(agentDir, "supervisor");
	const dir = join(home, QUEUE_KEY);
	const store = await QueueStore.init(dir, { repo: { owner: "local", name: "repo", path: repo }, baseBranch: "main" });
	await store.addTask({ title: "Write the marker", brief: "Write the marker." });
	cacheRelayPlan(agentDir, "free");
	return { root, agentDir, home, dir, store };
}

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

async function until(what: string, condition: () => boolean, detail: () => string, timeoutMs = 60_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!condition()) {
		if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}:\n${detail()}`);
		await new Promise((resolveWait) => setTimeout(resolveWait, 50));
	}
}

function runLog(scratch: Scratch): string {
	const file = join(scratch.dir, "runs", "unattended.log");
	return existsSync(file) ? readFileSync(file, "utf8") : "";
}

async function onlyTask(store: QueueStore) {
	const [task] = (await store.read()).tasks;
	if (!task) throw new Error("The queue lost its task.");
	return task;
}

/** The attempt the run had started went back to the queue, and the run wound down and let go of the queue. */
async function expectAttemptRequeued(scratch: Scratch): Promise<void> {
	const task = await onlyTask(scratch.store);
	expect(task.status, runLog(scratch)).toBe("queued");
	expect(task.attempts).toBe(0);
	expect(task.history.map((entry) => entry.outcome)).toEqual(["interrupted"]);
	expect(runLog(scratch)).toContain("run over:");
	expect(existsSync(join(scratch.dir, "supervisor.pid"))).toBe(false);
}

describe("a run started from the panel", () => {
	let scratch: Scratch;
	const started: StartInput[] = [];
	const fakeStart: typeof startUnattendedRun = async (input) => {
		started.push(input);
		return { pid: 4242, logFile: join(input.queueDir, "runs", "unattended.log") };
	};

	beforeEach(async () => {
		scratch = await scratchQueue();
		started.length = 0;
	});

	afterEach(() => {
		rmSync(scratch.root, { recursive: true, force: true });
	});

	it("is attached to the panel on Free, once the person has confirmed, and the panel keeps it to stop", async () => {
		const state = new PanelState(scratch.home, scratch.agentDir);
		const attached = new AttachedRuns(31337);
		const scope = await openQueueScope(state, scratch.agentDir, QUEUE_KEY);
		// The page says so before the run starts: the plan is Free, so a run started here is attached.
		expect((await state.queue(QUEUE_KEY))?.startsAttached).toBe(true);

		const run = await runQueue(scope, { hours: 1, confirmedAttached: true }, "panel", { start: fakeStart, attached });

		expect(run).toMatchObject({ pid: 4242, attached: true });
		expect(started).toEqual([expect.objectContaining({ queueDir: scratch.dir, attachedTo: 31337 })]);
		expect(attached.holds(scratch.dir, 4242)).toBe(true);
	});

	it("is not started on Free when the page did not say it would be attached (D-64)", async () => {
		/* The page reads the plan from the cache; the gate may have just heard from Relay that a trial ended. A run the
		   person was not told would stop with the panel is refused, and the page asks again. */
		const state = new PanelState(scratch.home, scratch.agentDir);
		const attached = new AttachedRuns(31337);
		const scope = await openQueueScope(state, scratch.agentDir, QUEUE_KEY);

		await expect(runQueue(scope, {}, "panel", { start: fakeStart, attached })).rejects.toMatchObject({
			status: 409,
			message: ATTACHED_UNCONFIRMED,
		});
		expect(started).toEqual([]);
		expect(attached.holds(scratch.dir, 4242)).toBe(false);
	});

	it("is detached on Pro, as before, confirmed or not, and the panel holds nothing", async () => {
		cacheRelayPlan(scratch.agentDir, "pro");
		const state = new PanelState(scratch.home, scratch.agentDir);
		const attached = new AttachedRuns(31337);
		const scope = await openQueueScope(state, scratch.agentDir, QUEUE_KEY);
		expect((await state.queue(QUEUE_KEY))?.startsAttached).toBeUndefined();

		expect(await runQueue(scope, {}, "panel", { start: fakeStart, attached })).toEqual({
			pid: 4242,
			logFile: join(scratch.dir, "runs", "unattended.log"),
		});
		// A page that still showed Free, confirmed: the plan the gate answered with decides, and it is Pro.
		expect(
			await runQueue(scope, { confirmedAttached: true }, "panel", { start: fakeStart, attached }),
		).not.toHaveProperty("attached");
		expect(started).toHaveLength(2);
		for (const input of started) expect(input).not.toHaveProperty("attachedTo");
		expect(attached.holds(scratch.dir, 4242)).toBe(false);
	});

	describe("and the panel shutting down", () => {
		const access = createPanelAccess("test-token");
		let panel: PanelServer;
		let port: number;
		let cookie: string;
		const saved: Record<string, string | undefined> = {};
		const pids: number[] = [];

		beforeEach(async () => {
			// The run is the fixture, started by the real startUnattendedRun, which hands it this process's environment.
			for (const [name, value] of [
				[ENV_AGENT_DIR, scratch.agentDir],
				["RELAY_TEST_QUEUE_DIR", scratch.dir],
				["TSX_TSCONFIG_PATH", tsconfigPath],
			] as const) {
				saved[name] = process.env[name];
				process.env[name] = value;
			}
			const authStorage = AuthStorage.inMemory();
			const state = new PanelState(scratch.home, scratch.agentDir);
			panel = createPanelServer({
				access,
				state,
				setup: {
					authStorage,
					modelRegistry: ModelRegistry.inMemory(authStorage),
					settingsManager: SettingsManager.inMemory(),
					env: {},
				},
				agentDir: scratch.agentDir,
				auditFile: join(scratch.agentDir, "audit.jsonl"),
				github: { history: async () => ({ ok: false, reason: "No GitHub in tests." }) },
				fleet: new FleetReader(state, scratch.agentDir, async () => []),
				remoteAgent: {
					start: async (dir) => ({ pid: 4243, logFile: join(dir, "remote.log") }),
					stop: async () => undefined,
				},
				startRun: async (input) => {
					started.push(input);
					const run = await startUnattendedRun({
						...input,
						entrypoint: runFixture,
						execArgv: ["--import", tsxLoader],
					});
					if (run.pid !== undefined) pids.push(run.pid);
					return run;
				},
			});
			port = await panel.listen(0);
			const login = await send(port, "GET", "/login?token=test-token");
			cookie = String(login.headers["set-cookie"]).split(";")[0] ?? "";
		});

		afterEach(async () => {
			await panel.close();
			for (const pid of pids.splice(0)) if (alive(pid)) process.kill(pid, "SIGKILL");
			for (const [name, value] of Object.entries(saved)) {
				if (value === undefined) delete process.env[name];
				else process.env[name] = value;
			}
		});

		it("stops the run it started on Free, and the running attempt goes back to the queue", async () => {
			const headers = { cookie, origin: `http://127.0.0.1:${port}` };
			const before = JSON.parse((await send(port, "GET", `/api/queues/${QUEUE_KEY}`, { headers })).text);
			expect((before as PanelQueueDetail).queue.startsAttached).toBe(true);
			// Without the confirmation the page sends after its second click, nothing starts.
			const unconfirmed = await send(port, "POST", `/api/queues/${QUEUE_KEY}/run`, { headers, body: {} });
			expect(unconfirmed.status).toBe(409);
			expect(unconfirmed.text).toContain("Nothing started. Start it again to confirm.");
			expect(started).toEqual([]);

			const reply = await send(port, "POST", `/api/queues/${QUEUE_KEY}/run`, { headers, body: { attached: true } });
			expect(reply.status, reply.text).toBe(200);
			const start = JSON.parse(reply.text) as PanelRunStart;
			expect(start.attached).toBe(true);
			expect(started).toEqual([expect.objectContaining({ attachedTo: process.pid })]);
			const pid = start.pid ?? 0;
			await until(
				"its attempt to start",
				() => existsSync(join(scratch.root, "attempt-started")),
				() => runLog(scratch),
			);
			expect((await onlyTask(scratch.store)).status).toBe("running");
			// The queue page shows the live run as attached to this panel.
			const live = JSON.parse((await send(port, "GET", `/api/queues/${QUEUE_KEY}`, { headers })).text);
			expect((live as PanelQueueDetail).queue.run).toMatchObject({ pid, attached: true });

			await panel.close();

			await until(
				"the run to exit",
				() => !alive(pid),
				() => runLog(scratch),
			);
			expect(runLog(scratch)).toContain(STOPPED_BY_SIGNAL);
			expect(runLog(scratch)).not.toContain(STOPPED_BY_WATCH(process.pid));
			await expectAttemptRequeued(scratch);
		}, 90_000);
	});
});

describe("a Free run, when the panel that started it ends", () => {
	let scratch: Scratch;
	let panel: ChildProcess | undefined;
	let runPid: number | undefined;

	beforeEach(async () => {
		scratch = await scratchQueue();
	});

	afterEach(() => {
		panel?.kill("SIGKILL");
		if (runPid !== undefined && alive(runPid)) process.kill(runPid, "SIGKILL");
		panel = undefined;
		runPid = undefined;
		rmSync(scratch.root, { recursive: true, force: true });
	});

	/** `relay panel` in its own process, with a run it started attached to it and working its one task. */
	async function panelWithRun(): Promise<{ panel: ChildProcess; output: () => string; exited: Promise<unknown> }> {
		const child = spawn(process.execPath, ["--import", tsxLoader, panelFixture, scratch.agentDir, QUEUE_KEY], {
			cwd: scratch.root,
			env: {
				...process.env,
				[ENV_AGENT_DIR]: scratch.agentDir,
				RELAY_TEST_QUEUE_DIR: scratch.dir,
				TSX_TSCONFIG_PATH: tsconfigPath,
			},
			stdio: ["ignore", "pipe", "pipe"],
		});
		panel = child;
		let output = "";
		child.stdout?.on("data", (chunk: Buffer) => {
			output += chunk.toString();
		});
		child.stderr?.on("data", (chunk: Buffer) => {
			output += chunk.toString();
		});
		const exited = new Promise((resolveExit) => child.on("exit", resolveExit));
		const detail = () => `panel:\n${output}\nrun:\n${runLog(scratch)}`;
		await until(
			"the panel to start a run",
			() => output.includes('"attached":true') || child.exitCode !== null,
			detail,
		);
		const start = JSON.parse(output.split("\n").find((line) => line.startsWith("{")) ?? "{}") as PanelRunStart;
		expect(start.attached, detail()).toBe(true);
		runPid = start.pid;
		await until("its attempt to start", () => existsSync(join(scratch.root, "attempt-started")), detail);
		expect((await onlyTask(scratch.store)).status, detail()).toBe("running");
		expect(child.exitCode, detail()).toBeNull();
		return { panel: child, output: () => output, exited };
	}

	it.each(["SIGINT", "SIGTERM", "SIGHUP"] as const)(
		"stops it on %s through the panel's shutdown, and the attempt goes back to the queue",
		async (signal) => {
			/* Ctrl+C, a SIGTERM, or the terminal closing: each shuts the panel down, and its shutdown stops the run the
			   way `relay queue stop` does, before the run's own watch would have noticed. */
			const running = await panelWithRun();
			const pid = runPid ?? 0;

			running.panel.kill(signal);
			await running.exited;

			expect(running.panel.exitCode, running.output()).toBe(0);
			expect(running.output()).toContain(`closed on ${signal}`);
			expect(running.output()).toContain(`Stopped the run this panel started (pid ${pid})`);
			await until(
				"the run to exit",
				() => !alive(pid),
				() => runLog(scratch),
			);
			expect(runLog(scratch)).toContain(STOPPED_BY_SIGNAL);
			await expectAttemptRequeued(scratch);
		},
		90_000,
	);

	it("stops it when the panel is SIGKILLed, through the run's own watch, and the attempt goes back to the queue", async () => {
		/* A panel killed outright runs no shutdown, so nothing tells the run to stop. The run was the panel's child, and
		   now it is not: its watch sees that and stops it. */
		const running = await panelWithRun();
		const pid = runPid ?? 0;
		const panelPid = running.panel.pid ?? 0;

		running.panel.kill("SIGKILL");
		await running.exited;

		await until(
			"the run to exit",
			() => !alive(pid),
			() => runLog(scratch),
		);
		expect(runLog(scratch)).toContain(STOPPED_BY_WATCH(panelPid));
		expect(runLog(scratch)).not.toContain(STOPPED_BY_SIGNAL);
		await expectAttemptRequeued(scratch);
	}, 90_000);
});

describe("the run's hold on its panel", () => {
	let scratch: Scratch;

	beforeEach(async () => {
		scratch = await scratchQueue();
	});

	afterEach(() => {
		rmSync(scratch.root, { recursive: true, force: true });
	});

	it("counts only the process that started the run, so a live pid that is not its parent is no panel", async () => {
		/* When a panel dies its runs are handed to init, and the system may give its pid to something else. Only the
		   run's parent is its panel, so neither a reused pid nor a pid lent by hand holds a run open. */
		const gone = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
		await new Promise((resolveExit) => gone.on("exit", resolveExit));

		expect(attachedProcessAlive(process.ppid)).toBe(true);
		expect(attachedProcessAlive(process.pid)).toBe(false);
		expect(attachedProcessAlive(1)).toBe(process.ppid === 1);
		expect(attachedProcessAlive(gone.pid ?? 0)).toBe(false);
	});

	it("keeps `queue run --attached-to` from starting without its panel, or alongside --unattended", async () => {
		const gone = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
		await new Promise((resolveExit) => gone.on("exit", resolveExit));
		const pid = gone.pid ?? 0;

		for (const notItsPanel of [pid, process.pid]) {
			await expect(runQueueCommand(["run", "--attached-to", String(notItsPanel)], scratch.root)).rejects.toThrow(
				`The panel that started this run (pid ${notItsPanel}) has closed, or did not start it, so the run did not start.`,
			);
		}
		await expect(
			runQueueCommand(["run", "--attached-to", String(process.ppid), "--unattended"], scratch.root),
		).rejects.toThrow("--attached-to and --unattended cannot be used together.");
		await expect(runQueueCommand(["run", "--attached-to", "panel"], scratch.root)).rejects.toThrow(
			"--attached-to takes a positive whole number.",
		);
		expect((await onlyTask(scratch.store)).status).toBe("queued");
		expect(existsSync(join(scratch.dir, "supervisor.pid"))).toBe(false);
	});
});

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
	return new Promise((resolveReply, reject) => {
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
					resolveReply({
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
