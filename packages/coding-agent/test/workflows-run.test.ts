/**
 * D-97: each trigger makes an ordinary queue plan whose tasks name the workflow. A schedule and an issue label's polling
 * fire through the cron-jobs machinery (`AgentCronJobStore`, `AgentCronScheduler`); a person runs any workflow by hand.
 * No model and no GitHub: the Decider and the label import are stand-ins.
 */

import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type IssueDetails, type PlannedTask, QueueStore, readPlanRecord } from "@relay/supervisor";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { addPlannedTasks } from "../src/cli/queue-command.js";
import { listWorkflows } from "../src/core/workflows/format.js";
import { readWorkflowRuns } from "../src/core/workflows/history.js";
import { runWorkflow, type WorkflowRunDeps } from "../src/core/workflows/run.js";
import {
	startWorkflowSchedules,
	syncWorkflowSchedules,
	type WorkflowFire,
	workflowJobs,
	workflowScheduleStore,
} from "../src/core/workflows/schedule.js";
import { templateText } from "../src/core/workflows/templates.js";

const PLANNED: PlannedTask[] = [
	{
		key: "a",
		title: "Write the parser",
		brief: "Write the parser",
		doneCriteria: ["it parses"],
		profile: { size: "S", risk: "low", kind: "code", crossFile: false, singleLanguage: true, testsExist: true },
	},
	{
		key: "b",
		title: "Test the parser",
		brief: "Test the parser",
		doneCriteria: ["tests pass"],
		profile: { size: "S", risk: "low", kind: "tests", crossFile: false, singleLanguage: true, testsExist: true },
		dependsOn: "a",
	},
] as PlannedTask[];

function issue(number: number, labels = ["bug"]): IssueDetails {
	return {
		number,
		title: `Bug ${number}`,
		body: `It breaks (${number}).`,
		url: `https://github.com/acme/app/issues/${number}`,
		labels,
	};
}

