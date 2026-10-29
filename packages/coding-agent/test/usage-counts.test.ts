/**
 * Anonymous usage counts (D-72): the outbox, its sending, its off switches, its dedupe, and the guarantee that no test
 * reaches relayevals.com. Every test points the sender at an address it owns and a fetch it owns.
 */

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { AssistantMessage } from "@relay/ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentSession, AgentSessionEvent } from "../src/core/agent-session.js";
import {
	BLOCKER_CODES,
	claudeSignInBlocker,
	highestMilestone,
	howTheyPay,
	type PayRegistry,
	providerBlocker,
	relaySignInBlocker,
} from "../src/core/counts/codes.js";
import { NODE_TOO_OLD_MARKER, noteNodeTooOld } from "../src/core/counts/node-too-old.js";
import {
	absorbInstallCounts,
	COUNTS_NOTICE,
	configureUsageCounts,
	countBlocked,
	countCrash,
	countDayOfUse,
	countFirstReply,
	countFirstRunEnd,
	countGate,
	countPersonUseFromClient,
	countQueueRunStart,
	countSignIn,
	countSpendMilestones,
	countsEndpoint,
	countsNoticeShownAt,
	countsPath,
	establishCountsBaseline,
	flushUsageCounts,
	INSTALL_COUNTS_FILE,
	markCountsNoticeShown,
	pendingCounts,
	pendingCountsNotice,
	producerOf,
	resetUsageCountsForTests,
	setCountsProcessRole,
	startUsageCounts,
	takeCountsNotice,
	usageCountsEnabled,
} from "../src/core/counts/sender.js";
import { spendLedgerPath } from "../src/core/relay-account/spend.js";
import { SettingsManager } from "../src/core/settings-manager.js";
import { getOrCreateTelemetryInstallationId, installAgentTelemetry, type SessionUsage } from "../src/core/telemetry.js";

const TEST_URL = "http://127.0.0.1:9/api/t";
const repoRoot = resolve(__dirname, "../../..");
const tsxPath = resolve(repoRoot, "node_modules/tsx/dist/cli.mjs");
const senderPath = resolve(__dirname, "../src/core/counts/sender.ts");

const dirs: string[] = [];
function scratch(): string {
	const dir = mkdtempSync(join(tmpdir(), "rc-"));
	dirs.push(dir);
	return dir;
}

afterEach(() => {
	resetUsageCountsForTests();
	vi.unstubAllEnvs();
	while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true });
});

interface Posted {
	url: string;
	body: { events: Array<Record<string, unknown>> };
	signal: AbortSignal | undefined;
}

function recorder(statuses: Array<number | "throw"> = []) {
	const posts: Posted[] = [];
	const fetch = (async (url: string, init?: RequestInit) => {
		posts.push({ url: String(url), body: JSON.parse(String(init?.body)), signal: init?.signal ?? undefined });
		const status = statuses.shift() ?? 202;
		if (status === "throw") throw new TypeError("fetch failed");
		return new Response(null, { status });
	}) as typeof globalThis.fetch;
	return { posts, fetch };
}

/**
 * Counting on, into `agentDir`, sending to an address and a fetch the test owns. The notice was shown already (decision
 * 6 holds every count until it is), unless `noticeShown` is false.
 */
function counting(agentDir: string, fetch = recorder().fetch, now?: () => number, noticeShown = true) {
	if (noticeShown && !existsSync(countsPath(agentDir))) {
		writeFileSync(countsPath(agentDir), JSON.stringify({ v: 1, outbox: [], notice: "2026-10-01T00:00:00.000Z" }));
	}
	configureUsageCounts({
		agentDir,
		env: { RELAY_COUNTS_URL: TEST_URL },
		settings: SettingsManager.inMemory(),
		fetch,
		...(now ? { now } : {}),
	});
}

function ledger(agentDir: string, totalUsd: number): void {
	const since = new Date(Date.now() - 86_400_000).toISOString();
	writeFileSync(
		spendLedgerPath(agentDir),
		JSON.stringify({ v: 1, totalUsd, countedSince: since, backfilledAt: since }),
	);
}

function names(agentDir: string): string[] {
	return pendingCounts({ agentDir }).map((count) => (count.code ? `${count.name}:${count.code}` : count.name));
}

describe("the default test environment", () => {
	it("NEVER SENDS: vitest sets RELAY_COUNTS_URL empty and VITEST is set, so there is no address at all", () => {
		expect(process.env.RELAY_COUNTS_URL).toBe("");
		expect(process.env.VITEST).toBeDefined();
		expect(countsEndpoint(process.env)).toBeUndefined();
		// Even with telemetry on and DO_NOT_TRACK cleared, the guard holds on its own.
		const { RELAY_COUNTS_URL: _unset, ...withoutOverride } = process.env;
		expect(countsEndpoint({ ...withoutOverride, DO_NOT_TRACK: "0" })).toBeUndefined();
	});

	it("queues nothing and sends nothing with the process's own environment", async () => {
		vi.stubEnv("DO_NOT_TRACK", "0");
		const agentDir = scratch();
		const { posts, fetch } = recorder();
		configureUsageCounts({ agentDir, settings: SettingsManager.inMemory(), fetch });
		const globalFetch = vi.spyOn(globalThis, "fetch");
		expect(usageCountsEnabled()).toBe(false);
		countBlocked("NO_MODEL");
		countSignIn("started", "LOGIN");
		await flushUsageCounts();
		expect(posts).toEqual([]);
		expect(globalFetch).not.toHaveBeenCalled();
		expect(() => statSync(countsPath(agentDir))).toThrow();
	});

	it("outside a test the address is relayevals.com's /api/t, or the sign-in origin's", () => {
		expect(countsEndpoint({})).toBe("https://relayevals.com/api/t");
		expect(countsEndpoint({ RELAY_SERVER: "http://127.0.0.1:3000/" })).toBe("http://127.0.0.1:3000/api/t");
		expect(countsEndpoint({ RELAY_COUNTS_URL: "http://local.test/api/t" })).toBe("http://local.test/api/t");
		expect(countsEndpoint({ RELAY_COUNTS_URL: " " })).toBeUndefined();
	});
});

