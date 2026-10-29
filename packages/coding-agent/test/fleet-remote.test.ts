/**
 * `relay remote` (D-57): what the snapshot carries and never carries, every command applied through the panel's own
 * functions against a scratch queue, and the sync loop against a fake relayevals.com on a loopback port. Nothing here
 * reaches the network or this machine's config.
 */

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pauseQueueNow, QueueStore, readControl, type Task } from "@relay/supervisor";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { APP_NAME } from "../src/config.js";
import { AuthStorage } from "../src/core/auth-storage.js";
import {
	applyFleetCommand,
	CONTROL_OFF_MESSAGE,
	type FleetCommandDeps,
	readFleetCommand,
} from "../src/core/fleet/actions.js";
import { EXTENSION_RETRY_MS } from "../src/core/fleet/extensions.js";
import {
	claimRemotePid,
	ensureRemoteAgent,
	REVOKED_MESSAGE,
	type RemoteAgentControl,
	releasePid,
	runRemoteLoop,
	startRemoteAgent,
	stopRemoteAgent,
} from "../src/core/fleet/remote.js";
import {
	readRemoteSettings,
	readRemoteState,
	remoteAgentPid,
	remotePidPath,
	writeRemoteSettings,
	writeRemoteState,
} from "../src/core/fleet/remote-files.js";
import {
	buildFleetSnapshot,
	FLEET_SNAPSHOT_SCHEMA,
	type FleetAck,
	type FleetCommand,
	type FleetSnapshot,
	type FleetSnapshotServices,
	type FleetTask,
	fitSnapshot,
	sanitizeLine,
} from "../src/core/fleet/snapshot.js";
import { ModelRegistry } from "../src/core/model-registry.js";
import { writeOrgPolicy } from "../src/core/queue/policy.js";
import { relayAccountPath, saveRelayAccount } from "../src/core/relay-account/store.js";
import {
	cachedTeamPolicy,
	resetTeamPolicyBackoff,
	teamPolicyCachePath,
	writeTeamPolicyCache,
} from "../src/core/relay-account/team-policy.js";
import { SettingsManager } from "../src/core/settings-manager.js";
import { AuditLog, panelAuditFile } from "../src/panel/audit.js";
import { PanelState } from "../src/panel/state.js";
import { cacheRelayPlan } from "./utilities.js";

const QUEUE_KEY = "local/tiny-1234abcd";
const RUN_ID = "20260917T090000Z-abcd";
let commandCount = 0;

function commandId(): string {
	commandCount++;
	return `fc_${commandCount.toString(16).padStart(24, "0")}`;
}

function command(action: FleetCommand["action"], fields: Partial<FleetCommand> = {}): FleetCommand {
	return {
		id: commandId(),
		createdAt: Date.now(),
		createdBy: "octo",
		action,
		args: {},
		...(action.startsWith("queue.") || action.startsWith("task.") || action === "policy.repo"
			? { queueKey: QUEUE_KEY }
			: {}),
		...fields,
	};
}

interface Scratch {
	root: string;
	agentDir: string;
	home: string;
	repo: string;
	dir: string;
	store: QueueStore;
}

async function scratchQueue(): Promise<Scratch> {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "relay-remote-")));
	const agentDir = join(root, "agent");
	const home = join(agentDir, "supervisor");
	const repo = join(root, "tiny");
	mkdirSync(repo, { recursive: true });
	const dir = join(home, QUEUE_KEY);
	const store = await QueueStore.init(dir, {
		repo: { owner: "local", name: "tiny-1234abcd", path: repo },
		baseBranch: "main",
	});
	return { root, agentDir, home, repo, dir, store };
}

function services(scratch: Scratch, settingsManager = SettingsManager.inMemory()): FleetSnapshotServices {
	const authStorage = AuthStorage.inMemory();
	return {
		authStorage,
		modelRegistry: ModelRegistry.inMemory(authStorage),
		settingsManager,
		accountPath: relayAccountPath(scratch.agentDir),
		env: {},
		github: { history: async () => ({ ok: false, reason: "No GitHub in tests." }) },
		discoverDaemons: async () => [],
		state: new PanelState(scratch.home),
	};
}

describe("sanitizeLine", () => {
	it("keeps one line, replaces anything path-like, and caps the length", () => {
		expect(
			sanitizeLine(
				"npm test failed: FAIL src/auth/login.test.ts > expiry\nsee /Users/someone/app/.env and ./x (attempt 2 of 2)",
				200,
			),
		).toBe("npm test failed: FAIL … > expiry see … and … (attempt 2 of 2)");
		// A bare file name says which file, not where anything is on this machine: it is kept.
		expect(sanitizeLine("Update SECURITY.md", 200)).toBe("Update SECURITY.md");
		expect(sanitizeLine("broke in package.json:12, and `config.yaml`.", 200)).toBe(
			"broke in package.json:12, and `config.yaml`.",
		);
		expect(sanitizeLine("fix .npmrc and .env loading", 200)).toBe("fix .npmrc and .env loading");
		// Anything with a separator, a drive's path or a home folder is still a path.
		expect(sanitizeLine("C:\\work\\a and D:/data and ~/secrets and ~ and ~dana/x and docs/SECURITY.md", 200)).toBe(
			"… and … and … and … and … and …",
		);
		// Keys, emails and long runs go whatever their shape.
		expect(sanitizeLine(`mail ann@corp.io token=abc123 ${"k".repeat(40)} SECURITY.md`, 200)).toBe(
			"mail … token=… … SECURITY.md",
		);
		expect(sanitizeLine("Turn it on from relayevals.com, v0.6.92, $2.50, gpt-5.6.", 200)).toBe(
			"Turn it on from relayevals.com, v0.6.92, $2.50, gpt-5.6.",
		);
		expect(sanitizeLine("a\u0000b\u0007c", 200)).toBe("a b c");
		const long = sanitizeLine("word ".repeat(100), 20);
		expect(long).toHaveLength(20);
		expect(long.endsWith("…")).toBe(true);
		expect(sanitizeLine(`${"a".repeat(9)}\u{1D49C}`, 10)).toBe(`${"a".repeat(9)}…`);
	});
});

