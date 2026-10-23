/**
 * A WORKFLOW THAT IMPROVES ITSELF, LOCALLY (D-97).
 *
 * After `improveAfterRuns` finished runs of one version of a workflow file, Relay reads what came of them and may
 * propose one change to the file:
 * - every run found nothing to do (no new issues, no plan, or only tasks that changed nothing): run less often, down to
 *   once a week;
 * - in every run a task was set aside on the same check: add a first step that makes it pass (a workflow of written
 *   tasks), or ask for it in the request (a planned or issue workflow);
 * - in every run a task ran out of its budget: raise it, by half, never past relay.arch's limits;
 * - every run's tasks were verified for a quarter of the budget or less: lower it, never under the limits.
 *
 * The proposal is a diff to the file, kept on this machine beside the queue (`<queue>/workflows/proposals/<id>.json`),
 * and shown as one line with Keep and Forget on the panel's Learning page, as a held lesson is (D-90). Nothing applies
 * it but Keep, and Keep applies it only to the file it was made from, after checking the result as any file is
 * checked. Forget drops it. Either way only runs of the file from then on count towards the next one.
 */

import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_TURN_BUDGET } from "@relay/supervisor";
import { createTwoFilesPatch } from "diff";
import { parseDocument, type YAMLMap, type YAMLSeq } from "yaml";
import {
	type LoadedWorkflow,
	parseWorkflow,
	triggerSchedule,
	WORKFLOW_LIMITS,
	type WorkflowLimits,
	workflowSha256,
} from "./format.js";
import type { WorkflowRunView } from "./history.js";

export type WorkflowChangeKind = "less-often" | "setup-step" | "stricter-request" | "raise-budget" | "lower-budget";

export interface WorkflowProposal {
	id: string;
	workflow: string;
	/** The repository's folder. */
	repo: string;
	/** The file, from the repository's root. */
	file: string;
	/** SHA-256 of the file it changes: Keep applies it to that file only. */
	from: string;
	/** The file as it would be. */
	text: string;
	/** The change, as a unified diff. */
	diff: string;
	/** The proposal in one line. */
	line: string;
	kind: WorkflowChangeKind;
	/** The runs it was read from, newest first. */
	evidence: string[];
	createdAt: number;
	state: "waiting" | "kept" | "forgotten";
	decidedAt?: number;
}

export interface ProposedChange {
	kind: WorkflowChangeKind;
	text: string;
	line: string;
	evidence: string[];
}

/** The change the runs call for, or undefined when they call for none, or too few have finished. */
export function proposeChange(input: {
	loaded: LoadedWorkflow;
	/** The workflow's runs, as `viewWorkflowRuns` gives them. */
	runs: readonly WorkflowRunView[];
	/** When a person last kept or forgot a proposal for it: only later runs count. */
	since?: number;
	limits?: WorkflowLimits;
}): ProposedChange | undefined {
	const limits = input.limits ?? WORKFLOW_LIMITS;
	const { workflow } = input.loaded;
	const eligible = [...input.runs]
		.filter(
			(run) =>
				run.file === input.loaded.sha256 &&
				run.finished &&
				(run.outcome === "planned" || run.outcome === "nothing") &&
				run.at > (input.since ?? 0),
		)
		.sort((a, b) => b.at - a.at)
		.slice(0, limits.improveAfterRuns);
	if (eligible.length < limits.improveAfterRuns) return undefined;
	const evidence = eligible.map((run) => run.run);
	const changes: Array<() => ProposedChange | undefined> = [
		() => lessOftenChange(input.loaded, eligible, evidence),
		() => sameCheckChange(input.loaded, eligible, evidence),
		() => raiseBudgetChange(input.loaded, eligible, evidence, limits),
		() => lowerBudgetChange(input.loaded, eligible, evidence, limits),
	];
	for (const change of changes) {
		const found = change();
		if (!found) continue;
		try {
			parseWorkflow(found.text, input.loaded.file, workflow.name, limits);
		} catch {
			continue;
		}
		return found;
	}
	return undefined;
}

