import { rmSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { taskCommands, workflowChecks } from "../src/fix-command.js";
import { opensAsDraft, pullRequestBody } from "../src/publish.js";
import type { ReportData, ReportTask } from "../src/report/model.js";
import { workflowLines } from "../src/report/render.js";
import { QueueStore } from "../src/store.js";
import type { QueueCommands } from "../src/supervisor.js";
import { localRepo, scratch } from "./helpers.js";

/** D-97: what a task keeps of the saved workflow whose run made it, and what the engine does with it. */
describe("a task from a saved workflow", () => {
	let dir: string;
	let store: QueueStore;

	beforeEach(async () => {
		dir = scratch("queue-workflow-");
		store = await QueueStore.init(dir, { repo: localRepo("/repo"), baseBranch: "main" });
	});

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	it("keeps its workflow, and every part of a split keeps it too", async () => {
		const workflow = { name: "nightly", run: "wf-1", draft: true, checks: ["npm run lint"] };
		const { task } = await store.addTask({ title: "Fix it", brief: "Fix it", workflow });
		expect(task.workflow).toEqual(workflow);

		const parts = await store.splitTask(task.id, ["one", "two"]);
		expect(parts.map((part) => part.workflow)).toEqual([workflow, workflow]);
		const plain = (await store.addTask({ title: "Plain", brief: "Plain" })).task;
		expect(plain.workflow).toBeUndefined();
	});

	it("is checked with the workflow's added checks after the project's own, each once", () => {
		const commands: QueueCommands = { initialize: [], maintenance: [], gates: ["npm test"] };

		expect(taskCommands(commands, {})).toBe(commands);
		expect(
			taskCommands(commands, {
				workflow: { name: "w", run: "r", checks: ["npm test", "npm run lint", "npm run lint"] },
			}).gates,
		).toEqual(["npm test", "npm run lint"]);
		expect(
			workflowChecks({ workflow: { name: "w", run: "r", checks: ["", 3, "x"] as unknown as string[] } }),
		).toEqual(["x"]);
	});

	it("names the workflow and its run in the report, one line per run", () => {
		const task = (id: string, workflow?: { name: string; run: string }) =>
			({ id, title: id, ...(workflow ? { workflow } : {}) }) as unknown as ReportTask;
		const data = {
			tasks: [
				task("t0001", { name: "nightly", run: "wf-a" }),
				task("t0002", { name: "nightly", run: "wf-a" }),
				task("t0003", { name: "weekly", run: "wf-b" }),
				task("t0004"),
			],
		} as unknown as ReportData;

		expect(workflowLines(data)).toEqual([
			"From the saved workflow `nightly`, run wf-a: t0001, t0002.",
			"From the saved workflow `weekly`, run wf-b: t0003.",
		]);
		expect(workflowLines({ tasks: [task("t0009")] } as unknown as ReportData)).toEqual([]);
	});

	it("opens a draft when its workflow asks, and never turns a run's drafts into ready ones", async () => {
		const ready = { workflow: { name: "w", run: "r" } };
		const draft = { workflow: { name: "w", run: "r", draft: true } };
		expect([
			opensAsDraft(ready, false),
			opensAsDraft(draft, false),
			opensAsDraft(ready, true),
			opensAsDraft({}, false),
		]).toEqual([false, true, true, false]);
		const { task } = await store.addTask({ title: "Ship", brief: "Ship", ...draft });
		expect(pullRequestBody(task, { gates: [], baseBranch: "main", changedFiles: [], report: "# Ship\n" })).toContain(
			"# Ship",
		);
	});
});