describe("off switches", () => {
	const cases: Array<[string, NodeJS.ProcessEnv, Partial<{ telemetry: { enabled: boolean } }>]> = [
		["DO_NOT_TRACK=1", { DO_NOT_TRACK: "1" }, {}],
		["RELAY_TELEMETRY=0", { RELAY_TELEMETRY: "0" }, {}],
		["RELAY_OFFLINE=1", { RELAY_OFFLINE: "1" }, {}],
		["PI_OFFLINE=1", { PI_OFFLINE: "1" }, {}],
		["telemetry.enabled false", {}, { telemetry: { enabled: false } }],
	];
	for (const [label, env, settings] of cases) {
		it(`${label}: nothing is queued, nothing is sent`, async () => {
			const agentDir = scratch();
			const { posts, fetch } = recorder();
			configureUsageCounts({
				agentDir,
				env: { RELAY_COUNTS_URL: TEST_URL, ...env },
				settings: SettingsManager.inMemory(settings),
				fetch,
			});
			countBlocked("PROVIDER_AUTH");
			countFirstRunEnd("LEFT");
			countGate("ASKED");
			countFirstReply();
			establishCountsBaseline(false);
			expect(takeCountsNotice()).toBeUndefined();
			await flushUsageCounts();
			expect(posts).toEqual([]);
			expect(() => statSync(countsPath(agentDir))).toThrow();
		});
	}
});

describe("the outbox", () => {
	it("keeps counts in <agentDir>/counts.json, 0600, in the site's exact shape", async () => {
		const agentDir = scratch();
		const { posts, fetch } = recorder();
		counting(agentDir, fetch);
		countBlocked("PROVIDER_RATE_LIMIT");
		expect(statSync(countsPath(agentDir)).mode & 0o777).toBe(0o600);
		const id = getOrCreateTelemetryInstallationId(agentDir);
		const producer = producerOf(id);
		expect(producer).toMatch(/^[0-9a-f]{64}$/u);
		await flushUsageCounts();
		expect(posts).toHaveLength(1);
		expect(posts[0].url).toBe(TEST_URL);
		expect(posts[0].body).toEqual({
			events: [
				{
					producer,
					name: "relay.blocked",
					version: expect.stringMatching(/^[0-9A-Za-z.\-+]{1,32}$/u),
					platform: process.platform === "darwin" ? "darwin" : process.platform === "linux" ? "linux" : "other",
					code: "PROVIDER_RATE_LIMIT",
				},
			],
		});
		expect(Object.keys(posts[0].body.events[0]).sort()).toEqual(["code", "name", "platform", "producer", "version"]);
		// The raw id never leaves the machine.
		expect(JSON.stringify(posts[0].body)).not.toContain(id);
		expect(posts[0].signal).toBeInstanceOf(AbortSignal);
		expect(pendingCounts({ agentDir })).toEqual([]);
	});

	it("holds at most 200 counts, dropping the oldest", () => {
		const agentDir = scratch();
		counting(agentDir);
		for (let index = 0; index < 210; index++) countSignIn("started", index < 10 ? "GRACE" : "LOGIN");
		const pending = pendingCounts({ agentDir });
		expect(pending).toHaveLength(200);
		expect(pending.every((count) => count.code === "LOGIN")).toBe(true);
	});

	it("drops counts older than 7 days, and never sends them", async () => {
		const agentDir = scratch();
		const { posts, fetch } = recorder();
		let clock = Date.parse("2026-10-01T12:00:00Z");
		counting(agentDir, fetch, () => clock);
		countSignIn("started", "LOGIN");
		clock += 7 * 24 * 60 * 60 * 1000 + 1;
		countSignIn("finished", "LOGIN");
		expect(names(agentDir)).toEqual(["relay.signin.finished:LOGIN"]);
		await flushUsageCounts();
		expect(posts.flatMap((post) => post.body.events.map((event) => event.name))).toEqual(["relay.signin.finished"]);
	});

	it("sends in batches of at most 20", async () => {
		const agentDir = scratch();
		const { posts, fetch } = recorder();
		counting(agentDir, fetch);
		for (let index = 0; index < 45; index++) countSignIn("started", "LOGIN");
		await flushUsageCounts();
		expect(posts.map((post) => post.body.events.length)).toEqual([20, 20, 5]);
		expect(pendingCounts({ agentDir })).toEqual([]);
	});

	it("a 2xx empties what was sent; a 4xx drops that batch; a 5xx or no answer keeps it", async () => {
		const agentDir = scratch();
		const responses = recorder([500, "throw", 400, 204]);
		counting(agentDir, responses.fetch);
		countSignIn("started", "LOGIN");
		await flushUsageCounts();
		expect(pendingCounts({ agentDir })).toHaveLength(1);
		await flushUsageCounts();
		expect(pendingCounts({ agentDir })).toHaveLength(1);
		await flushUsageCounts();
		expect(pendingCounts({ agentDir })).toHaveLength(0);
		countSignIn("finished", "LOGIN");
		await flushUsageCounts();
		expect(pendingCounts({ agentDir })).toHaveLength(0);
		expect(responses.posts).toHaveLength(4);
	});

	it("never sends a count another process is sending", async () => {
		const agentDir = scratch();
		const { posts, fetch } = recorder();
		counting(agentDir, fetch);
		countSignIn("started", "LOGIN");
		countSignIn("stopped", "LOGIN");
		const state = JSON.parse(readFileSync(countsPath(agentDir), "utf8"));
		state.outbox[0].claim = { by: "1:another-process", until: Date.now() + 60_000 };
		writeFileSync(countsPath(agentDir), JSON.stringify(state));
		await flushUsageCounts();
		expect(posts.flatMap((post) => post.body.events.map((event) => event.name))).toEqual(["relay.signin.stopped"]);
		expect(names(agentDir)).toEqual(["relay.signin.started:LOGIN"]);
	});

	it("never throws, whatever the network does", async () => {
		const agentDir = scratch();
		counting(agentDir, (async () => {
			throw new Error("boom");
		}) as typeof globalThis.fetch);
		countSignIn("started", "LOGIN");
		await expect(flushUsageCounts()).resolves.toBeUndefined();
	});

	it("SHARES ONE OUTBOX across processes: four writers at once lose nothing", async () => {
		const agentDir = scratch();
		const script = join(agentDir, "writer.ts");
		writeFileSync(
			script,
			`import { configureUsageCounts, countSignIn } from ${JSON.stringify(senderPath)};
import { SettingsManager } from ${JSON.stringify(resolve(__dirname, "../src/core/settings-manager.ts"))};
configureUsageCounts({ agentDir: process.argv[2], env: { RELAY_COUNTS_URL: "${TEST_URL}" }, settings: SettingsManager.inMemory(), fetch: async () => new Response(null, { status: 500 }) });
for (let i = 0; i < 15; i++) countSignIn("started", "LOGIN");
`,
		);
		getOrCreateTelemetryInstallationId(agentDir);
		const runs = Array.from(
			{ length: 4 },
			() =>
				new Promise<number | null>((done) => {
					const child = spawn(process.execPath, [tsxPath, script, agentDir], {
						env: { ...process.env, TSX_TSCONFIG_PATH: resolve(repoRoot, "tsconfig.json") },
						stdio: "ignore",
					});
					child.on("exit", (code) => done(code));
				}),
		);
		expect(await Promise.all(runs)).toEqual([0, 0, 0, 0]);
		expect(pendingCounts({ agentDir })).toHaveLength(60);
	}, 60_000);
});

