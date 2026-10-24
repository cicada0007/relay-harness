/**
 * TEAM-14: the task horizon. The size function refits from its calibration file and gets its stored coefficients back;
 * the logistic fit recovers a known horizon from synthetic tasks; too few tasks, and degenerate ones (all verified, all
 * parked, all one size, perfectly separated, success rising with size) give no number or a finite one, never a wild
 * one; a negative control, where success has nothing to do with size, shows no horizon; and the tile's states reach the
 * API, the Overview and the fleet snapshot with the size function's version beside every number.
 */

import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AttemptRecord, QueueStore, type Task } from "@relay/supervisor";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fleetIndicator } from "../src/core/fleet/snapshot.js";
import type { IndicatorTile, PanelIndicators } from "../src/panel/api-types.js";
import { workTime } from "../src/panel/format.js";
import { computeIndicators } from "../src/panel/indicators.js";
import { PanelState } from "../src/panel/state.js";
import {
	fitLogistic,
	HORIZON_MIN_EACH,
	HORIZON_MIN_TASKS,
	type HorizonSample,
	measureHorizon,
	mulberry32,
} from "../src/panel/task-horizon.js";
import {
	type CalibrationTask,
	estimateMinutes,
	fitSizeFunction,
	SIZE_FUNCTION,
	SIZE_FUNCTION_V1,
	taskSizeFeatures,
} from "../src/panel/task-size.js";
import { openPanel } from "./panel-headless.js";
import { getJson, startPanel, type TestPanel } from "./panel-test-server.js";

const DAY_MS = 24 * 60 * 60 * 1000;
// The Overview page sizes the last 30 days from the real clock, so the tasks finish relative to it.
const NOW = Date.now();

interface CalibrationFile {
	version: number;
	provenance: { summary: string; humanMinutes: string; features: string };
	tasks: Array<CalibrationTask & { summary: string; why: string }>;
}

function calibration(version: number): CalibrationFile {
	const path = new URL(`../src/panel/task-size-calibration-v${version}.json`, import.meta.url);
	return JSON.parse(readFileSync(path, "utf8")) as CalibrationFile;
}

/** Tasks whose success follows a known curve: P(verified) = 1 / (1 + (minutes / h50)^steepness). */
function syntheticTasks(options: {
	count: number;
	h50: number;
	steepness: number;
	seed: number;
	shortest?: number;
	longest?: number;
}): HorizonSample[] {
	const random = mulberry32(options.seed);
	const low = Math.log(options.shortest ?? 2);
	const high = Math.log(options.longest ?? 500);
	return Array.from({ length: options.count }, () => {
		const x = low + random() * (high - low);
		const verified = random() < 1 / (1 + Math.exp(options.steepness * (x - Math.log(options.h50))));
		return { minutes: Math.exp(x), verified };
	});
}

function record(attempt: number, outcome: AttemptRecord["outcome"], extra: Partial<AttemptRecord> = {}): AttemptRecord {
	return { attempt, startedAt: NOW - DAY_MS, finishedAt: NOW - DAY_MS + 1000, outcome, ...extra };
}

