/**
 * The standing learning ablation's assignment (TEAM-15): that it is a pure function of the task id, that it spreads the
 * ids a queue actually mints evenly over the three arms, and that a run records the arm on the task and on its
 * `route.assigned` event.
 */

import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { assignLearningArm, LEARNING_ARMS } from "../src/ablation.js";
import { RunEventLog } from "../src/events.js";
import { QueueStore } from "../src/store.js";
import { type QueueCommands, runSupervisor } from "../src/supervisor.js";
import type { RunRequest, RunResult, TaskEvent, TaskRouter, TaskRunner } from "../src/types.js";
import { initRepo, localRepo, scratch } from "./helpers.js";

class ScriptedRunner implements TaskRunner {
	readonly requests: RunRequest[] = [];
	constructor(private readonly script: (request: RunRequest) => RunResult | Promise<RunResult>) {}
	async run(request: RunRequest): Promise<RunResult> {
		this.requests.push(request);
		return this.script(request);
	}
}

function commands(gates: string[]): QueueCommands {
	return { initialize: [], maintenance: [], gates };
}

/** The ids a queue mints, which is what assignment has to spread: `t0001`, `t0002`, … */
function queueIds(count: number): string[] {
	return Array.from({ length: count }, (_, index) => `t${String(index + 1).padStart(4, "0")}`);
}

describe("assignLearningArm", () => {
	it("gives the same task the same arm every time, and only ever one of the three", () => {
		for (const id of queueIds(500)) {
			const first = assignLearningArm(id);
			expect(LEARNING_ARMS).toContain(first);
			for (let again = 0; again < 5; again++) {
				expect(assignLearningArm(id)).toBe(first);
			}
		}
	});

	it("spreads a queue's ids evenly over the three arms", () => {
		const ids = queueIds(3000);
		const counts = new Map(LEARNING_ARMS.map((arm) => [arm, 0]));
		for (const id of ids) {
			const arm = assignLearningArm(id);
			counts.set(arm, (counts.get(arm) ?? 0) + 1);
		}
		const expected = ids.length / LEARNING_ARMS.length;
		for (const arm of LEARNING_ARMS) {
			// Within a tenth of an even split: an arm that took half the stream would make the comparison worthless.
			expect(Math.abs((counts.get(arm) ?? 0) - expected)).toBeLessThan(expected * 0.1);
		}
	});

	it("spreads ids that are not a queue's, so a renamed id scheme does not pile into one arm", () => {
		const counts = new Map(LEARNING_ARMS.map((arm) => [arm, 0]));
		for (let index = 0; index < 1200; index++) {
			const arm = assignLearningArm(`task_2026_09_${index}_fix_the_thing`);
			counts.set(arm, (counts.get(arm) ?? 0) + 1);
		}
		for (const arm of LEARNING_ARMS) {
			expect(counts.get(arm) ?? 0).toBeGreaterThan(300);
		}
	});
});

describe("runSupervisor with the learning ablation", () => {
	let root: string;
	let repo: string;
	let worktreesDir: string;
	let store: QueueStore;

	beforeEach(async () => {
		root = scratch("ablation-test-");
		repo = join(root, "repo");
		worktreesDir = join(root, "worktrees");
		initRepo(repo);
		store = await QueueStore.init(join(root, "state"), { repo: localRepo(repo), baseBranch: "main" });
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	const router: TaskRouter = {
		async route() {
			return {
				route: {
					tier: "fast",
					row: "small-low-risk",
					reviewAtDone: false,
					model: "faux/fast",
					decider: "faux/decider",
					policyVersion: "abc123def456",
					routedAt: 1,
				},
				costUsd: 0.01,
			};
		},
	};

	it("puts a task in the arm its id names, keeps it through a retry, and records it on route.assigned", async () => {
		const { task } = await store.addTask({ title: "Two tries", brief: "Two tries" });
		const events = new RunEventLog(join(root, "run"), "run-1");
		let runs = 0;
		const runner = new ScriptedRunner(({ cwd }) => {
			runs++;
			writeFileSync(join(cwd, "done.txt"), runs === 1 ? "not yet\n" : "ok\n");
			return { turns: 1 };
		});

		await runSupervisor({
			repo,
			store,
			runner,
			router,
			commands: commands(["grep -qx ok done.txt"]),
			worktreesDir,
			events,
			learningAblation: true,
		});

		const arm = assignLearningArm(task.id);
		const [saved] = (await store.read()).tasks;
		expect(saved?.learningArm).toBe(arm);
		// Both attempts of the task ran in the same arm: an arm is never rolled again.
		expect(runner.requests.map((request) => request.task.learningArm)).toEqual([arm, arm]);
		const lines = readFileSync(events.file, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as TaskEvent);
		const routeEvents = lines.filter((line) => line.type === "route.assigned");
		expect(routeEvents).toHaveLength(1);
		expect(routeEvents[0]).toMatchObject({ learningArm: arm, model: "faux/fast", tier: "fast" });
	});

	it("assigns no arm, and records none, while the ablation is off", async () => {
		await store.addTask({ title: "One try", brief: "One try" });
		const events = new RunEventLog(join(root, "run"), "run-2");
		const runner = new ScriptedRunner(({ cwd }) => {
			writeFileSync(join(cwd, "done.txt"), "ok\n");
			return { turns: 1 };
		});

		await runSupervisor({
			repo,
			store,
			runner,
			router,
			commands: commands(["grep -qx ok done.txt"]),
			worktreesDir,
			events,
		});

		expect((await store.read()).tasks[0]?.learningArm).toBeUndefined();
		expect(runner.requests[0]?.task.learningArm).toBeUndefined();
		const routed = readFileSync(events.file, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as TaskEvent)
			.filter((line) => line.type === "route.assigned");
		expect(routed).toHaveLength(1);
		expect(routed[0]).not.toHaveProperty("learningArm");
	});

	it("assigns an arm with no router configured, because the ablation covers the whole task stream", async () => {
		const { task } = await store.addTask({ title: "No router", brief: "No router" });
		const runner = new ScriptedRunner(({ cwd }) => {
			writeFileSync(join(cwd, "done.txt"), "ok\n");
			return { turns: 1 };
		});

		await runSupervisor({
			repo,
			store,
			runner,
			commands: commands(["grep -qx ok done.txt"]),
			worktreesDir,
			learningAblation: true,
		});

		expect((await store.read()).tasks[0]?.learningArm).toBe(assignLearningArm(task.id));
	});
});
