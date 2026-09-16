/**
 * Gathers a run report's data (D-44) from the run's event log, the JUnit artifacts beside it, git, and the task sessions
 * through a reader the caller passes in. Numbers come only from those sources. The queue supplies task titles,
 * branches and budgets.
 */

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { commitsBetween, fileChangesBetween } from "../git.js";
import { readPlanRecord } from "../plans.js";
import { ROUTE_ROWS } from "../route.js";
import type { StopReason } from "../supervisor.js";
import type { AttemptOutcome, AttemptRecord, GateResult, Task, TaskEvent } from "../types.js";
import { classifyChange } from "./classify.js";
import { formatUsd, OUTCOME_LABELS, plural, shortCommand, shortTitle, TASK_REPORTS_DIR } from "./format.js";
import { parseJUnit } from "./junit.js";
import type {
	DatedLine,
	LearningEntry,
	ReportAttempt,
	ReportCheck,
	ReportData,
	ReportPlan,
	ReportRoute,
	ReportTask,
	TaskState,
} from "./model.js";

const STOP_REASONS: ReadonlySet<string> = new Set(["drained", "until", "spend_cap", "stopped"]);

export interface LoggedEvent extends TaskEvent {
	ts?: string;
	run?: string;
}

/** The attempt that has just ended, for a report written before its record reaches the log. */
export interface PendingAttempt {
	record: AttemptRecord;
	state: TaskState;
	parkedReason?: string;
}

export interface CollectOptions {
	events: readonly LoggedEvent[];
	/** The run's folder: test artifacts are named relative to it. */
	runDir?: string;
	/** The main checkout, which holds the task branches. */
	repo: string;
	/** The queue's folder, where plans are kept (D-47). */
	queueDir?: string;
	repoName: string;
	fullName?: string;
	runId: string;
	baseBranch: string;
	/** The queue's tasks, for titles, branches and budgets. */
	tasks: readonly Task[];
	startedAt: number;
	finishedAt: number;
	error?: string;
	/** Report on this task alone, as its branch and its pull request carry it. */
	taskId?: string;
	pending?: PendingAttempt;
	readLearning?: (task: Task) => Promise<LearningEntry[]>;
}

/** One JSON line per event; lines that cannot be read are skipped. */
export function parseEventLog(text: string): LoggedEvent[] {
	const events: LoggedEvent[] = [];
	for (const line of text.split("\n")) {
		if (!line.trim()) {
			continue;
		}
		try {
			const value: unknown = JSON.parse(line);
			if (value && typeof value === "object" && typeof (value as { type?: unknown }).type === "string") {
				events.push(value as LoggedEvent);
			}
		} catch {
			// A torn last line from a run that died mid-write.
		}
	}
	return events;
}

export async function collectReport(options: CollectOptions): Promise<ReportData> {
	const { taskId } = options;
	const events = taskId ? options.events.filter((event) => event.taskId === taskId) : options.events;
	const started = options.events.find((event) => event.type === "run.started");
	const finished = options.events.find((event) => event.type === "run.finished");
	const ids = [...new Set(events.flatMap((event) => (typeof event.taskId === "string" ? [event.taskId] : [])))];
	if (taskId && !ids.includes(taskId)) {
		ids.push(taskId);
	}

	const tasks: ReportTask[] = [];
	for (const id of ids) {
		const task = options.tasks.find((candidate) => candidate.id === id);
		if (task) {
			tasks.push(
				await collectTask(
					task,
					events.filter((event) => event.taskId === id),
					options,
				),
			);
		}
	}

	const timeline: DatedLine[] = [
		...(taskId ? [] : options.events.filter((event) => event.type.startsWith("run."))),
		...events.filter((event) => event.taskId !== undefined),
	]
		.filter((event) => event.type !== "attempt.progress")
		.map((event) => ({ at: timeOf(event), text: describeEvent(event) }));
	const pending = taskId ? options.pending : undefined;
	if (taskId && pending) {
		timeline.push({
			at: pending.record.finishedAt,
			text: `${taskId} attempt ${pending.record.attempt} ended: ${OUTCOME_LABELS[pending.record.outcome]}`,
		});
	}
	timeline.sort((left, right) => left.at - right.at);

	const stopReason = text(finished?.stopReason);
	const model = text(started?.model);
	const spendCapUsd = number(started?.spendCapUsd);
	const deciderBudgetUsd = number(started?.deciderBudgetUsd);
	const first = tasks[0];
	const plan = first?.plan;
	const onePlan = plan !== undefined && tasks.every((task) => task.plan?.id === plan.id);
	const seenPlans = new Set<string>();
	for (const task of tasks) {
		if (task.plan && !seenPlans.has(task.plan.id)) {
			seenPlans.add(task.plan.id);
			task.steering.unshift({ at: task.plan.at, text: describePlan(task.plan) });
		}
	}
	return {
		title: taskId
			? (first?.title ?? taskId)
			: onePlan
				? shortTitle(plan.prompt)
				: first
					? `${first.title}${tasks.length > 1 ? ` and ${plural(tasks.length - 1, "more task")}` : ""}`
					: `queue run ${options.runId}`,
		runId: options.runId,
		repo: options.repoName,
		...(options.fullName ? { fullName: options.fullName } : {}),
		base: text(started?.base) ?? options.baseBranch,
		...(taskId && first ? { branch: first.branch } : {}),
		startedAt: options.startedAt,
		finishedAt: options.finishedAt,
		...(model ? { model } : {}),
		...(stopReason && STOP_REASONS.has(stopReason) ? { stopReason: stopReason as StopReason } : {}),
		...(options.error ? { error: options.error } : {}),
		...(spendCapUsd === undefined ? {} : { spendCapUsd }),
		...(deciderBudgetUsd === undefined ? {} : { deciderBudgetUsd }),
		tasks,
		waiting: taskId
			? []
			: options.tasks
					.filter((task) => (task.status === "queued" || task.status === "running") && !ids.includes(task.id))
					.map((task) => ({ id: task.id, title: shortTitle(task.title), status: task.status })),
		timeline,
	};
}

