/**
 * D-97: a workflow that improves itself, locally. From fake outcomes only: after enough finished runs of one version of
 * its file, Relay proposes one change, as a diff; Keep writes it to that file, never past the limits, and Forget drops it.
 */

import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { QueueFile, Task } from "@relay/supervisor";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type LoadedWorkflow, loadWorkflow, WORKFLOW_LIMITS } from "../src/core/workflows/format.js";
import {
	appendWorkflowRun,
	readWorkflowRuns,
	viewWorkflowRuns,
	type WorkflowRunRecord,
	type WorkflowRunTask,
	type WorkflowRunView,
} from "../src/core/workflows/history.js";
import {
	forgetWorkflowProposal,
	keepWorkflowProposal,
	lessOften,
	proposeChange,
	readWorkflowProposals,
	refreshWorkflowProposal,
} from "../src/core/workflows/improve.js";
import { syncWorkflowSchedules, workflowJobs, workflowScheduleStore } from "../src/core/workflows/schedule.js";

const N = WORKFLOW_LIMITS.improveAfterRuns;

function run(loaded: LoadedWorkflow, index: number, extra: Partial<WorkflowRunView> = {}): WorkflowRunView {
	return {
		run: `wf-${index}`,
		workflow: loaded.workflow.name,
		at: 1_000 + index,
		firedBy: "schedule",
		outcome: "planned",
		file: loaded.sha256,
		taskIds: [],
		tasks: [],
		finished: true,
		spendUsd: 1,
		verified: 0,
		parked: 0,
		...extra,
	};
}

function runs(loaded: LoadedWorkflow, count: number, extra: (index: number) => Partial<WorkflowRunView>) {
	return Array.from({ length: count }, (_, index) => run(loaded, index, extra(index)));
}

function task(extra: Partial<WorkflowRunTask>): WorkflowRunTask {
	return { id: "t0001", title: "T", status: "verified", attempts: 1, costUsd: 1, ...extra };
}

describe("lessOften", () => {
	it("slows a schedule down, never past once a week", () => {
		expect(lessOften("0 2 * * *")).toEqual({
			expression: "0 2 * * 1",
			words: "once a week, on Mondays",
			before: "every day",
		});
		expect(lessOften("30 6 * * 1-5")?.expression).toBe("30 6 * * 1");
		expect(lessOften("0 * * * *")?.expression).toBe("0 */6 * * *");
		expect(lessOften("0 */6 * * *")?.expression).toBe("0 */12 * * *");
		expect(lessOften("0 */12 * * *")?.expression).toBe("0 0 * * *");
		expect(lessOften("every 1h")?.expression).toBe("every 2h");
		expect(lessOften("every 45m")?.expression).toBe("every 90m");
		expect(lessOften("every 168h")).toBeUndefined();
		expect(lessOften("0 6 * * 1")).toBeUndefined();
		expect(lessOften("0 6 1 * *")).toBeUndefined();
	});
});