describe("the size function (TEAM-14)", () => {
	it("refits version 1 from its calibration file and gets its stored coefficients back", () => {
		const file = calibration(1);
		expect(file.version).toBe(SIZE_FUNCTION_V1.version);
		const fit = fitSizeFunction(file.tasks);
		for (const key of ["intercept", "turns", "files", "lines"] as const) {
			expect(Math.abs(fit.coefficients[key] - SIZE_FUNCTION_V1.coefficients[key])).toBeLessThan(5e-7);
		}
		expect(Math.abs(fit.residualSd - SIZE_FUNCTION_V1.residualSd)).toBeLessThan(5e-7);
		expect(Math.abs(fit.rSquared - SIZE_FUNCTION_V1.rSquared)).toBeLessThan(5e-7);
		expect(fit.tasks).toBe(SIZE_FUNCTION_V1.tasks);
		expect(fit.range).toEqual(SIZE_FUNCTION_V1.range);
		// Each feature adds time, as a size should.
		expect(
			Object.values(SIZE_FUNCTION_V1.coefficients)
				.slice(1)
				.every((value) => value > 0),
		).toBe(true);
		expect(SIZE_FUNCTION).toBe(SIZE_FUNCTION_V1);
	});

	it("says in its file and its version that the human times are estimated, not measured", () => {
		const file = calibration(1);
		expect(SIZE_FUNCTION_V1.humanTimes).toBe("estimated");
		expect(file.provenance.humanMinutes).toMatch(/^Estimated, not measured\./u);
		expect(file.provenance.summary).toContain("No person was timed");
		for (const task of file.tasks) {
			for (const value of [task.turns, task.files, task.lines, task.humanMinutes]) {
				expect(Number.isInteger(value) && value >= 0).toBe(true);
			}
			expect(task.why.length).toBeGreaterThan(0);
		}
		expect(new Set(file.tasks.map((task) => task.id)).size).toBe(file.tasks.length);
	});

	it("estimates its own calibration tasks near their times, with the error it states", () => {
		const errors = calibration(1).tasks.map((task) => Math.abs(Math.log(estimateMinutes(task) / task.humanMinutes)));
		const withinTwo = errors.filter((error) => error < Math.log(2)).length;
		expect(withinTwo).toBeGreaterThanOrEqual(28);
		const rms = Math.sqrt(errors.reduce((sum, error) => sum + error * error, 0) / errors.length);
		expect(rms).toBeLessThan(SIZE_FUNCTION_V1.residualSd);
	});

	it("sizes a task from its last attempt's turns and its last record's diff, and not at all without them", () => {
		const diff = { files: 4, added: 90, deleted: 10 };
		const retried: Pick<Task, "history"> = {
			history: [
				record(1, "gate_failed", { turns: 30, diff: { files: 2, added: 40, deleted: 0 } }),
				// A run died mid-attempt; the record that resumed it carries its turns (D-42).
				record(2, "interrupted", { detail: "a previous run stopped before the attempt finished" }),
				record(2, "verified", { turns: 12, diff }),
			],
		};
		expect(taskSizeFeatures(retried)).toEqual({ turns: 12, files: 4, lines: 100 });
		// Written before attempts recorded their diff.
		expect(taskSizeFeatures({ history: [record(1, "verified", { turns: 12 })] })).toBeUndefined();
		// Its last attempt failed before its work was committed.
		expect(
			taskSizeFeatures({
				history: [
					record(1, "gate_failed", { turns: 8, diff }),
					record(2, "error", { detail: "initialize failed" }),
				],
			}),
		).toBeUndefined();
		// A branch that changed nothing: no calibration task did, so it says nothing about the task's size.
		expect(
			taskSizeFeatures({
				history: [record(1, "no_changes", { turns: 80, diff: { files: 0, added: 0, deleted: 0 } })],
			}),
		).toBeUndefined();
		expect(taskSizeFeatures({ history: [] })).toBeUndefined();
	});
});