async function collectTask(task: Task, events: readonly LoggedEvent[], options: CollectOptions): Promise<ReportTask> {
	const pending = options.taskId === task.id ? options.pending : undefined;
	const attempts = events.flatMap((event) => (event.type === "attempt.finished" ? attemptOf(event) : []));
	if (pending) {
		attempts.push(attemptFromRecord(pending.record));
	}
	const latest = (type: string) => [...events].reverse().find((event) => event.type === type);
	const started = latest("attempt.started");
	const routed = latest("route.assigned");
	const route = routed ? routeOf(routed) : undefined;
	const model = route?.model ?? text(started?.model);
	const tier = route?.tier ?? text(started?.tier);
	const plan = task.planId && options.queueDir ? await planOf(options.queueDir, task.planId) : undefined;
	const verified = latest("task.verified");
	const parked = latest("task.parked");
	const state: TaskState =
		pending?.state ??
		(verified
			? "verified"
			: parked
				? "parked"
				: options.taskId && (task.status === "verified" || task.status === "parked")
					? task.status
					: "unfinished");
	const base = text(started?.base) ?? options.baseBranch;

	const checks: ReportCheck[] = [];
	for (const event of events) {
		const artifact = text(event.artifact);
		const command = text(event.command);
		if (event.type !== "check.tests" || !artifact || !command) {
			continue;
		}
		const xml = options.runDir ? await readFile(join(options.runDir, artifact), "utf8").catch(() => "") : "";
		checks.push({
			attempt: number(event.attempt) ?? 0,
			command,
			artifact,
			digest: text(event.digest) ?? "",
			tests: parseJUnit(xml),
		});
	}

	const changes = (await fileChangesBetween(options.repo, base, task.branch).catch(() => []))
		.filter((change) => !change.path.startsWith(`${TASK_REPORTS_DIR}/`))
		.map((change) => ({ ...change, ...classifyChange(change.path) }));
	const commits = await commitsBetween(options.repo, base, task.branch).catch(() => []);
	const steering = events.flatMap(steeringOf);
	if (pending && (pending.record.outcome === "blocked" || pending.record.outcome === "stuck")) {
		steering.push({
			at: pending.record.finishedAt,
			text: `${pending.record.outcome === "blocked" ? "the agent wrote BLOCKED.md" : "the session was stuck"}, and the task was parked: ${pending.parkedReason ?? "no reason recorded"}`,
		});
	}
	const learning = (await options.readLearning?.(task).catch(() => [])) ?? [];
	const outcome = attempts.at(-1)?.outcome;
	const parkedReason =
		pending?.parkedReason ?? text(parked?.reason) ?? (state === "parked" ? task.parkedReason : undefined);
	const pullRequest = text(verified?.pullRequest);
	const publishError = text(verified?.publishError);
	return {
		id: task.id,
		title: shortTitle(task.title),
		branch: task.branch,
		base,
		source: task.source,
		...(model ? { model } : {}),
		...(tier ? { tier } : {}),
		...(route ? { route } : {}),
		...(plan ? { plan } : {}),
		state,
		...(outcome ? { outcome } : {}),
		...(parkedReason ? { parkedReason } : {}),
		...(pullRequest ? { pullRequest } : {}),
		...(publishError ? { publishError } : {}),
		budgets: { ...task.budgets },
		attempts,
		checks,
		changes,
		commits,
		steering,
		learning,
	};
}