function lessOftenChange(
	loaded: LoadedWorkflow,
	runs: readonly WorkflowRunView[],
	evidence: string[],
): ProposedChange | undefined {
	const { trigger } = loaded.workflow;
	const schedule = triggerSchedule(trigger);
	if (schedule === undefined) return undefined;
	const idle = runs.every(
		(run) => run.outcome === "nothing" || (run.tasks.length > 0 && run.tasks.every((task) => task.changedNothing)),
	);
	if (!idle) return undefined;
	const slower = lessOften(schedule);
	if (!slower) return undefined;
	const text = edit(loaded.text, (document) =>
		document.setIn(["trigger", trigger.kind === "schedule" ? "schedule" : "poll"], slower.expression),
	);
	return {
		kind: "less-often",
		text,
		line: `${loaded.workflow.name}: run ${slower.words} instead of ${slower.before}: its last ${runs.length} runs found nothing to do`,
		evidence,
	};
}

function sameCheckChange(
	loaded: LoadedWorkflow,
	runs: readonly WorkflowRunView[],
	evidence: string[],
): ProposedChange | undefined {
	if (!runs.every((run) => run.outcome === "planned")) return undefined;
	const perRun = runs.map(
		(run) =>
			new Set(
				run.tasks
					.filter((task) => task.status === "parked" && task.failingCommand)
					.map((task) => task.failingCommand as string),
			),
	);
	const common = [...(perRun[0] ?? [])].find((command) => perRun.every((commands) => commands.has(command)));
	if (!common) return undefined;
	const { workflow } = loaded;
	if (workflow.tasks) {
		const id = uniqueTaskId(
			"make-checks-pass",
			workflow.tasks.map((task) => task.id),
		);
		const text = edit(loaded.text, (document) => {
			const tasks = document.get("tasks") as YAMLSeq;
			for (const item of tasks.items as YAMLMap[]) {
				if (!item.has("after")) item.set("after", document.createNode([id], { flow: true }));
			}
			tasks.items.unshift(
				document.createNode({
					id,
					title: `Make \`${common}\` pass before the other tasks start`,
					brief: `Run \`${common}\`. Change only what it needs to pass, so the tasks after this one start from a branch where it does.`,
				}),
			);
		});
		return {
			kind: "setup-step",
			text,
			line: `${workflow.name}: add a first step that makes \`${common}\` pass: its last ${runs.length} runs were set aside on it`,
			evidence,
		};
	}
	const request = workflow.request ?? "";
	const ask = `Before you say you are done, run \`${common}\` and make it pass. The last ${runs.length} runs of this workflow were set aside on it.`;
	if (request.includes(ask)) return undefined;
	const text = edit(loaded.text, (document) => document.set("request", `${request ? `${request}\n` : ""}${ask}\n`));
	return {
		kind: "stricter-request",
		text,
		line: `${workflow.name}: ask every task to make \`${common}\` pass: its last ${runs.length} runs were set aside on it`,
		evidence,
	};
}

function raiseBudgetChange(
	loaded: LoadedWorkflow,
	runs: readonly WorkflowRunView[],
	evidence: string[],
	limits: WorkflowLimits,
): ProposedChange | undefined {
	if (!runs.every((run) => run.outcome === "planned" && run.tasks.some((task) => task.budgetHit))) return undefined;
	const hits = runs.flatMap((run) => run.tasks.flatMap((task) => (task.budgetHit ? [task.budgetHit] : [])));
	const spend = hits.filter((hit) => hit === "spend").length;
	const turns = hits.filter((hit) => hit === "turns").length;
	const { workflow } = loaded;
	if (spend >= turns && workflow.budget.usd !== undefined) {
		const raised = Math.min(limits.maxRunUsd, roundUp(workflow.budget.usd * 1.5, 0.5));
		if (raised <= workflow.budget.usd) return undefined;
		return {
			kind: "raise-budget",
			text: edit(loaded.text, (document) => document.setIn(["budget", "usd"], raised)),
			line: `${workflow.name}: raise its budget from ${usd(workflow.budget.usd)} to ${usd(raised)} a run: in each of its last ${runs.length} runs a task ran out of spend`,
			evidence,
		};
	}
	if (turns > 0) {
		const current = workflow.budget.turns ?? DEFAULT_TURN_BUDGET;
		const raised = Math.min(limits.maxTurns, Math.ceil((current * 1.5) / 10) * 10);
		if (raised <= current) return undefined;
		return {
			kind: "raise-budget",
			text: edit(loaded.text, (document) => document.setIn(["budget", "turns"], raised)),
			line: `${workflow.name}: give each task ${raised} turns instead of ${current}: in each of its last ${runs.length} runs a task ran out of turns`,
			evidence,
		};
	}
	return undefined;
}

