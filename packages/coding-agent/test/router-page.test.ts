/**
 * PRO-04: the Router page. Each tier's best-first list and whether the person set it or Relay chose it; spend split
 * between the Decider and the workers from a real run's own events, adding up to its report to the cent; the same
 * tokens priced at the frontier model's catalogue rates; the snapshot's `router` block, catalogue ids only; the sync
 * that keeps working against a relayevals.com that has not deployed the block yet; and the panel's Models page drawing
 * it all, dashes included. Nothing here reaches the network or this machine's config.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import {
	createServer,
	request as httpRequest,
	type IncomingMessage,
	type Server,
	type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type FauxProviderRegistration, getModel, MODEL_PRICES_AS_OF, registerFauxProvider } from "@relay/ai";
import {
	formatUsd,
	type QueueCommands,
	QueueStore,
	RunEventLog,
	type RunRequest,
	type RunResult,
	runSupervisor,
	type TaskReviewer,
	type TaskRouter,
	type TokenBuckets,
	writePlanRecord,
	writeRunReport,
} from "@relay/supervisor";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ENV_AGENT_DIR } from "../src/config.js";
import { AuthStorage } from "../src/core/auth-storage.js";
import {
	EXTENSION_RETRY_MS,
	refusedExtensions,
	SNAPSHOT_EXTENSIONS,
	withoutExtensions,
} from "../src/core/fleet/extensions.js";
import { runRemoteLoop } from "../src/core/fleet/remote.js";
import { writeRemoteSettings } from "../src/core/fleet/remote-files.js";
import { buildFleetSnapshot, type FleetSnapshot, type FleetSnapshotServices } from "../src/core/fleet/snapshot.js";
import { ModelRegistry } from "../src/core/model-registry.js";
import { ModelHealth, TEAM_CANDIDATES } from "../src/core/model-team.js";
import { relayAccountPath, saveRelayAccount } from "../src/core/relay-account/store.js";
import { InMemorySettingsStorage, type Settings, SettingsManager } from "../src/core/settings-manager.js";
import { createPanelAccess } from "../src/panel/access.js";
import type { PanelEvent, PanelRouterView } from "../src/panel/api-types.js";
import { FleetReader } from "../src/panel/fleet.js";
import {
	frontierModel,
	priceTokens,
	rangeRoleSpend,
	readRouterTiers,
	roleTotal,
	runRoleSpend,
	spendRole,
} from "../src/panel/router-view.js";
import { createPanelServer, type PanelServer } from "../src/panel/server.js";
import { computeSpend, PanelState, summarizeRun } from "../src/panel/state.js";
import { paintPanel } from "./panel-headless.js";
import { cacheRelayPlan } from "./utilities.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const QUEUE_KEY = "local/router-1234abcd";
const WITHHOLD_HOUR = EXTENSION_RETRY_MS;

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

/** A repository on `main` with one commit, as the supervisor's own tests make one. */
function initRepo(dir: string): void {
	execFileSync("git", ["init", "-q", "-b", "main", dir]);
	git(dir, "config", "user.name", "Test");
	git(dir, "config", "user.email", "test@example.com");
	git(dir, "config", "commit.gpgsign", "false");
	writeFileSync(join(dir, "README.md"), "base\n");
	git(dir, "add", "README.md");
	git(dir, "commit", "-q", "-m", "base");
}

function settingsWith(global: Settings): SettingsManager {
	const storage = new InMemorySettingsStorage();
	storage.withLock("global", () => JSON.stringify(global));
	storage.withLock("project", () => JSON.stringify({}));
	return SettingsManager.fromStorage(storage);
}

/** A machine signed in to Anthropic with a key, so the catalogue's Anthropic models can run. */
function anthropicServices(settingsManager: SettingsManager): Omit<FleetSnapshotServices, "github" | "state"> {
	const authStorage = AuthStorage.inMemory();
	authStorage.setRuntimeApiKey("anthropic", "anthropic-key");
	return { authStorage, modelRegistry: ModelRegistry.inMemory(authStorage), settingsManager, env: {} };
}

const tokens = (input: number, output: number, cacheRead: number, cacheWrite: number): TokenBuckets => ({
	input,
	output,
	cacheRead,
	cacheWrite,
});

/* ──────────────────────────────────────────────────────────────────────────── */