describe("a workflow's proposed changes", () => {
	let root: string;
	let repo: string;
	let queueDir: string;
	let agentDir: string;

	const write = (name: string, text: string): LoadedWorkflow => {
		mkdirSync(join(repo, ".relay", "workflows"), { recursive: true });
		writeFileSync(join(repo, ".relay", "workflows", `${name}.yaml`), text);
		return loadWorkflow(repo, name);
	};

	beforeEach(() => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "relay-workflow-improve-")));
		repo = join(root, "repo");
		queueDir = join(root, "queue");
		agentDir = join(root, "agent");
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	const NIGHTLY = [
		"# Runs every night.",
		"name: nightly",
		"trigger:",
		'  schedule: "0 2 * * *" # two in the morning',
		"issues:",
		"  label: relay",
		"request: Fix the issue, test first.",
		"budget:",
		"  usd: 4",
		"",
	].join("\n");

	it("waits for enough finished runs of this version of the file", () => {
		const loaded = write("nightly", NIGHTLY);
		const idle = (index: number) => ({ outcome: "nothing" as const, ...(index === 0 ? {} : {}) });
		expect(proposeChange({ loaded, runs: runs(loaded, N - 1, idle) })).toBeUndefined();
		expect(
			proposeChange({
				loaded,
				runs: runs(loaded, N, (index) => ({ ...idle(index), file: index === 0 ? "old" : loaded.sha256 })),
			}),
		).toBeUndefined();
		expect(
			proposeChange({ loaded, runs: runs(loaded, N, (index) => ({ ...idle(index), finished: index !== 2 })) }),
		).toBeUndefined();
		expect(proposeChange({ loaded, runs: runs(loaded, N, idle), since: 1_002 })).toBeUndefined();
		expect(proposeChange({ loaded, runs: runs(loaded, N, idle) })?.kind).toBe("less-often");
	});

	it("runs less often when its runs find nothing, keeping the file's comments", () => {
		const loaded = write("nightly", NIGHTLY);
		const change = proposeChange({ loaded, runs: runs(loaded, N, () => ({ outcome: "nothing" })) });

		expect(change?.line).toBe(
			`nightly: run once a week, on Mondays instead of every day: its last ${N} runs found nothing to do`,
		);
		expect(change?.text).toContain('  schedule: "0 2 * * 1" # two in the morning');
		expect(change?.text).toContain("# Runs every night.");
		expect(change?.evidence).toEqual(["wf-4", "wf-3", "wf-2", "wf-1", "wf-0"]);
	});

	it("asks for the check its tasks keep being set aside on, or adds a first step for written tasks", () => {
		const loaded = write("nightly", NIGHTLY);
		const parkedOn = (command: string) => ({
			tasks: [task({ status: "parked", failingCommand: command }), task({ id: "t0002" })],
		});
		const request = proposeChange({
			loaded,
			runs: runs(loaded, N, (index) => parkedOn(index % 2 === 0 ? "npm test" : "npm test")),
		});
		expect(request?.kind).toBe("stricter-request");
		expect(request?.line).toBe(
			`nightly: ask every task to make \`npm test\` pass: its last ${N} runs were set aside on it`,
		);
		expect(request?.text).toContain("Before you say you are done, run `npm test` and make it pass.");
		expect(
			proposeChange({
				loaded,
				runs: runs(loaded, N, (index) => parkedOn(index === 0 ? "npm run lint" : "npm test")),
			}),
		).toBeUndefined();

		const tasks = write(
			"weekly",
			"name: weekly\ntrigger: manual\ntasks:\n  - id: a\n    title: A\n  - id: b\n    title: B\n    after: [a]\n",
		);
		const step = proposeChange({ loaded: tasks, runs: runs(tasks, N, () => parkedOn("npm run lint")) });
		expect(step?.kind).toBe("setup-step");
		expect(step?.text).toContain(
			"  - id: make-checks-pass\n    title: Make `npm run lint` pass before the other tasks start",
		);
		expect(step?.text).toContain("  - id: a\n    title: A\n    after: [ make-checks-pass ]");
		expect(step?.text).toContain("  - id: b\n    title: B\n    after: [ a ]");
	});

	it("raises a budget that every run ran out of, never past the limits, and lowers one every run barely used", () => {
		const loaded = write("nightly", NIGHTLY);
		const outOf = (budgetHit: "spend" | "turns") => () => ({ tasks: [task({ status: "parked", budgetHit })] });
		const raised = proposeChange({ loaded, runs: runs(loaded, N, outOf("spend")) });
		expect(raised?.line).toBe(
			`nightly: raise its budget from $4 to $6 a run: in each of its last ${N} runs a task ran out of spend`,
		);
		expect(raised?.text).toContain("  usd: 6");

		const capped = write(
			"capped",
			NIGHTLY.replace("nightly", "capped").replace("usd: 4", `usd: ${WORKFLOW_LIMITS.maxRunUsd - 1}`),
		);
		expect(proposeChange({ loaded: capped, runs: runs(capped, N, outOf("spend")) })?.text).toContain(
			`  usd: ${WORKFLOW_LIMITS.maxRunUsd}`,
		);
		const atLimit = write(
			"max",
			NIGHTLY.replace("nightly", "max").replace("usd: 4", `usd: ${WORKFLOW_LIMITS.maxRunUsd}`),
		);
		expect(proposeChange({ loaded: atLimit, runs: runs(atLimit, N, outOf("spend")) })).toBeUndefined();

		const turns = proposeChange({ loaded, runs: runs(loaded, N, outOf("turns")) });
		expect(turns?.line).toBe(
			`nightly: give each task 120 turns instead of 80: in each of its last ${N} runs a task ran out of turns`,
		);
		expect(turns?.text).toContain("  turns: 120");

		const lowered = proposeChange({
			loaded,
			runs: runs(loaded, N, () => ({ tasks: [task({})], spendUsd: 0.4 })),
		});
		expect(lowered?.kind).toBe("lower-budget");
		expect(lowered?.line).toBe(
			`nightly: lower its budget from $4 to $1 a run: its last ${N} runs were verified for $0.40 or less`,
		);
		expect(
			proposeChange({ loaded, runs: runs(loaded, N, () => ({ tasks: [task({})], spendUsd: 1.5 })) }),
		).toBeUndefined();
	});

	it("keeps a proposal on this machine, and Keep writes it to the file and moves the schedule", async () => {
		const loaded = write("nightly", NIGHTLY);
		syncWorkflowSchedules({ agentDir, repo, workflows: [loaded] });
		const views = runs(loaded, N, () => ({ outcome: "nothing" }));

		const proposal = refreshWorkflowProposal({ queueDir, repo, loaded, runs: views, now: 5_000 });
		expect(proposal).toMatchObject({
			workflow: "nightly",
			kind: "less-often",
			state: "waiting",
			from: loaded.sha256,
		});
		expect(proposal?.diff).toContain('-  schedule: "0 2 * * *" # two in the morning');
		expect(proposal?.diff).toContain('+  schedule: "0 2 * * 1" # two in the morning');
		// One waits at a time: asking again gives the same one.
		expect(refreshWorkflowProposal({ queueDir, repo, loaded, runs: views })?.id).toBe(proposal?.id);
		// Nothing changed in the file until Keep.
		expect(readFileSync(join(repo, loaded.file), "utf8")).toBe(NIGHTLY);

		const kept = keepWorkflowProposal(queueDir, proposal?.id ?? "", WORKFLOW_LIMITS, 6_000);
		expect(kept).toMatchObject({ state: "kept", decidedAt: 6_000 });
		const after = loadWorkflow(repo, "nightly");
		expect(after.workflow.trigger).toEqual({ kind: "schedule", schedule: "0 2 * * 1" });
		expect(after.text).toContain("# Runs every night.");
		syncWorkflowSchedules({ agentDir, repo, workflows: [after] });
		expect(workflowJobs(workflowScheduleStore(agentDir), repo).get("nightly")?.schedule.expression).toBe("0 2 * * 1");

		// The runs that led to it were of the old file: nothing new is proposed from them.
		expect(refreshWorkflowProposal({ queueDir, repo, loaded: after, runs: views })).toBeUndefined();
		expect(() => keepWorkflowProposal(queueDir, proposal?.id ?? "")).toThrow("That change was kept already.");
	});

	it("refuses to Keep a change to a file that changed since, and Forget drops it, leaving the file as it is", () => {
		const loaded = write("nightly", NIGHTLY);
		const views = runs(loaded, N, () => ({ outcome: "nothing" }));
		const proposal = refreshWorkflowProposal({ queueDir, repo, loaded, runs: views, now: 5_000 });
		writeFileSync(join(repo, loaded.file), `${NIGHTLY}# edited by hand\n`);

		expect(() => keepWorkflowProposal(queueDir, proposal?.id ?? "")).toThrow(
			".relay/workflows/nightly.yaml changed since this was proposed, so nothing was applied.",
		);
		expect(readFileSync(join(repo, loaded.file), "utf8")).toBe(`${NIGHTLY}# edited by hand\n`);

		const forgotten = forgetWorkflowProposal(queueDir, proposal?.id ?? "", 7_000);
		expect(forgotten).toMatchObject({ state: "forgotten", decidedAt: 7_000 });
		expect(readFileSync(join(repo, loaded.file), "utf8")).toBe(`${NIGHTLY}# edited by hand\n`);
		expect(readWorkflowProposals(queueDir, "nightly").map((entry) => entry.state)).toEqual(["forgotten"]);

		// After Forget, only runs after it count towards the next proposal.
		writeFileSync(join(repo, loaded.file), NIGHTLY);
		expect(refreshWorkflowProposal({ queueDir, repo, loaded, runs: views })).toBeUndefined();
		const later = runs(loaded, N, (index) => ({ outcome: "nothing", run: `wf-later-${index}`, at: 8_000 + index }));
		expect(refreshWorkflowProposal({ queueDir, repo, loaded, runs: later, now: 9_000 })?.state).toBe("waiting");
	});

	it("reads its runs' outcomes from the queue, as the history shows them", async () => {
		const loaded = write("nightly", NIGHTLY);
		const at = Date.now();
		const record = (index: number, taskIds: string[]): WorkflowRunRecord => ({
			run: `wf-${index}`,
			workflow: "nightly",
			at: at + index,
			firedBy: "schedule",
			outcome: "planned",
			file: loaded.sha256,
			taskIds,
		});
		const tasks: Task[] = [];
		for (let index = 0; index < N; index++) {
			const id = `t${String(index + 1).padStart(4, "0")}`;
			await appendWorkflowRun(queueDir, record(index, [id]));
			tasks.push({
				id,
				title: `Task ${index}`,
				status: "parked",
				attempts: 2,
				parkedReason: "a check failed",
				history: [
					{
						attempt: 1,
						startedAt: 1,
						finishedAt: 2,
						outcome: "gate_failed",
						failingCommand: "npm test",
						costUsd: 0.5,
					},
					{
						attempt: 2,
						startedAt: 3,
						finishedAt: 4,
						outcome: "gate_failed",
						failingCommand: "npm test",
						costUsd: 0.25,
					},
				],
			} as unknown as Task);
		}
		const views = viewWorkflowRuns(await readWorkflowRuns(queueDir, "nightly"), { tasks } as Pick<
			QueueFile,
			"tasks"
		>);

		expect(views[0]).toMatchObject({ run: `wf-${N - 1}`, finished: true, parked: 1, spendUsd: 0.75 });
		expect(views[0]?.tasks[0]).toMatchObject({ status: "parked", failingCommand: "npm test", costUsd: 0.75 });
		expect(refreshWorkflowProposal({ queueDir, repo, loaded, runs: views })?.kind).toBe("stricter-request");
	});
});