function lowerBudgetChange(
	loaded: LoadedWorkflow,
	runs: readonly WorkflowRunView[],
	evidence: string[],
	limits: WorkflowLimits,
): ProposedChange | undefined {
	const budget = loaded.workflow.budget.usd;
	if (budget === undefined) return undefined;
	const allVerified = runs.every(
		(run) =>
			run.outcome === "planned" && run.tasks.length > 0 && run.tasks.every((task) => task.status === "verified"),
	);
	if (!allVerified) return undefined;
	const most = Math.max(...runs.map((run) => run.spendUsd));
	if (most > budget / 4) return undefined;
	const lowered = Math.max(limits.minRunUsd, roundUp(most * 2, 0.5));
	if (lowered >= budget) return undefined;
	return {
		kind: "lower-budget",
		text: edit(loaded.text, (document) => document.setIn(["budget", "usd"], lowered)),
		line: `${loaded.workflow.name}: lower its budget from ${usd(budget)} to ${usd(lowered)} a run: its last ${runs.length} runs were verified for ${usd(most)} or less`,
		evidence,
	};
}

/**
 * A schedule run less often, never less than once a week: every N minutes or hours doubles; an hourly cron runs every
 * six hours, then every twelve, then daily; a daily or weekday cron runs weekly on its first day. Undefined when it is
 * weekly already, or is a shape this does not know how to slow.
 */
export function lessOften(schedule: string): { expression: string; words: string; before: string } | undefined {
	const every = /^(?:every|each)\s+(\d+)\s*(m|min|mins|minute|minutes|h|hr|hrs|hour|hours)$/iu.exec(schedule.trim());
	if (every) {
		const minutes = Number(every[1]) * (every[2]?.toLowerCase().startsWith("m") ? 1 : 60);
		const doubled = Math.min(minutes * 2, 7 * 24 * 60);
		if (doubled <= minutes) return undefined;
		const expression = doubled % 60 === 0 ? `every ${doubled / 60}h` : `every ${doubled}m`;
		return { expression, words: expression, before: schedule.trim() };
	}
	const fields = schedule.trim().split(/\s+/u);
	if (fields.length !== 5) return undefined;
	const [minute, hour, dayOfMonth, month, dayOfWeek] = fields as [string, string, string, string, string];
	if (dayOfMonth !== "*" || month !== "*" || !/^\d+$/u.test(minute)) return undefined;
	const stepped = /^\*\/(\d+)$/u.exec(hour);
	if (dayOfWeek === "*" && (hour === "*" || stepped)) {
		const step = hour === "*" ? 1 : Number(stepped?.[1]);
		const next = step < 6 ? 6 : step < 12 ? 12 : undefined;
		const expression = next ? `${minute} */${next} * * *` : `${minute} 0 * * *`;
		return {
			expression,
			words: next ? `every ${next} hours` : "once a day",
			before: step === 1 ? "every hour" : `every ${step} hours`,
		};
	}
	if (!/^\d+$/u.test(hour)) return undefined;
	if (dayOfWeek === "*") {
		return { expression: `${minute} ${hour} * * 1`, words: "once a week, on Mondays", before: "every day" };
	}
	const first = /^(\d)(?:[-,]\d)+$/u.exec(dayOfWeek)?.[1];
	if (first !== undefined) {
		return {
			expression: `${minute} ${hour} * * ${first}`,
			words: "once a week",
			before: "several days a week",
		};
	}
	return undefined;
}

// ── Kept beside the queue ──

function proposalsDir(queueDir: string): string {
	return join(queueDir, "workflows", "proposals");
}

export function readWorkflowProposals(queueDir: string, workflow?: string): WorkflowProposal[] {
	const dir = proposalsDir(queueDir);
	if (!existsSync(dir)) return [];
	const proposals: WorkflowProposal[] = [];
	for (const entry of readdirSync(dir)) {
		if (!entry.endsWith(".json")) continue;
		try {
			const value = JSON.parse(readFileSync(join(dir, entry), "utf8")) as WorkflowProposal;
			if (typeof value.id !== "string" || typeof value.workflow !== "string") continue;
			if (workflow === undefined || value.workflow === workflow) proposals.push(value);
		} catch {
			// One that cannot be read is no proposal.
		}
	}
	return proposals.sort((a, b) => b.createdAt - a.createdAt);
}