function attemptOf(event: LoggedEvent): ReportAttempt[] {
	const attempt = number(event.attempt);
	const outcome = text(event.outcome);
	if (attempt === undefined || !outcome || !(outcome in OUTCOME_LABELS)) {
		return [];
	}
	const turns = number(event.turns);
	const costUsd = number(event.costUsd);
	const commit = text(event.commit);
	const failingCommand = text(event.failingCommand);
	const detail = text(event.detail);
	const budget = budgetOf(event.budget);
	return [
		{
			attempt,
			outcome: outcome as AttemptOutcome,
			startedAt: number(event.startedAt) ?? 0,
			finishedAt: number(event.finishedAt) ?? 0,
			...(turns === undefined ? {} : { turns }),
			...(costUsd === undefined ? {} : { costUsd }),
			...(commit ? { commit } : {}),
			...(failingCommand ? { failingCommand } : {}),
			...(detail ? { detail } : {}),
			...(budget ? { budget } : {}),
			gates: gatesOf(event.gates),
		},
	];
}

function attemptFromRecord(record: AttemptRecord): ReportAttempt {
	return {
		attempt: record.attempt,
		outcome: record.outcome,
		startedAt: record.startedAt,
		finishedAt: record.finishedAt,
		...(record.turns === undefined ? {} : { turns: record.turns }),
		...(record.costUsd === undefined ? {} : { costUsd: record.costUsd }),
		...(record.commit ? { commit: record.commit } : {}),
		...(record.failingCommand ? { failingCommand: record.failingCommand } : {}),
		...(record.detail ? { detail: record.detail } : {}),
		...(record.budget ? { budget: record.budget } : {}),
		gates: record.gates ?? [],
	};
}

function steeringOf(event: LoggedEvent): DatedLine[] {
	const at = timeOf(event);
	switch (event.type) {
		case "route.assigned": {
			const route = routeOf(event);
			return route ? [{ at, text: describeRoute(route) }] : [];
		}
		case "attempt.stuck":
			return [
				{ at, text: `looked stuck at turn ${number(event.turn) ?? "?"}: ${text(event.detail) ?? "no detail"}` },
			];
		case "attempt.viability": {
			const nextStep = text(event.nextStep);
			return [
				{
					at,
					text: `its model was asked whether the task can still be finished and said ${event.viable === true ? "yes" : "no"}: ${text(event.reason) ?? "no reason given"}${nextStep ? ` Suggested next step: ${nextStep}` : ""}`,
				},
			];
		}
		case "attempt.handoff":
			return [{ at, text: "a fresh session took over, starting from a handoff note" }];
		case "task.parked": {
			const outcome = text(event.outcome);
			if (outcome === "blocked") {
				return [{ at, text: `the agent wrote BLOCKED.md, and the task was parked: ${text(event.reason) ?? ""}` }];
			}
			return outcome === "stuck" ? [{ at, text: `the task was parked as stuck: ${text(event.reason) ?? ""}` }] : [];
		}
		default:
			return [];
	}
}

function routeOf(event: LoggedEvent): ReportRoute | undefined {
	const tier = text(event.tier);
	const model = text(event.model);
	if (!tier || !model) {
		return undefined;
	}
	const suggested = text(event.suggested);
	const skipped = text(event.skipped);
	const note = text(event.note);
	return {
		at: timeOf(event),
		tier,
		model,
		decider: text(event.decider) ?? "the Decider",
		row: text(event.row) ?? ROUTE_ROWS.default,
		...(suggested ? { suggested } : {}),
		reviewAtDone: event.reviewAtDone === true,
		costUsd: number(event.costUsd) ?? 0,
		...(skipped ? { skipped } : {}),
		...(note ? { note } : {}),
	};
}

function describeRoute(route: ReportRoute): string {
	const cost = route.costUsd > 0 ? `; asking ${route.decider} cost ${formatUsd(route.costUsd)}` : "";
	return `routed to the ${route.tier} tier, ${route.model}: ${routeReason(route)}${cost}`;
}