describe("fleet snapshot", () => {
	let scratch: Scratch;

	beforeEach(async () => {
		scratch = await scratchQueue();
	});

	afterEach(() => {
		rmSync(scratch.root, { recursive: true, force: true });
	});

	it("sends titles and numbers only: no brief, no path, the first line of a title, and a clean parked reason", async () => {
		const { store, dir } = scratch;
		await store.addTask({ title: "Fix the login", brief: "SECRET-BRIEF use the key in .env" });
		await store.addTask({ title: "Parked one", brief: "SECRET-BRIEF two" });
		await store.addTask({ title: "Done one", brief: "SECRET-BRIEF three" });
		await store.update("t0001", (task) => {
			task.title = "Fix the login in src/auth/login.ts\nSECRET-SECOND-LINE";
			task.pullRequest = { number: 7, url: "https://github.com/octo/app/pull/7" };
		});
		await store.update("t0002", (task) => {
			task.status = "parked";
			task.parkedReason = `npm test failed: FAIL ${scratch.repo}/src/a.test.ts (attempt 2 of 2)`;
			task.lastFailure = "SECRET-FAILURE-OUTPUT";
			task.finishedAt = Date.now();
			task.history.push({
				attempt: 1,
				startedAt: Date.now() - 1000,
				finishedAt: Date.now(),
				outcome: "gate_failed",
				costUsd: 1.25,
				// Token buckets are numbers, and go with the run and the window since PRO-05 (fleet-usage.test.ts).
				tokens: { input: 101_101, output: 202_202, cacheRead: 303_303, cacheWrite: 404_404 },
				turns: 12,
				failingCommand: "SECRET-COMMAND npm test",
			});
		});
		await store.update("t0003", (task) => {
			task.status = "verified";
			task.finishedAt = Date.now() - 40 * 24 * 60 * 60 * 1000;
			task.pullRequest = { number: 8, url: "javascript:alert(1)" };
		});
		await store.pause(`waiting on ${scratch.root}/notes.md`);
		mkdirSync(join(dir, "runs", RUN_ID), { recursive: true });
		const at = new Date().toISOString();
		writeFileSync(
			join(dir, "runs", RUN_ID, "events.jsonl"),
			`${[
				{ ts: at, run: RUN_ID, type: "run.started", model: "p/worker", cwd: scratch.repo },
				// DASH-11: the attempt's link to its session, a path on this machine, is never sent.
				{
					ts: at,
					run: RUN_ID,
					type: "attempt.started",
					taskId: "t0002",
					model: "p/worker",
					branch: "relay/x",
					sessionFile: `${scratch.root}/SECRET-SESSION-1.jsonl`,
				},
				{
					ts: at,
					run: RUN_ID,
					type: "attempt.session",
					taskId: "t0002",
					sessionFile: `${scratch.root}/SECRET-SESSION-2.jsonl`,
				},
				{
					ts: at,
					run: RUN_ID,
					type: "attempt.finished",
					taskId: "t0002",
					costUsd: 1.25,
					tokens: { input: 101_101, output: 202_202, cacheRead: 303_303, cacheWrite: 404_404 },
					output: "SECRET-LOG",
				},
				{ ts: at, run: RUN_ID, type: "run.finished", verified: 0, parked: 1, cancelled: 2, costUsd: 1.25 },
			]
				.map((event) => JSON.stringify(event))
				.join("\n")}\n`,
		);
		await writeOrgPolicy({ maxTurnsPerTask: 50, maxUsdPerDay: 20, autonomy: "propose" }, scratch.agentDir);

		const acks: FleetAck[] = Array.from({ length: 150 }, (_, index) => ({
			id: `fc_${index.toString(16).padStart(24, "0")}`,
			status: "applied",
			message: `Done ${index} in ${scratch.root}/x.ts`,
			at: 1000 + index,
		}));
		const snapshot = await buildFleetSnapshot({
			agentDir: scratch.agentDir,
			home: scratch.home,
			services: services(scratch),
			acks: [...acks, { id: "not-a-command", status: "refused", at: 5 }],
			machine: { label: "build\nbox", controlEnabled: true },
		});
		const body = JSON.stringify(snapshot);
		expect(body).not.toContain("SECRET");
		expect(body).not.toContain(scratch.root);
		expect(body).not.toContain("tiny/src");
		expect(body).not.toContain("relay/x");
		for (const leak of [".jsonl", "sessionFile", "attempt.session"]) expect(body).not.toContain(leak);

		expect(snapshot.schema).toBe(FLEET_SNAPSHOT_SCHEMA);
		expect(snapshot.machine).toMatchObject({
			label: "build box",
			controlEnabled: true,
			daemons: 0,
			queueRunsLive: 0,
		});
		expect(snapshot.ceilings).toEqual({ orgTurnsPerTask: 50, dayUsd: 20, orgAutonomy: "propose" });
		const [queue] = snapshot.queues;
		expect(queue).toMatchObject({
			key: QUEUE_KEY,
			name: "tiny",
			paused: { reason: "waiting on …" },
			counts: { queued: 1, parked: 1, verified: 1 },
			blueprint: "missing",
			effective: { turns: 50, usdPerDay: 20, autonomy: "propose", autonomyFrom: "org" },
		});
		// The task verified 40 days ago is counted, but not listed.
		expect(queue?.tasks.map((task) => task.id).sort()).toEqual(["t0001", "t0002"]);
		const fix = queue?.tasks.find((task) => task.id === "t0001");
		expect(fix).toMatchObject({
			title: "Fix the login in …",
			source: "text",
			pullRequest: "https://github.com/octo/app/pull/7",
		});
		const parked = queue?.tasks.find((task) => task.id === "t0002");
		expect(parked).toMatchObject({
			parkedReason: "npm test failed: FAIL … (attempt 2 of 2)",
			lastOutcome: "gate_failed",
			costUsd: 1.25,
			turns: 12,
		});
		expect(Object.keys(parked ?? {})).not.toContain("brief");
		expect(queue?.runs).toEqual([
			expect.objectContaining({ id: RUN_ID, state: "finished", parked: 1, cancelled: 2, models: ["p/worker"] }),
		]);
		expect(queue?.runs[0]?.usage?.tokens).toEqual({
			input: 101_101,
			output: 202_202,
			cacheRead: 303_303,
			cacheWrite: 404_404,
		});
		expect(snapshot.spend.monthUsd).toBeCloseTo(1.25);
		expect(snapshot.spend.byRepo).toEqual({ tiny: 1.25 });
		expect(snapshot.indicators.map((tile) => tile.id)).toEqual(["horizon", "unattended", "learning", "cost"]);
		expect(snapshot.indicators.every((tile) => !("href" in tile))).toBe(true);
		expect(snapshot.learning).toMatchObject({ entries: 0, snapshots: 0, writes30d: 0 });
		expect(snapshot.experiments).toEqual([]);
		expect(snapshot.acks).toHaveLength(100);
		expect(snapshot.acks[0]?.id).toBe(acks[50]?.id);
		expect(snapshot.acks[0]?.message).toBe("Done 50 in …");
	});

	it("lists at most 300 tasks per queue, newest first, and keeps the counts whole", async () => {
		const { store } = scratch;
		const first = (await store.addTask({ title: "Task 0", brief: "b" })).task;
		await store.mutate((queue) => {
			for (let index = 1; index < 350; index++) {
				const seq = queue.nextSeq++;
				const id = `t${String(seq).padStart(4, "0")}`;
				queue.tasks.push({
					...structuredClone(first),
					id,
					seq,
					slug: `task-${index}`,
					branch: `relay/task-${index}`,
					title: `Task ${index}`,
					updatedAt: first.updatedAt + index,
				} satisfies Task);
			}
		});
		const snapshot = await buildFleetSnapshot({
			agentDir: scratch.agentDir,
			home: scratch.home,
			services: services(scratch),
			acks: [],
			machine: { controlEnabled: false },
		});
		const [queue] = snapshot.queues;
		expect(queue?.counts.queued).toBe(350);
		expect(queue?.tasks).toHaveLength(300);
		expect(queue?.tasks[0]?.title).toBe("Task 349");
		expect(snapshot.machine).not.toHaveProperty("label");
	});

	it("drops finished tasks first, then runs, then waiting tasks, to fit the body limit", () => {
		const task = (id: number, status: FleetTask["status"]): FleetTask => ({
			id: `t${String(id).padStart(4, "0")}`,
			title: "x".repeat(150),
			status,
			priority: "normal",
			attempts: 0,
			maxAttempts: 2,
			budgets: { turns: 80 },
			costUsd: 0,
			turns: 0,
			source: "text",
			createdAt: id,
			updatedAt: id,
			...(status === "verified" ? { finishedAt: id } : {}),
		});
		const make = (): FleetSnapshot =>
			({
				schema: FLEET_SNAPSHOT_SCHEMA,
				queues: [
					{
						key: QUEUE_KEY,
						counts: { queued: 100, running: 0, verified: 100, parked: 0, removed: 0 },
						tasks: [
							...Array.from({ length: 100 }, (_, index) => task(index + 1, "queued")),
							...Array.from({ length: 100 }, (_, index) => task(index + 101, "verified")),
						],
						runs: [],
					},
				],
				acks: [],
			}) as unknown as FleetSnapshot;
		const size = (value: FleetSnapshot) => Buffer.byteLength(JSON.stringify(value));
		const full = size(make());

		const some = fitSnapshot(make(), full - 5_000);
		expect(size(some)).toBeLessThanOrEqual(full - 5_000);
		const kept = some.queues[0]?.tasks ?? [];
		expect(kept.filter((entry) => entry.status === "queued")).toHaveLength(100);
		const verified = kept.filter((entry) => entry.status === "verified").map((entry) => entry.finishedAt ?? 0);
		expect(verified.length).toBeLessThan(100);
		expect(Math.min(...verified)).toBeGreaterThan(101);

		const few = fitSnapshot(make(), 8_000);
		expect(size(few)).toBeLessThanOrEqual(8_000);
		expect(few.queues[0]?.tasks.every((entry) => entry.status === "queued")).toBe(true);
		expect(few.queues[0]?.counts.verified).toBe(100);
	});
});