describe("what is counted, and how often", () => {
	it("a blocker at most once per local day per code", () => {
		const agentDir = scratch();
		let clock = Date.parse("2026-10-13T09:00:00");
		counting(agentDir, recorder().fetch, () => clock);
		countBlocked("NO_MODEL");
		countBlocked("NO_MODEL");
		countBlocked("NO_CREDENTIAL");
		clock = Date.parse("2026-10-13T23:59:00");
		countBlocked("NO_MODEL");
		clock = Date.parse("2026-10-14T00:01:00");
		countBlocked("NO_MODEL");
		expect(names(agentDir)).toEqual([
			"relay.blocked:NO_MODEL",
			"relay.blocked:NO_CREDENTIAL",
			"relay.blocked:NO_MODEL",
		]);
	});

	it("a blocker counted by another process today is not counted again", () => {
		const agentDir = scratch();
		counting(agentDir);
		countBlocked("PROVIDER_NETWORK");
		resetUsageCountsForTests();
		counting(agentDir);
		countBlocked("PROVIDER_NETWORK");
		expect(names(agentDir)).toEqual(["relay.blocked:PROVIDER_NETWORK"]);
	});

	it("relay.day once per local day, with whole dollars and how they pay", () => {
		const agentDir = scratch();
		ledger(agentDir, 12.97);
		let clock = Date.parse("2026-10-13T10:00:00");
		counting(agentDir, recorder().fetch, () => clock);
		countDayOfUse(undefined, undefined);
		countDayOfUse(undefined, undefined);
		clock = Date.parse("2026-10-14T10:00:00");
		resetUsageCountsForTests();
		counting(agentDir, recorder().fetch, () => clock);
		countDayOfUse({ provider: "claude-plan", id: "claude-sonnet-5-5" }, payRegistry());
		expect(pendingCounts({ agentDir }).map((count) => [count.name, count.value, count.code])).toEqual([
			["relay.day", 12, "NONE"],
			["relay.day", 12, "CLAUDE_PLAN"],
		]);
	});

	it("A PERSON'S PROMPT TO THE DAEMON: the model is asked for only while today is not counted, and paid as it says", async () => {
		const agentDir = scratch();
		counting(agentDir);
		configureUsageCounts({ payRegistry: () => payRegistry({ source: "environment" }) });
		const asked = vi.fn(async () => ({ provider: "anthropic", id: "claude-sonnet-5-5" }));
		countPersonUseFromClient(asked);
		await vi.waitFor(() => expect(names(agentDir)).toEqual(["relay.day:API_KEY"]));
		countPersonUseFromClient(asked);
		resetUsageCountsForTests();
		counting(agentDir);
		// Another process counted today already: not even the model is asked for.
		countPersonUseFromClient(asked);
		expect(asked).toHaveBeenCalledTimes(1);
		expect(names(agentDir)).toEqual(["relay.day:API_KEY"]);
	});

	it("a daemon that cannot say its model counts nothing, and the next prompt asks again", async () => {
		const agentDir = scratch();
		counting(agentDir);
		countPersonUseFromClient(async () => {
			throw new Error("daemon gone");
		});
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(names(agentDir)).toEqual([]);
		configureUsageCounts({ payRegistry: () => payRegistry() });
		countPersonUseFromClient(async () => ({ provider: "openai-codex", id: "gpt-5.5" }));
		await vi.waitFor(() => expect(names(agentDir)).toEqual(["relay.day:CHATGPT_PLAN"]));
	});

	it("A QUEUE RUN A PERSON STARTED is a day, paid as its default model", () => {
		const agentDir = scratch();
		counting(agentDir);
		countQueueRunStart("claude-plan/claude-sonnet-5-5", payRegistry());
		countQueueRunStart("claude-plan/claude-sonnet-5-5", payRegistry());
		expect(names(agentDir)).toEqual(["relay.day:CLAUDE_PLAN"]);
	});

	it("relay.first_reply once ever", () => {
		const agentDir = scratch();
		counting(agentDir);
		countFirstReply();
		resetUsageCountsForTests();
		counting(agentDir);
		countFirstReply();
		expect(names(agentDir)).toEqual(["relay.first_reply"]);
	});

	it("a gate moment at most once per local day per code", () => {
		const agentDir = scratch();
		counting(agentDir);
		countGate("ASKED");
		countGate("ASKED");
		countGate("NOT_NOW");
		expect(names(agentDir)).toEqual(["relay.gate:ASKED", "relay.gate:NOT_NOW"]);
	});

	it("leaving or putting off first run is both an end and a blocker", () => {
		const agentDir = scratch();
		counting(agentDir);
		countFirstRunEnd("LEFT");
		countFirstRunEnd("NOT_NOW");
		countFirstRunEnd("COMPLETED");
		expect(names(agentDir)).toEqual([
			"relay.first_run.end:LEFT",
			"relay.blocked:ONBOARDING_LEFT",
			"relay.first_run.end:NOT_NOW",
			"relay.blocked:ONBOARDING_NOT_NOW",
			"relay.first_run.end:COMPLETED",
		]);
	});

	it("the crash catcher's count is CLI_CRASH, and DAEMON_CRASH in a daemon", () => {
		const agentDir = scratch();
		counting(agentDir);
		countCrash(new Error("boom"));
		setCountsProcessRole("daemon");
		countCrash(new Error("boom"));
		expect(names(agentDir)).toEqual(["relay.blocked:CLI_CRASH", "relay.blocked:DAEMON_CRASH"]);
	});
});

