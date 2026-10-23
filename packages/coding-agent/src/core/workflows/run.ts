/**
 * ONE RUN OF A WORKFLOW (D-97): the workflow's file, read again, becomes an ordinary queue plan.
 *
 * Whatever fired it (its schedule, its label's polling, a person), a run reads the file as it is now and adds its tasks
 * to the repository's queue, each carrying `workflow: { name, run }`:
 * - a `request` is planned by the Decider, exactly as `relay queue plan` plans one (D-47);
 * - `tasks` are added as written, each building on the tasks it names (several, D-97);
 * - `issues` (or an `issue-label` trigger) take the open issues with the label through the label import (D-28), one
 *   task each, only those not in the queue already, with the request said to each.
 * Its budget, checks and results go on every task. The run is recorded in its history (`history.ts`), whatever came of
 * it. Starting the queue is the caller's: a run only adds work.
 */

import {
	type IssueDetails,
	issueBrief,
	newPlanId,
	newRunId,
	type PlannedTask,
	priorityFromLabels,
	type QueueStore,
	type TaskBudgets,
	type TaskWorkflow,
	type TokenBuckets,
	writePlanRecord,
} from "@relay/supervisor";
import {
	describeTrigger,
	type LoadedWorkflow,
	loadWorkflow,
	WORKFLOW_LIMITS,
	WorkflowFileError,
	type WorkflowLimits,
} from "./format.js";
import { appendWorkflowRun, type WorkflowFiredBy, type WorkflowRunRecord } from "./history.js";

export interface WorkflowPlanAnswer {
	tasks: PlannedTask[];
	/** `provider/id` of the Decider that planned it. */
	decider: string;
	costUsd: number;
	tokens?: TokenBuckets;
	calls: number;
}

export interface WorkflowRunDeps {
	/** The Decider plans a request, as `relay queue plan` asks it. Only a workflow with a request calls it. */
	plan?: (request: string) => Promise<WorkflowPlanAnswer>;
	/** Adds a planned request's tasks, as `relay queue plan` does, and keeps the plan. */
	addPlanned?: (input: {
		request: string;
		answer: WorkflowPlanAnswer;
		workflow: TaskWorkflow;
		budgets: Partial<TaskBudgets>;
	}) => Promise<{ planId: string; taskIds: string[] }>;
	/** The open issues with a label, as `relay queue add --from-label` reads them. */
	issues?: (label: string) => Promise<IssueDetails[]>;
	/** Refuses a budget above a ceiling in force (D-56), in its own words. */
	checkBudgets?: (budgets: Partial<TaskBudgets>) => void | Promise<void>;
}

export interface WorkflowRunInput {
	repo: string;
	queueDir: string;
	store: QueueStore;
	name: string;
	firedBy: WorkflowFiredBy;
	deps: WorkflowRunDeps;
	/** The repository on GitHub, `owner/name`, which issues are read from. */
	github?: string;
	/** Why the run may not go ahead (the plan's answer for a run nobody is at, D-63): it is recorded, and adds nothing. */
	refusal?: string;
	limits?: WorkflowLimits;
	now?: number;
}

export interface WorkflowRunResult {
	record: WorkflowRunRecord;
	loaded?: LoadedWorkflow;
}

/** Runs the workflow once: reads its file, adds its tasks, and records the run. Never starts the queue. */
export async function runWorkflow(input: WorkflowRunInput): Promise<WorkflowRunResult> {
	const now = input.now ?? Date.now();
	const run = `wf-${newRunId(now)}`;
	const base = { run, workflow: input.name, at: now, firedBy: input.firedBy, taskIds: [] as string[] };
	const finish = async (record: WorkflowRunRecord, loaded?: LoadedWorkflow): Promise<WorkflowRunResult> => {
		await appendWorkflowRun(input.queueDir, record);
		return { record, ...(loaded ? { loaded } : {}) };
	};

	let loaded: LoadedWorkflow;
	try {
		loaded = loadWorkflow(input.repo, input.name, input.limits ?? WORKFLOW_LIMITS);
	} catch (error) {
		return finish({ ...base, outcome: "failed", detail: oneLine(errorText(error)) });
	}
	const { workflow } = loaded;
	const file = { file: loaded.sha256 };
	if (input.firedBy !== "manual" && input.firedBy !== workflow.trigger.kind) {
		return finish(
			{
				...base,
				...file,
				outcome: "nothing",
				detail: `its file now runs ${describeTrigger(workflow.trigger)}, so this fire did nothing`,
			},
			loaded,
		);
	}
	if (input.refusal !== undefined) {
		return finish({ ...base, ...file, outcome: "refused", detail: oneLine(input.refusal) }, loaded);
	}
	const budgets: Partial<TaskBudgets> = {
		...(workflow.budget.turns === undefined ? {} : { turns: workflow.budget.turns }),
		...(workflow.budget.usd === undefined ? {} : { usd: workflow.budget.usd }),
	};
	try {
		await input.deps.checkBudgets?.(budgets);
	} catch (error) {
		return finish({ ...base, ...file, outcome: "refused", detail: oneLine(errorText(error)) }, loaded);
	}
	const tag: TaskWorkflow = {
		name: workflow.name,
		run,
		...(workflow.results.pr === "draft" ? { draft: true } : {}),
		...(workflow.checks.add.length > 0 ? { checks: [...workflow.checks.add] } : {}),
	};

	try {
		if (workflow.tasks) {
			const taskIds = await addTemplates(input, loaded, tag, budgets, now);
			return finish({ ...base, ...file, outcome: "planned", taskIds }, loaded);
		}
		if (workflow.issues) {
			return finish(await addIssues(input, loaded, tag, budgets, base, file), loaded);
		}
		const request = workflow.request as string;
		if (!input.deps.plan || !input.deps.addPlanned) {
			throw new Error("Nothing here can plan a request.");
		}
		const answer = await input.deps.plan(request);
		if (answer.tasks.length === 0) {
			return finish(
				{ ...base, ...file, outcome: "nothing", planUsd: answer.costUsd, detail: "the Decider planned no task" },
				loaded,
			);
		}
		const added = await input.deps.addPlanned({ request, answer, workflow: tag, budgets });
		return finish(
			{
				...base,
				...file,
				outcome: "planned",
				taskIds: added.taskIds,
				planId: added.planId,
				planUsd: answer.costUsd,
			},
			loaded,
		);
	} catch (error) {
		return finish({ ...base, ...file, outcome: "failed", detail: oneLine(errorText(error)) }, loaded);
	}
}

