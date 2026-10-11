/**
 * PRO-05: what `relay remote` sends for relayevals.com's Runs and Usage pages, and how a machine keeps syncing with a
 * site that does not know those fields yet.
 *
 * Each run's turns, the budgets that bound and its tokens must be the numbers its attempt records hold (the records
 * the first result and the run report read). The window's totals must be `relay panel`'s own Usage figures. The price
 * sheet must name its date. And a site that refuses the new fields must not stop the rest from syncing. Everything runs
 * against scratch queues and a fake relayevals.com on a loopback port.
 */

import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getModel, MODEL_PRICES_AS_OF } from "@relay/ai";
import { type AttemptRecord, QueueStore, type Task } from "@relay/supervisor";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.js";
import {
	refusedExtensions,
	refusedFields,
	SNAPSHOT_EXTENSIONS,
	withoutExtensions,
} from "../src/core/fleet/extensions.js";
import { runRemoteLoop } from "../src/core/fleet/remote.js";
import { readRemoteState, writeRemoteSettings } from "../src/core/fleet/remote-files.js";
import { buildFleetSnapshot, type FleetSnapshot, type FleetSnapshotServices } from "../src/core/fleet/snapshot.js";
import { ModelRegistry } from "../src/core/model-registry.js";
import { firstResultLines } from "../src/core/queue/contract.js";
import { FREE_PLAN, type PlanState } from "../src/core/relay-account/plan.js";
import { relayAccountPath, saveRelayAccount } from "../src/core/relay-account/store.js";
import { SettingsManager } from "../src/core/settings-manager.js";
import type { PanelEvent } from "../src/panel/api-types.js";
import { readPriceSheet } from "../src/panel/prices.js";
import { PanelState } from "../src/panel/state.js";
import { computeUsage } from "../src/panel/usage.js";

const QUEUE_KEY = "local/usage-1234abcd";
const DAY_MS = 24 * 60 * 60 * 1000;
const HAIKU = "anthropic/claude-haiku-4-5";
const SONNET = "anthropic/claude-sonnet-4-5";
const CUSTOM = "local/my-llama";

interface Scratch {
	root: string;
	agentDir: string;
	home: string;
	dir: string;
	store: QueueStore;
}

async function scratchQueue(): Promise<Scratch> {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "relay-fleet-usage-")));
	const agentDir = join(root, "agent");
	const home = join(agentDir, "supervisor");
	const repo = join(root, "usage");
	mkdirSync(repo, { recursive: true });
	const dir = join(home, QUEUE_KEY);
	const store = await QueueStore.init(dir, {
		repo: { owner: "local", name: "usage-1234abcd", path: repo },
		baseBranch: "main",
	});
	return { root, agentDir, home, dir, store };
}

function services(scratch: Scratch, registry?: ModelRegistry): FleetSnapshotServices {
	const authStorage = AuthStorage.inMemory();
	return {
		authStorage,
		modelRegistry: registry ?? ModelRegistry.inMemory(authStorage),
		settingsManager: SettingsManager.inMemory(),
		accountPath: relayAccountPath(scratch.agentDir),
		env: {},
		github: { history: async () => ({ ok: false, reason: "No GitHub in tests." }) },
		discoverDaemons: async () => [],
		state: new PanelState(scratch.home),
	};
}

function snapshotOf(scratch: Scratch, registry?: ModelRegistry, now?: number): Promise<FleetSnapshot> {
	return buildFleetSnapshot({
		agentDir: scratch.agentDir,
		home: scratch.home,
		services: services(scratch, registry),
		acks: [],
		machine: { controlEnabled: false },
		...(now === undefined ? {} : { now }),
	});
}

/**
 * A run whose attempts are `records`, each one's `attempt.finished` carrying what its record says, as the queue runner
 * writes them: its turns, spend, tokens (when it has them) and the budget that stopped it.
 */