describe("the router's tiers (PRO-04)", () => {
	let root: string;

	beforeEach(() => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "relay-router-tiers-")));
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	it("says which tier the person set and which Relay chose, each with its list best first", async () => {
		const agentDir = join(root, "agent");
		mkdirSync(agentDir, { recursive: true });
		// A refused Fable 5.1 is skipped, so the Decider Relay chose is the next on its list.
		ModelHealth.create(agentDir).markRefused("anthropic/claude-fable-5-1", "not supported", Date.now() + 60_000);
		const services = anthropicServices(
			settingsWith({
				defaultProvider: "anthropic",
				defaultModel: "claude-haiku-4-5",
				models: { tiers: { strong: "anthropic/claude-opus-4-7" } },
			}),
		);

		const { tiers, problem } = await readRouterTiers(services, { router: true, agentDir });

		expect(problem).toBeUndefined();
		expect(tiers).toEqual([
			{
				tier: "decider",
				source: "chosen",
				model: "anthropic/claude-fable-5",
				candidates: [...TEAM_CANDIDATES.decider],
			},
			{
				tier: "strong",
				source: "set",
				model: "anthropic/claude-opus-4-7",
				candidates: ["anthropic/claude-opus-4-7"],
			},
			{ tier: "fast", source: "chosen", model: "anthropic/claude-haiku-4-5", candidates: [...TEAM_CANDIDATES.fast] },
		]);

		// On Free the settings' tiers are ignored and nothing is chosen: every tier is the default model (D-63).
		const free = await readRouterTiers(services, { router: false, agentDir });
		expect(free.tiers.map((tier) => [tier.tier, tier.source, tier.model, tier.candidates])).toEqual([
			["decider", "default", "anthropic/claude-haiku-4-5", ["anthropic/claude-haiku-4-5"]],
			["strong", "default", "anthropic/claude-haiku-4-5", ["anthropic/claude-haiku-4-5"]],
			["fast", "default", "anthropic/claude-haiku-4-5", ["anthropic/claude-haiku-4-5"]],
		]);
	});

	it("says what is written when a set tier no longer resolves, rather than failing the page", async () => {
		const services = anthropicServices(
			settingsWith({
				defaultProvider: "anthropic",
				defaultModel: "claude-haiku-4-5",
				models: { tiers: { fast: "anthropic/no-such-model" } },
			}),
		);
		const { tiers, problem } = await readRouterTiers(services, { router: true });
		expect(problem).toContain("models.tiers.fast");
		expect(tiers.find((tier) => tier.tier === "fast")).toEqual({
			tier: "fast",
			source: "set",
			model: "anthropic/no-such-model",
			candidates: ["anthropic/no-such-model"],
		});
		expect(tiers.find((tier) => tier.tier === "decider")).toEqual({
			tier: "decider",
			source: "default",
			candidates: [],
		});
	});
});

/* ──────────────────────────────────────────────────────────────────────────── */