describe("relay.hello and spend milestones", () => {
	it("A NEW INSTALL says NEW, and counts each milestone as it is crossed", () => {
		const agentDir = scratch();
		counting(agentDir);
		establishCountsBaseline(false);
		countSpendMilestones(0.4);
		countSpendMilestones(6.2);
		countSpendMilestones(6.4);
		countSpendMilestones(15);
		expect(pendingCounts({ agentDir }).map((count) => [count.name, count.code ?? count.value])).toEqual([
			["relay.hello", "NEW"],
			["relay.spend", 1],
			["relay.spend", 5],
			["relay.spend", 10],
			["relay.spend", 15],
		]);
	});

	it("AN UPGRADED INSTALL'S HISTORY IS NEVER FAKED AS TODAY: $37 already spent sends no milestone until $50", () => {
		const agentDir = scratch();
		ledger(agentDir, 37.5);
		counting(agentDir);
		establishCountsBaseline(false);
		countSpendMilestones(37.6);
		countSpendMilestones(49.9);
		countSpendMilestones(50.1);
		expect(pendingCounts({ agentDir }).map((count) => [count.name, count.code ?? count.value])).toEqual([
			["relay.hello", "UPGRADED"],
			["relay.spend", 50],
		]);
	});

	it("first run settled before, with no spend, is UPGRADED too", () => {
		const agentDir = scratch();
		counting(agentDir);
		establishCountsBaseline(true);
		expect(names(agentDir)).toEqual(["relay.hello:UPGRADED"]);
	});

	it("nothing is counted for spend before the baseline exists, and hello is once ever", () => {
		const agentDir = scratch();
		counting(agentDir);
		countSpendMilestones(21);
		expect(names(agentDir)).toEqual([]);
		ledger(agentDir, 21);
		establishCountsBaseline(false);
		establishCountsBaseline(false);
		resetUsageCountsForTests();
		counting(agentDir);
		establishCountsBaseline(true);
		countSpendMilestones(21.5);
		expect(pendingCounts({ agentDir }).map((count) => [count.name, count.code ?? count.value])).toEqual([
			["relay.hello", "UPGRADED"],
		]);
	});

	it("the baseline is the first run's: a later start never swallows a crossing", () => {
		const agentDir = scratch();
		ledger(agentDir, 3);
		counting(agentDir);
		establishCountsBaseline(false);
		ledger(agentDir, 7);
		resetUsageCountsForTests();
		counting(agentDir);
		establishCountsBaseline(true);
		countSpendMilestones(7);
		expect(pendingCounts({ agentDir }).map((count) => [count.name, count.code ?? count.value])).toEqual([
			["relay.hello", "UPGRADED"],
			["relay.spend", 5],
		]);
	});

	it("milestones are 1, 5, 10, 15, 20, 50 and 100", () => {
		expect([0.99, 1, 4.99, 5, 19.999999999, 20, 99, 100, 5000].map(highestMilestone)).toEqual([
			0, 1, 1, 5, 20, 20, 50, 100, 100,
		]);
	});
});

