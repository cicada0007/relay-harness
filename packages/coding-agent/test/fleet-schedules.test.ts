/**
 * Schedules (PRO-01): the label a person types for a scheduled prompt, the numbers-only fire history each job keeps,
 * and what `relay remote` sends of them — never the prompt, the folder or the session file — with the repositories
 * that run unattended beside them. Then the panel's Schedules route, and a site older than the block: sync goes on
 * without it and offers it again later. Nothing here reaches the network, a daemon, or this machine's config.
 */

import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { QueueStore } from "@relay/supervisor";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { takeLabelOption } from "../src/cli/daemon-command.js";
import { AuthStorage } from "../src/core/auth-storage.js";
import {
	type AgentCronJob,
	AgentCronJobStore,
	MAX_CRON_FIRES,
	MAX_SCHEDULE_LABEL_LENGTH,
} from "../src/core/cron-jobs.js";
import { EXTENSION_RETRY_MS, SNAPSHOT_EXTENSIONS } from "../src/core/fleet/extensions.js";
import { runRemoteLoop } from "../src/core/fleet/remote.js";
import { readRemoteState, writeRemoteSettings } from "../src/core/fleet/remote-files.js";
import { type FleetSchedules, fitScheduleFires, SCHEDULE_LIMITS } from "../src/core/fleet/schedules.js";
import { buildFleetSnapshot, type FleetSnapshot, type FleetSnapshotServices } from "../src/core/fleet/snapshot.js";
import { ModelRegistry } from "../src/core/model-registry.js";
import { relayAccountPath, saveRelayAccount } from "../src/core/relay-account/store.js";
import { SettingsManager } from "../src/core/settings-manager.js";
import { createPanelAccess } from "../src/panel/access.js";
import type { PanelSchedules } from "../src/panel/api-types.js";
import { FleetReader } from "../src/panel/fleet.js";
import { daemonScheduledJobs, type ScheduledJobsReader } from "../src/panel/schedules-view.js";
import { createPanelServer, type PanelServer } from "../src/panel/server.js";
import { PanelState } from "../src/panel/state.js";
import { get } from "./panel-test-server.js";

const QUEUE_KEY = "local/tiny-1234abcd";
const START = new Date("2026-09-19T09:00:00.000Z");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/* ── SENTINELS: text a schedule carries that must never leave the machine ── */
const PROMPT = "SENTINEL-PROMPT summarize the ACME refund tickets";
const CWD = "/srv/sentinel/work/SENTINEL-CWD";
const SESSION_FILE = "/srv/sentinel/.relay/agent/sessions/SENTINEL-SESSION.jsonl";
const LAST_ERROR = "SENTINEL-ERROR in /srv/sentinel/work";
const EXPRESSION = "0 9 * * 1-5";
const SESSION_ID = "01925f3a-7c1b-7d2e-8f00-1a2b3c4d5e6f";

let roots: string[] = [];

function scratchRoot(): string {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "relay-schedules-")));
	roots.push(root);
	return root;
}

afterEach(() => {
	for (const root of roots) rmSync(root, { recursive: true, force: true });
	roots = [];
});

function newStore(): AgentCronJobStore {
	return new AgentCronJobStore(join(scratchRoot(), "cron-jobs.json"));
}

function createJob(store: AgentCronJobStore, fields: { label?: string; scheduleText?: string; now?: Date } = {}) {
	return store.create({
		activeSessionId: "live-1",
		sessionId: SESSION_ID,
		sessionFile: SESSION_FILE,
		cwd: CWD,
		prompt: PROMPT,
		scheduleText: fields.scheduleText ?? "every 1m",
		now: fields.now ?? START,
		...(fields.label === undefined ? {} : { label: fields.label }),
	});
}