function writeRun(
	scratch: Scratch,
	runId: string,
	startedAt: number,
	attempts: Array<{ taskId: string; model: string; record: AttemptRecord }>,
): void {
	const ts = (at: number) => new Date(at).toISOString();
	const events: PanelEvent[] = [{ ts: ts(startedAt), type: "run.started", model: attempts[0]?.model ?? HAIKU }];
	for (const { taskId, model, record } of attempts) {
		events.push({ ts: ts(record.startedAt), type: "attempt.started", taskId, attempt: record.attempt, model });
		events.push({
			ts: ts(record.finishedAt),
			type: "attempt.finished",
			taskId,
			attempt: record.attempt,
			outcome: record.outcome,
			costUsd: record.costUsd,
			turns: record.turns,
			...(record.tokens ? { tokens: record.tokens } : {}),
			...(record.budget ? { budget: record.budget } : {}),
		});
	}
	const last = Math.max(startedAt, ...attempts.map((entry) => entry.record.finishedAt));
	const costUsd = attempts.reduce((sum, entry) => sum + (entry.record.costUsd ?? 0), 0);
	events.push({ ts: ts(last + 1), type: "run.finished", stopReason: "drained", costUsd });
	mkdirSync(join(scratch.dir, "runs", runId), { recursive: true });
	writeFileSync(
		join(scratch.dir, "runs", runId, "events.jsonl"),
		`${events.map((event) => JSON.stringify({ ...event, run: runId })).join("\n")}\n`,
	);
}

/** Adds `records` to a task's history, as the queue does when each attempt ends. */
async function record(scratch: Scratch, taskId: string, records: AttemptRecord[]): Promise<Task> {
	return scratch.store.update(taskId, (task) => {
		task.history.push(...records);
		task.attempts = task.history.length;
	});
}

const PRO: PlanState = {
	plan: {
		...FREE_PLAN,
		plan: "pro",
		limits: { queueRepositories: null, unattended: true, router: true, sandboxChecks: true, runners: false },
	},
	freshness: "cache",
};