describe("the notice", () => {
	it("is the approved copy, handed out once per install", () => {
		expect(COUNTS_NOTICE).toBe(
			"Relay sends anonymous counts, like your version and which errors stopped you, so we can fix them. Never your code or prompts. DO_NOT_TRACK=1 turns it off.",
		);
		const agentDir = scratch();
		counting(agentDir, undefined, undefined, false);
		expect(takeCountsNotice()).toBe(COUNTS_NOTICE);
		expect(takeCountsNotice()).toBeUndefined();
		resetUsageCountsForTests();
		counting(agentDir, undefined, undefined, false);
		expect(takeCountsNotice()).toBeUndefined();
	});

	it("NOTHING BEFORE THE NOTICE (decision 6): counts wait in the outbox until it was shown, then go", async () => {
		const agentDir = scratch();
		const { posts, fetch } = recorder();
		counting(agentDir, fetch, undefined, false);
		countSignIn("started", "FIRST_RUN");
		countBlocked("PROVIDER_RATE_LIMIT");
		await flushUsageCounts();
		expect(posts).toHaveLength(0);
		expect(names(agentDir)).toEqual(["relay.signin.started:FIRST_RUN", "relay.blocked:PROVIDER_RATE_LIMIT"]);
		// Looking at the notice is not showing it.
		expect(pendingCountsNotice()).toBe(COUNTS_NOTICE);
		expect(pendingCountsNotice()).toBe(COUNTS_NOTICE);
		expect(countsNoticeShownAt()).toBeUndefined();
		await flushUsageCounts();
		expect(posts).toHaveLength(0);
		markCountsNoticeShown();
		expect(countsNoticeShownAt()).toMatch(/^\d{4}-\d{2}-\d{2}T/u);
		expect(pendingCountsNotice()).toBeUndefined();
		await flushUsageCounts();
		expect(posts.flatMap((post) => post.body.events.map((event) => event.name))).toEqual([
			"relay.signin.started",
			"relay.blocked",
		]);
		expect(pendingCounts({ agentDir })).toEqual([]);
	});

	it("with counts off there is no notice to show, and marking it does nothing", () => {
		const agentDir = scratch();
		configureUsageCounts({
			agentDir,
			env: { RELAY_COUNTS_URL: TEST_URL, DO_NOT_TRACK: "1" },
			settings: SettingsManager.inMemory(),
		});
		expect(pendingCountsNotice()).toBeUndefined();
		markCountsNoticeShown();
		expect(existsSync(countsPath(agentDir))).toBe(false);
	});
});

describe("the installer's count, left for Relay (decision 6)", () => {
	const line = (fields: Record<string, unknown>) => JSON.stringify(fields);

	it("is taken into the outbox at its own time, version and OS, named by this install's id, and the file removed", async () => {
		const agentDir = scratch();
		const { posts, fetch } = recorder();
		const at = Date.now() - 60_000;
		writeFileSync(
			join(agentDir, INSTALL_COUNTS_FILE),
			[
				line({
					name: "relay.blocked",
					version: "0.6.122",
					platform: "darwin",
					code: "INSTALL_DOWNLOAD",
					at: at - 1000,
				}),
				"not json",
				line({ name: "relay.hello", version: "0.6.122", platform: "darwin", code: "NEW", at }),
				line({ name: "relay.installed", version: "0.6.122; rm -rf", platform: "darwin", code: "NEW", at }),
				line({ name: "relay.installed", version: "0.6.122", platform: "darwin", code: "NEW", at }),
				"",
			].join("\n"),
		);
		counting(agentDir, fetch, undefined, false);
		absorbInstallCounts();
		expect(existsSync(join(agentDir, INSTALL_COUNTS_FILE))).toBe(false);
		const producer = producerOf(getOrCreateTelemetryInstallationId(agentDir));
		expect(pendingCounts({ agentDir })).toEqual([
			{ producer, name: "relay.blocked", version: "0.6.122", platform: "darwin", code: "INSTALL_DOWNLOAD" },
			{ producer, name: "relay.installed", version: "0.6.122", platform: "darwin", code: "NEW" },
		]);
		const kept = JSON.parse(readFileSync(countsPath(agentDir), "utf8")).outbox as Array<{ at: number }>;
		expect(kept.map((entry) => entry.at)).toEqual([at - 1000, at]);
		// And it waits for the notice like everything else.
		await flushUsageCounts();
		expect(posts).toHaveLength(0);
		markCountsNoticeShown();
		await flushUsageCounts();
		expect(posts[0]?.body.events.map((event) => event.name)).toEqual(["relay.blocked", "relay.installed"]);
	});

	it("with counts off the file is removed and nothing is kept", () => {
		const agentDir = scratch();
		writeFileSync(
			join(agentDir, INSTALL_COUNTS_FILE),
			`${line({ name: "relay.installed", version: "0.6.122", platform: "linux", code: "NEW", at: Date.now() })}\n`,
		);
		configureUsageCounts({
			agentDir,
			env: { RELAY_COUNTS_URL: TEST_URL, RELAY_TELEMETRY: "0" },
			settings: SettingsManager.inMemory(),
		});
		absorbInstallCounts();
		expect(existsSync(join(agentDir, INSTALL_COUNTS_FILE))).toBe(false);
		expect(pendingCounts({ agentDir })).toEqual([]);
	});

	it("a start of Relay takes it in", () => {
		const agentDir = scratch();
		writeFileSync(
			join(agentDir, INSTALL_COUNTS_FILE),
			`${line({ name: "relay.installed", version: "0.6.122", platform: "linux", code: "REINSTALL", at: Date.now() })}\n`,
		);
		configureUsageCounts({ env: { RELAY_COUNTS_URL: TEST_URL }, settings: SettingsManager.inMemory() });
		startUsageCounts({ agentDir });
		expect(names(agentDir)).toEqual(["relay.installed:REINSTALL"]);
	});
});

describe("Node too old", () => {
	it("the guard leaves a note the next run counts once, and removes", () => {
		const agentDir = scratch();
		noteNodeTooOld({ RELAY_CODING_AGENT_DIR: agentDir, RELAY_COUNTS_URL: TEST_URL }, Date.now() - 60_000);
		expect(statSync(join(agentDir, NODE_TOO_OLD_MARKER)).mode & 0o777).toBe(0o600);
		startUsageCounts({
			agentDir,
			env: { RELAY_COUNTS_URL: TEST_URL },
			settings: SettingsManager.inMemory(),
			fetch: recorder().fetch,
		});
		expect(names(agentDir)).toEqual(["relay.blocked:NODE_TOO_OLD"]);
		expect(() => statSync(join(agentDir, NODE_TOO_OLD_MARKER))).toThrow();
	});

	it("leaves nothing with an off switch, or under a test runner", () => {
		const agentDir = scratch();
		noteNodeTooOld({ RELAY_CODING_AGENT_DIR: agentDir, DO_NOT_TRACK: "1" });
		noteNodeTooOld({ RELAY_CODING_AGENT_DIR: agentDir, VITEST: "true" });
		noteNodeTooOld({ RELAY_CODING_AGENT_DIR: agentDir, RELAY_COUNTS_URL: "" });
		expect(() => statSync(join(agentDir, NODE_TOO_OLD_MARKER))).toThrow();
	});
});