describe("the horizon fit (TEAM-14)", () => {
	it("recovers a known horizon from synthetic tasks, and its bands hold it", () => {
		const h50 = 60;
		const steepness = 1.2;
		const h80 = h50 * Math.exp(-Math.log(4) / steepness);
		const samples = syntheticTasks({ count: 600, h50, steepness, seed: 14 });
		const result = measureHorizon(samples);
		expect(result.status).toBe("measured");
		if (result.status !== "measured") return;
		expect(result.tasks).toBe(600);
		expect(Math.abs(Math.log(result.p50.minutes / h50))).toBeLessThan(Math.log(1.25));
		expect(Math.abs(Math.log(result.p80.minutes / h80))).toBeLessThan(Math.log(1.35));
		for (const [point, truth] of [
			[result.p50, h50],
			[result.p80, h80],
		] as const) {
			expect(point.low).toBeLessThanOrEqual(truth);
			expect(point.high).toBeGreaterThanOrEqual(truth);
			expect(point.low).toBeLessThan(point.minutes);
			expect(point.high).toBeGreaterThan(point.minutes);
		}
		const fit = fitLogistic(samples);
		expect(fit?.slope).toBeCloseTo(-steepness, 0);
		expect(Math.abs((fit?.slope ?? 0) + steepness)).toBeLessThan(0.25);
		// The same tasks give the same band: the resamples are seeded.
		expect(measureHorizon(samples)).toEqual(result);
	});

	it("keeps too few tasks unmeasured, and says how many more finished tasks it needs", () => {
		const enough = syntheticTasks({ count: 200, h50: 30, steepness: 1.5, seed: 3 });
		const verified = enough.filter((sample) => sample.verified);
		const parked = enough.filter((sample) => !sample.verified);

		const short = measureHorizon([...verified.slice(0, 19), ...parked.slice(0, 10)]);
		expect(short).toMatchObject({ status: "too_few", tasks: 29, needs: { tasks: 1, verified: 0, parked: 0 } });

		const fewParked = measureHorizon([...verified.slice(0, 37), ...parked.slice(0, 3)]);
		expect(fewParked).toMatchObject({ status: "too_few", tasks: 40, needs: { tasks: 2, verified: 0, parked: 2 } });

		const tiny = measureHorizon([...verified.slice(0, 4), ...parked.slice(0, 2)]);
		expect(tiny).toMatchObject({ status: "too_few", needs: { tasks: 24, verified: 1, parked: 3 } });

		expect(measureHorizon([])).toMatchObject({ status: "too_few", tasks: 0, needs: { tasks: HORIZON_MIN_TASKS } });
		// At the minimum it is tried.
		const atMinimum = measureHorizon([
			...verified.slice(0, HORIZON_MIN_TASKS - HORIZON_MIN_EACH),
			...parked.slice(0, HORIZON_MIN_EACH),
		]);
		expect(atMinimum.status).not.toBe("too_few");
	});

	it("gives no horizon, or a finite one, on degenerate tasks, never an infinite or empty one", () => {
		const sizes = Array.from({ length: 40 }, (_, index) => 2 + index * 5);
		// All verified, all parked: the curve has nothing to fall to or from.
		expect(measureHorizon(sizes.map((minutes) => ({ minutes, verified: true })))).toMatchObject({
			status: "too_few",
			needs: { parked: HORIZON_MIN_EACH, verified: 0 },
		});
		expect(measureHorizon(sizes.map((minutes) => ({ minutes, verified: false })))).toMatchObject({
			status: "too_few",
			needs: { verified: HORIZON_MIN_EACH, parked: 0 },
		});
		// Every task the same size: success cannot be seen to fall with size.
		expect(
			measureHorizon(sizes.map((_, index) => ({ minutes: 20 + (index % 3), verified: index % 4 !== 0 }))),
		).toMatchObject({ status: "no_spread" });
		// Success rises with size.
		expect(measureHorizon(sizes.map((minutes) => ({ minutes, verified: minutes > 60 })))).toMatchObject({
			status: "no_decline",
			declining: 0,
		});
		// Perfectly separated: every short task verified, every long one parked. Maximum likelihood has no answer here;
		// the prior gives a finite one between the two groups.
		const separated = measureHorizon(sizes.map((minutes) => ({ minutes, verified: minutes < 100 })));
		expect(separated.status).toBe("measured");
		if (separated.status !== "measured") return;
		expect(separated.p50.minutes).toBeGreaterThan(90);
		expect(separated.p50.minutes).toBeLessThan(110);
		for (const value of [separated.p50.low, separated.p50.high, separated.p80.low, separated.p80.high]) {
			expect(Number.isFinite(value)).toBe(true);
		}
		expect(Number.isFinite(separated.fit.slope) && separated.fit.slope < 0).toBe(true);
	});

	it("NEGATIVE CONTROL: shows no horizon when success has nothing to do with size", () => {
		let shown = 0;
		const draws = 60;
		for (let seed = 1; seed <= draws; seed++) {
			const random = mulberry32(seed * 7919);
			const samples = Array.from({ length: 80 }, () => ({
				minutes: Math.exp(Math.log(3) + random() * Math.log(100)),
				verified: random() < 0.6,
			}));
			const result = measureHorizon(samples, { resamples: 400 });
			if (result.status === "measured") shown++;
		}
		// The decline test is one-sided at 97.5%, so about one flat draw in forty may still pass it by chance.
		expect(shown).toBeLessThanOrEqual(4);
	});
});

