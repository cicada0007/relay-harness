/**
 * DASH-04: the panel against DASHBOARD §11's targets and §14's fixture logs, with no database (D-53, D-64).
 *
 * - Correctness: each fixture's run summary, read the way `relay panel` reads it (a record at a time as the run writes
 *   it, and whole by a fresh panel), matches turns, spend, tokens by bucket and the budget that bound, counted by hand.
 *   A log older than token counts sums to unknown, never to zero (DASH-07).
 * - Timing: the Runs table's route with 5,000 runs, the Reports list's with their 5,000 reports (DASH-08), a
 *   15,000-record run's first read, and that run page's first paint, each on a real panel server over loopback against
 *   a scratch home.
 *
 * TIMING ON A SHARED MACHINE. Each target is the median of several tries, so one slow try (another test file, a GC
 * pause) does not fail it. The first listing of every log is measured and printed but not held to the Runs table's
 * target, which §11 sets for a warm panel: `relay panel` reads every log when it starts. Measured on 19 Sep 2026 on
 * a laptop, each is at least four times inside its target, which leaves room for a slower CI runner without a
 * multiplier. Nothing here writes outside its scratch folder or calls a provider.
 *
 * Every target holds the CPU time the test's thread spends, not wall time. The panel, the client reading its answers
 * and the headless page all run on that thread, and on an idle machine their work is almost all CPU on it (on 1 Oct
 * 2026 the three warm listings took 67, 70 and 99 ms of CPU for 77, 84 and 110 ms of wall time). With 132 other test
 * files running in parallel, the wall time of the same requests was 180-560 ms and of the first paint 1.1-1.4 s, mostly
 * time spent waiting for a core, so a wall-clock median failed a panel that had not changed; the listings' CPU time
 * rose only to 120-200 ms and the paint's to under 300 ms, the cost of landing on slower cores. A panel that does more
 * work, such as reading the logs again (the first listing, at 340 ms of CPU idle) or a summary ten times slower
 * (900-2,000 ms of CPU, idle or loaded), still misses the target however busy the machine is. Both times are printed.
 */

import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ENV_AGENT_DIR } from "../src/config.js";
import type {
	PanelBudget,
	PanelReportsIndex,
	PanelRunDetail,
	PanelRunEvents,
	PanelRunRow,
	PanelRunsIndex,
	PanelTokenBuckets,
} from "../src/panel/api-types.js";
import { PanelState, summarizeRun } from "../src/panel/state.js";
import { EVENTS_PAGE } from "../src/panel/timeline.js";
import {
	budgetStopRuns,
	dayLongRun,
	fiveTaskQueueRun,
	olderLogRun,
	type RunFixture,
	stoppedRun,
	thirtyTurnRun,
	threeSubagentRun,
	twoThousandTurnRun,
	upgradedRun,
	writeManyRuns,
	writeQueue,
	writeReport,
	writeRunLog,
} from "./panel-fixtures.js";
import { paintPanel } from "./panel-headless.js";
import { get, startPanel, type TestPanel } from "./panel-test-server.js";

// DASHBOARD §11'S TARGETS. A miss is reported for the founder, not worked around with an index (D-64).

/** §11: "Runs table under 300 ms for 5,000 runs". */
const RUNS_TABLE_MS = 300;
/** §11: "run detail first paint under 1 s for a 15,000-event log". Its first data must come inside that second too. */
const RUN_FIRST_PAINT_MS = 1_000;
const RUN_FIRST_DATA_MS = RUN_FIRST_PAINT_MS;
/** §11's sizes. */
const RUNS = 5_000;
const DAY_RECORDS = 15_000;
/**
 * The most timeline lines a run page draws: the lines in view (a 640 px pane of 32 px lines until the page is laid
 * out) and 25 either side (DASH-05's window).
 */
const MAX_DRAWN_LINES = 20 + 1 + 2 * 25;
/** Tries per measurement; the median is held to the target. */
const TRIES = 5;

function median(values: readonly number[]): number {
	const sorted = [...values].sort((left, right) => left - right);
	const middle = Math.floor(sorted.length / 2);
	return sorted.length % 2 === 1 ? (sorted[middle] ?? 0) : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
}

function round(values: readonly number[]): string {
	return values.map((value) => value.toFixed(1)).join(", ");
}

/**
 * What a fixture's summary must say, counted by hand from the fixture's plan. A turn's tokens are TURN_TOKENS unless the
 * plan says otherwise: 1,200 input, 300 output, 8,000 cache read and 500 cache write.
 */