describe("the snapshot's runs and usage (PRO-05)", () => {
	let scratch: Scratch;
	const now = Date.now();
	const start = now - 2 * 60 * 60 * 1000;

	beforeEach(async () => {
		scratch = await scratchQueue();
	});

	afterEach(() => {
		rmSync(scratch.root, { recursive: true, force: true });
	});

	it("sends each run's turns, the budgets that bound and its tokens, as its attempt records hold them", async () => {
		const { store } = scratch;
		await store.addTask({ title: "Add a health route", brief: "b" });
		await store.addTask({ title: "Fix the flaky test", brief: "b" });
		const first: AttemptRecord[] = [
			{
				attempt: 1,
				startedAt: start,
				finishedAt: start + 60_000,
				outcome: "interrupted",
				costUsd: 0.5,
				turns: 80,
				tokens: { input: 1_000, output: 200, cacheRead: 30_000, cacheWrite: 4_000 },
				budget: "turns",
			},
			{
				attempt: 2,
				startedAt: start + 70_000,
				finishedAt: start + 130_000,
				outcome: "interrupted",
				costUsd: 0.25,
				turns: 12,
				tokens: { input: 500, output: 100, cacheRead: 10_000, cacheWrite: 0 },
				budget: "time",
			},
		];
		// Logged before attempts carried tokens: it spent, so its tokens are unknown, never zero.
		const second: AttemptRecord[] = [
			{
				attempt: 1,
				startedAt: start + 140_000,
				finishedAt: start + 200_000,
				outcome: "gate_failed",
				costUsd: 1,
				turns: 7,
				budget: "spend",
			},
		];
		await record(scratch, "t0001", first);
		await record(scratch, "t0002", second);
		writeRun(scratch, "20260919T090000Z-aaaa", start, [
			...first.map((entry) => ({ taskId: "t0001", model: HAIKU, record: entry })),
			...second.map((entry) => ({ taskId: "t0002", model: HAIKU, record: entry })),
		]);

		const snapshot = await snapshotOf(scratch);
		const run = snapshot.queues[0]?.runs[0];
		const records = (await store.read()).tasks.flatMap((task) => task.history);
		const known = records.filter((entry) => entry.tokens);
		expect(run?.usage).toEqual({
			turns: records.reduce((sum, entry) => sum + (entry.turns ?? 0), 0),
			bound: { turns: 1, spend: 1, time: 1 },
			tokens: {
				input: known.reduce((sum, entry) => sum + (entry.tokens?.input ?? 0), 0),
				output: known.reduce((sum, entry) => sum + (entry.tokens?.output ?? 0), 0),
				cacheRead: known.reduce((sum, entry) => sum + (entry.tokens?.cacheRead ?? 0), 0),
				cacheWrite: known.reduce((sum, entry) => sum + (entry.tokens?.cacheWrite ?? 0), 0),
			},
			tokensUnknown: 1,
		});
		expect(run?.usage?.turns).toBe(99);
		expect(run?.costUsd).toBeCloseTo(1.75);

		// The same figures `relay panel`'s Runs table shows for the run.
		const [row] = await new PanelState(scratch.home).allRuns();
		expect(run?.usage).toMatchObject({ turns: row?.turns, tokens: row?.tokens, tokensUnknown: row?.tokensUnknown });
		expect(run?.usage?.bound).toEqual({ turns: 0, spend: 0, time: 0, ...row?.bound });
	});

	it("names the budget that bound as the first result does, for turns, time and spend", async () => {
		const budgets = ["turns", "time", "spend"] as const;
		const phrases = {
			turns: "the turn budget bound",
			time: "the time limit bound",
			spend: "the spend budget bound",
		} as const;
		for (const [index, budget] of budgets.entries()) {
			const taskId = `t000${index + 1}`;
			await scratch.store.addTask({ title: `Bound by ${budget}`, brief: "b" });
			const since = start + index * 600_000;
			const entry: AttemptRecord = {
				attempt: 1,
				startedAt: since + 1_000,
				finishedAt: since + 60_000,
				outcome: "interrupted",
				costUsd: 0.1,
				turns: 5 + index,
				tokens: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 },
				budget,
			};
			const task = await record(scratch, taskId, [entry]);
			writeRun(scratch, `20260919T0${index}0000Z-bbbb`, since, [{ taskId, model: HAIKU, record: entry }]);
			const [line] = firstResultLines({ task, since, stopReason: "drained", plan: PRO }).filter((text) =>
				text.includes("spent"),
			);
			expect(line).toContain(phrases[budget]);
		}

		const snapshot = await snapshotOf(scratch);
		const runs = snapshot.queues[0]?.runs ?? [];
		expect(runs).toHaveLength(3);
		for (const [index, budget] of budgets.entries()) {
			const run = runs.find((candidate) => candidate.id === `20260919T0${index}0000Z-bbbb`);
			expect(run?.usage?.bound, budget).toEqual({ turns: 0, spend: 0, time: 0, [budget]: 1 });
			expect(run?.usage?.turns).toBe(5 + index);
		}
		expect(snapshot.usage?.bound).toEqual({ attempts: 3, turns: 1, spend: 1, time: 1 });
	});

	it("sends the Usage page's own totals for the last 30 days, with unknown tokens counted apart", async () => {
		await scratch.store.addTask({ title: "One", brief: "b" });
		await scratch.store.addTask({ title: "Two", brief: "b" });
		const attempts = [
			{
				taskId: "t0001",
				model: HAIKU,
				record: {
					attempt: 1,
					startedAt: start,
					finishedAt: start + 60_000,
					outcome: "verified",
					costUsd: 0.4,
					turns: 9,
					tokens: { input: 100, output: 50, cacheRead: 1_000, cacheWrite: 200 },
				} satisfies AttemptRecord,
			},
			{
				taskId: "t0002",
				model: SONNET,
				record: {
					attempt: 1,
					startedAt: start + 100_000,
					finishedAt: start + 160_000,
					outcome: "gate_failed",
					costUsd: 0.6,
					turns: 4,
					budget: "turns",
				} satisfies AttemptRecord,
			},
		];
		for (const { taskId, record: entry } of attempts) await record(scratch, taskId, [entry]);
		await scratch.store.update("t0001", (task) => {
			task.status = "verified";
			task.finishedAt = start + 60_000;
		});
		writeRun(scratch, "20260919T090000Z-cccc", start, attempts);
		// A run from 40 days ago is outside the window.
		const old = now - 40 * DAY_MS;
		writeRun(scratch, "20260810T090000Z-dddd", old, [
			{
				taskId: "t0002",
				model: HAIKU,
				record: {
					attempt: 1,
					startedAt: old,
					finishedAt: old + 1_000,
					outcome: "error",
					costUsd: 9,
					turns: 3,
					tokens: { input: 9, output: 9, cacheRead: 9, cacheWrite: 9 },
				},
			},
		]);

		const snapshot = await snapshotOf(scratch, undefined, now);
		const panel = await computeUsage(
			new PanelState(scratch.home),
			{ group: "model" },
			await readPriceSheet(scratch.agentDir),
			now,
		);
		expect(snapshot.usage).toMatchObject({
			from: panel.from,
			to: panel.to,
			totalUsd: panel.totalUsd,
			runsUsd: panel.runsUsd,
			plansUsd: panel.plansUsd,
			runs: 1,
			resolved: 1,
			costPerResolvedUsd: panel.resolved.costPerTaskUsd,
			bound: { attempts: 2, turns: 1, spend: 0, time: 0 },
			tokens: { buckets: { input: 100, output: 50, cacheRead: 1_000, cacheWrite: 200 }, counted: 1, unknown: 1 },
		});
		expect(snapshot.usage?.totalUsd).toBeCloseTo(1);
		expect(snapshot.usage?.to).toBe(new Date(now).toISOString().slice(0, 10));
		expect(snapshot.usage?.byModel.map((row) => [row.model, row.usd])).toEqual(
			panel.rows.map((row) => [row.key, row.usd]),
		);
		const sonnet = snapshot.usage?.byModel.find((row) => row.model === SONNET);
		// Unknown, not zero: the only attempt on this model has no tokens on its record.
		expect(sonnet?.tokens).toEqual({ counted: 0, unknown: 1 });
		// The spend tile and the usage block agree on the window's dollars.
		expect(snapshot.usage?.totalUsd).toBeCloseTo(snapshot.spend.monthUsd, 10);
	});

	it("names the price sheet's date, and the rates of the catalogue models it priced with", async () => {
		writeFileSync(
			join(scratch.agentDir, "models.json"),
			JSON.stringify({
				providers: { anthropic: { modelOverrides: { "claude-sonnet-4-5": { cost: { input: 4 } } } } },
			}),
		);
		const registry = ModelRegistry.create(AuthStorage.inMemory(), join(scratch.agentDir, "models.json"));
		await scratch.store.addTask({ title: "One", brief: "b" });
		const entry = (attempt: number, costUsd: number): AttemptRecord => ({
			attempt,
			startedAt: start + attempt * 1_000,
			finishedAt: start + attempt * 1_000 + 500,
			outcome: "interrupted",
			costUsd,
			turns: 1,
			tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
		});
		writeRun(scratch, "20260919T090000Z-eeee", start, [
			{ taskId: "t0001", model: HAIKU, record: entry(1, 0.3) },
			{ taskId: "t0001", model: SONNET, record: entry(2, 0.2) },
			{ taskId: "t0001", model: CUSTOM, record: entry(3, 0.1) },
		]);

		const snapshot = await snapshotOf(scratch, registry);
		const haiku = getModel("anthropic", "claude-haiku-4-5").cost;
		const sonnet = getModel("anthropic", "claude-sonnet-4-5").cost;
		expect(snapshot.pricing?.asOf).toBe(MODEL_PRICES_AS_OF);
		expect(snapshot.pricing?.asOf).toMatch(/^\d{4}-\d{2}-\d{2}$/u);
		expect(snapshot.pricing?.customChangedAt).toBeGreaterThan(0);
		expect(snapshot.pricing?.rates).toEqual([
			{
				model: HAIKU,
				input: haiku.input,
				output: haiku.output,
				cacheRead: haiku.cacheRead,
				cacheWrite: haiku.cacheWrite,
				from: "catalogue",
			},
			{
				model: SONNET,
				input: 4,
				output: sonnet.output,
				cacheRead: sonnet.cacheRead,
				cacheWrite: sonnet.cacheWrite,
				from: "models.json",
			},
		]);
		// A model the catalogue does not list is counted on the price sheet, never named there.
		expect(snapshot.pricing?.uncatalogued).toBe(1);
		expect(JSON.stringify(snapshot.pricing)).not.toContain("my-llama");
		expect(JSON.stringify(snapshot.pricing)).not.toContain(scratch.root);
	});

	it("sends no tokens for a run whose records name none, and the count of attempts they leave out", async () => {
		await scratch.store.addTask({ title: "Old", brief: "b" });
		const entry: AttemptRecord = {
			attempt: 1,
			startedAt: start,
			finishedAt: start + 1_000,
			outcome: "gate_failed",
			costUsd: 0.2,
			turns: 3,
		};
		await record(scratch, "t0001", [entry]);
		writeRun(scratch, "20260919T090000Z-ffff", start, [{ taskId: "t0001", model: HAIKU, record: entry }]);
		const run = (await snapshotOf(scratch)).queues[0]?.runs[0];
		expect(run?.usage).toEqual({ turns: 3, bound: { turns: 0, spend: 0, time: 0 }, tokensUnknown: 1 });
		expect(run?.usage).not.toHaveProperty("tokens");
	});
});