describe("a scheduled prompt's label", () => {
	it("is one line, trimmed, at most 200 characters, and cleared by an empty label", () => {
		const store = newStore();
		expect(createJob(store, { label: "  Morning check  \nSENTINEL-SECOND-LINE" }).label).toBe("Morning check");
		expect(createJob(store, { label: "y".repeat(300) }).label).toHaveLength(MAX_SCHEDULE_LABEL_LENGTH);
		expect(createJob(store, { label: "   " }).label).toBeUndefined();

		const job = createJob(store);
		expect(job.label).toBeUndefined();
		expect(store.setLabel(job.id, "Nightly triage")?.label).toBe("Nightly triage");
		expect(store.list().find((entry) => entry.id === job.id)?.label).toBe("Nightly triage");
		const cleared = store.setLabel(job.id, "");
		expect(cleared).toBeDefined();
		expect(cleared && "label" in cleared).toBe(false);
		expect(store.setLabel("no-such-job", "x")).toBeUndefined();
	});

	it("is never set on a heartbeat, whose label can be the agent's own words", () => {
		const store = newStore();
		const heartbeat = store.createHeartbeat({
			activeSessionId: "live-1",
			sessionId: SESSION_ID,
			sessionFile: SESSION_FILE,
			cwd: CWD,
			prompt: "check in",
			scheduleText: "every 5m",
			now: START,
		});
		expect(() => store.setLabel(heartbeat.id, "mine")).toThrow("only a scheduled prompt");
	});

	it("is read from --label on the command line, and refused when it is not one line of 200 characters", () => {
		expect(takeLabelOption(["worker", "0", "9", "--label", "Morning check", "*", "*"])).toEqual({
			rest: ["worker", "0", "9", "*", "*"],
			label: "Morning check",
		});
		expect(takeLabelOption(["job-1", "--label=  Nightly  "])).toEqual({ rest: ["job-1"], label: "Nightly" });
		expect(takeLabelOption(["job-1", "--label", ""])).toEqual({ rest: ["job-1"], label: "" });
		expect(takeLabelOption(["worker", "every", "5m"])).toEqual({ rest: ["worker", "every", "5m"] });
		expect(() => takeLabelOption(["job-1", "--label", "two\nlines"])).toThrow("one line");
		expect(() => takeLabelOption(["job-1", "--label", "z".repeat(201)])).toThrow("at most 200 characters");
		expect(takeLabelOption(["job-1", "--label", "z".repeat(200)]).label).toHaveLength(200);
		expect(() => takeLabelOption(["job-1", "--label"])).toThrow("--label needs a value");
	});
});

describe("a job's fire history", () => {
	it("records each fire as numbers: when it was claimed, what came of it, how long, and the session it prompted", () => {
		const store = newStore();
		const job = createJob(store);
		const claimedAt = new Date(START.getTime() + MINUTE + 1_000);
		const [ran] = store.claimDue(claimedAt, claimedAt);
		expect(ran).toBeDefined();
		store.recordDispatchResult(ran!.id, { now: new Date(claimedAt.getTime() + 4_200), outcome: "ran" });

		const later = new Date(claimedAt.getTime() + 2 * MINUTE);
		const [failed] = store.claimDue(later, later);
		store.recordDispatchResult(failed!.id, {
			now: new Date(later.getTime() + 800),
			outcome: "ran",
			error: new Error("boom"),
		});

		const again = new Date(later.getTime() + 2 * MINUTE);
		const [skipped] = store.claimDue(again, again);
		store.recordDispatchResult(skipped!.id, { now: again, outcome: "skipped" });

		const lost = new Date(again.getTime() + 2 * MINUTE);
		store.claimDue(lost, lost);
		store.recoverInterruptedDispatches(new Date(lost.getTime() + 30_000));

		const fires = store.list().find((entry) => entry.id === job.id)?.fires;
		expect(fires).toEqual([
			{ at: claimedAt.getTime(), outcome: "ran", durationMs: 4_200, sessionId: SESSION_ID },
			{ at: later.getTime(), outcome: "failed", durationMs: 800, sessionId: SESSION_ID },
			{ at: again.getTime(), outcome: "skipped", durationMs: 0 },
			{ at: lost.getTime(), outcome: "interrupted", durationMs: 30_000 },
		]);
		// Nothing of the prompt or its answer is in a fire.
		expect(JSON.stringify(fires)).not.toContain("SENTINEL");
	});

	it("keeps the newest 50 fires", () => {
		const store = newStore();
		const job = createJob(store);
		for (let index = 0; index < 60; index++) {
			store.recordRunResult(job.id, { now: new Date(START.getTime() + index * MINUTE) });
		}
		const kept = store.list().find((entry) => entry.id === job.id);
		expect(kept?.runCount).toBe(60);
		expect(kept?.fires).toHaveLength(MAX_CRON_FIRES);
		expect(kept?.fires?.[0]?.at).toBe(START.getTime() + 10 * MINUTE);
		expect(kept?.fires?.at(-1)?.at).toBe(START.getTime() + 59 * MINUTE);
	});

	it("drops a malformed fire read from disk, and keeps its job", () => {
		const path = join(scratchRoot(), "cron-jobs.json");
		const store = new AgentCronJobStore(path);
		const job = createJob(store);
		const file = JSON.parse(readFileSync(path, "utf8")) as { jobs: Array<Record<string, unknown>> };
		(file.jobs[0] as Record<string, unknown>)["fires"] = [
			{ at: "yesterday", outcome: "ran" },
			{ at: 5, outcome: "exploded" },
			{ at: 7, outcome: "ran", durationMs: 12 },
		];
		writeFileSync(path, JSON.stringify(file));
		expect(new AgentCronJobStore(path).list().find((entry) => entry.id === job.id)?.fires).toEqual([
			{ at: 7, outcome: "ran", durationMs: 12 },
		]);
	});
});