interface Expected {
	turns: number;
	costUsd: number;
	/** Undefined when no attempt record names tokens: unknown, not zero. */
	tokens: PanelTokenBuckets | undefined;
	/** Attempts that used a model with no tokens on their record. */
	tokensUnknown?: number;
	bound?: Partial<Record<PanelBudget, number>>;
	stopReason: string;
	verified: number;
	parked: number;
	records: number;
	/** The tasks the run worked, as its summary lists them. */
	taskIds: string[];
	/** The queue's tasks after the run: turns and attempts from their attempt records. */
	tasks: Array<{ id: string; status: string; turns: number; attempts: number }>;
}

const EXPECTED: Array<{ fixture: () => RunFixture; expected: Expected }> = [
	{
		// One attempt of 30 turns at $0.03.
		fixture: thirtyTurnRun,
		expected: {
			turns: 30,
			costUsd: 0.9,
			// 30 turns: 36,000 input, 9,000 output, 240,000 cache read, 15,000 cache write.
			tokens: { input: 36_000, output: 9_000, cacheRead: 240_000, cacheWrite: 15_000 },
			stopReason: "drained",
			verified: 1,
			parked: 0,
			// run.started, attempt.started, 30 turns, attempt.finished, task.verified, run.finished.
			records: 35,
			taskIds: ["t0001"],
			tasks: [{ id: "t0001", status: "verified", turns: 30, attempts: 1 }],
		},
	},
	{
		// 2,000 turns at $0.01; the reset adds attempt.stuck, attempt.viability and attempt.handoff, and no turn.
		fixture: twoThousandTurnRun,
		expected: {
			turns: 2_000,
			costUsd: 20,
			// 2,000 turns; the fresh session part-way carries the counts on, as it carries the turns.
			tokens: { input: 2_400_000, output: 600_000, cacheRead: 16_000_000, cacheWrite: 1_000_000 },
			stopReason: "drained",
			verified: 1,
			parked: 0,
			records: 2_008,
			taskIds: ["t0001"],
			tasks: [{ id: "t0001", status: "verified", turns: 2_000, attempts: 1 }],
		},
	},
	{
		// Turns 12 + 8 + (20 + 15) + 5 + 10 = 70 at $0.02 = $1.40, five routes at $0.01 and a $0.05 review: $1.50.
		fixture: fiveTaskQueueRun,
		expected: {
			turns: 70,
			costUsd: 1.5,
			// The 70 worker turns only: the Decider's routes and review record spend, not tokens.
			tokens: { input: 84_000, output: 21_000, cacheRead: 560_000, cacheWrite: 35_000 },
			stopReason: "drained",
			verified: 4,
			parked: 1,
			// run.started; four verified tasks at turns + 4 (51); t0003's route and two attempts (42); review; run.finished.
			records: 96,
			taskIds: ["t0001", "t0002", "t0003", "t0004", "t0005"],
			tasks: [
				{ id: "t0001", status: "verified", turns: 12, attempts: 1 },
				{ id: "t0002", status: "verified", turns: 8, attempts: 1 },
				{ id: "t0003", status: "parked", turns: 35, attempts: 2 },
				{ id: "t0004", status: "verified", turns: 5, attempts: 1 },
				{ id: "t0005", status: "verified", turns: 10, attempts: 1 },
			],
		},
	},
	{
		// Six turns at $0.05, and three subagents at $0.10 each in turn 3: $0.60.
		fixture: threeSubagentRun,
		expected: {
			turns: 6,
			costUsd: 0.6,
			// Six turns (7,200, 1,800, 48,000, 3,000) and the subagents' 45,000, 9,000, 120,000 and 30,000 in turn 3.
			tokens: { input: 52_200, output: 10_800, cacheRead: 168_000, cacheWrite: 33_000 },
			stopReason: "drained",
			verified: 1,
			parked: 0,
			records: 11,
			taskIds: ["t0001"],
			tasks: [{ id: "t0001", status: "verified", turns: 6, attempts: 1 }],
		},
	},
	{
		// Stopped at turn 17 of an attempt at $0.02: its record has no turns, so they are its last progress.
		fixture: stoppedRun,
		expected: {
			turns: 17,
			costUsd: 0.34,
			// A stopped attempt's record still names what it used, as its spend.
			tokens: { input: 20_400, output: 5_100, cacheRead: 136_000, cacheWrite: 8_500 },
			stopReason: "stopped",
			verified: 0,
			parked: 0,
			records: 22,
			taskIds: ["t0001"],
			// An interrupted attempt is not counted, and its record has no turns.
			tasks: [{ id: "t0001", status: "queued", turns: 0, attempts: 0 }],
		},
	},
	{
		// 25 turns of 25 at $0.04: the turn budget bound, and what it did was verified.
		fixture: () => budgetStopRuns().turns,
		expected: {
			turns: 25,
			costUsd: 1,
			tokens: { input: 30_000, output: 7_500, cacheRead: 200_000, cacheWrite: 12_500 },
			bound: { turns: 1 },
			stopReason: "drained",
			verified: 1,
			parked: 0,
			records: 30,
			taskIds: ["t0001"],
			tasks: [{ id: "t0001", status: "verified", turns: 25, attempts: 1 }],
		},
	},
	{
		// 15 turns at $0.10 reach the $1.50 attempt budget; the run's $1.50 cap then stops the run.
		fixture: () => budgetStopRuns().spend,
		expected: {
			turns: 15,
			costUsd: 1.5,
			tokens: { input: 18_000, output: 4_500, cacheRead: 120_000, cacheWrite: 7_500 },
			bound: { spend: 1 },
			stopReason: "spend_cap",
			verified: 0,
			parked: 1,
			records: 20,
			taskIds: ["t0001"],
			tasks: [
				{ id: "t0001", status: "parked", turns: 15, attempts: 1 },
				{ id: "t0002", status: "queued", turns: 0, attempts: 0 },
			],
		},
	},
	{
		// 40 turns at $0.02, then the attempt's time ran out; the run's deadline then stops the run.
		fixture: () => budgetStopRuns().time,
		expected: {
			turns: 40,
			costUsd: 0.8,
			tokens: { input: 48_000, output: 12_000, cacheRead: 320_000, cacheWrite: 20_000 },
			bound: { time: 1 },
			stopReason: "until",
			verified: 0,
			parked: 0,
			records: 45,
			taskIds: ["t0001"],
			tasks: [{ id: "t0001", status: "queued", turns: 40, attempts: 1 }],
		},
	},
	{
		// DASH-07: 12 + 8 turns at $0.02, and neither record names tokens: unknown, never zero.
		fixture: olderLogRun,
		expected: {
			turns: 20,
			costUsd: 0.4,
			tokens: undefined,
			tokensUnknown: 2,
			stopReason: "drained",
			verified: 2,
			parked: 0,
			// run.started, two tasks at turns + 3 (15 and 11), run.finished.
			records: 28,
			taskIds: ["t0001", "t0002"],
			tasks: [
				{ id: "t0001", status: "verified", turns: 12, attempts: 1 },
				{ id: "t0002", status: "verified", turns: 8, attempts: 1 },
			],
		},
	},
	{
		// DASH-07: t0001 resumed from an older checkpoint, so its 9 turns' tokens are unknown; t0002's 4 turns of 2,500
		// input and 400 output are counted. Spend: 9 at $0.02 and 4 at $0.01.
		fixture: upgradedRun,
		expected: {
			turns: 13,
			costUsd: 0.22,
			tokens: { input: 10_000, output: 1_600, cacheRead: 0, cacheWrite: 0 },
			tokensUnknown: 1,
			stopReason: "drained",
			verified: 2,
			parked: 0,
			records: 21,
			taskIds: ["t0001", "t0002"],
			tasks: [
				{ id: "t0001", status: "verified", turns: 9, attempts: 1 },
				{ id: "t0002", status: "verified", turns: 4, attempts: 1 },
			],
		},
	},
];