describe("a workflow's run", () => {
	let root: string;
	let repo: string;
	let queueDir: string;
	let agentDir: string;
	let store: QueueStore;
	let plannedRequests: string[];

	const write = (name: string, text: string) => {
		mkdirSync(join(repo, ".relay", "workflows"), { recursive: true });
		writeFileSync(join(repo, ".relay", "workflows", `${name}.yaml`), text);
	};

	const deps = (issues: IssueDetails[] = []): WorkflowRunDeps => ({
		plan: async (request) => {
			plannedRequests.push(request);
			return { tasks: PLANNED, decider: "faux/decider", costUsd: 0.02, calls: 1 };
		},
		addPlanned: async ({ request, answer, workflow, budgets }) => {
			const added = await addPlannedTasks({
				store,
				dir: queueDir,
				request,
				decider: answer.decider,
				tasks: answer.tasks,
				costUsd: answer.costUsd,
				calls: answer.calls,
				...(budgets.turns === undefined ? {} : { turns: budgets.turns }),
				...(budgets.usd === undefined ? {} : { usd: budgets.usd }),
				workflow,
			});
			return { planId: added.planId, taskIds: [...added.ids.values()] };
		},
		issues: async () => issues,
	});

	beforeEach(async () => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "relay-workflow-run-")));
		repo = join(root, "repo");
		queueDir = join(root, "queue");
		agentDir = join(root, "agent");
		mkdirSync(repo, { recursive: true });
		store = await QueueStore.init(queueDir, { repo: { owner: "acme", name: "app", path: repo }, baseBranch: "main" });
		plannedRequests = [];
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	it("adds written tasks as one plan, each building on the tasks it names, and records the run", async () => {
		write(
			"release",
			[
				"name: release",
				"trigger: manual",
				"tasks:",
				"  - id: notes",
				"    title: Write the release notes",
				"    after: [bump, docs]",
				"  - id: bump",
				"    title: Bump the version",
				"  - id: docs",
				"    title: Update the docs",
				"budget:",
				"  usd: 3",
				"  turns: 40",
				"checks:",
				"  add: [npm run lint]",
				"results:",
				"  pr: ready",
			].join("\n"),
		);

		const { record } = await runWorkflow({ repo, queueDir, store, name: "release", firedBy: "manual", deps: deps() });

		expect(record).toMatchObject({ workflow: "release", firedBy: "manual", outcome: "planned" });
		const tasks = (await store.read()).tasks;
		expect(tasks.map((task) => [task.id, task.title, task.dependsOn])).toEqual([
			["t0001", "Bump the version", undefined],
			["t0002", "Update the docs", undefined],
			["t0003", "Write the release notes", ["t0001", "t0002"]],
		]);
		expect(record.taskIds).toEqual(["t0001", "t0002", "t0003"]);
		for (const task of tasks) {
			expect(task.workflow).toEqual({ name: "release", run: record.run, checks: ["npm run lint"] });
			expect(task.budgets).toEqual({ turns: 40, usd: 3 });
			expect(task.planId).toBe(tasks[0]?.planId);
		}
		const plan = await readPlanRecord(queueDir, tasks[0]?.planId ?? "");
		expect(plan).toMatchObject({ decider: "workflow release", costUsd: 0, taskIds: ["t0001", "t0002", "t0003"] });
		expect(await readWorkflowRuns(queueDir, "release")).toEqual([record]);
		expect(plannedRequests).toEqual([]);
	});

	it("has the Decider plan a request, as relay queue plan does, its tasks naming the workflow", async () => {
		write("parser", "name: parser\ntrigger: manual\nrequest: Add a parser with tests.\nbudget:\n  usd: 2\n");

		const { record } = await runWorkflow({ repo, queueDir, store, name: "parser", firedBy: "manual", deps: deps() });

		expect(plannedRequests).toEqual(["Add a parser with tests."]);
		expect(record).toMatchObject({ outcome: "planned", taskIds: ["t0001", "t0002"], planUsd: 0.02 });
		const tasks = (await store.read()).tasks;
		expect(
			tasks.map((task) => [task.dependsOn, task.workflow?.name, task.workflow?.draft, task.budgets.usd]),
		).toEqual([
			[undefined, "parser", true, 2],
			["t0001", "parser", true, 2],
		]);
		expect(record.planId).toBe(tasks[0]?.planId);
	});

	it("takes the open issues with its label through the label import, once each, with its request", async () => {
		write("bugs", templateText("on-label", "bugs"));
		const open = [issue(4), issue(5, ["bug", "priority:high"])];

		const first = await runWorkflow({
			repo,
			queueDir,
			store,
			name: "bugs",
			firedBy: "issue-label",
			deps: deps(open),
			github: "acme/app",
		});
		const again = await runWorkflow({
			repo,
			queueDir,
			store,
			name: "bugs",
			firedBy: "issue-label",
			deps: deps(open),
			github: "acme/app",
		});
		const later = await runWorkflow({
			repo,
			queueDir,
			store,
			name: "bugs",
			firedBy: "issue-label",
			deps: deps([...open, issue(6)]),
			github: "acme/app",
		});

		expect(first.record).toMatchObject({ outcome: "planned", taskIds: ["t0001", "t0002"] });
		expect(again.record).toMatchObject({
			outcome: "nothing",
			detail: "the 2 open issues labelled bug are in the queue already",
		});
		expect(later.record).toMatchObject({ outcome: "planned", taskIds: ["t0003"] });
		const tasks = (await store.read()).tasks;
		expect(tasks.map((task) => [task.source, task.priority])).toEqual([
			[{ kind: "issue", repo: "acme/app", number: 4, url: "https://github.com/acme/app/issues/4" }, "normal"],
			[{ kind: "issue", repo: "acme/app", number: 5, url: "https://github.com/acme/app/issues/5" }, "high"],
			[{ kind: "issue", repo: "acme/app", number: 6, url: "https://github.com/acme/app/issues/6" }, "normal"],
		]);
		expect(tasks[0]?.brief).toContain("From https://github.com/acme/app/issues/4");
		expect(tasks[0]?.brief).toContain("The saved workflow bugs asks, of every issue it takes:");
		expect(tasks[0]?.workflow?.name).toBe("bugs");
	});

	it("records what stopped a run: a broken file, a refusal, a fire for a trigger the file no longer has", async () => {
		write("broken", "name: broken\ntrigger: sometimes\nrequest: x\n");
		write("manual", "name: manual\ntrigger: manual\nrequest: x\n");
		write("pricey", "name: pricey\ntrigger: manual\nrequest: x\nbudget:\n  usd: 9\n");

		const broken = await runWorkflow({ repo, queueDir, store, name: "broken", firedBy: "manual", deps: deps() });
		const stale = await runWorkflow({ repo, queueDir, store, name: "manual", firedBy: "schedule", deps: deps() });
		const refused = await runWorkflow({
			repo,
			queueDir,
			store,
			name: "pricey",
			firedBy: "manual",
			deps: {
				...deps(),
				checkBudgets: () => {
					throw new Error("The spend budget of $9.00 is above this repository's limit of $5.00 per task.");
				},
			},
		});
		const gated = await runWorkflow({
			repo,
			queueDir,
			store,
			name: "manual",
			firedBy: "manual",
			deps: deps(),
			refusal: "Unattended runs need a paid plan.",
		});

		expect(broken.record).toMatchObject({ outcome: "failed" });
		expect(broken.record.detail).toContain(
			'.relay/workflows/broken.yaml: trigger "sometimes" is not one Relay knows',
		);
		expect(stale.record).toMatchObject({
			outcome: "nothing",
			detail: "its file now runs when you run it, so this fire did nothing",
		});
		expect(refused.record).toMatchObject({
			outcome: "refused",
			detail: expect.stringContaining("above this repository's limit"),
		});
		expect(gated.record).toMatchObject({ outcome: "refused", detail: "Unattended runs need a paid plan." });
		expect((await store.read()).tasks).toEqual([]);
		expect(plannedRequests).toEqual([]);
	});

	it("keeps a job in the cron-jobs store for each workflow that fires by itself, following the files", () => {
		write("nightly", templateText("nightly", "nightly"));
		write("bugs", templateText("on-label", "bugs"));
		write("manual", "name: manual\ntrigger: manual\nrequest: x\n");

		const first = syncWorkflowSchedules({ agentDir, repo, workflows: listWorkflows(repo).workflows });
		expect(first.added.sort()).toEqual(["bugs", "nightly"]);
		expect(first.jobs.get("nightly")?.schedule).toEqual({ kind: "cron", expression: "0 2 * * *" });
		expect(first.jobs.get("bugs")?.schedule).toMatchObject({ kind: "interval", expression: "every 1h" });
		expect(first.jobs.get("nightly")?.label).toBe("Workflow nightly");

		// Nothing changed: nothing is added or cancelled.
		expect(syncWorkflowSchedules({ agentDir, repo, workflows: listWorkflows(repo).workflows })).toMatchObject({
			added: [],
			cancelled: [],
		});

		// A new schedule replaces the job; a workflow that no longer fires by itself loses it.
		write("nightly", templateText("nightly", "nightly").replace('"0 2 * * *"', '"0 4 * * *"'));
		write("bugs", "name: bugs\ntrigger: manual\nrequest: x\n");
		const changed = syncWorkflowSchedules({ agentDir, repo, workflows: listWorkflows(repo).workflows });
		expect(changed.cancelled.sort()).toEqual(["bugs", "nightly"]);
		expect(changed.added).toEqual(["nightly"]);
		expect([...workflowJobs(workflowScheduleStore(agentDir), repo).keys()]).toEqual(["nightly"]);
		expect(workflowJobs(workflowScheduleStore(agentDir), repo).get("nightly")?.schedule.expression).toBe("0 4 * * *");

		// A file that cannot be read keeps its job until it is fixed or gone.
		write("nightly", "name: nightly\ntrigger: [\n");
		const listing = listWorkflows(repo);
		const kept = syncWorkflowSchedules({
			agentDir,
			repo,
			workflows: listing.workflows,
			keep: listing.broken.map((entry) => entry.name),
		});
		expect(kept.cancelled).toEqual([]);
	});

	it("never stops the background service: a scheduler that cannot start says why and fires nothing", () => {
		// A file where the workflows folder should be: nothing can be kept there.
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(join(agentDir, "workflows"), "not a folder\n");
		const lines: string[] = [];

		const schedules = startWorkflowSchedules({
			agentDir,
			log: (line) => lines.push(line),
			env: { RELAY_WORKFLOWS: "1" },
		});

		expect(schedules).toBeUndefined();
		expect(lines).toHaveLength(1);
		expect(lines[0]).toMatch(/^Scheduled workflows could not start: /u);
	});

	it("fires a scheduled and a labelled workflow from the background service's scheduler, and each fire makes a plan", async () => {
		write("nightly", "name: nightly\ntrigger:\n  schedule: every 10m\ntasks:\n  - id: a\n    title: Tidy up\n");
		write("bugs", templateText("on-label", "bugs"));
		const fires: WorkflowFire[] = [];
		const lines: string[] = [];
		const now = new Date("2026-10-24T01:00:00Z");
		syncWorkflowSchedules({ agentDir, repo, workflows: listWorkflows(repo).workflows, now });

		const schedules = startWorkflowSchedules({
			agentDir,
			log: (line) => lines.push(line),
			fire: (fire) => {
				fires.push(fire);
				return 4242;
			},
			env: { RELAY_WORKFLOWS: "1" },
		});
		try {
			expect(await schedules?.runDue(new Date("2026-10-24T01:05:00Z"))).toBe(0);
			await schedules?.runDue(new Date("2026-10-24T02:01:00Z"));
		} finally {
			schedules?.stop();
		}

		expect(fires.sort((a, b) => a.name.localeCompare(b.name))).toEqual([
			{ repo, name: "bugs", firedBy: "issue-label" },
			{ repo, name: "nightly", firedBy: "schedule" },
		]);
		expect(lines).toContain(`Workflow nightly fired in ${repo} (pid 4242).`);
		const store2 = workflowScheduleStore(agentDir);
		expect(workflowJobs(store2, repo).get("nightly")?.runCount).toBe(1);

		// What each fire starts: the run, as `relay workflow run <name> --fired-by <trigger>` does it.
		const scheduled = await runWorkflow({
			repo,
			queueDir,
			store,
			name: "nightly",
			firedBy: "schedule",
			deps: deps(),
		});
		const labelled = await runWorkflow({
			repo,
			queueDir,
			store,
			name: "bugs",
			firedBy: "issue-label",
			deps: deps([issue(9)]),
			github: "acme/app",
		});
		expect([scheduled.record.outcome, labelled.record.outcome]).toEqual(["planned", "planned"]);
		expect((await store.read()).tasks.map((task) => [task.title, task.workflow?.name])).toEqual([
			["Tidy up", "nightly"],
			["Bug 9", "bugs"],
		]);
		expect(readFileSync(join(agentDir, "workflows", "scheduler.json"), "utf8")).toContain(`"pid":${process.pid}`);
	});
});