describe("spend by role, from a real run's events (PRO-04, D-54)", () => {
	let root: string;
	let agentDir: string;
	let home: string;
	let dir: string;
	let repo: string;
	let store: QueueStore;
	let previousAgentDir: string | undefined;

	/* What the fake Decider and the fake workers spend, each call with its tokens, as the real ones report them. */
	const ROUTE = { costUsd: 0.0123, tokens: tokens(4_100, 310, 0, 0) };
	const CONSULT = { costUsd: 0.0211, tokens: tokens(6_000, 420, 1_200, 0) };
	const REVIEW = { costUsd: 0.0305, tokens: tokens(9_500, 600, 0, 800) };
	const RUN_REVIEW = { costUsd: 0.0099, tokens: tokens(3_000, 150, 0, 0) };
	const WORK: Array<{ costUsd: number; tokens: TokenBuckets }> = [
		{ costUsd: 0.4567, tokens: tokens(21_000, 3_100, 180_000, 9_000) },
		{ costUsd: 0.1111, tokens: tokens(8_000, 900, 40_000, 2_000) },
		{ costUsd: 0.2222, tokens: tokens(12_000, 1_500, 90_000, 4_000) },
	];
	const PLAN = { costUsd: 0.0444, tokens: tokens(15_000, 2_000, 0, 0) };

	beforeEach(async () => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "relay-router-spend-")));
		agentDir = join(root, "agent");
		home = join(agentDir, "supervisor");
		dir = join(home, QUEUE_KEY);
		repo = join(root, "repo");
		initRepo(repo);
		previousAgentDir = process.env[ENV_AGENT_DIR];
		process.env[ENV_AGENT_DIR] = agentDir;
		store = await QueueStore.init(dir, {
			repo: { owner: "local", name: "router-1234abcd", path: repo },
			baseBranch: "main",
		});
	});

	afterEach(() => {
		if (previousAgentDir === undefined) delete process.env[ENV_AGENT_DIR];
		else process.env[ENV_AGENT_DIR] = previousAgentDir;
		rmSync(root, { recursive: true, force: true });
	});

	/**
	 * A queue run through the supervisor itself: t0001 is routed, consults the Decider, is verified and reviewed; t0002
	 * is routed, fails its gate once, and is verified on its second attempt; the run is reviewed. The log, the run's
	 * summary and the report are the engine's own, as `relay queue run` writes them.
	 */
	async function recordedRun(): Promise<{ runId: string; eventsFile: string; costUsd: number; report: string }> {
		await store.addTask({ title: "Create done.txt", brief: "Create done.txt" });
		await store.addTask({ title: "Create second.txt", brief: "Create second.txt" });
		const runId = "20260919T090000Z-abcd";
		const events = new RunEventLog(join(dir, "runs", runId), runId);
		const router: TaskRouter = {
			async route() {
				return {
					route: {
						tier: "strong",
						row: "large-or-cross-file",
						reviewAtDone: false,
						model: "anthropic/claude-sonnet-5",
						decider: "anthropic/claude-fable-5",
						policyVersion: "abc123def456",
						routedAt: 1,
					},
					...ROUTE,
				};
			},
		};
		const reviewer: TaskReviewer = {
			async reviewTask() {
				return {
					review: { summary: "Adds the file.", changes: [], needsYou: [] },
					decider: "anthropic/claude-fable-5",
					...REVIEW,
				};
			},
			async reviewRun() {
				return {
					review: { summary: "Both files.", needsYou: [] },
					decider: "anthropic/claude-fable-5",
					...RUN_REVIEW,
				};
			},
		};
		let attempt = 0;
		const runner = {
			async run(request: RunRequest): Promise<RunResult> {
				const work = WORK[attempt++];
				if (!work) throw new Error("no more attempts were scripted");
				if (request.task.id === "t0001") {
					// A consult, as TaskConsults logs it: its spend goes to the run, not to the attempt (D-48).
					request.onEvent?.({ type: "consult.request", reason: "design_choice", turn: 2 });
					request.onEvent?.({
						type: "consult.direction",
						reason: "design_choice",
						direction: "continue",
						decider: "anthropic/claude-fable-5",
						...CONSULT,
					});
					request.onDeciderCost?.(CONSULT.costUsd);
					writeFileSync(join(request.cwd, "done.txt"), "ok\n");
				} else {
					writeFileSync(join(request.cwd, "second.txt"), request.attempt === 1 ? "no\n" : "ok\n");
				}
				request.onCost?.(work.costUsd, work.tokens);
				return { turns: 3 };
			},
		};
		await events.append({ type: "run.started", model: "anthropic/claude-sonnet-5" });
		const commands: QueueCommands = {
			initialize: [],
			maintenance: [],
			gates: ["test ! -f second.txt || grep -qx ok second.txt"],
		};
		const summary = await runSupervisor({
			repo,
			store,
			runner,
			router,
			reviewer,
			commands,
			worktreesDir: join(root, "worktrees"),
			events,
		});
		expect(summary.verified).toBe(2);
		await events.append({ type: "run.finished", ...summary });
		const reportPath = await writeRunReport({
			dir,
			runId,
			repo,
			repoName: QUEUE_KEY,
			store,
			eventsFile: events.file,
			startedAt: Date.now() - 60_000,
			finishedAt: Date.now(),
		});
		return { runId, eventsFile: events.file, costUsd: summary.costUsd, report: readFileSync(reportPath, "utf8") };
	}

	function readEvents(file: string): PanelEvent[] {
		return readFileSync(file, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as PanelEvent);
	}

	it("logs the Decider's tokens beside its spend, and splits the run's spend so the roles add up to its report to the cent", async () => {
		const run = await recordedRun();
		const events = readEvents(run.eventsFile);

		// The engine now writes the Decider's tokens on its own events, as it writes an attempt's (DASH-07).
		const decided = events.filter((event) => spendRole(event) === "decider");
		expect(decided.map((event) => event.type).sort()).toEqual([
			"consult.direction",
			"review.final",
			"review.final",
			"review.final",
			"route.assigned",
			"route.assigned",
		]);
		for (const event of decided) expect(event.tokens, event.type).toBeDefined();
		expect(events.find((event) => event.type === "route.assigned")?.tokens).toEqual(ROUTE.tokens);

		const frontier = frontierModel();
		const split = runRoleSpend(events, frontier);
		const deciderUsd = 2 * ROUTE.costUsd + CONSULT.costUsd + 2 * REVIEW.costUsd + RUN_REVIEW.costUsd;
		const workerUsd = WORK.reduce((sum, work) => sum + work.costUsd, 0);
		expect(split.deciderUsd).toBeCloseTo(deciderUsd, 10);
		expect(split.workerUsd).toBeCloseTo(workerUsd, 10);
		expect(split.unattributedUsd).toBe(0);

		// To the cent: the run's own total (run.finished, what the panel shows), and its report's header line.
		const total = roleTotal(split);
		expect(total).toBeCloseTo(run.costUsd, 10);
		expect(summarizeRun(QUEUE_KEY, run.runId, events, run.report).costUsd).toBeCloseTo(total, 10);
		const header = run.report.split("\n")[1] ?? "";
		expect(header.slice(header.lastIndexOf("$"))).toBe(formatUsd(total));
		// And the report's own share for the Decider is the split's.
		const share = Math.round((split.deciderUsd / total) * 100);
		expect(run.report).toContain(`The Decider was ${share}% of this run's spend.`);

		// Every call recorded its tokens, so all of it is compared.
		expect(split.comparedUsd).toBeCloseTo(total, 10);
	});

	it("prices the same tokens at the frontier model's catalogue rates, and leaves out calls that recorded none", async () => {
		const frontier = frontierModel();
		// The first model on the Decider's best-first list that the catalogue prices (D-60).
		expect(frontier?.model).toBe(TEAM_CANDIDATES.decider[0]);
		const listed = getModel("anthropic", "claude-fable-5-1");
		expect(frontier?.cost).toEqual(listed.cost);
		expect(frontier?.pricesAsOf).toBe(MODEL_PRICES_AS_OF);
		if (!frontier) throw new Error("no frontier model");

		const attempt = tokens(1_000, 200, 5_000, 400);
		const at = new Date().toISOString();
		const events: PanelEvent[] = [
			{ ts: at, type: "run.started", model: "anthropic/claude-sonnet-5" },
			{
				ts: at,
				type: "route.assigned",
				taskId: "t0001",
				decider: "p/decider",
				costUsd: 0.01,
				tokens: tokens(2_000, 100, 0, 0),
			},
			// A Decider event logged before its tokens were: counted in its role, left out of the comparison.
			{ ts: at, type: "review.final", taskId: "t0001", decider: "p/decider", costUsd: 0.02 },
			{ ts: at, type: "attempt.finished", taskId: "t0001", attempt: 1, costUsd: 0.05, tokens: attempt },
			{ ts: at, type: "run.finished", costUsd: 0.08 },
		];
		const split = runRoleSpend(events, frontier);
		const rate = (bucket: keyof TokenBuckets) => listed.cost[bucket] / 1_000_000;
		const expected =
			2_000 * rate("input") +
			100 * rate("output") +
			(attempt.input * rate("input") +
				attempt.output * rate("output") +
				attempt.cacheRead * rate("cacheRead") +
				attempt.cacheWrite * rate("cacheWrite"));
		expect(split).toMatchObject({ deciderUsd: 0.03, workerUsd: 0.05, unattributedUsd: 0 });
		expect(split.comparedUsd).toBeCloseTo(0.06, 10);
		expect(split.frontierUsd).toBeCloseTo(expected, 12);
		expect(priceTokens(attempt, listed.cost)).toBeCloseTo(0.02625, 12);

		// A run logged before attempts carried their own cost has only its total: no role, and nothing compared.
		const legacy = runRoleSpend(
			[
				{ ts: at, type: "run.started", model: "p/old" },
				{ ts: at, type: "run.finished", costUsd: 1.5 },
			],
			frontier,
		);
		expect(legacy).toEqual({ deciderUsd: 0, workerUsd: 0, unattributedUsd: 1.5, comparedUsd: 0, frontierUsd: 0 });
	});

	it("adds 30 days of roles up to the Overview's spend, planning included as the Decider's", async () => {
		const run = await recordedRun();
		await writePlanRecord(dir, {
			id: `plan-${run.runId}`,
			createdAt: Date.now() - 120_000,
			prompt: "Two files",
			decider: "anthropic/claude-fable-5",
			...PLAN,
			calls: 1,
			taskIds: [],
		});
		const state = new PanelState(home, agentDir);
		const now = Date.now();
		const recent = await state.eventsSince(now - 31 * DAY_MS);
		const range = rangeRoleSpend(recent, now, frontierModel());
		const overview = computeSpend(recent, now);
		expect(range.totalUsd).toBeCloseTo(overview.monthUsd, 10);
		expect(formatUsd(range.totalUsd)).toBe(formatUsd(overview.monthUsd));
		expect(range.planningUsd).toBeCloseTo(PLAN.costUsd, 10);
		expect(range.deciderUsd).toBeCloseTo(
			runRoleSpend(readEvents(run.eventsFile), undefined).deciderUsd + PLAN.costUsd,
			10,
		);
		// The plan record kept its tokens, so planning is compared too.
		expect(range.comparedUsd).toBeCloseTo(range.totalUsd, 10);
	});

	it("sends the router block in the snapshot: tiers, 30 days by role equal to monthUsd, and the newest runs", async () => {
		const run = await recordedRun();
		cacheRelayPlan(agentDir, "pro");
		const services = anthropicServices(
			settingsWith({
				defaultProvider: "anthropic",
				defaultModel: "claude-haiku-4-5",
				models: { tiers: { strong: "anthropic/claude-sonnet-5" } },
			}),
		);
		const snapshot = await buildFleetSnapshot({
			agentDir,
			home,
			services: {
				...services,
				accountPath: relayAccountPath(agentDir),
				github: { history: async () => ({ ok: false, reason: "No GitHub in tests." }) },
				discoverDaemons: async () => [],
				state: new PanelState(home, agentDir),
			},
			acks: [],
			machine: { controlEnabled: false },
		});
		const router = snapshot.router;
		expect(router?.included).toBe(true);
		expect(router?.tiers.strong).toEqual({
			source: "set",
			model: "anthropic/claude-sonnet-5",
			candidates: ["anthropic/claude-sonnet-5"],
		});
		expect(router?.tiers.decider).toMatchObject({ source: "chosen", model: "anthropic/claude-fable-5-1" });
		// Catalogue ids only: every model on the team's list is in the catalogue, but Relay models (D-117), which are not.
		expect(router?.tiers.decider.candidates).toEqual(
			TEAM_CANDIDATES.decider.filter((name) => !name.startsWith("relay/")),
		);
		// The comparison's price date is the price sheet's, sent once (PRO-05's pricing.asOf).
		expect(router?.frontier).toEqual({ model: "anthropic/claude-fable-5-1" });
		expect(snapshot.pricing?.asOf).toBe(MODEL_PRICES_AS_OF);
		const spend = router?.spend;
		expect((spend?.deciderUsd ?? 0) + (spend?.workerUsd ?? 0) + (spend?.unattributedUsd ?? 0)).toBeCloseTo(
			snapshot.spend.monthUsd,
			10,
		);
		expect(router?.runs).toEqual([
			expect.objectContaining({ queueKey: QUEUE_KEY, id: run.runId, comparedUsd: expect.any(Number) }),
		]);
		expect((router?.runs[0]?.deciderUsd ?? 0) + (router?.runs[0]?.workerUsd ?? 0)).toBeCloseTo(run.costUsd, 10);
	});
});