describe("panel run summaries on DASHBOARD §14's fixture logs", () => {
	let root: string;
	let home: string;

	beforeAll(() => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "relay-panel-fixtures-")));
		home = join(root, "agent", "supervisor");
	});

	afterAll(() => {
		rmSync(root, { recursive: true, force: true });
	});

	for (const { fixture: make, expected } of EXPECTED) {
		const fixture = make();
		it(`counts turns, spend, tokens by bucket and the budget that bound: ${fixture.name}`, async () => {
			expect(fixture.events).toHaveLength(expected.records);
			await writeQueue(home, root, fixture);
			const dir = join(home, fixture.queueKey);
			const file = join(dir, "runs", fixture.runId, "events.jsonl");
			mkdirSync(join(dir, "runs", fixture.runId), { recursive: true });
			writeFileSync(file, "");

			// As the run writes it: seven appends, each read before the next, the way an open panel follows a run.
			const following = new PanelState(home);
			const step = Math.ceil(fixture.events.length / 7);
			for (let at = 0; at < fixture.events.length; at += step) {
				const part = fixture.events.slice(at, at + step);
				appendFileSync(file, part.map((event) => `${JSON.stringify(event)}\n`).join(""));
				const [live] = await following.runs(fixture.queueKey);
				// Until the attempt's record, its turns are its latest progress, counted here from the records so far.
				const sofar = fixture.events.slice(0, at + step);
				if (!sofar.some((event) => event.type === "attempt.finished")) {
					const progress = sofar.filter((event) => event.type === "attempt.progress").at(-1);
					expect(live?.turns).toBe(progress ? progress.turn : 0);
				}
			}
			writeReport(dir, fixture.runId);

			const followed = (await following.allRuns()).find((row) => row.id === fixture.runId);
			const fresh = (await new PanelState(home).allRuns()).find((row) => row.id === fixture.runId);
			expect(followed).toEqual(fresh);
			expectSummary(fresh, expected);
			// D-54: the records itemize what the run spent, so their sum is the run's own total to the cent.
			const itemized = summarizeRun(
				fixture.queueKey,
				fixture.runId,
				fixture.events.filter((event) => event.type !== "run.finished"),
				undefined,
			);
			expect(itemized.costUsd).toBeCloseTo(expected.costUsd, 9);
			expect(itemized.turns).toBe(expected.turns);
			expect(itemized.tokens).toEqual(expected.tokens);

			const detail = await new PanelState(home).runDetail(fixture.queueKey, fixture.runId);
			expect(detail?.events).toHaveLength(expected.records);
			expect(detail?.state).toBe("finished");
			const queue = await new PanelState(home).queueDetail(fixture.queueKey);
			expect(
				queue?.tasks.map((task) => ({
					id: task.id,
					status: task.status,
					turns: task.turns,
					attempts: task.attempts,
				})),
			).toEqual(expected.tasks);
		});
	}
});

