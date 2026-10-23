/**
 * What the commands, the chat and the panel say about a repository's workflows (D-97): each one with its trigger, when
 * it fires next, how its last run went and the change that waits for the person, and the files that are not workflows.
 * Reading it also keeps the schedules in step with the files and makes a proposal once the runs call for one.
 */

import type { QueueFile } from "@relay/supervisor";
import {
	describeTrigger,
	describeWork,
	type LoadedWorkflow,
	listWorkflows,
	WORKFLOW_LIMITS,
	type WorkflowLimits,
} from "./format.js";
import { readWorkflowRuns, viewWorkflowRuns, type WorkflowRunView } from "./history.js";
import { refreshWorkflowProposal, type WorkflowProposal } from "./improve.js";
import { schedulerRunning, syncWorkflowSchedules } from "./schedule.js";

export interface WorkflowRow {
	name: string;
	file: string;
	description?: string;
	trigger: string;
	work: string;
	/** When it fires next by itself, as an ISO time; absent for a workflow a person runs. */
	nextRunAt?: string;
	/** Its runs, newest first. */
	runs: WorkflowRunView[];
	/** The change to it that waits for the person's Keep or Forget. */
	waiting?: WorkflowProposal;
	loaded: LoadedWorkflow;
}

export interface WorkflowOverview {
	workflows: WorkflowRow[];
	broken: Array<{ file: string; name: string; problems: string[] }>;
	/** Some workflow fires by itself, and no process on this machine runs their scheduler. */
	notFiring: boolean;
}

export async function workflowOverview(input: {
	agentDir: string;
	repo: string;
	queueDir: string;
	queue: Pick<QueueFile, "tasks">;
	limits?: WorkflowLimits;
	now?: number;
}): Promise<WorkflowOverview> {
	const limits = input.limits ?? WORKFLOW_LIMITS;
	const listing = listWorkflows(input.repo, limits);
	const { jobs } = syncWorkflowSchedules({
		agentDir: input.agentDir,
		repo: input.repo,
		workflows: listing.workflows,
		keep: listing.broken.map((entry) => entry.name),
	});
	const records = await readWorkflowRuns(input.queueDir);
	const workflows = listing.workflows.map((loaded): WorkflowRow => {
		const { workflow } = loaded;
		const runs = viewWorkflowRuns(
			records.filter((record) => record.workflow === workflow.name),
			input.queue,
		);
		const waiting = refreshWorkflowProposal({
			queueDir: input.queueDir,
			repo: input.repo,
			loaded,
			runs,
			limits,
			...(input.now === undefined ? {} : { now: input.now }),
		});
		const job = jobs.get(workflow.name);
		return {
			name: workflow.name,
			file: loaded.file,
			...(workflow.description ? { description: workflow.description } : {}),
			trigger: describeTrigger(workflow.trigger),
			work: describeWork(workflow),
			...(job?.nextRunAt ? { nextRunAt: job.nextRunAt } : {}),
			runs,
			...(waiting ? { waiting } : {}),
			loaded,
		};
	});
	return {
		workflows,
		broken: listing.broken,
		notFiring: jobs.size > 0 && !schedulerRunning(input.agentDir),
	};
}