/* ──────────────────────────────────────────────────────────────────────────── */

describe("what the router block may carry (D-57)", () => {
	let root: string;
	let faux: FauxProviderRegistration;

	beforeEach(() => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "relay-router-leak-")));
		faux = registerFauxProvider({ provider: "my-lab", models: [{ id: "secret-model-name" }] });
	});

	afterEach(() => {
		faux.unregister();
		rmSync(root, { recursive: true, force: true });
	});

	it("never names a model this machine defines itself: a set tier's own model is sent as set, without its name", async () => {
		const agentDir = join(root, "agent");
		const home = join(agentDir, "supervisor");
		mkdirSync(home, { recursive: true });
		cacheRelayPlan(agentDir, "pro");
		const services = anthropicServices(
			settingsWith({
				defaultProvider: "anthropic",
				defaultModel: "claude-haiku-4-5",
				models: { tiers: { fast: "my-lab/secret-model-name" } },
			}),
		);
		services.authStorage.setRuntimeApiKey("my-lab", "faux-key");
		services.modelRegistry.registerProvider("my-lab", {
			baseUrl: faux.getModel().baseUrl,
			apiKey: "faux-key",
			api: faux.api,
			models: faux.models.map((model) => ({
				id: model.id,
				name: model.name,
				api: model.api,
				reasoning: model.reasoning,
				input: model.input,
				cost: model.cost,
				contextWindow: model.contextWindow,
				maxTokens: model.maxTokens,
				baseUrl: model.baseUrl,
			})),
		});
		const snapshot = await buildFleetSnapshot({
			agentDir,
			home,
			services: {
				...services,
				github: { history: async () => ({ ok: false, reason: "No GitHub in tests." }) },
				discoverDaemons: async () => [],
				state: new PanelState(home, agentDir),
			},
			acks: [],
			machine: { controlEnabled: false },
		});
		expect(snapshot.router?.tiers.fast).toEqual({ source: "set", candidates: [] });
		expect(JSON.stringify(snapshot.router)).not.toContain("secret-model-name");
		expect(JSON.stringify(snapshot.router)).not.toContain("my-lab");
		// No run yet: nothing spent, and nothing listed.
		expect(snapshot.router?.runs).toEqual([]);
		expect(snapshot.router?.spend).toMatchObject({ deciderUsd: 0, workerUsd: 0, comparedUsd: 0, frontierUsd: 0 });
	});
});

