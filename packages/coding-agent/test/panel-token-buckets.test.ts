/**
 * DASH-07: tokens by bucket on attempt events, as the panel sums them (DASHBOARD §4 Usage, §8 Tokens, §14 Index
 * correctness). The runs are DASH-04's fixture logs, written the way the engine writes them. Every sum is held to a
 * count made by hand, and a log older than token counts must read as unknown, never as zero, on the API and on the
 * page. The panel runs for real on a loopback port against a scratch folder; nothing here reads this machine's config.
 */

import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ENV_AGENT_DIR } from "../src/config.js";
import { AuthStorage } from "../src/core/auth-storage.js";
import { ModelRegistry } from "../src/core/model-registry.js";
import { SettingsManager } from "../src/core/settings-manager.js";
import { createPanelAccess } from "../src/panel/access.js";
import type { PanelTokenBuckets, PanelUsage, PanelUsageRow } from "../src/panel/api-types.js";
import { FleetReader } from "../src/panel/fleet.js";
import { EMPTY_TOTALS, foldRun, summaryOf } from "../src/panel/run-log.js";
import { createPanelServer, type PanelServer } from "../src/panel/server.js";
import { PanelState, summarizeRun } from "../src/panel/state.js";
import { describeEvent } from "../src/panel/timeline.js";
import { computeUsage } from "../src/panel/usage.js";
import {
	FIXTURE_START,
	olderLogRun,
	type RunFixture,
	RunWriter,
	upgradedRun,
	writeQueue,
	writeReport,
	writeRunLog,
} from "./panel-fixtures.js";
import { openPanel, paintPanel } from "./panel-headless.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const PRICES = { asOf: "2026-09-10" };

/** A turn on the strong model: a long cached context, a little fresh input, and a cache write. */
const STRONG_TURN: PanelTokenBuckets = { input: 1_000, output: 200, cacheRead: 5_000, cacheWrite: 400 };
/** A turn on the fast model, which this fixture runs without a prompt cache. */
const FAST_TURN: PanelTokenBuckets = { input: 2_000, output: 100, cacheRead: 0, cacheWrite: 0 };

/**
 * One queue's run, on FIXTURE_START's day: t0001 works 3 strong turns, and its second turn launches a subagent
 * whose tokens land on that turn; t0002 takes two attempts of 2 fast turns each.
 */
function twoTaskRun(): RunFixture {
	return new RunWriter("20260918T080000Z-tok1")
		.task("t0001", "Add a health route", { turns: 40 })
		.task("t0002", "Log each request", { turns: 40 })
		.started()
		.attempt({
			taskId: "t0001",
			attempt: 1,
			model: "p/strong",
			turns: 3,
			turnMicros: 10_000,
			turnTokens: STRONG_TURN,
			extraTokens: { 2: { input: 10, output: 5, cacheRead: 0, cacheWrite: 200 } },
			outcome: "verified",
			next: "verified",
		})
		.attempt({
			taskId: "t0002",
			attempt: 1,
			model: "p/fast",
			turns: 2,
			turnMicros: 5_000,
			turnTokens: FAST_TURN,
			outcome: "gate_failed",
			failingCommand: "npm test",
			detail: "npm test failed",
			next: "retry",
		})
		.attempt({
			taskId: "t0002",
			attempt: 2,
			model: "p/fast",
			turns: 2,
			turnMicros: 5_000,
			turnTokens: FAST_TURN,
			outcome: "verified",
			next: "verified",
		})
		.finished("drained")
		.fixture("two tasks", "local/beta-0001");
}

/** Counted by hand from `twoTaskRun`: t0001 is 3 × STRONG_TURN plus its subagent; t0002 is 4 × FAST_TURN. */
const TWO_TASK_TOKENS: PanelTokenBuckets = {
	// 3 × 1,000 + 10, and 4 × 2,000.
	input: 11_010,
	// 3 × 200 + 5, and 4 × 100.
	output: 1_005,
	// 3 × 5,000; the fast turns read no cache.
	cacheRead: 15_000,
	// 3 × 400 + 200; the fast turns write none.
	cacheWrite: 1_400,
};

/** A run the day before, in another queue: 10 strong turns. */
function alphaRun(): RunFixture {
	return new RunWriter("20260917T080000Z-alp1", FIXTURE_START - DAY_MS)
		.task("t0001", "Split the router", { turns: 40 })
		.started()
		.attempt({
			taskId: "t0001",
			attempt: 1,
			model: "p/strong",
			turns: 10,
			turnMicros: 10_000,
			turnTokens: STRONG_TURN,
			outcome: "verified",
			next: "verified",
		})
		.finished("drained")
		.fixture("alpha", "local/alpha-0001");
}