function payRegistry(
	overrides: Partial<{
		configured: boolean;
		unavailable: string;
		source: string;
		credential: string;
	}> = {},
): PayRegistry {
	return {
		hasConfiguredAuth: () => overrides.configured ?? true,
		getUnavailableReason: () => overrides.unavailable,
		getProviderAuthStatus: () => ({ configured: true, ...(overrides.source ? { source: overrides.source } : {}) }),
		authStorage: { get: () => (overrides.credential ? { type: overrides.credential } : undefined) },
	};
}

describe("how they pay", () => {
	it("names the plan, a key, anything else, or none", () => {
		expect(howTheyPay(undefined, payRegistry())).toBe("NONE");
		expect(howTheyPay({ provider: "anthropic", id: "x" }, payRegistry({ configured: false }))).toBe("NONE");
		expect(howTheyPay({ provider: "anthropic", id: "x" }, payRegistry({ unavailable: "needs a plan" }))).toBe("NONE");
		expect(howTheyPay({ provider: "claude-plan", id: "x" }, payRegistry())).toBe("CLAUDE_PLAN");
		expect(howTheyPay({ provider: "openai-codex", id: "x" }, payRegistry())).toBe("CHATGPT_PLAN");
		expect(howTheyPay({ provider: "anthropic", id: "x" }, payRegistry({ source: "environment" }))).toBe("API_KEY");
		expect(howTheyPay({ provider: "groq", id: "x" }, payRegistry({ source: "runtime" }))).toBe("API_KEY");
		expect(
			howTheyPay({ provider: "openai", id: "x" }, payRegistry({ source: "stored", credential: "api_key" })),
		).toBe("API_KEY");
		expect(howTheyPay({ provider: "openai", id: "x" }, payRegistry({ source: "models_json_key" }))).toBe("OTHER");
		expect(howTheyPay({ provider: "openrouter", id: "x" }, payRegistry({ source: "environment" }))).toBe("OTHER");
		expect(howTheyPay({ provider: "amazon-bedrock", id: "x" }, payRegistry({ source: "environment" }))).toBe("OTHER");
		expect(howTheyPay({ provider: "github-copilot", id: "x" }, payRegistry({ source: "stored" }))).toBe("OTHER");
		expect(howTheyPay({ provider: "my-models-json", id: "x" }, payRegistry({ source: "models_json_key" }))).toBe(
			"OTHER",
		);
	});
});

function errorMessage(errorMessage: string, kind?: string): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-5-5",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "error",
		errorMessage,
		timestamp: 1,
		...(kind ? { diagnostics: [{ type: "provider_stream_failure", timestamp: 1, details: { kind } }] } : {}),
	} as AssistantMessage;
}

describe("classifications", () => {
	it("a provider's error, from its recorded kind first", () => {
		expect(providerBlocker(errorMessage("whatever", "auth"))).toBe("PROVIDER_AUTH");
		expect(providerBlocker(errorMessage("whatever", "rate_limit"))).toBe("PROVIDER_RATE_LIMIT");
		expect(providerBlocker(errorMessage("whatever", "quota"))).toBe("PROVIDER_QUOTA");
		expect(providerBlocker(errorMessage("whatever", "overloaded"))).toBe("PROVIDER_OVERLOADED");
		expect(providerBlocker(errorMessage("whatever", "server_error"))).toBe("PROVIDER_SERVER_ERROR");
		expect(providerBlocker(errorMessage("whatever", "malformed_response"))).toBe("PROVIDER_SERVER_ERROR");
		expect(providerBlocker(errorMessage("whatever", "invalid_request"))).toBe("PROVIDER_INVALID_REQUEST");
		expect(providerBlocker(errorMessage("whatever", "refusal"))).toBe("PROVIDER_REFUSAL");
		expect(providerBlocker(errorMessage("whatever", "safety"))).toBe("PROVIDER_REFUSAL");
	});

	it("a conversation too long, before anything else", () => {
		expect(
			providerBlocker(errorMessage("prompt is too long: 250000 tokens > 200000 maximum", "invalid_request")),
		).toBe("PROVIDER_CONTEXT_TOO_LONG");
	});

	it("only the message's words when no kind was recorded", () => {
		expect(providerBlocker(errorMessage("401 Incorrect API key provided: sk-abc"))).toBe("PROVIDER_AUTH");
		expect(providerBlocker(errorMessage("429 Too Many Requests"))).toBe("PROVIDER_RATE_LIMIT");
		expect(providerBlocker(errorMessage("503 Service Unavailable"))).toBe("PROVIDER_SERVER_ERROR");
		expect(providerBlocker(errorMessage("Connection error."))).toBe("PROVIDER_NETWORK");
		expect(providerBlocker(errorMessage("fetch failed: getaddrinfo ENOTFOUND api.anthropic.com"))).toBe(
			"PROVIDER_NETWORK",
		);
		expect(providerBlocker(errorMessage("Request timed out."))).toBe("PROVIDER_NETWORK");
		expect(providerBlocker(errorMessage("something nobody has seen"))).toBe("PROVIDER_SERVER_ERROR");
		expect(providerBlocker({ ...errorMessage("x"), stopReason: "aborted" })).toBeUndefined();
	});

	it("Claude plan and Relay sign-in failures, from their typed outcomes", () => {
		expect(claudeSignInBlocker("login_failed")).toBe("CLAUDE_SIGNIN_LOGIN_FAILED");
		expect(claudeSignInBlocker("status_failed")).toBe("CLAUDE_SIGNIN_LOGIN_FAILED");
		expect(claudeSignInBlocker("not_signed_in")).toBe("CLAUDE_SIGNIN_NOT_SIGNED_IN");
		expect(claudeSignInBlocker("no_terminal")).toBe("CLAUDE_SIGNIN_NO_TERMINAL");
		expect(claudeSignInBlocker("wrong_credential")).toBe("CLAUDE_SIGNIN_WRONG_CREDENTIAL");
		expect(claudeSignInBlocker(undefined)).toBe("CLAUDE_SIGNIN_LOGIN_FAILED");
		expect(relaySignInBlocker({ kind: "unreachable" })).toBe("SIGNIN_UNREACHABLE");
		expect(relaySignInBlocker({ kind: "rate-limited" })).toBe("SIGNIN_UNREACHABLE");
		expect(relaySignInBlocker({ kind: "rejected" })).toBe("SIGNIN_DENIED");
		expect(relaySignInBlocker({ kind: "expired" })).toBe("SIGNIN_EXPIRED");
		expect(relaySignInBlocker({ kind: "denied" })).toBe("SIGNIN_DENIED");
		expect(relaySignInBlocker({ kind: "error", cause: "already-claimed" })).toBe("SIGNIN_DENIED");
		expect(relaySignInBlocker({ kind: "error", cause: "transport" })).toBe("SIGNIN_UNREACHABLE");
	});

	it("43 codes, each the site's shape", () => {
		expect(BLOCKER_CODES).toHaveLength(43);
		expect(new Set(BLOCKER_CODES).size).toBe(43);
		for (const code of BLOCKER_CODES) expect(code).toMatch(/^[A-Z_]{1,40}$/u);
	});
});