/* ──────────────────────────────────────────────────────────────────────────── */

interface Recorded {
	body: FleetSnapshot;
}

async function fakeRelay(answer: (body: FleetSnapshot, index: number) => { status: number; body?: unknown }): Promise<{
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
			response.end(JSON.stringify(reply.body ?? {}));
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	return { server, origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests };
}

describe("syncing with a relayevals.com that has not deployed the router block", () => {
	let root: string;
	let agentDir: string;
	let home: string;
	let relay: Awaited<ReturnType<typeof fakeRelay>> | undefined;

	beforeEach(async () => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "relay-router-sync-")));
		agentDir = join(root, "agent");
		home = join(agentDir, "supervisor");
		const repo = join(root, "repo");
		mkdirSync(repo, { recursive: true });
		const store = await QueueStore.init(join(home, QUEUE_KEY), {
			repo: { owner: "local", name: "router-1234abcd", path: repo },
			baseBranch: "main",
		});
		await store.addTask({ title: "First", brief: "b" });
		await writeRemoteSettings(agentDir, { enabled: true, control: false });
	});

	afterEach(async () => {
		if (relay) await new Promise((resolve) => relay?.server.close(resolve));
		relay = undefined;
		rmSync(root, { recursive: true, force: true });
	});

	const services = (): FleetSnapshotServices => {
		const authStorage = AuthStorage.inMemory();
		return {
			authStorage,
			modelRegistry: ModelRegistry.inMemory(authStorage),
			settingsManager: SettingsManager.inMemory(),
			accountPath: relayAccountPath(agentDir),
			env: {},
			github: { history: async () => ({ ok: false, reason: "No GitHub in tests." }) },
			discoverDaemons: async () => [],
			state: new PanelState(home),
		};
	};

	const signIn = (origin: string) =>
		saveRelayAccount(
			{ server: origin, producerId: "p1", token: "tok-1", githubLogin: "octo", linkedAt: "2026-09-17T00:00:00Z" },
			relayAccountPath(agentDir),
		);

	/** Runs the loop for `ticks` syncs, with a clock that `advance` moves between them. */
	async function loop(ticks: number, advance: (tick: number) => number = () => 30_000): Promise<string[]> {
		let clock = Date.parse("2026-09-19T09:00:00Z");
		const lines: string[] = [];
		const controller = new AbortController();
		let tick = 0;
		await runRemoteLoop({
			signal: controller.signal,
			agentDir,
			home,
			services: services(),
			now: () => clock,
			log: (line) => lines.push(line),
			sleep: async () => {
				tick++;
				clock += advance(tick);
				if (tick >= ticks) controller.abort();
			},
		});
		return lines;
	}

	it("is an extension the shared path owns: a refusal naming any field of the block leaves out the block, and only it", () => {
		expect(SNAPSHOT_EXTENSIONS.map((extension) => extension.name)).toContain("router");
		expect(refusedExtensions(["router"])).toEqual(["router"]);
		expect(refusedExtensions(["router.runs[].frontierUsd"])).toEqual(["router"]);
		expect(refusedExtensions(["routers"])).toEqual([]);
		const whole = {
			schema: "relay.fleet.snapshot/1",
			router: { included: false },
			usage: { runs: 1 },
		} as unknown as FleetSnapshot;
		expect(withoutExtensions(whole, ["router"])).toEqual({ schema: "relay.fleet.snapshot/1", usage: { runs: 1 } });
		expect(whole.router).toBeDefined();
	});

	it("is sent again at once without the block when the site names it, keeps the other extensions, and offers it again in an hour", async () => {
		/* A site that knows PRO-05's blocks and not this one: it refuses a snapshot carrying `router`, naming it. */
		relay = await fakeRelay((body) =>
			body.router !== undefined
				? { status: 400, body: { error: "invalid_request", unrecognized: ["router"] } }
				: { status: 200, body: { commands: [], nextSyncSeconds: 30 } },
		);
		signIn(relay.origin);

		const lines = await loop(3, (tick) => (tick === 2 ? WITHHOLD_HOUR : 30_000));

		const sent = relay.requests.map((request) => [
			request.body.router !== undefined,
			request.body.pricing !== undefined,
		]);
		// Tick 1: refused with it, synced without it, pricing kept. Tick 2: held out. An hour later: offered again.
		expect(sent).toEqual([
			[true, true],
			[false, true],
			[false, true],
			[true, true],
			[false, true],
		]);
		expect(lines.filter((line) => line.includes("does not take router yet"))).toHaveLength(2);
		expect(lines.some((line) => line.startsWith("sync failed"))).toBe(false);
	});

	it("is left out with every other extension by a site from before extensions, which names nothing", async () => {
		relay = await fakeRelay((body) =>
			body.router !== undefined || body.pricing !== undefined
				? { status: 400, body: { error: "invalid_request" } }
				: { status: 200, body: { commands: [] } },
		);
		signIn(relay.origin);

		await loop(1);
		expect(relay.requests.map((request) => request.body.router !== undefined)).toEqual([true, false]);
		expect(relay.requests[1]?.body.pricing).toBeUndefined();
	});
});