/** `olderLogRun`, the day before `twoTaskRun`, in its queue: two attempts whose tokens are unknown. */
function olderRun(): RunFixture {
	return { ...olderLogRun(), queueKey: "local/beta-0001" };
}

interface Reply {
	status: number;
	text: string;
	cookie: string;
}

function send(port: number, path: string, cookie = ""): Promise<Reply> {
	return new Promise((resolve, reject) => {
		const request = httpRequest(
			{ host: "127.0.0.1", port, method: "GET", path, headers: { host: `127.0.0.1:${port}`, cookie } },
			(response) => {
				const chunks: Buffer[] = [];
				response.on("data", (chunk: Buffer) => chunks.push(chunk));
				response.on("end", () => {
					const setCookie = response.headers["set-cookie"];
					resolve({
						status: response.statusCode ?? 0,
						text: Buffer.concat(chunks).toString("utf8"),
						cookie: setCookie ? (String(setCookie[0]).split(";")[0] ?? "") : "",
					});
				});
			},
		);
		request.on("error", reject);
		request.end();
	});
}

function row(usage: PanelUsage, key: string): PanelUsageRow | undefined {
	return usage.rows.find((candidate) => candidate.key === key);
}

describe("a run's tokens by bucket (DASH-07)", () => {
	it("sums each attempt's record once it ends, a record at a time as a whole-log sum does, cache writes apart", () => {
		const { events } = twoTaskRun();
		let totals = EMPTY_TOTALS;
		for (const event of events) {
			const before = totals;
			totals = foldRun(totals, [event]);
			// Totals handed out never change: a later record makes new ones.
			if (event.type === "attempt.finished") expect(before.tokens).not.toBe(totals.tokens);
			if (event.type === "attempt.started" && event.taskId === "t0001") {
				// Before any attempt has ended, the run's tokens are not known yet, whatever its progress says.
				expect(summaryOf("local/beta-0001", "r", totals, false).tokens).toBeUndefined();
			}
		}
		const summary = summaryOf("local/beta-0001", "r", totals, false);
		expect(summary.tokens).toEqual(TWO_TASK_TOKENS);
		expect(summary.tokensUnknown).toBeUndefined();
		expect(summarizeRun("local/beta-0001", "r", events, undefined)).toEqual(summary);

		// While t0001 works, its progress says so, but the run counts its tokens once its record says them, as spend.
		const working = events.slice(
			0,
			events.findIndex((event) => event.type === "attempt.finished"),
		);
		expect(working.filter((event) => event.type === "attempt.progress").at(-1)?.tokens).toEqual({
			input: 3_010,
			output: 605,
			cacheRead: 15_000,
			cacheWrite: 1_400,
		});
		expect(summarizeRun("local/beta-0001", "r", working, undefined).tokens).toBeUndefined();
	});

	it("reads a log older than token counts as unknown, never as zero, and counts the rest of a mixed one", () => {
		const older = summarizeRun("local/older-0001", "r", olderLogRun().events, undefined);
		expect(older.tokens).toBeUndefined();
		expect(older.tokensUnknown).toBe(2);

		const upgraded = summarizeRun("local/upgraded-0001", "r", upgradedRun().events, undefined);
		// t0002's 4 turns of 2,500 input and 400 output; t0001 resumed from an older checkpoint, so it is unknown.
		expect(upgraded.tokens).toEqual({ input: 10_000, output: 1_600, cacheRead: 0, cacheWrite: 0 });
		expect(upgraded.tokensUnknown).toBe(1);

		// An attempt that never reached a model used no tokens: it is counted, as zero, not unknown.
		const unprepared = summarizeRun(
			"local/x",
			"r",
			[
				{ ts: "2026-09-18T08:00:00.000Z", type: "run.started" },
				{ ts: "2026-09-18T08:00:01.000Z", type: "attempt.finished", taskId: "t1", attempt: 1, outcome: "error" },
			],
			undefined,
		);
		expect(unprepared.tokens).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
		expect(unprepared.tokensUnknown).toBeUndefined();

		// A record whose tokens are not all counts reads as unknown rather than as a partial sum.
		const malformed = summarizeRun(
			"local/x",
			"r",
			[
				{
					ts: "2026-09-18T08:00:01.000Z",
					type: "attempt.finished",
					taskId: "t1",
					attempt: 1,
					turns: 3,
					costUsd: 0.1,
					tokens: { input: 5, output: "many", cacheRead: 0, cacheWrite: 0 },
				},
			],
			undefined,
		);
		expect(malformed.tokens).toBeUndefined();
		expect(malformed.tokensUnknown).toBe(1);
	});

	it("reads an older log as unknown even when one of its attempts never reached a model, on the run and on Usage", async () => {
		// t0001's attempt is logged before token counts; t0002's failed before its first turn, so it used none.
		const fixture = new RunWriter("20260918T080000Z-old2")
			.task("t0001", "Add a health route", { turns: 40 })
			.task("t0002", "Log each request", { turns: 40 })
			.started()
			.attempt({
				taskId: "t0001",
				attempt: 1,
				turns: 5,
				turnMicros: 20_000,
				recordsTokens: false,
				outcome: "verified",
				next: "verified",
			})
			.attempt({
				taskId: "t0002",
				attempt: 1,
				turns: 0,
				turnMicros: 0,
				recordsTokens: false,
				outcome: "error",
				detail: "the worktree could not be made",
				next: "parked",
			})
			.finished("drained")
			.fixture("older, with an attempt that never reached a model", "local/older-0002");
		const summary = summarizeRun(fixture.queueKey, fixture.runId, fixture.events, undefined);
		// Known zero beside an unknown is unknown, not "0 tokens".
		expect(summary.tokens).toBeUndefined();
		expect(summary.tokensUnknown).toBe(1);

		const scratch = realpathSync(mkdtempSync(join(tmpdir(), "relay-panel-tokens-older-")));
		try {
			const home = join(scratch, "supervisor");
			await writeQueue(home, scratch, fixture);
			writeRunLog(join(home, fixture.queueKey), fixture.runId, fixture.events);
			const day = new Date(FIXTURE_START).toISOString().slice(0, 10);
			for (const group of ["day", "repo", "model"]) {
				const usage = await computeUsage(new PanelState(home), { from: day, to: day, group }, PRICES);
				expect(usage.tokens).toEqual({ counted: 1, unknown: 1 });
				expect(usage.rows.filter((each) => each.tokens.buckets)).toEqual([]);
			}
		} finally {
			rmSync(scratch, { recursive: true, force: true });
		}

		// A new run whose only attempt never reached a model did use none: zero, known.
		const unreached = summarizeRun(
			"local/x",
			"r",
			fixture.events.filter((event) => event.taskId !== "t0001"),
			undefined,
		);
		expect(unreached.tokens).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
		expect(unreached.tokensUnknown).toBeUndefined();
	});

	it("names each attempt's tokens on the timeline's attempt-ended line, and none for a log older than token counts", () => {
		// The shared words (src/panel/timeline.ts) the page draws and the server searches (DASH-05).
		const ended = (events: RunFixture["events"]) =>
			events.filter((event) => event.type === "attempt.finished").map((event) => describeEvent(event));
		// t0001: 3 strong turns and the subagent's tokens, 20,015 in all; t0002: two attempts of 2 fast turns, 4,200 each.
		// The tokens come before the commit the attempt left (DASH-09), which the fixtures record for these outcomes.
		expect(ended(twoTaskRun().events)).toEqual([
			"Attempt 1 ended: verified, 3 turns, $0.03, 20k tokens; commit 0001100000",
			"Attempt 1 ended: gate failed, 2 turns, $0.01, 4.2k tokens; commit 0002100000",
			"Attempt 2 ended: verified, 2 turns, $0.01, 4.2k tokens; commit 0002200000",
		]);
		for (const line of ended(olderLogRun().events)) expect(line).not.toContain("tokens");
	});
});

