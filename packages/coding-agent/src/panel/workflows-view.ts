/**
 * Saved workflows on the panel (D-97): each repository's workflows on its queue page, with when each runs next and how
 * its last run went, and the changes Relay proposes to them on the Learning page, one line each with Keep and Forget.
 * Read only while the switch is on; the callers ask `workflowsEnabled()` first.
 */

import type { QueueFile } from "@relay/supervisor";
import { listWorkflows } from "../core/workflows/format.js";
import { describeRun } from "../core/workflows/history.js";
import { forgetWorkflowProposal, keepWorkflowProposal, type WorkflowProposal } from "../core/workflows/improve.js";
import { workflowOverview } from "../core/workflows/overview.js";
import { syncWorkflowSchedules } from "../core/workflows/schedule.js";
import type { PanelWorkflowChange, PanelWorkflows } from "./api-types.js";
import type { PanelState } from "./state.js";

export async function readQueueWorkflows(agentDir: string, dir: string, file: QueueFile): Promise<PanelWorkflows> {
	const overview = await workflowOverview({ agentDir, repo: file.repo.path, queueDir: dir, queue: file });
	return {
		rows: overview.workflows.map((row) => {
			const last = row.runs[0];
			return {
				name: row.name,
				file: row.file,
				...(row.description ? { description: row.description } : {}),
				trigger: row.trigger,
				work: row.work,
				...(row.nextRunAt ? { nextRunAt: row.nextRunAt } : {}),
				runs: row.runs.length,
				...(last
					? { lastRun: { run: last.run, at: last.at, outcome: last.outcome, line: describeRun(last) } }
					: {}),
				...(row.waiting ? { waiting: row.waiting.line } : {}),
			};
		}),
		broken: overview.broken.map((entry) => ({ file: entry.file, problems: entry.problems })),
		notFiring: overview.notFiring,
	};
}

/** Every waiting change to a workflow of a repository this machine works on, newest first. */
export async function readWorkflowChanges(state: PanelState, agentDir: string): Promise<PanelWorkflowChange[]> {
	const changes: PanelWorkflowChange[] = [];
	for (const queue of await state.queues()) {
		const dir = state.queueDir(queue.key);
		const file = await state.readQueueFile(queue.key);
		if (!dir || !file?.repo?.path) continue;
		try {
			const overview = await workflowOverview({ agentDir, repo: file.repo.path, queueDir: dir, queue: file });
			for (const row of overview.workflows) {
				if (row.waiting) changes.push(changeLine(queue.key, queue.name, row.waiting));
			}
		} catch {
			// A repository whose folder is gone has no workflows to change.
		}
	}
	return changes.sort((a, b) => b.createdAt - a.createdAt);
}

function changeLine(queue: string, queueName: string, proposal: WorkflowProposal): PanelWorkflowChange {
	return {
		id: proposal.id,
		queue,
		queueName,
		workflow: proposal.workflow,
		line: proposal.line,
		diff: proposal.diff,
		createdAt: proposal.createdAt,
	};
}

/** Keep or Forget one change: Keep writes it to the workflow's file, and the schedules follow the file. */
export function decideWorkflowChange(
	agentDir: string,
	dir: string,
	file: QueueFile,
	id: string,
	keep: boolean,
): WorkflowProposal {
	if (!keep) return forgetWorkflowProposal(dir, id);
	const kept = keepWorkflowProposal(dir, id);
	const listing = listWorkflows(file.repo.path);
	syncWorkflowSchedules({
		agentDir,
		repo: file.repo.path,
		workflows: listing.workflows,
		keep: listing.broken.map((entry) => entry.name),
	});
	return kept;
}