/* ──────────────────────────────────────────────────────────────────────────── */

function send(port: number, path: string, cookie = ""): Promise<{ status: number; text: string; cookie: string }> {
	return new Promise((resolve, reject) => {
		const req = httpRequest(
			{ host: "127.0.0.1", port, method: "GET", path, headers: { host: `127.0.0.1:${port}`, cookie } },
			(res) => {
				const chunks: Buffer[] = [];
				res.on("data", (chunk: Buffer) => chunks.push(chunk));
				res.on("end", () => {
					const setCookie = res.headers["set-cookie"];
					resolve({
						status: res.statusCode ?? 0,
						text: Buffer.concat(chunks).toString("utf8"),
						cookie: setCookie ? (String(setCookie[0]).split(";")[0] ?? "") : "",
					});
				});
			},
		);
		req.on("error", reject);
		req.end();
	});
}

describe("the panel's Models page (PRO-04)", () => {
	let root: string;
	let agentDir: string;
	let home: string;
	let panel: PanelServer;
	let port: number;
	let cookie: string;
	let previousAgentDir: string | undefined;
	const now = Date.now();
	const at = (minutesAgo: number) => new Date(now - minutesAgo * 60_000).toISOString();

	beforeEach(async () => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "relay-router-panel-")));
		agentDir = join(root, "agent");
		home = join(agentDir, "supervisor");
		previousAgentDir = process.env[ENV_AGENT_DIR];
		process.env[ENV_AGENT_DIR] = agentDir;
		const dir = join(home, QUEUE_KEY);
		await QueueStore.init(dir, {
			repo: { owner: "local", name: "router-1234abcd", path: join(root, "repo") },
			baseBranch: "main",
		});
		const log = (runId: string, events: PanelEvent[]) => {
			mkdirSync(join(dir, "runs", runId), { recursive: true });
			writeFileSync(
				join(dir, "runs", runId, "events.jsonl"),
				`${events.map((event) => JSON.stringify({ ...event, run: runId })).join("\n")}\n`,
			);
		};
		// A run with its roles and tokens, and an older one logged only as a total.
		log("20260919T080000Z-aaaa", [
			{ ts: at(50), type: "run.started", model: "anthropic/claude-sonnet-5" },
			{
				ts: at(49),
				type: "route.assigned",
				taskId: "t0001",
				decider: "anthropic/claude-fable-5",
				model: "anthropic/claude-sonnet-5",
				costUsd: 0.25,
				tokens: tokens(20_000, 1_000, 0, 0),
			},
			{
				ts: at(40),
				type: "attempt.finished",
				taskId: "t0001",
				attempt: 1,
				outcome: "verified",
				costUsd: 1.5,
				tokens: tokens(100_000, 8_000, 400_000, 20_000),
			},
			{ ts: at(39), type: "run.finished", verified: 1, costUsd: 1.75 },
		]);
		log("20260918T080000Z-bbbb", [
			{ ts: at(24 * 60), type: "run.started", model: "p/old" },
			{ ts: at(24 * 60 - 5), type: "run.finished", verified: 1, costUsd: 0.5 },
		]);
		cacheRelayPlan(agentDir, "pro");
		const authStorage = AuthStorage.inMemory();
		authStorage.setRuntimeApiKey("anthropic", "anthropic-key");
		panel = createPanelServer({
			access: createPanelAccess("router-token"),
			state: new PanelState(home, agentDir),
			setup: {
				authStorage,
				modelRegistry: ModelRegistry.inMemory(authStorage),
				settingsManager: settingsWith({
					defaultProvider: "anthropic",
					defaultModel: "claude-haiku-4-5",
					models: { tiers: { strong: "anthropic/claude-sonnet-5" } },
				}),
				env: {},
			},
			agentDir,
			auditFile: join(agentDir, "audit.jsonl"),
			github: { history: async () => ({ ok: false, reason: "No GitHub in tests." }) },
			fleet: new FleetReader(new PanelState(home), agentDir, async () => []),
			remoteAgent: { start: async () => ({ pid: 1, logFile: "" }), stop: async () => undefined },
			setupAdvisor: () => ({ proposeCommands: async () => [], proposeFix: async () => undefined }),
		});
		port = await panel.listen(0);
		const login = await send(port, "/login?token=router-token");
		cookie = login.cookie;
	});

	afterEach(async () => {
		await panel.close();
		if (previousAgentDir === undefined) delete process.env[ENV_AGENT_DIR];
		else process.env[ENV_AGENT_DIR] = previousAgentDir;
		rmSync(root, { recursive: true, force: true });
	});

	it("answers GET /api/router behind the session, adding up to the Overview's spend", async () => {
		expect((await send(port, "/api/router")).status).toBe(401);
		const reply = await send(port, "/api/router", cookie);
		expect(reply.status).toBe(200);
		const view = JSON.parse(reply.text) as PanelRouterView;
		expect(view.included).toBe(true);
		expect(view.tiers.map((tier) => [tier.tier, tier.source])).toEqual([
			["decider", "chosen"],
			["strong", "set"],
			["fast", "chosen"],
		]);
		expect(view.spend).toMatchObject({ deciderUsd: 0.25, workerUsd: 1.5, unattributedUsd: 0.5 });
		expect(view.spend.totalUsd).toBeCloseTo(2.25, 10);
		const overview = JSON.parse((await send(port, "/api/overview", cookie)).text) as { spend: { monthUsd: number } };
		expect(view.spend.totalUsd).toBeCloseTo(overview.spend.monthUsd, 10);
		expect(view.runs.map((run) => [run.runId, run.totalUsd, run.unattributedUsd])).toEqual([
			["20260919T080000Z-aaaa", 1.75, 0],
			["20260918T080000Z-bbbb", 0.5, 0.5],
		]);
		expect(view.frontier).toMatchObject({ model: "anthropic/claude-fable-5-1", pricesAsOf: MODEL_PRICES_AS_OF });
	});

	it("draws the tiers best first, spend by role, the comparison at list prices, and a dash where a log holds no split", async () => {
		const paint = await paintPanel({
			port,
			cookie,
			hash: "#/models",
			ready: (view) => view.textContent.includes("Spend by role"),
		});
		const text = paint.view.textContent;
		expect(text).toContain("Tiers, best first");
		expect(text).toContain("chosen by Relay");
		expect(text).toContain("set by you");
		expect(text).toContain("anthropic/claude-fable-5-1 (in use)");
		expect(text).toContain("Decider$0.25");
		expect(text).toContain("Workers$1.50");
		expect(text).toContain("Not attributed$0.50");
		expect(text).toContain("At Claude Fable 5.1 list prices");
		expect(text).toContain("A comparison at list prices, not a measured saving");
		expect(text).toContain("Of this spend, $1.75 recorded its tokens.");
		// The older run has no split and no tokens: dashes, never zeros.
		const rows = paint.view.findAll((element) => element.tagName === "TR");
		const older = rows.find((row) => row.textContent.includes("$0.50") && !row.textContent.includes("$1.75"));
		expect(
			older
				?.findAll((element) => element.tagName === "TD")
				.map((cell) => cell.textContent)
				.slice(2),
		).toEqual(["—", "—", "$0.50", "—"]);
	});
});