describe("snapshot extensions (PRO-05)", () => {
	const snapshot = (): FleetSnapshot =>
		({
			schema: "relay.fleet.snapshot/1",
			queues: [{ key: QUEUE_KEY, runs: [{ id: "r1", usage: { turns: 1 } }, { id: "r2" }], tasks: [] }],
			usage: { from: "2026-09-01" },
			pricing: { asOf: "2026-09-10" },
			acks: [],
		}) as unknown as FleetSnapshot;

	it("leaves the named extensions out of a copy, and the snapshot handed in as it was", () => {
		const whole = snapshot();
		const without = withoutExtensions(whole, ["usage"]);
		expect(without).not.toHaveProperty("usage");
		expect(without).not.toHaveProperty("pricing");
		expect(without.queues[0]?.runs.map((run) => Object.keys(run))).toEqual([["id"], ["id"]]);
		expect(whole.usage).toBeDefined();
		expect(whole.queues[0]?.runs[0]?.usage).toBeDefined();
		expect(withoutExtensions(whole, [])).toEqual(whole);
	});

	it("finds the extensions a refusal names, and takes a refusal that names nothing as all of them", () => {
		const all = SNAPSHOT_EXTENSIONS.map((extension) => extension.name);
		expect(all).toContain("usage");
		expect(refusedExtensions(undefined)).toEqual(all);
		expect(refusedExtensions(["pricing"])).toEqual(["usage"]);
		expect(refusedExtensions(["queues[].runs[].usage"])).toEqual(["usage"]);
		expect(refusedExtensions(["usage.byModel[].tokens"])).toEqual(["usage"]);
		expect(refusedExtensions(["usages", "queues[].tasks[].brief"])).toEqual([]);
		expect(refusedFields({ error: "invalid_request" })).toBeUndefined();
		expect(refusedFields({ error: "invalid_request", unrecognized: [] })).toBeUndefined();
		expect(refusedFields({ error: "invalid_request", unrecognized: ["pricing", 7, "x".repeat(300)] })).toEqual([
			"pricing",
		]);
		expect(refusedFields("not an object")).toBeUndefined();
	});
});