function expectSummary(row: PanelRunRow | undefined, expected: Expected): void {
	expect(row).toBeDefined();
	if (!row) return;
	expect(row.turns).toBe(expected.turns);
	expect(row.costUsd).toBeCloseTo(expected.costUsd, 9);
	// Token counts are whole numbers, so their sums are exact.
	expect(row.tokens).toEqual(expected.tokens);
	expect(row.tokensUnknown).toBe(expected.tokensUnknown);
	expect(row.bound).toEqual(expected.bound);
	expect(row.stopReason).toBe(expected.stopReason);
	expect(row.verified).toBe(expected.verified);
	expect(row.parked).toBe(expected.parked);
	expect(row.state).toBe("finished");
	expect(row.report).toBe(true);
	expect(row.taskIds).toEqual(expected.taskIds);
}

describe("panel timing against DASHBOARD §11", () => {
	let root: string;
	let home: string;
	let previousAgentDir: string | undefined;
	let day: RunFixture;
	let server: TestPanel;
	let dayPath: string;
	let dayHash: string;

	beforeAll(async () => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "relay-panel-perf-")));
		previousAgentDir = process.env[ENV_AGENT_DIR];
		process.env[ENV_AGENT_DIR] = join(root, "agent");
		home = join(root, "agent", "supervisor");
		// 5,000 runs over ten repositories, and a day-long run in an eleventh: 5,001 runs, as a busy machine has.
		expect(await writeManyRuns(home, root, 10, RUNS / 10)).toBe(RUNS);
		day = dayLongRun(DAY_RECORDS);
		await writeQueue(home, root, day);
		writeRunLog(join(home, day.queueKey), day.runId, day.events);
		writeReport(join(home, day.queueKey), day.runId);
		const [owner, name] = day.queueKey.split("/");
		dayPath = `/api/queues/${owner}/${name}/runs/${day.runId}`;
		dayHash = `#/queues/${owner}/${name}/runs/${day.runId}`;
		server = await startPanel(root, home, "perf-token");
	}, 120_000);

	afterAll(async () => {
		await server?.panel.close();
		if (previousAgentDir === undefined) delete process.env[ENV_AGENT_DIR];
		else process.env[ENV_AGENT_DIR] = previousAgentDir;
		rmSync(root, { recursive: true, force: true });
	});

	it("lists 5,000 runs in under 300 ms once the logs are read", async () => {
		// The first read of every log: `relay panel` does it when it starts, so it is printed, not held to the target.
		const first = await get(server.port, server.cookie, "/api/runs");
		expect(first.status).toBe(200);
		const index = JSON.parse(first.text) as PanelRunsIndex;
		expect(index.runs).toHaveLength(RUNS + 1);
		expect(index.runs.find((run) => run.id === day.runId)?.turns).toBe(
			day.events.filter((event) => event.type === "attempt.progress").length,
		);

		const warm: number[] = [];
		const cpu: number[] = [];
		for (let attempt = 0; attempt < TRIES; attempt++) {
			const reply = await get(server.port, server.cookie, "/api/runs");
			expect(reply.status).toBe(200);
			warm.push(reply.ms);
			cpu.push(reply.cpuMs);
		}
		console.log(
			`DASH-04 runs table, ${RUNS + 1} runs: first read ${first.ms.toFixed(1)} ms; warm ${round(warm)} ms (median ${median(warm).toFixed(1)}); CPU ${round(cpu)} ms (median ${median(cpu).toFixed(1)}, target ${RUNS_TABLE_MS})`,
		);
		expect(median(cpu)).toBeLessThan(RUNS_TABLE_MS);
	}, 60_000);

	it("lists 5,000 run reports in under 300 ms once they are read (DASH-08)", async () => {
		// The Reports page is the Runs table's twin, so it is held to the same §11 target. Its first read opens each
		// report for its heading, as the Runs table's first read opens each log; after that a report costs a stat.
		const first = await get(server.port, server.cookie, "/api/reports?window=all");
		expect(first.status).toBe(200);
		expect((JSON.parse(first.text) as PanelReportsIndex).reports).toHaveLength(RUNS + 1);

		const warm: number[] = [];
		const cpu: number[] = [];
		for (let attempt = 0; attempt < TRIES; attempt++) {
			const reply = await get(server.port, server.cookie, "/api/reports?window=all");
			expect(reply.status).toBe(200);
			warm.push(reply.ms);
			cpu.push(reply.cpuMs);
		}
		console.log(
			`DASH-08 reports list, ${RUNS + 1} reports: first read ${first.ms.toFixed(1)} ms; warm ${round(warm)} ms (median ${median(warm).toFixed(1)}); CPU ${round(cpu)} ms (median ${median(cpu).toFixed(1)}, target ${RUNS_TABLE_MS})`,
		);
		expect(median(cpu)).toBeLessThan(RUNS_TABLE_MS);
	}, 60_000);

	it("lists the task sessions of 5,000 runs in under 300 ms once the logs are read (DASH-09)", async () => {
		const first = await get(server.port, server.cookie, "/api/runs?view=sessions");
		expect(first.status).toBe(200);
		const index = JSON.parse(first.text) as PanelRunsIndex;
		const sessions = index.taskSessions ?? [];
		// One row per attempt: one for each of the 5,000 runs, and one for each task of the day-long run, whose rows add
		// up to the run's turns.
		const daySessions = sessions.filter((session) => session.runId === day.runId);
		expect(sessions).toHaveLength(RUNS + daySessions.length);
		expect(daySessions).toHaveLength(day.tasks.length);
		expect(daySessions.reduce((sum, session) => sum + (session.turns ?? 0), 0)).toBe(
			index.runs.find((run) => run.id === day.runId)?.turns,
		);

		const warm: number[] = [];
		const cpu: number[] = [];
		for (let attempt = 0; attempt < TRIES; attempt++) {
			const reply = await get(server.port, server.cookie, "/api/runs?view=sessions");
			expect(reply.status).toBe(200);
			warm.push(reply.ms);
			cpu.push(reply.cpuMs);
		}
		console.log(
			`DASH-09 task sessions, ${sessions.length} rows over ${RUNS + 1} runs: first read ${first.ms.toFixed(1)} ms; warm ${round(warm)} ms (median ${median(warm).toFixed(1)}); CPU ${round(cpu)} ms (median ${median(cpu).toFixed(1)}, target ${RUNS_TABLE_MS})`,
		);
		expect(median(cpu)).toBeLessThan(RUNS_TABLE_MS);
	}, 60_000);

	it("answers a 15,000-record run page's first read in under a second, read or not", async () => {
		expect(day.events).toHaveLength(DAY_RECORDS);
		// DASH-05: the page's first read is the newest page of records, then the run's summary from where it ends, one
		// after the other as the page asks them. The whole log never travels.
		const firstRead = async (port: number, cookie: string) => {
			const page = await get(port, cookie, `${dayPath}/events`);
			expect(page.status).toBe(200);
			const events = JSON.parse(page.text) as PanelRunEvents;
			expect(events.records).toHaveLength(EVENTS_PAGE);
			expect(events.records.at(-1)?.index).toBe(DAY_RECORDS - 1);
			expect(events.next).toBe(DAY_RECORDS);
			expect(events.earlier).toBe(DAY_RECORDS - EVENTS_PAGE);
			const summary = await get(port, cookie, `${dayPath}?from=${events.next}`);
			expect(summary.status).toBe(200);
			const detail = JSON.parse(summary.text) as PanelRunDetail;
			expect(detail.events).toHaveLength(0);
			expect(detail.next).toBe(DAY_RECORDS);
			return { ms: page.ms + summary.ms, cpuMs: page.cpuMs + summary.cpuMs };
		};
		// A log this panel has not read yet: a fresh panel for each try.
		const cold: Array<{ ms: number; cpuMs: number }> = [];
		for (let attempt = 0; attempt < 3; attempt++) {
			const fresh = await startPanel(root, home, "perf-token");
			try {
				cold.push(await firstRead(fresh.port, fresh.cookie));
			} finally {
				await fresh.panel.close();
			}
		}
		const warm: Array<{ ms: number; cpuMs: number }> = [];
		for (let attempt = 0; attempt < TRIES; attempt++) {
			warm.push(await firstRead(server.port, server.cookie));
		}
		const coldCpu = cold.map((read) => read.cpuMs);
		const warmCpu = warm.map((read) => read.cpuMs);
		console.log(
			`DASH-04 run first read, ${DAY_RECORDS} records: not yet read ${round(cold.map((read) => read.ms))} ms, CPU ${round(coldCpu)} ms (median ${median(coldCpu).toFixed(1)}); read ${round(warm.map((read) => read.ms))} ms, CPU ${round(warmCpu)} ms (median ${median(warmCpu).toFixed(1)}); target ${RUN_FIRST_DATA_MS}`,
		);
		expect(median(coldCpu)).toBeLessThan(RUN_FIRST_DATA_MS);
		expect(median(warmCpu)).toBeLessThan(RUN_FIRST_DATA_MS);
	}, 60_000);

	it("paints a 15,000-record run page in under a second, on a machine with 5,000 other runs", async () => {
		const paints: number[] = [];
		const cpu: number[] = [];
		for (let attempt = 0; attempt < 3; attempt++) {
			const paint = await paintPanel({
				port: server.port,
				cookie: server.cookie,
				hash: dayHash,
				ready: (view) => view.findAll((element) => element.className === "timeline").length === 1,
			});
			const [timeline] = paint.view.findAll((element) => element.className === "timeline");
			// DASH-05: the newest page's lines, windowed: never more than the lines in view and a margin either side,
			// however long the run. Before DASH-05 this drew the latest 200 lines; the head line offers the earlier ones.
			const lines = timeline?.findAll((element) => element.className.split(" ").includes("event")) ?? [];
			expect(lines.length).toBeGreaterThan(0);
			expect(lines.length).toBeLessThanOrEqual(MAX_DRAWN_LINES);
			expect(lines.at(-1)?.textContent).toContain("Run finished: ");
			expect(timeline?.childNodes[0]?.textContent).toMatch(/earlier events?.*not loaded yet/u);
			// The page then follows the run from its last record, not from the start.
			expect(paint.streams.at(-1)).toBe(`${dayPath.slice("/api/".length)}/stream?from=${DAY_RECORDS}`);
			paints.push(paint.ms);
			cpu.push(paint.cpuMs);
		}
		console.log(
			`DASH-04 run page first paint, ${DAY_RECORDS} records: ${round(paints)} ms (median ${median(paints).toFixed(1)}); CPU ${round(cpu)} ms (median ${median(cpu).toFixed(1)}, target ${RUN_FIRST_PAINT_MS})`,
		);
		expect(median(cpu)).toBeLessThan(RUN_FIRST_PAINT_MS);
	}, 60_000);

	it("does not count a page that shows something other than the run as painted", async () => {
		const missing = dayHash.replace(day.runId, "20260918T080000Z-none");
		await expect(
			paintPanel({
				port: server.port,
				cookie: server.cookie,
				hash: missing,
				ready: (view) => view.findAll((element) => element.className === "timeline").length === 1,
			}),
		).rejects.toThrow(/showed something else: .*No such run/u);
	}, 30_000);
});