/* ────────────────────────────────────────────────────────────────────────────
   WHAT LEAVES THE MACHINE
   ──────────────────────────────────────────────────────────────────────────── */

interface Scratch {
	root: string;
	agentDir: string;
	home: string;
	dir: string;
	store: QueueStore;
}

async function scratchQueue(): Promise<Scratch> {
	const root = scratchRoot();
	const agentDir = join(root, "agent");
	const home = join(agentDir, "supervisor");
	const repo = join(root, "tiny");
	mkdirSync(repo, { recursive: true });
	const dir = join(home, QUEUE_KEY);
	const store = await QueueStore.init(dir, {
		repo: { owner: "local", name: "tiny-1234abcd", path: repo },
		baseBranch: "main",
	});
	return { root, agentDir, home, dir, store };
}

function services(scratch: Scratch, scheduledJobs: ScheduledJobsReader): FleetSnapshotServices {
	const authStorage = AuthStorage.inMemory();
	return {
		authStorage,
		modelRegistry: ModelRegistry.inMemory(authStorage),
		settingsManager: SettingsManager.inMemory(),
		accountPath: relayAccountPath(scratch.agentDir),
		env: {},
		github: { history: async () => ({ ok: false, reason: "No GitHub in tests." }) },
		discoverDaemons: async () => [],
		state: new PanelState(scratch.home),
		scheduledJobs,
	};
}

/** A job as a daemon's `cron_list` answers it, carrying every sentinel. */
function job(fields: Partial<AgentCronJob> & { id: string }): AgentCronJob {
	return {
		status: "active",
		source: "cron",
		activeSessionId: "SENTINEL-ACTIVE-SESSION",
		sessionId: SESSION_ID,
		sessionFile: SESSION_FILE,
		cwd: CWD,
		prompt: PROMPT,
		schedule: { kind: "cron", expression: EXPRESSION },
		createdAt: new Date(Date.now() - DAY).toISOString(),
		updatedAt: new Date(Date.now() - HOUR).toISOString(),
		nextRunAt: new Date(Date.now() + HOUR).toISOString(),
		lastRunAt: new Date(Date.now() - HOUR).toISOString(),
		lastError: LAST_ERROR,
		runCount: 30,
		...fields,
	};
}

const uuid = (last: number) => `0f8b5a52-3c1e-4b9e-9a51-${last.toString(16).padStart(12, "0")}`;

function writeRun(dir: string, runId: string, events: Array<Record<string, unknown>>): void {
	mkdirSync(join(dir, "runs", runId), { recursive: true });
	writeFileSync(
		join(dir, "runs", runId, "events.jsonl"),
		`${events.map((event) => JSON.stringify({ run: runId, ...event })).join("\n")}\n`,
	);
}