describe("tokens by bucket on the panel's pages and GET /api/usage (DASH-07)", () => {
	let root: string;
	let home: string;
	let agentDir: string;
	let previousAgentDir: string | undefined;
	let panel: PanelServer;
	let port: number;
	let cookie: string;
	const beta = twoTaskRun();
	const alpha = alphaRun();
	const older = olderRun();
	const day = (offset: number) => new Date(FIXTURE_START + offset * DAY_MS).toISOString().slice(0, 10);

	const api = async <T>(path: string): Promise<T> => {
		const reply = await send(port, `/api/${path}`, cookie);
		if (reply.status !== 200) throw new Error(`GET ${path}: ${reply.status} ${reply.text}`);
		return JSON.parse(reply.text) as T;
	};

	beforeAll(async () => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "relay-panel-tokens-")));
		previousAgentDir = process.env[ENV_AGENT_DIR];
		agentDir = join(root, "agent");
		process.env[ENV_AGENT_DIR] = agentDir;
		home = join(agentDir, "supervisor");
		for (const fixture of [beta, alpha]) {
			await writeQueue(home, root, fixture);
			writeRunLog(join(home, fixture.queueKey), fixture.runId, fixture.events);
			writeReport(join(home, fixture.queueKey), fixture.runId);
		}
		// The older run is beta's too: its log is all it leaves.
		writeRunLog(join(home, older.queueKey), older.runId, older.events);

		const authStorage = AuthStorage.inMemory();
		const state = new PanelState(home);
		panel = createPanelServer({
			access: createPanelAccess("tokens-token"),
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
		cookie = (await send(port, "/login?token=tokens-token")).cookie;
	});

	afterAll(async () => {
		await panel.close();
		if (previousAgentDir === undefined) delete process.env[ENV_AGENT_DIR];
		else process.env[ENV_AGENT_DIR] = previousAgentDir;
		rmSync(root, { recursive: true, force: true });
	});

	it("sums every group's buckets from the attempts that ended in it, and counts older attempts as unknown", async () => {
		// alpha: 10 strong turns on day -1. beta: t0001's 3 strong turns and its subagent, and t0002's 4 fast turns, on
		// day 0. The older run: two attempts on day -1 too, with no tokens.
		const alphaTokens = { input: 10_000, output: 2_000, cacheRead: 50_000, cacheWrite: 4_000 };
		const fastOnBeta = { input: 8_000, output: 400, cacheRead: 0, cacheWrite: 0 };
		const range = `from=${day(-2)}&to=${day(0)}`;

		const byDay = await api<PanelUsage>(`usage?${range}&group=day`);
		expect(byDay.tokens).toEqual({
			buckets: { input: 21_010, output: 3_005, cacheRead: 65_000, cacheWrite: 5_400 },
			counted: 4,
			unknown: 2,
		});
		expect(row(byDay, day(-2))?.tokens).toEqual({ counted: 0, unknown: 0 });
		expect(row(byDay, day(-1))?.tokens).toEqual({ buckets: alphaTokens, counted: 1, unknown: 2 });
		expect(row(byDay, day(0))?.tokens).toEqual({ buckets: TWO_TASK_TOKENS, counted: 3, unknown: 0 });

		const byRepo = await api<PanelUsage>(`usage?${range}&group=repo`);
		expect(byRepo.tokens).toEqual(byDay.tokens);
		expect(row(byRepo, "local/alpha-0001")?.tokens).toEqual({ buckets: alphaTokens, counted: 1, unknown: 0 });
		expect(row(byRepo, "local/beta-0001")?.tokens).toEqual({ buckets: TWO_TASK_TOKENS, counted: 3, unknown: 2 });

		const byModel = await api<PanelUsage>(`usage?${range}&group=model`);
		expect(byModel.tokens).toEqual(byDay.tokens);
		// alpha's 10 strong turns and beta's 3 with their subagent: 10,000 + 3,010 input, 2,000 + 605 output, and so on.
		expect(row(byModel, "p/strong")?.tokens).toEqual({
			buckets: { input: 13_010, output: 2_605, cacheRead: 65_000, cacheWrite: 5_400 },
			counted: 2,
			unknown: 0,
		});
		expect(row(byModel, "p/fast")?.tokens).toEqual({ buckets: fastOnBeta, counted: 2, unknown: 0 });
		// The older run's worker: its spend is there, its tokens are unknown.
		expect(row(byModel, "p/worker")?.tokens).toEqual({ counted: 0, unknown: 2 });
		expect(row(byModel, "p/worker")?.usd).toBeCloseTo(0.4, 9);
		// The Decider is paid, and in no bucket.
		expect(row(byModel, "p/decider")).toBeUndefined();

		// A range of the older run's day alone has no counted attempt: its buckets are unknown, not zero.
		const olderDay = await api<PanelUsage>(`usage?from=${day(-1)}&to=${day(-1)}&group=repo`);
		expect(row(olderDay, "local/beta-0001")?.tokens).toEqual({ counted: 0, unknown: 2 });

		// The route answers what the function computes.
		const direct = await computeUsage(new PanelState(home), { from: day(-2), to: day(0), group: "model" }, PRICES);
		expect(direct.tokens).toEqual(byModel.tokens);
		expect(direct.rows.map((each) => [each.key, each.tokens])).toEqual(
			byModel.rows.map((each) => [each.key, each.tokens]),
		);
	});

	it("gives the run page each run's buckets, and the Runs list the same", async () => {
		const runs = await api<{ runs: Array<{ id: string; tokens?: PanelTokenBuckets; tokensUnknown?: number }> }>(
			"runs",
		);
		const byId = new Map(runs.runs.map((run) => [run.id, run]));
		expect(byId.get(beta.runId)?.tokens).toEqual(TWO_TASK_TOKENS);
		expect(byId.get(older.runId)?.tokens).toBeUndefined();
		expect(byId.get(older.runId)?.tokensUnknown).toBe(2);
	});

	it("draws a bar per bucket on the run page, cache writes apart, and says when a log is older than token counts", async () => {
		const [owner, name] = beta.queueKey.split("/");
		const paint = await openPanel({
			port,
			cookie,
			hash: `#/queues/${owner}/${name}/runs/${beta.runId}?tab=tasks`,
			ready: (view) => view.textContent.includes("spent"),
		});
		// The Tasks tab asks for its tasks once the page is up (DASH-05), and draws the buckets with them.
		await paint.idle();
		paint.close();
		const bars = paint.view.findAll((element) => element.className.startsWith("bar-row"));
		expect(bars.map((bar) => bar.className)).toEqual(["bar-row", "bar-row", "bar-row", "bar-row apart"]);
		const labels = paint.view
			.findAll((element) => element.className === "bar")
			.map((bar) => bar.getAttribute("aria-label"));
		expect(labels).toEqual([
			"Input: 11,010 tokens",
			"Output: 1,005 tokens",
			"Cache read: 15,000 tokens",
			"Cache write: 1,400 tokens",
		]);
		expect(paint.view.textContent).toContain("28.4k in all");
		expect(paint.view.textContent).toContain("28.4k tokens");

		const olderPaint = await openPanel({
			port,
			cookie,
			hash: `#/queues/${owner}/${name}/runs/${older.runId}?tab=tasks`,
			ready: (view) => view.textContent.includes("spent"),
		});
		await olderPaint.idle();
		olderPaint.close();
		expect(olderPaint.view.textContent).toContain("Tokens by bucket");
		expect(olderPaint.view.findAll((element) => element.className.startsWith("bar-row"))).toHaveLength(0);
		expect(olderPaint.view.textContent).toContain("Unknown: this run's log is older than token counts.");
		expect(olderPaint.view.textContent).toContain("tokens unknown");
	}, 30_000);

	it("draws Usage's chart per bucket, with cache writes apart, and names the attempts whose tokens are unknown", async () => {
		const paint = await paintPanel({
			port,
			cookie,
			hash: `#/usage?from=${day(-2)}&to=${day(0)}&group=model`,
			ready: (view) => view.textContent.includes("Tokens by bucket"),
		});
		const charts = paint.view.findAll((element) => element.className.startsWith("tile bucket-chart"));
		expect(charts.map((chart) => chart.className)).toEqual([
			"tile bucket-chart",
			"tile bucket-chart",
			"tile bucket-chart",
			"tile bucket-chart apart",
		]);
		expect(charts.map((chart) => chart.textContent.slice(0, 20))).toEqual([
			expect.stringMatching(/^Input21k/u),
			expect.stringMatching(/^Output3k/u),
			expect.stringMatching(/^Cache read65k/u),
			expect.stringMatching(/^Cache write5.4k/u),
		]);
		// Grouped by model, the cache-write chart has a bar for each model with a known count, largest first.
		const cacheWrites = charts[3]
			?.findAll((element) => element.className === "bar")
			.map((bar) => bar.getAttribute("aria-label"));
		expect(cacheWrites).toEqual(["p/strong: 5,400 tokens", "p/fast: 0 tokens", "p/worker: unknown"]);
		expect(paint.view.textContent).toContain(
			"2 attempts in the range were logged before attempts recorded their tokens: their tokens are unknown, and in no bucket.",
		);
		// The tile: every token, cache writes named, older attempts left out.
		expect(paint.view.textContent).toContain("94.4k");
		expect(paint.view.textContent).toContain(
			"5.4k of them cache writes, over 4 attempts; 2 older attempts not counted",
		);

		const byDay = await paintPanel({
			port,
			cookie,
			hash: `#/usage?from=${day(-1)}&to=${day(-1)}&group=day`,
			ready: (view) => view.textContent.includes("Tokens by bucket"),
		});
		// One day, grouped by day: a bar for the day in each chart, labelled with its total.
		const sparks = byDay.view.findAll((element) => element.className === "spark");
		expect(sparks.map((spark) => spark.getAttribute("aria-label"))).toEqual([
			`Input tokens by day, ${day(-1)}: 10,000 tokens in all`,
			`Output tokens by day, ${day(-1)}: 2,000 tokens in all`,
			`Cache read tokens by day, ${day(-1)}: 50,000 tokens in all`,
			`Cache write tokens by day, ${day(-1)}: 4,000 tokens in all`,
		]);
	}, 30_000);
});