function routeReason(route: ReportRoute): string {
	switch (route.row) {
		case ROUTE_ROWS.decider:
			return "no table row matched, so it took the Decider's suggestion";
		case ROUTE_ROWS.default:
			return "no table row matched, and the Decider suggested no tier";
		case ROUTE_ROWS.unprofiled:
			if (route.skipped === "one_model") {
				return "every tier is the same model, so the Decider was not asked about it";
			}
			if (route.skipped === "budget") {
				return "the Decider budget was used up, so the Decider was not asked about it";
			}
			return `the Decider's answer could not be used${route.note ? ` (${route.note})` : ""}`;
		default:
			return `table row ${route.row}${route.suggested && route.suggested !== route.tier ? `, over the Decider's suggestion of ${route.suggested}` : ""}`;
	}
}

async function planOf(queueDir: string, planId: string): Promise<ReportPlan | undefined> {
	const record = await readPlanRecord(queueDir, planId);
	return record
		? {
				id: record.id,
				at: record.createdAt,
				prompt: record.prompt,
				decider: record.decider,
				costUsd: record.costUsd,
				taskIds: record.taskIds,
			}
		: undefined;
}

function describePlan(plan: ReportPlan): string {
	return `planned before this run, on ${new Date(plan.at).toISOString().slice(0, 10)}, by ${plan.decider}: ${plan.taskIds.join(", ")} from the prompt "${shortTitle(plan.prompt)}", for ${formatUsd(plan.costUsd)}`;
}

function describeEvent(event: LoggedEvent): string {
	const task = text(event.taskId) ?? "";
	switch (event.type) {
		case "run.started":
			return `run started with ${text(event.model) ?? "the default model"} on ${text(event.base) ?? "the base branch"}`;
		case "run.finished":
			return `run finished: ${number(event.verified) ?? 0} verified, ${number(event.parked) ?? 0} parked, ${number(event.retried) ?? 0} retried, ${formatUsd(number(event.costUsd) ?? 0)} spent`;
		case "route.assigned":
			return `${task} routed to the ${text(event.tier) ?? "?"} tier, ${text(event.model) ?? "an unnamed model"}`;
		case "attempt.started":
			return `${task} attempt ${number(event.attempt) ?? "?"} started on ${text(event.branch) ?? "its branch"}`;
		case "attempt.finished": {
			const outcome = text(event.outcome);
			const turns = number(event.turns);
			const cost = number(event.costUsd);
			return `${task} attempt ${number(event.attempt) ?? "?"} ended: ${outcome && outcome in OUTCOME_LABELS ? OUTCOME_LABELS[outcome as AttemptOutcome] : "unknown"}${turns === undefined ? "" : `, ${plural(turns, "turn")}`}${cost === undefined ? "" : `, ${formatUsd(cost)}`}`;
		}
		case "check.tests": {
			const tests = number(event.tests) ?? 0;
			const failed = number(event.failed) ?? 0;
			const skipped = number(event.skipped) ?? 0;
			return `${task} tests from \`${shortCommand(text(event.command) ?? "a gate")}\`: ${tests - failed - skipped} pass, ${failed} fail, ${skipped} skipped`;
		}
		case "task.verified":
			return `${task} verified${text(event.pullRequest) ? `: ${text(event.pullRequest)}` : ""}`;
		case "task.parked":
			return `${task} parked: ${text(event.reason) ?? "no reason recorded"}`;
		case "task.retry":
			return `${task} gets another attempt`;
		case "task.interrupted":
			return `${task} interrupted, back in the queue`;
		case "task.requeued":
			return `${task} back in the queue: ${text(event.reason) ?? "a previous run stopped"}`;
		case "attempt.stuck":
			return `${task} looked stuck: ${text(event.detail) ?? "no detail"}`;
		case "attempt.viability":
			return `${task} its model said the task ${event.viable === true ? "can" : "cannot"} still be finished`;
		case "attempt.handoff":
			return `${task} started a fresh session`;
		default:
			return `${task ? `${task} ` : ""}${event.type}`;
	}
}

function timeOf(event: LoggedEvent): number {
	const at = Date.parse(event.ts ?? "");
	return Number.isFinite(at) ? at : 0;
}

function gatesOf(value: unknown): GateResult[] {
	if (!Array.isArray(value)) {
		return [];
	}
	return value.flatMap((item: unknown) => {
		if (!item || typeof item !== "object") {
			return [];
		}
		const gate = item as Record<string, unknown>;
		const command = text(gate.command);
		if (!command) {
			return [];
		}
		const exitCode = number(gate.exitCode);
		return [
			{
				command,
				exitCode: exitCode ?? null,
				timedOut: gate.timedOut === true,
				durationMs: number(gate.durationMs) ?? 0,
			},
		];
	});
}

function budgetOf(value: unknown): ReportAttempt["budget"] {
	return value === "turns" || value === "spend" || value === "time" ? value : undefined;
}

function text(value: unknown): string | undefined {
	return typeof value === "string" && value ? value : undefined;
}

function number(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}