describe("the schedules block of the snapshot", () => {
	let scratch: Scratch;

	beforeEach(async () => {
		scratch = await scratchQueue();
	});

	it("sends numbers and the label its person typed, never the prompt, folder, session file, expression or error", async () => {
		const now = Date.now();
		const fires = Array.from({ length: 30 }, (_, index) => ({
			at: now - (30 - index) * HOUR,
			outcome: "ran" as const,
			durationMs: 1_500,
			sessionId: SESSION_ID,
		}));
		const jobs: AgentCronJob[] = [
			job({ id: uuid(1), label: "Morning check for src/billing/refund.ts", fires }),
			job({
				id: uuid(2),
				label: "y".repeat(300),
				schedule: { kind: "interval", expression: "every 10m", intervalMs: 600_000 },
			}),
			job({
				id: uuid(3),
				source: "heartbeat",
				label: "SENTINEL-HEARTBEAT-LABEL",
				schedule: { kind: "interval", expression: "every 5m", intervalMs: 300_000 },
			}),
			job({
				id: uuid(4),
				source: "rlm_heartbeat",
				label: "SENTINEL-AGENT-LABEL",
				schedule: { kind: "interval", expression: "every 5m", intervalMs: 300_000 },
			}),
			job({
				id: uuid(5),
				status: "cancelled",
				lastRunAt: new Date(now - 60 * DAY).toISOString(),
				nextRunAt: undefined,
			}),
			job({ id: uuid(6), status: "paused", nextRunAt: new Date(now + HOUR).toISOString() }),
			job({ id: "not-a-uuid" }),
		];
		const snapshot = await buildFleetSnapshot({
			agentDir: scratch.agentDir,
			home: scratch.home,
			services: services(scratch, async () => ({ jobs, listed: "all" })),
			acks: [],
			machine: { controlEnabled: false },
			now,
		});
		const text = JSON.stringify(snapshot);

		for (const secret of ["SENTINEL", "ACME", EXPRESSION, "every 10m", "/srv/", "refund.ts", SESSION_FILE]) {
			expect(text, secret).not.toContain(secret);
		}
		const block = snapshot.schedules;
		expect(block?.listed).toBe("all");
		// The agent's own heartbeat, a job cancelled 60 days ago and a malformed id are not listed.
		expect(block?.entries.map((entry) => entry.id).sort()).toEqual([uuid(1), uuid(2), uuid(3), uuid(6)]);
		expect(block?.total).toBe(4);
		const cron = block?.entries.find((entry) => entry.id === uuid(1));
		expect(cron).toMatchObject({ kind: "cron", status: "active", label: "Morning check for …", runCount: 30 });
		expect(cron?.nextRunAt).toBe(Date.parse(jobs[0]!.nextRunAt!));
		expect(cron?.fires).toHaveLength(SCHEDULE_LIMITS.fires);
		expect(cron?.fires.at(-1)).toEqual({
			at: fires.at(-1)!.at,
			outcome: "ran",
			durationMs: 1_500,
			runId: SESSION_ID,
		});
		expect(Object.keys(cron ?? {}).sort()).toEqual([
			"fires",
			"id",
			"kind",
			"label",
			"lastRunAt",
			"nextRunAt",
			"runCount",
			"status",
		]);
		expect(block?.entries.find((entry) => entry.id === uuid(2))?.label?.length).toBeLessThanOrEqual(200);
		const heartbeat = block?.entries.find((entry) => entry.id === uuid(3));
		expect(heartbeat?.kind).toBe("heartbeat");
		expect(heartbeat).not.toHaveProperty("label");
		const paused = block?.entries.find((entry) => entry.id === uuid(6));
		expect(paused?.status).toBe("paused");
		expect(paused).not.toHaveProperty("nextRunAt");
	});

	it("lists a repository's unattended runs as a schedule, with the live run's end time, and not a run somebody watched", async () => {
		const now = Date.now();
		const until = new Date(now + 2 * HOUR).toISOString();
		writeRun(scratch.dir, "20260919T010000Z-aaaa", [
			{
				ts: new Date(now - 5 * HOUR).toISOString(),
				type: "run.started",
				model: "p/w",
				unattended: true,
				until: new Date(now - 3 * HOUR).toISOString(),
			},
			{ ts: new Date(now - 4 * HOUR).toISOString(), type: "run.finished", stopReason: "drained" },
		]);
		writeRun(scratch.dir, "20260919T020000Z-bbbb", [
			{ ts: new Date(now - 3 * HOUR).toISOString(), type: "run.started", model: "p/w" },
			{ ts: new Date(now - 2 * HOUR).toISOString(), type: "run.finished", stopReason: "drained" },
		]);
		writeRun(scratch.dir, "20260919T030000Z-cccc", [
			{ ts: new Date(now - HOUR).toISOString(), type: "run.started", model: "p/w", unattended: true, until },
		]);
		// The run holds its queue: a live supervisor.
		writeFileSync(join(scratch.dir, "supervisor.pid"), `${process.pid}\n`);

		const snapshot = await buildFleetSnapshot({
			agentDir: scratch.agentDir,
			home: scratch.home,
			services: services(scratch, async () => ({ jobs: [job({ id: uuid(1) })], listed: "no_daemon" })),
			acks: [],
			machine: { controlEnabled: false },
			now,
		});
		const block = snapshot.schedules;
		expect(block?.listed).toBe("no_daemon");
		// A live unattended run comes first.
		expect(block?.entries[0]).toEqual({
			id: QUEUE_KEY,
			kind: "unattended",
			status: "active",
			lastRunAt: now - HOUR,
			endsAt: Date.parse(until),
			runCount: 2,
			fires: [
				{ at: now - 5 * HOUR, outcome: "ran", durationMs: HOUR, runId: "20260919T010000Z-aaaa" },
				{ at: now - HOUR, outcome: "running", runId: "20260919T030000Z-cccc" },
			],
		});
		expect(JSON.stringify(block)).not.toContain("20260919T020000Z-bbbb");
	});

	it("says a read that failed may be incomplete, rather than sending none or failing the sync", async () => {
		const snapshot = await buildFleetSnapshot({
			agentDir: scratch.agentDir,
			home: scratch.home,
			services: services(scratch, async () => {
				throw new Error("daemon went away");
			}),
			acks: [],
			machine: { controlEnabled: false },
			now: Date.now(),
		});
		expect(snapshot.schedules).toEqual({ listed: "partial", total: 0, entries: [] });
		expect(snapshot.queues.map((queue) => queue.key)).toEqual([QUEUE_KEY]);
	});
});