describe("the Overview's task horizon tile (TEAM-14)", () => {
	let root: string;
	let home: string;
	let repo: string;

	beforeEach(() => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "relay-horizon-")));
		home = join(root, "supervisor");
		repo = join(root, "repo");
		mkdirSync(repo, { recursive: true });
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	/**
	 * A queue whose finished tasks carry turns and a diff, as attempts record them now. Each task's lines are chosen so
	 * the size function gives it `minutes`; `sized: false` writes a record from before diffs were recorded.
	 */
	async function writeTasks(specs: Array<{ minutes: number; verified: boolean; sized?: boolean }>): Promise<void> {
		const store = await QueueStore.init(join(home, "local", "sized"), {
			repo: { owner: "local", name: "sized", path: repo },
			baseBranch: "main",
		});
		for (const [index, spec] of specs.entries()) {
			const { task } = await store.addTask({ title: `Task ${index}`, brief: `Task ${index}` }, NOW - 2 * DAY_MS);
			const lines = linesFor(spec.minutes);
			await store.update(task.id, (current) => {
				current.status = spec.verified ? "verified" : "parked";
				current.attempts = 1;
				current.finishedAt = NOW - DAY_MS + index;
				current.history = [
					record(1, spec.verified ? "verified" : "gate_failed", {
						turns: 10,
						...(spec.sized === false ? {} : { diff: { files: 3, added: lines, deleted: 0 } }),
					}),
				];
			});
		}
	}

	/** The lines that make a 10-turn, 3-file task the given size: the size function, turned round. */
	function linesFor(minutes: number): number {
		const { intercept, turns, files, lines } = SIZE_FUNCTION.coefficients;
		const rest = Math.log(minutes) - intercept - turns * Math.log1p(10) - files * Math.log1p(3);
		return Math.max(0, Math.round(Math.exp(rest / lines) - 1));
	}

	async function horizonTile(): Promise<IndicatorTile> {
		const indicators = await computeIndicators({
			state: new PanelState(home),
			now: NOW,
			github: { history: async () => ({ ok: false, reason: "No GitHub in tests." }) },
		});
		const tile = indicators.tiles.find((candidate) => candidate.id === "horizon");
		if (!tile) throw new Error("No horizon tile.");
		return tile;
	}

	function knownCurve(count: number, seed: number): Array<{ minutes: number; verified: boolean }> {
		return syntheticTasks({ count, h50: 40, steepness: 1.5, seed, shortest: 3, longest: 240 });
	}

	it("says nothing finished when nothing did", async () => {
		const tile = await horizonTile();
		expect(tile).toMatchObject({ status: "not_measurable", unit: "minutes", series: [] });
		expect(tile.value).toBeUndefined();
		expect(tile.note).toBe("No task finished in the last 30 days, so there is nothing to size.");
		expect(tile.horizon).toMatchObject({
			tasks: 0,
			unsized: 0,
			sizeFunction: { version: 1, humanTimes: "estimated" },
		});
	});

	it("says tasks finished before attempts recorded their diff cannot be sized", async () => {
		await writeTasks([
			{ minutes: 10, verified: true, sized: false },
			{ minutes: 50, verified: false, sized: false },
		]);
		const tile = await horizonTile();
		expect(tile.status).toBe("not_measurable");
		expect(tile.note).toContain("None of the 2 tasks that finished in 30 days can be sized");
		expect(tile.horizon).toMatchObject({ tasks: 0, unsized: 2 });
		expect(tile.counter).toMatchObject({ title: "Parked-task rate", value: 0.5 });
	});

	it("stays not yet measurable below the minimum, with its counts and how many more tasks it needs", async () => {
		const tasks = knownCurve(200, 5);
		await writeTasks([
			...tasks.filter((task) => task.verified).slice(0, 10),
			...tasks.filter((task) => !task.verified).slice(0, 2),
			{ minutes: 20, verified: true, sized: false },
		]);
		const tile = await horizonTile();
		expect(tile.status).toBe("not_measurable");
		expect(tile.value).toBeUndefined();
		expect(tile.horizon).toMatchObject({
			tasks: 12,
			verified: 10,
			parked: 2,
			unsized: 1,
			minimum: { tasks: 30, each: 5 },
			needs: { tasks: 18, parked: 3, verified: 0 },
		});
		expect(tile.horizon?.p50).toBeUndefined();
		expect(tile.note).toBe(
			"12 sized tasks (10 verified, 2 parked) finished in 30 days. The horizon is where success falls as tasks grow, so it needs at least 30, with 5 verified and 5 parked: 18 more finished tasks, at least 3 parked among them. 1 other finished task could not be sized and is left out.",
		);
	});

	it("shows the 50% and 80% horizons with their bands, the tasks behind them and the size function's version", async () => {
		const tasks = knownCurve(90, 11);
		await writeTasks(tasks);
		const tile = await horizonTile();
		expect(tile.status).toBe("measured");
		const horizon = tile.horizon;
		expect(horizon?.p50?.minutes).toBe(tile.value);
		expect(horizon).toMatchObject({
			tasks: 90,
			unsized: 0,
			level: 0.95,
			sizeFunction: { version: 1, humanTimes: "estimated", calibrationTasks: 31 },
		});
		expect((horizon?.verified ?? 0) + (horizon?.parked ?? 0)).toBe(90);
		const p50 = horizon?.p50;
		const p80 = horizon?.p80;
		if (!p50 || !p80) throw new Error("No horizons.");
		// Sizes went through the size function and back, so the known 40 minutes is held loosely.
		expect(p50.minutes).toBeGreaterThan(20);
		expect(p50.minutes).toBeLessThan(80);
		expect(p80.minutes).toBeLessThan(p50.minutes);
		expect(p50.low).toBeLessThan(p50.minutes);
		expect(p50.high).toBeGreaterThan(p50.minutes);
		expect(tile.note).toContain(`From 90 sized tasks (${horizon?.verified} verified, ${horizon?.parked} parked)`);
		expect(tile.note).toContain("size function v1");
		expect(tile.note).toContain("estimates, not measurements");
		expect(tile.counter.title).toBe("Parked-task rate");
	});

	it("sends the measured horizon to relayevals.com without its number, which the site's schema cannot take yet", async () => {
		await writeTasks(knownCurve(90, 11));
		const tile = await horizonTile();
		expect(tile.status).toBe("measured");
		const sent = fleetIndicator(tile);
		expect(sent).toMatchObject({ id: "horizon", status: "unavailable", unit: "share", series: [] });
		expect(sent).not.toHaveProperty("value");
		expect(sent).not.toHaveProperty("horizon");
		expect(sent.note).toContain("does not show the task horizon yet");
		expect(sent.counter.title).toBe("Parked-task rate");
	});

	describe("on the Overview page", () => {
		let server: TestPanel | undefined;

		afterEach(async () => {
			await server?.panel.close();
			server = undefined;
		});

		/** The Overview's horizon tile as the page draws it, and the answer the page drew it from. */
		async function overview(): Promise<{ text: string; tile?: IndicatorTile }> {
			server = await startPanel(root, home);
			const indicators = await getJson<PanelIndicators>(server.port, server.cookie, "/api/indicators");
			const page = await openPanel({
				port: server.port,
				cookie: server.cookie,
				hash: "#/",
				ready: (view) => view.textContent.includes("Is it improving"),
			});
			try {
				await page.idle();
				const [drawn] = page.view.findAll(
					(element) => element.className.startsWith("indicator ") && element.textContent.includes("Task horizon"),
				);
				return {
					text: drawn?.textContent ?? "",
					tile: indicators.tiles.find((candidate) => candidate.id === "horizon"),
				};
			} finally {
				page.close();
			}
		}

		it("draws a measured horizon with both bands, its tasks and that its times are estimated", async () => {
			await writeTasks(knownCurve(90, 11));
			const { text, tile } = await overview();
			const horizon = tile?.horizon;
			if (!horizon?.p50 || !horizon.p80) throw new Error("No horizons.");
			expect(horizon.p50.low).toBeDefined();
			expect(horizon.p50.high).toBeDefined();
			expect(text).toContain(`${workTime(horizon.p50.minutes)}at 50% success`);
			expect(text).toContain(`95% band ${workTime(horizon.p50.low)} to ${workTime(horizon.p50.high)}`);
			expect(text).toContain(`At 80% success: ${workTime(horizon.p80.minutes)}, 95% band `);
			expect(text).toContain(
				`90 tasks · ${horizon.verified} verified · ${horizon.parked} parked · size function v1, human times estimated`,
			);
			expect(text).not.toContain("Not yet measurable");
		}, 60_000);

		it("draws too few tasks as not yet measurable, with how far it has to go", async () => {
			const tasks = knownCurve(200, 5);
			await writeTasks([
				...tasks.filter((task) => task.verified).slice(0, 10),
				...tasks.filter((task) => !task.verified).slice(0, 2),
			]);
			const { text } = await overview();
			expect(text).toContain("Not yet measurable");
			expect(text).toContain("12 of 30 sized tasks · 10 verified · 2 parked");
			expect(text).toContain("18 more finished tasks, at least 3 parked among them");
		}, 60_000);
	});
});