/** install.sh with its last line (the call to main) cut off, then `script`, run by sh. */
function runInstallerFunctions(script: string, env: NodeJS.ProcessEnv = {}): { stdout: string; status: number | null } {
	const source = readFileSync(join(repoRoot, "install.sh"), "utf8");
	const body = source.slice(0, source.lastIndexOf('\nmain "$@"'));
	const result = spawnSync("sh", ["-c", `${body}\n${script}`], {
		encoding: "utf8",
		env: { PATH: process.env.PATH, ...env },
	});
	return { stdout: result.stdout, status: result.status };
}

describe("the installer", () => {
	it("LEAVES ITS COUNT FOR RELAY: one line, no id, and Relay names it with its own", () => {
		const home = scratch();
		const agentDir = join(home, ".relay", "agent");
		const { status } = runInstallerFunctions(
			"relay_count_version=0.6.122; relay_count_finished=1; relay_send_count 0",
			{ HOME: home, RELAY_COUNTS_URL: TEST_URL },
		);
		expect(status).toBe(0);
		const left = readFileSync(join(agentDir, INSTALL_COUNTS_FILE), "utf8").trim().split("\n");
		expect(left).toHaveLength(1);
		const parsed = JSON.parse(left[0] as string);
		expect(Object.keys(parsed).sort()).toEqual(["at", "code", "name", "platform", "version"]);
		expect(parsed).toMatchObject({ name: "relay.installed", code: "NEW", version: "0.6.122" });
		expect(statSync(join(agentDir, INSTALL_COUNTS_FILE)).mode & 0o777).toBe(0o600);
		expect(existsSync(join(agentDir, "telemetry.json"))).toBe(false);
		counting(agentDir);
		absorbInstallCounts();
		expect(pendingCounts({ agentDir })).toEqual([
			{
				producer: producerOf(getOrCreateTelemetryInstallationId(agentDir)),
				name: "relay.installed",
				version: "0.6.122",
				platform: process.platform === "darwin" ? "darwin" : "linux",
				code: "NEW",
			},
		]);
	});

	it("CTRL+C LEAVES INSTALL_CANCELLED: the installer exits at once with 130, and nothing reaches the network", async () => {
		const bodies: string[] = [];
		let channelAsked: () => void = () => {};
		const asked = new Promise<void>((done) => {
			channelAsked = done;
		});
		// The release channel never answers (the person is waiting on the download).
		const server = createServer((request, response) => {
			if (request.url === "/stable") {
				channelAsked();
				return;
			}
			let body = "";
			request.on("data", (chunk) => {
				body += chunk;
			});
			request.on("end", () => {
				bodies.push(body);
				response.writeHead(202).end();
			});
		});
		await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
		const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
		const home = scratch();
		try {
			const child = spawn("sh", [join(repoRoot, "install.sh")], {
				env: {
					PATH: process.env.PATH,
					HOME: home,
					TMPDIR: home,
					RELAY_DOWNLOAD_BASE_URL: origin,
					RELAY_COUNTS_URL: `${origin}/api/t`,
				},
				detached: true,
				stdio: ["ignore", "pipe", "pipe"],
			});
			const exited = new Promise<number | null>((done) => child.on("exit", (code) => done(code)));
			await asked;
			const signalledAt = Date.now();
			// As a terminal's Ctrl+C does: the whole process group.
			process.kill(-(child.pid as number), "SIGINT");
			expect(await exited).toBe(130);
			expect(Date.now() - signalledAt).toBeLessThan(1_500);
			const left = readFileSync(join(home, ".relay", "agent", INSTALL_COUNTS_FILE), "utf8")
				.trim()
				.split("\n");
			expect(left.map((each) => JSON.parse(each))).toEqual([
				expect.objectContaining({ name: "relay.blocked", code: "INSTALL_CANCELLED", version: "unknown" }),
			]);
			await new Promise((done) => setTimeout(done, 300));
			expect(bodies).toEqual([]);
		} finally {
			server.closeAllConnections();
			server.close();
		}
	}, 30_000);

	it("honours each off switch", () => {
		const off = (env: NodeJS.ProcessEnv) =>
			runInstallerFunctions("relay_counts_enabled && echo on || echo off", {
				HOME: scratch(),
				...env,
			}).stdout.trim();
		expect(off({ RELAY_COUNTS_URL: TEST_URL })).toBe("on");
		expect(off({ RELAY_COUNTS_URL: TEST_URL, DO_NOT_TRACK: "1" })).toBe("off");
		expect(off({ RELAY_COUNTS_URL: TEST_URL, RELAY_TELEMETRY: "0" })).toBe("off");
		expect(off({ RELAY_COUNTS_URL: TEST_URL, RELAY_OFFLINE: "1" })).toBe("off");
		expect(off({ RELAY_COUNTS_URL: "" })).toBe("off");
		const home = scratch();
		const settingsDir = join(home, ".relay", "agent");
		runInstallerFunctions(`mkdir -p "${settingsDir}"`);
		writeFileSync(join(settingsDir, "settings.json"), JSON.stringify({ telemetry: { enabled: false } }, null, 2));
		expect(off({ HOME: home, RELAY_COUNTS_URL: TEST_URL })).toBe("off");
		expect(off({ HOME: home, RELAY_COUNTS_URL: TEST_URL, RELAY_TELEMETRY: "1" })).toBe("on");
	});
});