describe("fitting the snapshot", () => {
	it("cuts schedules' fires to their newest five, then to none, before any row goes", () => {
		const block = (): FleetSchedules => ({
			listed: "all",
			total: 50,
			entries: Array.from({ length: 50 }, (_, index) => ({
				id: uuid(index),
				kind: "cron" as const,
				status: "active" as const,
				runCount: 20,
				fires: Array.from({ length: 20 }, (_, fire) => ({ at: fire, outcome: "ran" as const, durationMs: 1_000 })),
			})),
		});
		const full = { schedules: block() };
		const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
		const fiveEach = size({
			schedules: {
				...block(),
				entries: block().entries.map((entry) => ({ ...entry, fires: entry.fires.slice(-5) })),
			},
		});

		expect(fitScheduleFires(full, size(full)).schedules.entries[0]?.fires).toHaveLength(20);
		const trimmed = fitScheduleFires({ schedules: block() }, fiveEach);
		expect(trimmed.schedules.entries.every((entry) => entry.fires.length === 5)).toBe(true);
		expect(trimmed.schedules.entries[0]?.fires[0]?.at).toBe(15);
		const bare = fitScheduleFires({ schedules: block() }, fiveEach - 1);
		expect(bare.schedules.entries).toHaveLength(50);
		expect(bare.schedules.entries.every((entry) => entry.fires.length === 0)).toBe(true);
	});
});