describe("applyFleetCommand", () => {
	let scratch: Scratch;
	let deps: FleetCommandDeps;
	let settingsManager: SettingsManager;
	const started: Array<{ repoPath: string; queueDir: string; deadline?: number; spendCapUsd?: number }> = [];

	beforeEach(async () => {
		scratch = await scratchQueue();
		settingsManager = SettingsManager.inMemory();
		started.length = 0;
		deps = {
			agentDir: scratch.agentDir,
			state: new PanelState(scratch.home),
			settingsManager,
			audit: new AuditLog(panelAuditFile(scratch.agentDir)),
			controlEnabled: true,
			receivedAt: Date.now(),
			startRun: async (input) => {
				started.push(input);
				return { pid: 4242, logFile: join(scratch.dir, "runs", "unattended.log") };
			},
		};
		await scratch.store.addTask({ title: "First", brief: "First" });
		await scratch.store.addTask({ title: "Second", brief: "Second" });
	});

	afterEach(() => {
		vi.unstubAllGlobals();
		rmSync(scratch.root, { recursive: true, force: true });
	});

	const apply = (action: FleetCommand["action"], fields: Partial<FleetCommand> = {}) =>
		applyFleetCommand(command(action, fields), deps);
	const read = () => scratch.store.read();
	const task = async (id: string) => (await read()).tasks.find((candidate) => candidate.id === id);

	it("refuses every command while control is off, and any that arrived too late or names nothing here", async () => {
		expect(await applyFleetCommand(command("queue.pause"), { ...deps, controlEnabled: false })).toEqual({
			status: "refused",
			message: CONTROL_OFF_MESSAGE,
		});
		expect((await read()).paused).toBeUndefined();
		const late = await apply("queue.pause", { createdAt: Date.now() - 11 * 60 * 1000 });
		expect(late).toMatchObject({ status: "refused", message: expect.stringContaining("expired") });
		expect(await apply("queue.pause", { queueKey: "local/missing" })).toEqual({
			status: "refused",
			message: "No such queue on this machine.",
		});
		expect(await apply("queue.pause", { queueKey: undefined })).toMatchObject({ status: "refused" });
		expect(await apply("task.priority", { taskId: "t0009", args: { priority: "high" } })).toEqual({
			status: "refused",
			message: "No task t0009 in this queue.",
		});
		expect(await apply("task.priority", { args: { priority: "high" } })).toEqual({
			status: "refused",
			message: "The command names no task.",
		});
		const unknown = readFleetCommand({
			id: commandId(),
			createdAt: Date.now(),
			action: "queue.format-disk",
			args: {},
		});
		expect(unknown && (await applyFleetCommand(unknown, deps))).toMatchObject({
			status: "refused",
			message: expect.stringContaining("does not know the action queue.format-disk"),
		});
		expect(readFleetCommand({ id: "fc_short", createdAt: 1, action: "queue.pause" })).toBeUndefined();

		const audit = await deps.audit.read();
		expect(audit.intact).toBe(true);
		expect(audit.entries.map((entry) => [entry.action, entry.target, entry.detail?.status]).reverse()).toEqual([
			["remote.queue.pause", QUEUE_KEY, "refused"],
			["remote.queue.pause", QUEUE_KEY, "refused"],
			["remote.queue.pause", "local/missing", "refused"],
			["remote.queue.pause", undefined, "refused"],
			["remote.task.priority", `${QUEUE_KEY} t0009`, "refused"],
			["remote.task.priority", QUEUE_KEY, "refused"],
			["remote.unknown", undefined, "refused"],
		]);
		expect(audit.entries.at(-1)?.detail).toMatchObject({ by: "octo", command: expect.stringMatching(/^fc_/) });
	});

	it("pauses, resumes, stops, runs, quarantines and adds through the panel's functions", async () => {
		// A run from relayevals.com is unattended, which is Pro's (D-64); Free's refusal has its own case below.
		cacheRelayPlan(scratch.agentDir, "pro");
		expect(await apply("queue.pause")).toMatchObject({ status: "applied" });
		expect((await read()).paused?.reason).toBe("paused from relayevals.com by octo");
		expect(await apply("queue.run")).toEqual({
			status: "refused",
			message: "The queue is paused. Resume it first.",
		});
		// No run works the queue, so the resume says a run must start before anything goes on (DASH-10).
		expect(await apply("queue.resume")).toEqual({
			status: "applied",
			message:
				"Resumed the queue. No run is working it: start one to go on, and a paused attempt resumes its session.",
		});
		expect(await apply("queue.run", { args: { hours: 2, spendCapUsd: 5 } })).toEqual({
			status: "applied",
			message: "Started a run (pid 4242).",
		});
		expect(started).toEqual([
			expect.objectContaining({ repoPath: scratch.repo, queueDir: scratch.dir, spendCapUsd: 5 }),
		]);
		expect(await apply("queue.run", { args: { hours: -1 } })).toEqual({
			status: "refused",
			message: "hours must be a positive number.",
		});
		expect(await apply("queue.stop")).toEqual({ status: "applied", message: "No run was working the queue." });
		expect(await apply("queue.quarantine", { args: { reason: "a leaked key" } })).toMatchObject({
			status: "applied",
		});
		expect((await read()).quarantined?.reason).toBe("a leaked key");
		expect(await apply("queue.resume")).toMatchObject({
			status: "refused",
			message: expect.stringContaining("quarantined"),
		});
		expect(await apply("queue.quarantine", { args: { reason: "x".repeat(121) } })).toMatchObject({
			status: "refused",
		});
		expect(await apply("queue.unquarantine")).toEqual({ status: "applied", message: "Lifted the quarantine." });
		expect((await read()).paused).toBeUndefined();

		expect(await apply("queue.add", { args: { text: "Document the API", priority: "high", turns: 20 } })).toEqual({
			status: "applied",
			message: "Added t0003.",
		});
		expect(await task("t0003")).toMatchObject({ priority: "high", budgets: { turns: 20 } });
		expect(await apply("queue.add", { args: { text: "x".repeat(2001) } })).toMatchObject({ status: "refused" });
		expect(await apply("queue.add", { args: {} })).toEqual({ status: "refused", message: "text is required." });
		// An issue number is an import, which only this machine's panel or terminal can do; it is not stored as text.
		expect(await apply("queue.add", { args: { text: " #42 " } })).toEqual({
			status: "refused",
			message: `A remote add cannot import an issue. On that machine, add #42 in ${APP_NAME} panel or run ${APP_NAME} queue add '#42'.`,
		});
		expect(await task("t0004")).toBeUndefined();
	});

	it("holds a Free machine to one repository's queue, as `relay queue` does (D-63)", async () => {
		// Another repository on this machine, with a task waiting in its queue.
		const other = await QueueStore.init(join(scratch.home, "acme", "other"), {
			repo: { owner: "acme", name: "other", path: join(scratch.root, "other"), github: "acme/other" },
			baseBranch: "main",
		});
		await other.addTask({ title: "Elsewhere", brief: "Elsewhere" });
		cacheRelayPlan(scratch.agentDir, "free");

		expect(await apply("queue.add", { args: { text: "Document the API" } })).toEqual({
			status: "refused",
			message: expect.stringContaining(
				"This plan works one repository's queue at a time, and acme/other (1 queued) has work in it.",
			),
		});
		expect((await read()).tasks).toHaveLength(2);
		// A run from relayevals.com is refused on Free in any case (D-64, below). The repository question is asked first,
		// so a repository being worked elsewhere is what this refusal names.
		await other.update("t0001", (entry) => {
			entry.status = "running";
		});
		expect(await apply("queue.run")).toEqual({
			status: "refused",
			message: expect.stringContaining("acme/other (1 running) is being worked now."),
		});
		expect(started).toHaveLength(0);

		cacheRelayPlan(scratch.agentDir, "pro");
		expect(await apply("queue.add", { args: { text: "Document the API" } })).toEqual({
			status: "applied",
			message: "Added t0003.",
		});
		expect(await apply("queue.run")).toEqual({ status: "applied", message: "Started a run (pid 4242)." });
		expect(started).toHaveLength(1);
	});

	it("refuses a run on Free, since nobody is at the machine to keep it open, and starts nothing (D-64)", async () => {
		/* A run started from relayevals.com keeps working with nobody at the machine: an unattended run, whatever the
		   button said. The gate refuses it with its own sentence, which ends on what does work on that machine. */
		cacheRelayPlan(scratch.agentDir, "free");

		const refused = await apply("queue.run", { args: { hours: 2 } });

		expect(refused.status).toBe("refused");
		expect(refused.message).toContain("Runs started from relayevals.com are unattended");
		expect(refused.message).toContain("is part of Pro");
		expect(refused.message).toContain("in a terminal or in its panel, works on every plan");
		expect(refused.message).not.toContain("--unattended");
		expect(started).toEqual([]);
		const audit = await deps.audit.read();
		expect(audit.entries[0]).toMatchObject({ action: "remote.queue.run", detail: { status: "refused" } });

		cacheRelayPlan(scratch.agentDir, "pro");
		expect(await apply("queue.run", { args: { hours: 2 } })).toEqual({
			status: "applied",
			message: "Started a run (pid 4242).",
		});
		expect(started).toEqual([expect.objectContaining({ queueDir: scratch.dir, deadline: expect.any(Number) })]);
		expect(started[0]).not.toHaveProperty("attachedTo");
	});

	it("says Relay could not be reached, rather than to upgrade, when an offline machine refuses a run", async () => {
		/* Signed in, with no answer from Relay in three days: the machine runs as Free (D-63), and the account behind
		   it may be paying. The refusal holds, and says what happened. */
		cacheRelayPlan(scratch.agentDir, "pro");
		const cachePath = join(scratch.agentDir, "plan.json");
		const cache = JSON.parse(readFileSync(cachePath, "utf8")) as { fetchedAt: string };
		cache.fetchedAt = new Date(Date.now() - 4 * 24 * 60 * 60 * 1000).toISOString();
		writeFileSync(cachePath, JSON.stringify(cache));
		vi.stubGlobal(
			"fetch",
			vi.fn(async (): Promise<Response> => {
				throw new TypeError("fetch failed");
			}),
		);

		const refused = await apply("queue.run");

		expect(refused.status).toBe("refused");
		expect(refused.message).toContain("Runs started from relayevals.com are unattended");
		expect(refused.message).toContain("could not reach Relay");
		expect(refused.message).toContain("relay plan --refresh");
		expect(refused.message).not.toContain("relay upgrade");
		expect(started).toEqual([]);
	});

	it("drains on a remote queue.pause and pause-all: the running attempt is sent nothing and finishes (DASH-10)", async () => {
		// A live run working t0001: this process stands in for it.
		await scratch.store.update("t0001", (entry) => {
			entry.status = "running";
			entry.startedAt = Date.now() - 1_000;
		});
		writeFileSync(join(scratch.dir, "supervisor.pid"), `${process.pid}\n`);
		const sent = async () =>
			(await readControl(scratch.dir)).map((entry) => [
				entry.action,
				entry.taskId,
				entry.action === "pause" ? entry.reason : undefined,
			]);

		// relayevals.com's Drain says the running attempt finishes, and it does: only the queue pauses.
		expect(await apply("queue.pause")).toEqual({
			status: "applied",
			message: "Paused the queue; running attempts finish.",
		});
		expect((await read()).paused?.reason).toBe("paused from relayevals.com by octo");
		expect(await sent()).toEqual([]);
		// The attempt goes on to its end, so a message still reaches it.
		expect(await apply("task.message", { taskId: "t0001", args: { text: "use the fixture" } })).toMatchObject({
			status: "applied",
		});
		expect(await apply("queue.resume")).toEqual({
			status: "applied",
			message: "Resumed the queue; the run working it goes on.",
		});
		expect(await apply("fleet.pause-all")).toEqual({
			status: "applied",
			message: "Paused 1 queue; running attempts finish.",
		});
		expect(await sent()).toEqual([["message", "t0001", undefined]]);

		// Paused now from this machine's panel or terminal, the attempt is stopping: a remote message is refused rather
		// than lost, and a remote resume calls the pause off.
		await pauseQueueNow(scratch.store, "from the run page");
		expect(await apply("task.message", { taskId: "t0001", args: { text: "one more thing" } })).toMatchObject({
			status: "refused",
			message: expect.stringContaining("t0001 is pausing"),
		});
		expect(await apply("queue.resume")).toEqual({
			status: "applied",
			message: "Resumed the queue; the run working it goes on without pausing.",
		});
		expect(await sent()).toEqual([
			["message", "t0001", undefined],
			["pause", "t0001", "paused from relayevals.com by octo: pause all"],
			["resume", "t0001", undefined],
		]);
		// The waiting task is never sent anything: only a running attempt has a turn to end.
		expect((await read()).tasks.find((entry) => entry.id === "t0002")?.status).toBe("queued");
	});

	it("changes tasks, holds budgets to the ceilings, and reaches a running attempt only while a run works it", async () => {
		await writeOrgPolicy({ maxTurnsPerTask: 50 }, scratch.agentDir);
		expect(await apply("task.priority", { taskId: "t0002", args: { priority: "high" } })).toEqual({
			status: "applied",
			message: "t0002 is now high priority.",
		});
		expect(await apply("task.move", { taskId: "t0001", args: { position: "top" } })).toMatchObject({
			status: "applied",
		});
		expect(await apply("task.move", { taskId: "t0001", args: {} })).toMatchObject({ status: "refused" });
		const tooMany = await apply("task.budget", { taskId: "t0001", args: { turns: 80 } });
		expect(tooMany.status).toBe("refused");
		expect(tooMany.message).toContain("above your limit on this computer of 50");
		expect(await apply("task.budget", { taskId: "t0001", args: { turns: 30, usd: 2 } })).toEqual({
			status: "applied",
			message: "Set t0001's budget to 30 turns and $2.00.",
		});
		expect((await task("t0001"))?.budgets).toEqual({ turns: 30, usd: 2 });

		expect(await apply("task.retry", { taskId: "t0001" })).toEqual({
			status: "refused",
			message: "Task t0001 is queued; only a task that was set aside can be retried.",
		});
		await scratch.store.update("t0001", (entry) => {
			entry.status = "parked";
			entry.parkedReason = "gate failed";
			entry.finishedAt = Date.now();
		});
		expect(await apply("task.retry", { taskId: "t0001", args: { note: "The key is set now" } })).toMatchObject({
			status: "applied",
		});
		expect((await task("t0001"))?.status).toBe("queued");

		expect(await apply("task.split", { taskId: "t0001", args: { parts: ["Part one"] } })).toEqual({
			status: "refused",
			message: "A task splits into 2 to 10 parts.",
		});
		expect(await apply("task.split", { taskId: "t0001", args: { parts: ["Part one", "Part two"] } })).toEqual({
			status: "applied",
			message: "Split t0001 into t0003, t0004.",
		});
		expect(await apply("task.cancel", { taskId: "t0003", args: { note: "not needed" } })).toEqual({
			status: "applied",
			message: "Cancelled t0003.",
		});
		expect((await task("t0003"))?.removedReason).toBe("cancelled by a person: not needed");

		// t0002 stopped mid-attempt: nothing reaches it until a run works the queue.
		await scratch.store.update("t0002", (entry) => {
			entry.status = "running";
		});
		const stopped = await apply("task.message", { taskId: "t0002", args: { text: "use the fixture" } });
		expect(stopped).toMatchObject({ status: "refused", message: expect.stringContaining("Start the run first") });
		expect(await apply("task.message", { taskId: "t0004", args: { text: "hello" } })).toEqual({
			status: "refused",
			message: "Task t0004 is queued. A message reaches only a running task.",
		});
		expect(await apply("task.cancel", { taskId: "t0002" })).toMatchObject({ status: "refused" });
		// A live run: this process stands in for it.
		writeFileSync(join(scratch.dir, "supervisor.pid"), `${process.pid}\n`);
		expect(await apply("task.message", { taskId: "t0002", args: { text: "use the fixture" } })).toMatchObject({
			status: "applied",
		});
		expect(await apply("task.budget", { taskId: "t0002", args: { turns: 40 } })).toEqual({
			status: "applied",
			message: "Set t0002's budget to 40 turns; the running attempt gets it at the end of its turn.",
		});
		expect(await apply("task.cancel", { taskId: "t0002" })).toEqual({
			status: "applied",
			message: "Asked the run to cancel t0002 at the end of its turn.",
		});
		const control = readFileSync(join(scratch.dir, "control.jsonl"), "utf8")
			.trim()
			.split("\n")
			.map((line) => (JSON.parse(line) as { action: string }).action);
		expect(control).toEqual(["message", "budget", "cancel"]);
		expect((await task("t0002"))?.status).toBe("running");
	});

	it("sets ceilings, pauses learning, and brakes every queue", async () => {
		expect(await apply("policy.org", { args: { maxTurnsPerTask: 40, autonomy: "propose" } })).toMatchObject({
			status: "applied",
		});
		expect(await apply("policy.repo", { args: { maxTurnsPerTask: 60 } })).toMatchObject({
			status: "refused",
			message: expect.stringContaining("above your limit on this computer"),
		});
		expect(await apply("policy.repo", { args: { maxTurnsPerTask: 30 } })).toEqual({
			status: "applied",
			message: "Saved the repository's ceilings.",
		});
		expect((await read()).policy).toEqual({ maxTurnsPerTask: 30 });
		expect(await apply("policy.org", { args: { autonomy: "merge" } })).toMatchObject({ status: "refused" });

		expect(await apply("learning.pause")).toMatchObject({ status: "applied" });
		expect(settingsManager.getAutoRefineSettings().enabled).toBe(false);
		expect(await apply("learning.resume")).toMatchObject({ status: "applied" });
		expect(settingsManager.getAutoRefineSettings().enabled).toBe(true);

		expect(await apply("fleet.pause-all")).toEqual({
			status: "applied",
			message: "Paused 1 queue; running attempts finish.",
		});
		expect((await read()).paused?.reason).toBe("paused from relayevals.com by octo: pause all");
		expect(await apply("fleet.stop-all")).toEqual({
			status: "applied",
			message: "Paused 1 queue and stopped 0 runs.",
		});
		const audit = await deps.audit.read();
		expect(audit.entries.map((entry) => entry.action).reverse()).toEqual([
			"remote.policy.org",
			"remote.policy.repo",
			"remote.policy.repo",
			"remote.policy.org",
			"remote.learning.pause",
			"remote.learning.resume",
			"remote.fleet.pause-all",
			"remote.fleet.stop-all",
		]);
	});
});