describe("session costs and telemetry are separate channels", () => {
	class FakeSession {
		private listener?: (event: AgentSessionEvent) => void;
		private disposeCallback?: () => void | Promise<void>;
		subscribe(listener: (event: AgentSessionEvent) => void): () => void {
			this.listener = listener;
			return () => {
				this.listener = undefined;
			};
		}
		registerDisposeCallback(callback: () => void | Promise<void>): void {
			this.disposeCallback = callback;
		}
		emit(event: AgentSessionEvent): void {
			this.listener?.(event);
		}
		async dispose(): Promise<void> {
			await this.disposeCallback?.();
		}
	}

	for (const [label, telemetryDisabled] of [
		["DO_NOT_TRACK=1", undefined],
		["the runtime's telemetryDisabled", true as const],
	] as const) {
		it(`THE BUG: with telemetry off (${label}) a signed-in session still reports its cost`, async () => {
			vi.stubEnv("DO_NOT_TRACK", "1");
			const session = new FakeSession();
			const reported: SessionUsage[] = [];
			const capture = vi.fn();
			installAgentTelemetry(session as unknown as AgentSession, {
				agentDir: "/not-used",
				settingsManager: SettingsManager.inMemory(),
				...(telemetryDisabled ? { telemetryDisabled } : {}),
				sink: { capture, flush: async () => {} },
				onSessionUsage: (usage) => reported.push(usage),
			});
			const message = {
				...errorMessage(""),
				stopReason: "stop",
				errorMessage: undefined,
				usage: {
					input: 100,
					output: 20,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 120,
					cost: { input: 0.01, output: 0.02, cacheRead: 0, cacheWrite: 0, total: 0.03 },
				},
			} as AssistantMessage;
			session.emit({ type: "agent_start" });
			session.emit({ type: "message_end", message });
			session.emit({ type: "agent_end", messages: [message] });
			await session.dispose();
			expect(reported).toHaveLength(1);
			expect(reported[0].costUsd).toBeCloseTo(0.03);
			expect(reported[0].inputTokens).toBe(100);
			expect(capture).not.toHaveBeenCalled();
		});
	}
});

describe("the crash catcher", () => {
	/** Runs a script that throws (or rejects) with the catcher installed or not; same file, so stack traces match. */
	function crash(kind: "throw" | "reject", installed: boolean) {
		const agentDir = scratch();
		const script = join(agentDir, "crash.ts");
		writeFileSync(
			script,
			`import { configureUsageCounts, installCrashCount } from ${JSON.stringify(senderPath)};
import { SettingsManager } from ${JSON.stringify(resolve(__dirname, "../src/core/settings-manager.ts"))};
configureUsageCounts({ agentDir: process.argv[2], env: { RELAY_COUNTS_URL: "${TEST_URL}" }, settings: SettingsManager.inMemory() });
if (process.argv[3] === "installed") installCrashCount();
if (process.argv[4] === "throw") setTimeout(() => { throw new Error("relay crashed on purpose"); }, 0);
else void Promise.reject(new Error("relay rejected on purpose"));
`,
		);
		const result = spawnSync(process.execPath, [tsxPath, script, agentDir, installed ? "installed" : "plain", kind], {
			encoding: "utf8",
			env: { ...process.env, TSX_TSCONFIG_PATH: resolve(repoRoot, "tsconfig.json") },
		});
		const counted = (() => {
			try {
				return pendingCounts({ agentDir }).map((count) => count.code);
			} catch {
				return [];
			}
		})();
		return { status: result.status, stderr: result.stderr.replaceAll(agentDir, "<dir>"), counted };
	}

	for (const kind of ["throw", "reject"] as const) {
		it(`KEEPS NODE'S DEFAULT for an uncaught ${kind}: the same output, exit 1, and one CLI_CRASH`, () => {
			const plain = crash(kind, false);
			const caught = crash(kind, true);
			expect(plain.status).toBe(1);
			expect(caught.status).toBe(plain.status);
			expect(caught.stderr).toBe(plain.stderr);
			expect(caught.stderr).toContain(kind === "throw" ? "relay crashed on purpose" : "relay rejected on purpose");
			expect(plain.counted).toEqual([]);
			expect(caught.counted).toEqual(["CLI_CRASH"]);
		}, 60_000);
	}
});