describe("reading the daemons' schedules", () => {
	const daemon = (status: "current" | "stale" | "unreachable" | "orphan-file") => ({
		socketPath: join(tmpdir(), `relay-no-such-${status}.sock`),
		status,
		isDefault: false,
	});

	it("says none runs, one did not answer, or they could not be listed — never an empty list as if complete", async () => {
		expect(await daemonScheduledJobs(async () => [])()).toEqual({ jobs: [], listed: "no_daemon" });
		expect(await daemonScheduledJobs(async () => [daemon("orphan-file")])()).toEqual({
			jobs: [],
			listed: "no_daemon",
		});
		expect(await daemonScheduledJobs(async () => [daemon("unreachable")])()).toEqual({ jobs: [], listed: "partial" });
		// A daemon listed as answering whose socket is gone.
		expect(await daemonScheduledJobs(async () => [daemon("current")])()).toEqual({ jobs: [], listed: "partial" });
		expect(
			await daemonScheduledJobs(async () => {
				throw new Error("ps failed");
			})(),
		).toEqual({ jobs: [], listed: "partial" });
	});
});

/* ────────────────────────────────────────────────────────────────────────────
   THE PANEL'S PAGE
   ──────────────────────────────────────────────────────────────────────────── */

describe("the panel's Schedules route", () => {
	let panel: PanelServer | undefined;

	afterEach(async () => {
		await panel?.close();
		panel = undefined;
	});

	it("shows this machine its own prompts and fires, since they never leave it", async () => {
		const scratch = await scratchQueue();
		const state = new PanelState(scratch.home);
		const authStorage = AuthStorage.inMemory();
		const jobs = [
			job({
				id: uuid(1),
				label: "Morning check",
				fires: [{ at: 1_000, outcome: "ran", durationMs: 5, sessionId: SESSION_ID }],
			}),
			job({ id: uuid(4), source: "rlm_heartbeat" }),
		];
		panel = createPanelServer({
			access: createPanelAccess("test-token"),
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
			setupAdvisor: () => ({ proposeCommands: async () => [], proposeFix: async () => undefined }),
			scheduledJobs: async () => ({ jobs, listed: "all" }),
		});
		const port = await panel.listen(0);
		const login = await get(port, "", "/login?token=test-token");
		const setCookie = login.headers["set-cookie"];
		const cookie = String(Array.isArray(setCookie) ? setCookie[0] : setCookie).split(";")[0] ?? "";

		const reply = await get(port, cookie, "/api/schedules");
		expect(reply.status).toBe(200);
		const view = JSON.parse(reply.text) as PanelSchedules;
		expect(view.listed).toBe("all");
		expect(view.jobs).toHaveLength(1);
		expect(view.jobs[0]).toMatchObject({
			id: uuid(1),
			kind: "cron",
			label: "Morning check",
			prompt: PROMPT,
			expression: EXPRESSION,
			cwd: CWD,
			lastError: LAST_ERROR,
			fires: [{ at: 1_000, outcome: "ran", durationMs: 5, runId: SESSION_ID }],
		});
		expect(view.unattended).toEqual([]);
		expect((await get(port, "", "/api/schedules")).status).not.toBe(200);
	});
});

/* ────────────────────────────────────────────────────────────────────────────
   A SITE THAT DOES NOT TAKE THE BLOCK YET (PRO-05's extensions)
   ──────────────────────────────────────────────────────────────────────────── */

type Refusal = { unrecognized?: string[] } | undefined;