interface Recorded {
	method: string;
	url: string;
	authorization: string | undefined;
	body: unknown;
}

type Answer = { status: number; body?: unknown; headers?: Record<string, string> };

async function fakeRelay(answer: (request: Recorded, index: number) => Answer): Promise<{
	server: Server;
	origin: string;
	requests: Recorded[];
}> {
	const requests: Recorded[] = [];
	const server = createServer((request: IncomingMessage, response: ServerResponse) => {
		const chunks: Buffer[] = [];
		request.on("data", (chunk: Buffer) => chunks.push(chunk));
		request.on("end", () => {
			const text = Buffer.concat(chunks).toString("utf8");
			const recorded: Recorded = {
				method: request.method ?? "",
				url: request.url ?? "",
				authorization: request.headers.authorization,
				body: text ? JSON.parse(text) : undefined,
			};
			requests.push(recorded);
			const reply = answer(recorded, requests.length - 1);
			response.writeHead(reply.status, { "content-type": "application/json", ...reply.headers });
			response.end(reply.body === undefined ? "" : JSON.stringify(reply.body));
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	return { server, origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests };
}

describe("the remote sync loop", () => {
	let scratch: Scratch;
	let relay: Awaited<ReturnType<typeof fakeRelay>> | undefined;

	beforeEach(async () => {
		scratch = await scratchQueue();
		await scratch.store.addTask({ title: "First", brief: "SECRET-BRIEF" });
		await writeRemoteSettings(scratch.agentDir, { enabled: true, control: true, label: "build box" });
	});

	afterEach(async () => {
		if (relay) await new Promise((resolve) => relay?.server.close(resolve));
		relay = undefined;
		rmSync(scratch.root, { recursive: true, force: true });
	});

	/* THE SNAPSHOTS THIS MACHINE POSTED, in order.

	   Not `relay.requests` by index any more: since D-64 (C13) the same origin
	   also answers GET /api/policy, which the loop asks for in the background,
	   so a positional read of the request list was counting a pull as a sync. */
	const snapshots = () => (relay?.requests ?? []).filter((request) => request.method === "POST");

	const signIn = (origin: string) =>
		saveRelayAccount(
			{ server: origin, producerId: "p1", token: "tok-1", githubLogin: "octo", linkedAt: "2026-09-17T00:00:00Z" },
			relayAccountPath(scratch.agentDir),
		);

	it("sends the snapshot, applies the reply's commands, and acks them on the next sync", async () => {
		const pause = command("queue.pause");
		const late = command("queue.resume", { createdAt: Date.now() - 20 * 60 * 1000 });
		relay = await fakeRelay((_request, index) =>
			index === 0
				? { status: 200, body: { commands: [pause, late, { id: "bad" }], nextSyncSeconds: 45 } }
				: { status: 200, body: { commands: [], nextSyncSeconds: 30 } },
		);
		signIn(relay.origin);
		const controller = new AbortController();
		const waits: number[] = [];
		const end = await runRemoteLoop({
			signal: controller.signal,
			agentDir: scratch.agentDir,
			home: scratch.home,
			services: services(scratch),
			sleep: async (ms) => {
				waits.push(ms);
				if (waits.length === 2) controller.abort();
			},
		});
		expect(end).toBe("aborted");
		// The reply carried commands, so their results went at once, with no wait (the ack sync); then the site's 30 s.
		expect(waits).toEqual([30_000, 30_000]);
		expect(snapshots()).toHaveLength(3);
		const [first, second] = snapshots();
		expect(first).toMatchObject({ method: "POST", url: "/api/fleet/sync", authorization: "Bearer tok-1" });
		const body = first?.body as FleetSnapshot;
		expect(body.schema).toBe(FLEET_SNAPSHOT_SCHEMA);
		expect(body.machine).toMatchObject({ label: "build box", controlEnabled: true });
		expect(body.queues.map((queue) => queue.key)).toEqual([QUEUE_KEY]);
		expect(body.acks).toEqual([]);
		expect(JSON.stringify(body)).not.toContain("SECRET");
		const acks = (second?.body as FleetSnapshot).acks;
		expect(acks.map((ack) => [ack.id, ack.status])).toEqual([
			[pause.id, "applied"],
			[late.id, "refused"],
		]);
		expect(acks[1]?.message).toContain("expired");
		expect((await scratch.store.read()).paused?.reason).toBe("paused from relayevals.com by octo");
		const state = await readRemoteState(scratch.agentDir);
		expect(state.acks).toEqual([]);
		expect(state.lastError).toBeUndefined();
		expect(state.lastSyncAt).toBeGreaterThan(0);
		const audit = await new AuditLog(panelAuditFile(scratch.agentDir)).read();
		expect(audit.entries.map((entry) => entry.action).reverse()).toEqual([
			"remote.queue.pause",
			"remote.queue.resume",
		]);
	});

	it("pulls the team policy when the reply names a version it does not hold (D-64, C13)", async () => {
		/* THE REPLY CARRIES A NUMBER, NEVER THE DOCUMENT. A machine that holds a
		   different version asks GET /api/policy for the document itself, so a
		   change an admin published reaches it within one sync rather than
		   within the hour. The pull is fire-and-forget: the sync tick does not
		   wait for it, which is why this polls for the request. */
		// The in-process gap guard is per process, and this suite runs many loops.
		resetTeamPolicyBackoff();
		relay = await fakeRelay((request) =>
			request.method === "GET"
				? {
						status: 200,
						body: {
							version: 4,
							team: { slug: "acme" },
							policy: { schema: "relay.team.harness-policy/1", ceilings: { turns_per_task: 12 } },
						},
					}
				: { status: 200, body: { commands: [], nextSyncSeconds: 30, teamPolicyVersion: 4 } },
		);
		signIn(relay.origin);
		const controller = new AbortController();
		await runRemoteLoop({
			signal: controller.signal,
			agentDir: scratch.agentDir,
			home: scratch.home,
			services: services(scratch),
			sleep: async () => {
				controller.abort();
			},
		});

		for (let attempt = 0; attempt < 50 && cachedTeamPolicy(scratch.agentDir) === undefined; attempt += 1) {
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		const pulled = relay.requests.find((request) => request.method === "GET");
		expect(pulled).toMatchObject({ url: "/api/policy", authorization: "Bearer tok-1" });
		// No body goes with it: nothing about this machine leaves on this call.
		expect(pulled?.body).toBeUndefined();
		expect(cachedTeamPolicy(scratch.agentDir)).toEqual({
			version: 4,
			teamSlug: "acme",
			ceilings: { maxTurnsPerTask: 12 },
		});
	});

	it("rewrites a team autonomy a site cannot read, instead of going dark on a bare 400 (D-64, C13)", async () => {
		/* THE HAZARD THIS CLOSES. `autonomyFrom: "team"` is a new value of an
		   existing enum, not a new field. A site from before TEAM-04 refuses the
		   whole snapshot for it with the same 400 — but an invalid enum is not an
		   `unrecognized_keys` issue, so the answer names no path, and PRO-05's
		   retry falls back to "leave out every extension". For a required field
		   that retry would still carry the value, be refused again, and the
		   machine would stop syncing for as long as the two versions disagreed.
		   So this extension's strip REWRITES the value rather than removing the
		   key, and the machine keeps syncing whatever the site is running. */
		resetTeamPolicyBackoff();
		let clock = Date.now();
		const posted: FleetSnapshot[] = [];
		relay = await fakeRelay((request) => {
			const body = request.body as FleetSnapshot;
			posted.push(body);
			return body.queues.some((queue) => queue.effective.autonomyFrom === "team")
				? // A bare refusal, exactly as a site before PRO-05 and before this slice answers.
					{ status: 400, body: { error: "invalid_request" } }
				: { status: 200, body: { commands: [], nextSyncSeconds: 30 } };
		});
		signIn(relay.origin);
		/* A team policy that lowers autonomy below this machine's own default,
		   so the snapshot really does carry `autonomyFrom: "team"`. */
		writeTeamPolicyCache(
			{
				server: relay.origin,
				producerId: "p1",
				fetchedAt: new Date(clock).toISOString(),
				policy: { version: 3, teamSlug: "acme", ceilings: { autonomy: "propose" } },
			},
			teamPolicyCachePath(scratch.agentDir),
		);

		const controller = new AbortController();
		const slept: number[] = [];
		const end = await runRemoteLoop({
			signal: controller.signal,
			agentDir: scratch.agentDir,
			home: scratch.home,
			services: services(scratch),
			now: () => clock,
			sleep: async (ms) => {
				slept.push(ms);
				// Only before the third tick: an hour on, the real value is offered again.
				if (slept.length === 2) clock += EXTENSION_RETRY_MS + 60_000;
				if (slept.length === 3) controller.abort();
			},
		});

		expect(end).toBe("aborted");
		const layers = posted.map((body) => body.queues[0]?.effective.autonomyFrom);
		//  tick 1: refused, then taken.   tick 2: held out, one request.   tick 3: offered again.
		expect(layers).toEqual(["team", "org", "org", "team", "org"]);

		/* THE LEVEL ITSELF NEVER CHANGED. An older site is told the truth about
		   what this machine will do and loses only which of the two layers above
		   the repository asked for it. */
		expect(posted.every((body) => body.queues[0]?.effective.autonomy === "propose")).toBe(true);
		// And the rest of the snapshot went as it was: this is a rewrite, not a cull.
		expect(posted[1]?.queues[0]?.key).toBe(QUEUE_KEY);
		expect(posted[1]?.queues[0]?.counts.queued).toBe(1);
		expect(posted[1]?.machine.controlEnabled).toBe(true);

		// Syncing, not dark: no error recorded, and the acks state moved on.
		const state = await readRemoteState(scratch.agentDir);
		expect(state.lastError).toBeUndefined();
		expect(state.lastSyncAt).toBeGreaterThan(0);
	});

	it("keeps unsent acks on disk, and sends them after a failed sync", async () => {
		await writeRemoteState(scratch.agentDir, {
			version: 1,
			acks: [{ id: "fc_000000000000000000000abc", status: "applied", message: "Paused the queue.", at: 1 }],
		});
		relay = await fakeRelay((_request, index) =>
			index === 0 ? { status: 503, body: { error: "unavailable" } } : { status: 200, body: { commands: [] } },
		);
		signIn(relay.origin);
		const controller = new AbortController();
		const waits: number[] = [];
		await runRemoteLoop({
			signal: controller.signal,
			agentDir: scratch.agentDir,
			home: scratch.home,
			services: services(scratch),
			sleep: async (ms) => {
				waits.push(ms);
				if (waits.length === 1) {
					const state = await readRemoteState(scratch.agentDir);
					expect(state.acks).toHaveLength(1);
					expect(state.lastError).toBe("relayevals.com answered 503.");
				}
				if (waits.length === 2) controller.abort();
			},
		});
		expect(waits).toEqual([30_000, 30_000]);
		expect(snapshots().map((request) => (request.body as FleetSnapshot).acks.length)).toEqual([1, 1]);
		expect((await readRemoteState(scratch.agentDir)).acks).toEqual([]);
	});

	it("backs off from 30 seconds to 5 minutes while the site is down, and honours retry-after", async () => {
		relay = await fakeRelay((_request, index) =>
			index === 5
				? { status: 429, body: { error: "slow_down" }, headers: { "retry-after": "400" } }
				: { status: 503, body: { error: "unavailable" } },
		);
		signIn(relay.origin);
		const controller = new AbortController();
		const waits: number[] = [];
		await runRemoteLoop({
			signal: controller.signal,
			agentDir: scratch.agentDir,
			home: scratch.home,
			services: services(scratch),
			sleep: async (ms) => {
				waits.push(ms / 1000);
				if (waits.length === 7) controller.abort();
			},
		});
		expect(waits).toEqual([30, 60, 120, 300, 300, 400, 300]);
	});

	it("stops and turns sync off when the sign-in is revoked, and stops when there is no sign-in", async () => {
		relay = await fakeRelay(() => ({ status: 401, body: { error: "invalid_token" } }));
		signIn(relay.origin);
		const end = await runRemoteLoop({
			signal: new AbortController().signal,
			agentDir: scratch.agentDir,
			home: scratch.home,
			services: services(scratch),
			sleep: async () => {
				throw new Error("a revoked sign-in must not be retried");
			},
		});
		expect(end).toBe("revoked");
		expect(snapshots()).toHaveLength(1);
		expect((await readRemoteSettings(scratch.agentDir)).enabled).toBe(false);
		expect((await readRemoteState(scratch.agentDir)).lastError).toBe(REVOKED_MESSAGE);

		const stopped = await runRemoteLoop({
			signal: new AbortController().signal,
			agentDir: scratch.agentDir,
			home: scratch.home,
			services: services(scratch),
		});
		expect(stopped).toBe("disabled");

		await writeRemoteSettings(scratch.agentDir, { enabled: true, control: false });
		rmSync(relayAccountPath(scratch.agentDir));
		const signedOut = await runRemoteLoop({
			signal: new AbortController().signal,
			agentDir: scratch.agentDir,
			home: scratch.home,
			services: services(scratch),
		});
		expect(signedOut).toBe("signed-out");
		expect(snapshots()).toHaveLength(1);
	});

	it("refuses commands while control is off, and still syncs", async () => {
		await writeRemoteSettings(scratch.agentDir, { enabled: true, control: false });
		const pause = command("queue.pause");
		relay = await fakeRelay((_request, index) => ({
			status: 200,
			body: { commands: index === 0 ? [pause] : [], nextSyncSeconds: 30 },
		}));
		signIn(relay.origin);
		const controller = new AbortController();
		let ticks = 0;
		await runRemoteLoop({
			signal: controller.signal,
			agentDir: scratch.agentDir,
			home: scratch.home,
			services: services(scratch),
			sleep: async () => {
				if (++ticks === 2) controller.abort();
			},
		});
		expect((snapshots()[1]?.body as FleetSnapshot).acks).toEqual([
			{ id: pause.id, status: "refused", message: CONTROL_OFF_MESSAGE, at: expect.any(Number) },
		]);
		expect((snapshots()[0]?.body as FleetSnapshot).machine.controlEnabled).toBe(false);
		expect((await scratch.store.read()).paused).toBeUndefined();
	});
});

describe("the remote agent process", () => {
	let root: string;
	let agentDir: string;

	beforeEach(() => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "relay-remote-agent-")));
		agentDir = join(root, "agent");
		mkdirSync(agentDir, { recursive: true });
	});

	afterEach(async () => {
		await stopRemoteAgent(agentDir).catch(() => undefined);
		rmSync(root, { recursive: true, force: true });
	});

	it("claims the pid file once, and gives it up only when it names this process", async () => {
		expect(await claimRemotePid(agentDir)).toEqual({ claimed: true });
		expect(await claimRemotePid(agentDir)).toEqual({ claimed: true });
		expect(await remoteAgentPid(agentDir)).toBe(process.pid);
		await releasePid(agentDir, process.pid + 1);
		expect(existsSync(remotePidPath(agentDir))).toBe(true);
		await releasePid(agentDir);
		expect(existsSync(remotePidPath(agentDir))).toBe(false);
		writeFileSync(remotePidPath(agentDir), "999999999\n");
		expect(await remoteAgentPid(agentDir)).toBeUndefined();
		expect(await claimRemotePid(agentDir)).toEqual({ claimed: true });
		await releasePid(agentDir);
	});

	it("starts a detached agent, finds it running, and stops it", async () => {
		const entrypoint = join(root, "fake-agent.mjs");
		writeFileSync(
			entrypoint,
			[
				'import { writeFileSync } from "node:fs";',
				'import { join } from "node:path";',
				'writeFileSync(join(process.env.RELAY_CODING_AGENT_DIR, "remote.pid"), String(process.pid));',
				'console.log("agent", process.argv.slice(2).join(" "));',
				'process.on("SIGTERM", () => process.exit(0));',
				"setInterval(() => {}, 1000);",
			].join("\n"),
		);
		const started = await startRemoteAgent({ agentDir, entrypoint, execArgv: [] });
		expect(started.pid).toBeGreaterThan(0);
		for (let tries = 0; tries < 100 && (await remoteAgentPid(agentDir)) === undefined; tries++) {
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		expect(await remoteAgentPid(agentDir)).toBe(started.pid);
		expect(await startRemoteAgent({ agentDir, entrypoint, execArgv: [] })).toMatchObject({
			alreadyRunning: started.pid,
		});
		expect(await stopRemoteAgent(agentDir)).toBe(started.pid);
		expect(await remoteAgentPid(agentDir)).toBeUndefined();
		expect(existsSync(remotePidPath(agentDir))).toBe(false);
		expect(readFileSync(started.logFile, "utf8")).toContain("agent remote run");
		expect(await stopRemoteAgent(agentDir)).toBeUndefined();
	});

	it("is started by ensureRemoteAgent only when sync is on and the machine is signed in", async () => {
		const starts: string[] = [];
		const agent: RemoteAgentControl = {
			start: async (dir) => {
				starts.push(dir);
				return { pid: 1, logFile: join(dir, "remote.log") };
			},
			stop: async () => undefined,
		};
		await ensureRemoteAgent({ agentDir, agent });
		await writeRemoteSettings(agentDir, { enabled: true, control: false });
		await ensureRemoteAgent({ agentDir, agent });
		expect(starts).toEqual([]);
		saveRelayAccount(
			{ server: "http://127.0.0.1:9", producerId: "p1", token: "t", githubLogin: null, linkedAt: "" },
			relayAccountPath(agentDir),
		);
		await ensureRemoteAgent({ agentDir, agent });
		expect(starts).toEqual([agentDir]);
		const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
		try {
			writeFileSync(remotePidPath(agentDir), `${child.pid}\n`);
			await ensureRemoteAgent({ agentDir, agent });
			expect(starts).toHaveLength(1);
		} finally {
			child.kill();
			rmSync(remotePidPath(agentDir), { force: true });
		}
		const failing: RemoteAgentControl = {
			start: async () => {
				throw new Error("never thrown to the caller");
			},
			stop: async () => undefined,
		};
		await expect(ensureRemoteAgent({ agentDir, agent: failing })).resolves.toBeUndefined();
	});
});