interface Recorded {
	body: FleetSnapshot;
}

type Answer = { status: number; body?: unknown };

async function fakeRelay(answer: (body: FleetSnapshot, index: number) => Answer): Promise<{
	server: Server;
	origin: string;
	requests: Recorded[];
}> {
	const requests: Recorded[] = [];
	const server = createServer((request: IncomingMessage, response: ServerResponse) => {
		const chunks: Buffer[] = [];
		request.on("data", (chunk: Buffer) => chunks.push(chunk));
		request.on("end", () => {
			const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as FleetSnapshot;
			requests.push({ body });
			const reply = answer(body, requests.length - 1);
			response.writeHead(reply.status, { "content-type": "application/json" });
			response.end(reply.body === undefined ? "" : JSON.stringify(reply.body));
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	return { server, origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests };
}

/** Whether a snapshot carries any of PRO-05's fields, which a site from before it refuses. */
function carriesUsage(body: FleetSnapshot): boolean {
	return "usage" in body || "pricing" in body || body.queues.some((queue) => queue.runs.some((run) => "usage" in run));
}

describe("syncing with a site that does not know the new fields yet (PRO-05)", () => {
	let scratch: Scratch;
	let relay: Awaited<ReturnType<typeof fakeRelay>> | undefined;

	beforeEach(async () => {
		scratch = await scratchQueue();
		await scratch.store.addTask({ title: "First", brief: "SECRET-BRIEF" });
		const entry: AttemptRecord = {
			attempt: 1,
			startedAt: Date.now() - 60_000,
			finishedAt: Date.now() - 1_000,
			outcome: "interrupted",
			costUsd: 0.1,
			turns: 2,
			tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
			budget: "turns",
		};
		await record(scratch, "t0001", [entry]);
		writeRun(scratch, "20260919T090000Z-abcd", Date.now() - 120_000, [
			{ taskId: "t0001", model: HAIKU, record: entry },
		]);
		await writeRemoteSettings(scratch.agentDir, { enabled: true, control: false });
	});

	afterEach(async () => {
		if (relay) await new Promise((resolve) => relay?.server.close(resolve));
		relay = undefined;
		rmSync(scratch.root, { recursive: true, force: true });
	});

	const signIn = (origin: string) =>
		saveRelayAccount(
			{ server: origin, producerId: "p1", token: "tok-1", githubLogin: "octo", linkedAt: "2026-09-17T00:00:00Z" },
			relayAccountPath(scratch.agentDir),
		);

	/** Runs the loop for `ticks` syncs, the clock moving on by `step` ms after each. */
	async function loop(ticks: number, steps: readonly number[]): Promise<{ waits: number[]; log: string[] }> {
		let clock = Date.now();
		const waits: number[] = [];
		const log: string[] = [];
		const controller = new AbortController();
		await runRemoteLoop({
			signal: controller.signal,
			agentDir: scratch.agentDir,
			home: scratch.home,
			services: services(scratch),
			now: () => clock,
			log: (line) => log.push(line),
			sleep: async (ms) => {
				waits.push(ms);
				clock += steps[waits.length - 1] ?? ms;
				if (waits.length === ticks) controller.abort();
			},
		});
		return { waits, log };
	}

	it("sends the snapshot again at once without them, keeps them out for an hour, then offers them again", async () => {
		// As relayevals.com answered before PRO-05: a bare 400 for any field it does not know.
		relay = await fakeRelay((body) =>
			carriesUsage(body)
				? { status: 400, body: { error: "invalid_request" } }
				: { status: 200, body: { commands: [], nextSyncSeconds: 30 } },
		);
		signIn(relay.origin);
		const { waits, log } = await loop(3, [30_000, 61 * 60 * 1000, 30_000]);

		expect(relay.requests.map((request) => carriesUsage(request.body))).toEqual([true, false, false, true, false]);
		// Every sync landed, so the loop never backed off.
		expect(waits).toEqual([30_000, 30_000, 30_000]);
		const state = await readRemoteState(scratch.agentDir);
		expect(state.lastError).toBeUndefined();
		expect(state.lastSyncAt).toBeGreaterThan(0);
		// A bare 400 names nothing, so every extension is left out: usage, sandbox, schedules and router.
		expect(log.filter((line) => line.includes("does not take usage"))).toHaveLength(2);
		// What went is the snapshot as it was before, whole: the queue, its run and its spend.
		const sent = relay.requests[1]?.body;
		expect(sent?.queues[0]?.runs[0]?.id).toBe("20260919T090000Z-abcd");
		expect(sent?.spend.monthUsd).toBeCloseTo(0.1);
		expect(JSON.stringify(sent)).not.toContain("SECRET");
	});

	it("sends them to a site that takes them, in one request", async () => {
		relay = await fakeRelay(() => ({ status: 200, body: { commands: [], nextSyncSeconds: 30 } }));
		signIn(relay.origin);
		await loop(2, []);
		expect(relay.requests).toHaveLength(2);
		const body = relay.requests[0]?.body;
		expect(body?.queues[0]?.runs[0]?.usage).toMatchObject({ turns: 2, bound: { turns: 1, spend: 0, time: 0 } });
		expect(body?.pricing?.asOf).toBe(MODEL_PRICES_AS_OF);
		expect(body?.usage?.tokens.counted).toBe(1);
	});

	it("leaves out what the site names, and reports a refusal no extension explains as before", async () => {
		relay = await fakeRelay((body, index) =>
			index === 0
				? { status: 400, body: { error: "invalid_request", unrecognized: ["queues[].runs[].usage"] } }
				: carriesUsage(body)
					? { status: 500 }
					: { status: 400, body: { error: "invalid_request", unrecognized: ["queues[].tasks[].brief"] } },
		);
		signIn(relay.origin);
		const { waits, log } = await loop(1, []);
		// The retry went without the extension; its refusal named a field no extension owns, so nothing more was tried.
		expect(relay.requests.map((request) => carriesUsage(request.body))).toEqual([true, false]);
		expect(waits).toEqual([30_000]);
		expect(log.some((line) => line.includes("does not take"))).toBe(false);
		expect((await readRemoteState(scratch.agentDir)).lastError).toContain("refused the snapshot (400)");
	});
});