/** A site that answers 400 with `refuse(body)` when it returns a refusal, and takes the snapshot otherwise. */
async function fakeRelay(refuse: (body: FleetSnapshot) => Refusal | false): Promise<{
	server: Server;
	origin: string;
	requests: FleetSnapshot[];
}> {
	const requests: FleetSnapshot[] = [];
	const server = createServer((request: IncomingMessage, response: ServerResponse) => {
		const chunks: Buffer[] = [];
		request.on("data", (chunk: Buffer) => chunks.push(chunk));
		request.on("end", () => {
			const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as FleetSnapshot;
			requests.push(body);
			const refusal = refuse(body);
			response.writeHead(refusal === false ? 200 : 400, { "content-type": "application/json" });
			response.end(
				JSON.stringify(
					refusal === false
						? { commands: [], nextSyncSeconds: 30 }
						: { error: "invalid_request", ...(refusal ?? {}) },
				),
			);
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	return { server, origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests };
}

describe("a site that does not take schedules yet", () => {
	let scratch: Scratch;
	let relay: Awaited<ReturnType<typeof fakeRelay>> | undefined;

	beforeEach(async () => {
		scratch = await scratchQueue();
		await writeRemoteSettings(scratch.agentDir, { enabled: true, control: false });
	});

	afterEach(async () => {
		if (relay) await new Promise((resolve) => relay?.server.close(resolve));
		relay = undefined;
	});

	const signIn = (origin: string) =>
		saveRelayAccount(
			{ server: origin, producerId: "p1", token: "tok-1", githubLogin: "octo", linkedAt: "2026-09-19T00:00:00Z" },
			relayAccountPath(scratch.agentDir),
		);
	const jobs: ScheduledJobsReader = async () => ({ jobs: [job({ id: uuid(1), label: "Morning" })], listed: "all" });

	it("is an extension: a site that names it as unknown gets the rest of the snapshot at once, the others kept", async () => {
		// A site from PRO-05 on that has not deployed PRO-01: it names what it did not know.
		relay = await fakeRelay((body) => ("schedules" in body ? { unrecognized: ["schedules"] } : false));
		signIn(relay.origin);
		const lines: string[] = [];
		const controller = new AbortController();
		await runRemoteLoop({
			signal: controller.signal,
			agentDir: scratch.agentDir,
			home: scratch.home,
			services: services(scratch, jobs),
			log: (line) => lines.push(line),
			sleep: async () => controller.abort(),
		});
		const [refused, resent] = relay.requests;
		expect(relay.requests).toHaveLength(2);
		expect(refused?.schedules?.entries.map((entry) => entry.id)).toEqual([uuid(1)]);
		expect(resent).not.toHaveProperty("schedules");
		// Only the extension the site named is left out.
		expect("usage" in (resent ?? {})).toBe("usage" in (refused ?? {}));
		expect(resent?.queues.map((queue) => queue.key)).toEqual([QUEUE_KEY]);
		expect(lines.some((line) => line.includes("does not take schedules yet"))).toBe(true);
		expect(SNAPSHOT_EXTENSIONS.find((extension) => extension.name === "schedules")?.fields).toEqual(["schedules"]);
		expect((await readRemoteState(scratch.agentDir)).lastError).toBeUndefined();
	});

	it("keeps a site from before PRO-05 syncing, holds the block out for an hour, then offers it again", async () => {
		let deployed = false;
		// A site from before PRO-05 names nothing: any field it does not know is a bare 400.
		relay = await fakeRelay((body) => (!deployed && "schedules" in body ? undefined : false));
		signIn(relay.origin);
		let clock = START.getTime();
		const controller = new AbortController();
		const offsets = [30_000, EXTENSION_RETRY_MS, 30_000];
		const perTick: number[] = [];
		await runRemoteLoop({
			signal: controller.signal,
			agentDir: scratch.agentDir,
			home: scratch.home,
			services: services(scratch, jobs),
			now: () => clock,
			sleep: async () => {
				perTick.push(relay?.requests.length ?? 0);
				const next = offsets.shift();
				if (next === undefined) {
					controller.abort();
					return;
				}
				// The site deploys during the hour the block is held out.
				if (offsets.length === 1) deployed = true;
				clock += next;
			},
		});
		const sent = relay.requests.map((body) => "schedules" in body);
		// Refused with it and taken without it; held out 30 s later; offered after the hour and taken; sent from then on.
		expect(sent).toEqual([true, false, false, true, true]);
		expect(perTick).toEqual([2, 3, 4, 5]);
		expect((await readRemoteState(scratch.agentDir)).lastError).toBeUndefined();
	});
});