/** The written tasks, upstreams first, each building on the tasks it names. They are one plan, so D-74 holds in a run. */
async function addTemplates(
	input: WorkflowRunInput,
	{ workflow }: LoadedWorkflow,
	tag: TaskWorkflow,
	budgets: Partial<TaskBudgets>,
	now: number,
): Promise<string[]> {
	const templates = workflow.tasks ?? [];
	const planId = newPlanId(now);
	const ids = new Map<string, string>();
	const ordered: typeof templates = [];
	const pending = [...templates];
	while (pending.length > 0) {
		const index = pending.findIndex((template) =>
			template.after.every((id) => ordered.some((done) => done.id === id)),
		);
		// Not reached: the file's check refuses tasks that build on each other in a circle.
		if (index < 0) throw new Error("The workflow's tasks build on each other in a circle.");
		ordered.push(...pending.splice(index, 1));
	}
	for (const template of ordered) {
		const { task } = await input.store.addTask(
			{
				title: template.title,
				brief: template.brief,
				planId,
				...(template.after.length > 0 ? { dependsOn: template.after.map((id) => ids.get(id) as string) } : {}),
				...(Object.keys(budgets).length > 0 ? { budgets } : {}),
				workflow: tag,
			},
			now,
		);
		ids.set(template.id, task.id);
	}
	const taskIds = ordered.map((template) => ids.get(template.id) as string);
	await writePlanRecord(input.queueDir, {
		id: planId,
		createdAt: now,
		prompt: [
			`The saved workflow ${workflow.name}${workflow.description ? `: ${workflow.description}` : ""}`,
			...ordered.map((template) => `- ${template.title}`),
		].join("\n"),
		decider: `workflow ${workflow.name}`,
		costUsd: 0,
		calls: 0,
		taskIds,
	});
	return taskIds;
}

/** The open issues with the label that are not in the queue yet, one task each (D-28). */
async function addIssues(
	input: WorkflowRunInput,
	{ workflow }: LoadedWorkflow,
	tag: TaskWorkflow,
	budgets: Partial<TaskBudgets>,
	base: Omit<WorkflowRunRecord, "outcome">,
	file: { file: string },
): Promise<WorkflowRunRecord> {
	const label = workflow.issues?.label as string;
	if (!input.github) {
		return {
			...base,
			...file,
			outcome: "refused",
			detail: "origin is not a GitHub repository, so issues cannot be read",
		};
	}
	if (!input.deps.issues) throw new Error("Nothing here can read issues.");
	const issues = await input.deps.issues(label);
	const taskIds: string[] = [];
	for (const issue of issues) {
		const { task, created } = await input.store.addTask(
			{
				title: issue.title,
				brief: workflow.request
					? `${issueBrief(issue)}\n\nThe saved workflow ${workflow.name} asks, of every issue it takes:\n\n${workflow.request}`
					: issueBrief(issue),
				source: { kind: "issue", repo: input.github, number: issue.number, url: issue.url },
				priority: priorityFromLabels(issue.labels),
				...(Object.keys(budgets).length > 0 ? { budgets } : {}),
				workflow: tag,
			},
			base.at,
		);
		if (created) taskIds.push(task.id);
	}
	if (taskIds.length === 0) {
		return {
			...base,
			...file,
			outcome: "nothing",
			detail:
				issues.length === 0
					? `no open issue has the label ${label}`
					: `the ${issues.length === 1 ? "open issue" : `${issues.length} open issues`} labelled ${label} ${issues.length === 1 ? "is" : "are"} in the queue already`,
		};
	}
	return { ...base, ...file, outcome: "planned", taskIds };
}

function oneLine(text: string): string {
	const line = text.split("\n").find((part) => part.trim()) ?? text;
	return line.length > 300 ? `${line.slice(0, 297)}...` : line;
}

function errorText(error: unknown): string {
	if (error instanceof WorkflowFileError) return `${error.file}: ${error.problems.join(" ")}`;
	return error instanceof Error ? error.message : String(error);
}