function writeProposal(queueDir: string, proposal: WorkflowProposal): void {
	if (!/^wp-[\w-]+$/u.test(proposal.id)) throw new Error(`Not a workflow proposal: ${proposal.id}`);
	const dir = proposalsDir(queueDir);
	mkdirSync(dir, { recursive: true });
	const file = join(dir, `${proposal.id}.json`);
	const temp = `${file}.${process.pid}.tmp`;
	writeFileSync(temp, `${JSON.stringify(proposal, null, 2)}\n`);
	renameSync(temp, file);
}

/**
 * The workflow's waiting proposal: the one there is, or a new one when the runs call for a change and none waits.
 * Undefined when nothing waits and nothing is called for.
 */
export function refreshWorkflowProposal(input: {
	queueDir: string;
	repo: string;
	loaded: LoadedWorkflow;
	runs: readonly WorkflowRunView[];
	limits?: WorkflowLimits;
	now?: number;
}): WorkflowProposal | undefined {
	const name = input.loaded.workflow.name;
	const proposals = readWorkflowProposals(input.queueDir, name);
	const waiting = proposals.find((proposal) => proposal.state === "waiting");
	if (waiting) return waiting;
	const since = Math.max(0, ...proposals.map((proposal) => proposal.decidedAt ?? 0));
	const change = proposeChange({
		loaded: input.loaded,
		runs: input.runs,
		since,
		...(input.limits ? { limits: input.limits } : {}),
	});
	if (!change) return undefined;
	const now = input.now ?? Date.now();
	const proposal: WorkflowProposal = {
		id: `wp-${name}-${now.toString(36)}-${randomBytes(2).toString("hex")}`,
		workflow: name,
		repo: input.repo,
		file: input.loaded.file,
		from: input.loaded.sha256,
		text: change.text,
		diff: createTwoFilesPatch(
			input.loaded.file,
			input.loaded.file,
			input.loaded.text,
			change.text,
			"now",
			"proposed",
		),
		line: change.line,
		kind: change.kind,
		evidence: change.evidence,
		createdAt: now,
		state: "waiting",
	};
	writeProposal(input.queueDir, proposal);
	return proposal;
}

function findProposal(queueDir: string, id: string): WorkflowProposal {
	const proposal = readWorkflowProposals(queueDir).find((candidate) => candidate.id === id);
	if (!proposal) throw new Error(`There is no workflow change ${id} here.`);
	if (proposal.state !== "waiting") throw new Error(`That change was ${proposal.state} already.`);
	return proposal;
}

/**
 * Keep: the change is written to the workflow file it was made from, once the result passes every check a workflow
 * file gets, relay.arch's limits included. Refused, changing nothing, when the file changed since.
 */
export function keepWorkflowProposal(
	queueDir: string,
	id: string,
	limits: WorkflowLimits = WORKFLOW_LIMITS,
	now = Date.now(),
): WorkflowProposal {
	const proposal = findProposal(queueDir, id);
	const path = join(proposal.repo, proposal.file);
	const current = existsSync(path) ? readFileSync(path, "utf8") : undefined;
	if (current === undefined || workflowSha256(current) !== proposal.from) {
		throw new Error(
			`${proposal.file} changed since this was proposed, so nothing was applied. Forget it; Relay proposes again from runs of the file as it is now.`,
		);
	}
	parseWorkflow(proposal.text, proposal.file, proposal.workflow, limits);
	const temp = `${path}.${process.pid}.tmp`;
	writeFileSync(temp, proposal.text);
	renameSync(temp, path);
	const kept: WorkflowProposal = { ...proposal, state: "kept", decidedAt: now };
	writeProposal(queueDir, kept);
	return kept;
}

/** Forget: the change is dropped, and the file stays as it is. */
export function forgetWorkflowProposal(queueDir: string, id: string, now = Date.now()): WorkflowProposal {
	const forgotten: WorkflowProposal = { ...findProposal(queueDir, id), state: "forgotten", decidedAt: now };
	writeProposal(queueDir, forgotten);
	return forgotten;
}

function edit(text: string, change: (document: ReturnType<typeof parseDocument>) => void): string {
	const document = parseDocument(text);
	change(document);
	return document.toString();
}

function uniqueTaskId(base: string, taken: readonly string[]): string {
	let id = base;
	for (let suffix = 2; taken.includes(id); suffix++) id = `${base}-${suffix}`;
	return id;
}

function roundUp(value: number, step: number): number {
	return Math.ceil(value / step - 1e-9) * step;
}

function usd(value: number): string {
	return `$${value.toFixed(2).replace(/\.00$/u, "")}`;
}
