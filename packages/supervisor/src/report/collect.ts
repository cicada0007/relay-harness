/**
 * Gathers a run report's data (D-44) from the run's event log, the JUnit artifacts beside it, git, and the task sessions
 * through a reader the caller passes in. Numbers come only from those sources. The queue supplies task titles,
 * branches and budgets.
 */

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { adaptationReasons } from "../adaptation.js";
import { loadBlueprintWithWarnings } from "../blueprint.js";
import { commitsBetween, fileChangesBetween } from "../git.js";
import { readPlanRecord } from "../plans.js";
import { ROUTE_ROWS } from "../route.js";
import { branchPassOf, failingOnBaseGates, readSetupRecord } from "../setup.js";
import { commandToFix } from "../store.js";
import type { StopReason } from "../supervisor.js";
import type { AttemptOutcome, AttemptRecord, GateResult, Task, TaskEvent } from "../types.js";
import { andList } from "../words.js";
import { classifyChange } from "./classify.js";
import {
	endSentence,
	formatDuration,
	formatUsd,
	OUTCOME_LABELS,
	plural,
	shortCommand,
	shortTitle,
	TASK_REPORTS_DIR,
} from "./format.js";
import { parseJUnit } from "./junit.js";
import type {
	DatedLine,
	LearningEntry,
	NotGate,
	ReportArm,
	ReportArms,
	ReportArtifact,
	ReportAttempt,
	ReportCheck,
	ReportConsult,
	ReportData,
	ReportFallback,
	ReportFix,
	ReportPlan,
	ReportReview,
	ReportRoute,
	ReportSandbox,
	ReportTask,
	TaskState,
} from "./model.js";

const STOP_REASONS: ReadonlySet<string> = new Set([
	"drained",
	"until",
	"spend_cap",
	"stopped",
	"provider_limit",
	"paused",
	"ceiling",
]);

/** How much of a consult's question or direction the report quotes. */
const MAX_CONSULT_TEXT_CHARS = 400;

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
	/** Name each task's pinned release (D-88): only while the pinning is enforced. */
	showRelease?: boolean;
	/** Say how the adapter fitted each task (D-92): only while the adapter is on. */
	showAdaptation?: boolean;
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

	// Decisions the run made for every task, such as replacing a refused Decider (D-61). Only a run report shows them.
	const runSteering: DatedLine[] = taskId
		? []
		: options.events.flatMap((event) => (event.taskId === undefined ? steeringOf(event) : []));
	const timeline: DatedLine[] = [
		...(taskId
			? []
			: options.events.filter(
					(event) =>
						event.type.startsWith("run.") ||
						(event.taskId === undefined && (event.type === "review.final" || event.type === "decider.replaced")),
				)),
		...events.filter((event) => event.taskId !== undefined),
	]
		// DASH-11: `attempt.session` names a session file on this machine, which a report on the branch never shows.
		.filter((event) => !["attempt.progress", "attempt.session", "check.artifact", "quota.tick"].includes(event.type))
		.map((event) => ({ at: timeOf(event), text: describeEvent(event) }));
	const pending = taskId ? options.pending : undefined;
	if (taskId && pending) {
		timeline.push({
			at: pending.record.finishedAt,
			text: `${taskId} try ${pending.record.attempt} ended: ${endedWord(pending.record.outcome)}`,
		});
	}
	timeline.sort((left, right) => left.at - right.at);

	const stopReason = text(finished?.stopReason);
	const providerLimit = providerLimitOf(finished?.providerLimit);
	const ceiling = text(finished?.ceiling);
	const model = text(started?.model);
	const newModels = newModelsOf(started?.modelWatch);
	const client = taskId ? [] : clientOf(started?.client);
	const spendCapUsd = number(started?.spendCapUsd);
	const deciderBudgetUsd = number(started?.deciderBudgetUsd);
	const runReview = taskId
		? undefined
		: reviewOf(
				[...options.events].reverse().find((event) => event.type === "review.final" && event.taskId === undefined),
			);
	const notGates = options.queueDir ? await notGatesHere(options.repo, options.queueDir, options.tasks) : [];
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
		...(providerLimit ? { providerLimit } : {}),
		...(ceiling ? { ceiling } : {}),
		...(spendCapUsd === undefined ? {} : { spendCapUsd }),
		...(deciderBudgetUsd === undefined ? {} : { deciderBudgetUsd }),
		...(runReview ? { review: runReview } : {}),
		...(runSteering.length > 0 ? { steering: runSteering } : {}),
		tasks,
		...(notGates.length > 0 ? { notGates } : {}),
		waiting: taskId
			? []
			: options.tasks
					.filter((task) => (task.status === "queued" || task.status === "running") && !ids.includes(task.id))
					.map((task) => ({ id: task.id, title: shortTitle(task.title), status: task.status })),
		timeline,
		...(newModels.length > 0 ? { newModels } : {}),
		...(client.length > 0 ? { client } : {}),
	};
}

/** What `run.started` says went into the run's sessions of what Relay knows about the person (D-96). */
function clientOf(value: unknown): string[] {
	const used = typeof value === "object" && value !== null ? (value as { used?: unknown }).used : undefined;
	return stringsOf(used);
}

function stringsOf(value: unknown): string[] {
	return Array.isArray(value)
		? value
				.filter((line): line is string => typeof line === "string" && line.trim().length > 0)
				.map((line) => line.replace(/\s+/gu, " ").trim().slice(0, 160))
				.slice(0, 12)
		: [];
}

/** The models `run.started` says wait for the exam (D-93), written only while model watch is on. */
function newModelsOf(value: unknown): string[] {
	const waiting = typeof value === "object" && value !== null ? (value as { waiting?: unknown }).waiting : undefined;
	return Array.isArray(waiting)
		? waiting.filter((name): name is string => typeof name === "string" && name.includes("/")).slice(0, 20)
		: [];
}

/**
 * THE BLUEPRINT'S COMMANDS THIS MACHINE DID NOT USE (REPO-03).
 *
 * A command that is new or changed since setup is a gate only once it has passed here, so a teammate's test command
 * that fails on this machine is left out, and every task is verified without it; setup's ten-minute guard can put a
 * build off the same way. The run log says so as it happens. The report must say it too — the run's and each task's,
 * which travels with the pull request — because it is the one way "verified" here means less than the file says.
 *
 * REPO-06: a command setup left out of the file is listed too while a task is queued to fix it, or once it passed on
 * such a task's branch, because then there is something to do about it: the task to run, or its branch to merge.
 */
async function notGatesHere(repo: string, queueDir: string, tasks: readonly Task[]): Promise<NotGate[]> {
	const [record, parsed] = await Promise.all([
		readSetupRecord(queueDir),
		loadBlueprintWithWarnings(repo).catch(() => undefined),
	]);
	if (record === undefined || parsed === undefined) {
		return [];
	}
	const inFile = (entry: { field: NotGate["field"]; command: string }) =>
		parsed.blueprint[entry.field].includes(entry.command);
	const queuedFix = (entry: { field: NotGate["field"]; command: string }) =>
		tasks.find((task) => {
			const fixes = task.status === "queued" ? commandToFix(task.fixes) : undefined;
			return fixes?.field === entry.field && fixes.command === entry.command;
		});
	// D-121: with no command passing on the base, a test command whose tests fail there is every task's check.
	const failingGates = failingOnBaseGates(parsed.blueprint, record);
	return [
		...record.unverified.flatMap((entry): NotGate[] => {
			const listed = inFile(entry);
			if (listed && entry.field === "test" && failingGates.includes(entry.command)) {
				return [
					{
						field: entry.field,
						command: entry.command,
						reason: entry.reason,
						kind: "failing_on_base",
						...(record.base ? { base: record.base } : {}),
					},
				];
			}
			const pass = branchPassOf(entry);
			const fix = queuedFix(entry);
			if (!listed && !pass && !fix) {
				return [];
			}
			return [
				{
					field: entry.field,
					command: entry.command,
					reason: entry.reason,
					kind: listed ? "failed" : "left_out",
					...(record.base ? { base: record.base } : {}),
					...(fix ? { fix: { id: fix.id, title: shortTitle(fix.title) } } : {}),
					...(pass ? { passedOn: { task: pass.task, branch: pass.branch } } : {}),
				},
			];
		}),
		...record.notYetVerified
			.filter((entry) => !inFile(entry))
			.map((entry) => ({
				field: entry.field,
				command: entry.command,
				reason: entry.reason,
				kind: "deferred" as const,
			})),
	];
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
	// D-92: a task the adapter moved works on the adapter's tier and model, not the table's.
	const adapted = latest("task.adapted");
	const model = text(adapted?.model) ?? route?.model ?? text(started?.model);
	const tier = text(adapted?.tier) ?? route?.tier ?? text(started?.tier);
	const plan = task.planId && options.queueDir ? await planOf(options.queueDir, task.planId) : undefined;
	const review = reviewOf(latest("review.final"));
	const classified = new Map((review?.changes ?? []).map((change) => [change.path, change]));
	const verified = latest("task.verified");
	const parked = latest("task.parked");
	const cancelled = latest("task.cancelled");
	const state: TaskState =
		pending?.state ??
		(verified
			? "verified"
			: parked
				? "parked"
				: cancelled || task.status === "removed"
					? "removed"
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
			...(event.where && typeof event.where === "string" ? { where: event.where } : {}),
		});
	}

	const artifacts: ReportArtifact[] = events.flatMap((event) => {
		const digest = text(event.digest);
		const artifact = text(event.artifact);
		const command = text(event.command);
		const kind = text(event.kind);
		const path = text(event.path);
		return event.type === "check.artifact" && digest && artifact && command && kind && path
			? [
					{
						attempt: number(event.attempt) ?? 0,
						command,
						kind,
						path,
						digest,
						artifact,
						bytes: number(event.bytes) ?? 0,
					},
				]
			: [];
	});
	const sandboxes: ReportSandbox[] = events.flatMap((event) => {
		const id = text(event.sandboxId);
		return event.type === "check.sandbox" && id
			? [
					{
						at: timeOf(event),
						attempt: number(event.attempt) ?? 0,
						id,
						template: text(event.template) ?? "",
						minutes: number(event.minutes) ?? 0,
					},
				]
			: [];
	});
	// D-89: what the task's E2B sandboxes cost, its attempts' own and its checks', when they ran in the person's account.
	// D-98's amendment: an attempt worked at once with others has its sandbox in its spend already, and says so.
	const e2bTotal = events.reduce(
		(total, event) => {
			const usd = number(event.usd);
			if (usd === undefined || (event.type !== "attempt.sandbox" && event.type !== "check.sandbox")) return total;
			const seconds =
				event.type === "attempt.sandbox" ? (number(event.seconds) ?? 0) : (number(event.minutes) ?? 0) * 60;
			return {
				seconds: total.seconds + seconds,
				usd: total.usd + usd,
				inSpendUsd: total.inSpendUsd + (event.inSpend === true ? usd : 0),
			};
		},
		{ seconds: 0, usd: 0, inSpendUsd: 0 },
	);
	const e2b = {
		seconds: e2bTotal.seconds,
		usd: e2bTotal.usd,
		...(e2bTotal.inSpendUsd > 0 ? { inSpendUsd: e2bTotal.inSpendUsd } : {}),
	};
	const arms = armsOf(latest("meta.pick"));
	const fallbacks: ReportFallback[] = events.flatMap((event) =>
		event.type === "check.fallback"
			? [
					{
						at: timeOf(event),
						attempt: number(event.attempt) ?? 0,
						reason: text(event.reason) ?? "no reason recorded",
						quotaExhausted: event.quotaExhausted === true,
					},
				]
			: [],
	);

	const changes = (await fileChangesBetween(options.repo, base, task.branch).catch(() => []))
		.filter((change) => !change.path.startsWith(`${TASK_REPORTS_DIR}/`))
		.map((change) => {
			const decided = classified.get(change.path);
			return decided
				? { ...change, major: decided.major, reason: decided.reason.replace(/(?<!\.)\.$/u, ""), byDecider: true }
				: { ...change, ...classifyChange(change.path) };
		});
	const commits = await commitsBetween(options.repo, base, task.branch).catch(() => []);
	const steering = events.flatMap(steeringOf);
	const consults = consultsOf(events, pending?.record);
	steering.push(...consults.map((consult) => ({ at: consult.at, text: describeConsult(consult) })));
	if (pending && (pending.record.outcome === "blocked" || pending.record.outcome === "stuck")) {
		steering.push({
			at: pending.record.finishedAt,
			text: `${pending.record.outcome === "blocked" ? "the agent wrote BLOCKED.md, and the task needs you" : "the session was stuck, and the task stopped"}: ${pending.parkedReason ?? "no reason recorded"}`,
		});
	}
	const learning = (await options.readLearning?.(task).catch(() => [])) ?? [];
	const outcome = attempts.at(-1)?.outcome;
	const parkedReason =
		pending?.parkedReason ?? text(parked?.reason) ?? (state === "parked" ? task.parkedReason : undefined);
	const removedReason =
		state !== "removed"
			? undefined
			: (task.removedReason ?? (cancelled ? describeCancel(text(cancelled.note)) : undefined));
	const pullRequest = text(verified?.pullRequest);
	const publishError = text(verified?.publishError);
	const fix = fixOf(latest("fix.tried"));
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
		...(review ? { review } : {}),
		...(consults.length > 0 ? { consults } : {}),
		...(artifacts.length > 0 ? { artifacts } : {}),
		...(sandboxes.length > 0 ? { sandboxes } : {}),
		...(fallbacks.length > 0 ? { fallbacks } : {}),
		...(e2b.usd > 0 || e2b.seconds > 0 ? { e2b } : {}),
		...(arms ? { arms } : {}),
		...(fix ? { fix } : {}),
		state,
		...(outcome ? { outcome } : {}),
		...(parkedReason ? { parkedReason } : {}),
		...(removedReason ? { removedReason } : {}),
		...(pullRequest ? { pullRequest } : {}),
		...(publishError ? { publishError } : {}),
		budgets: { ...task.budgets },
		attempts,
		checks,
		changes,
		commits,
		steering,
		learning,
		...(options.showRelease && task.release
			? {
					release: {
						version: task.release.version,
						build: task.release.build,
						...(task.release.arch ? { arch: { ...task.release.arch } } : {}),
						lessons: task.release.lessons.count,
						lessonsHash: task.release.lessons.hash,
					},
				}
			: {}),
		...(options.showAdaptation && task.adaptation ? { adaptation: adaptationReasons(task.adaptation) } : {}),
		// D-97: the saved workflow whose run made it.
		...(typeof task.workflow?.name === "string" && typeof task.workflow.run === "string"
			? { workflow: { name: task.workflow.name, run: task.workflow.run } }
			: {}),
	};
}

const FIX_OUTCOMES: ReadonlySet<string> = new Set(["passed", "failed", "timed out", "not tried"]);

/** A `fix.tried` event (REPO-06): how the command a verified task was chosen to fix went on its branch. */
function fixOf(event: LoggedEvent | undefined): ReportFix | undefined {
	const field = text(event?.field);
	const command = text(event?.command);
	const branch = text(event?.branch);
	const outcome = text(event?.outcome);
	if (!field || !command || !branch || !outcome || !FIX_OUTCOMES.has(outcome)) {
		return undefined;
	}
	const detail = text(event?.detail);
	return { field, command, branch, outcome: outcome as ReportFix["outcome"], ...(detail ? { detail } : {}) };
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

/** A `meta.pick` event's rows (D-98): each attempt worked at once, in the words the meta-harness gave it. */
function armsOf(event: LoggedEvent | undefined): ReportArms | undefined {
	if (!event || !Array.isArray(event.attempts)) return undefined;
	const rows: ReportArm[] = [];
	for (const entry of event.attempts as unknown[]) {
		if (!entry || typeof entry !== "object") continue;
		const row = entry as Record<string, unknown>;
		const words = row.words && typeof row.words === "object" ? (row.words as Record<string, unknown>) : undefined;
		const arm = text(row.arm);
		if (!arm || !words) continue;
		const word = (name: string) => text(words[name]) ?? "–";
		rows.push({
			arm,
			picked: row.picked === true,
			words: {
				harness: word("harness"),
				model: word("model"),
				strategy: word("strategy"),
				where: word("where"),
				ending: word("ending"),
				cost: word("cost"),
				time: word("time"),
			},
		});
	}
	const kept = text(event.kept);
	return rows.length > 0
		? {
				attempt: number(event.attempt) ?? 1,
				rows,
				...(kept ? { kept } : {}),
				...(event.inTurn === true ? { inTurn: true } : {}),
			}
		: undefined;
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

/**
 * How a try ended, in the words the TUI uses (TUI craft spec §6): "done" for one whose checks passed, "needs you" for one
 * whose agent asked for something only a person can give; the other endings as the report names them.
 */
function endedWord(outcome: AttemptOutcome): string {
	if (outcome === "verified") return "done";
	if (outcome === "blocked") return "needs you";
	return OUTCOME_LABELS[outcome];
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
		case "decider.replaced":
			return [{ at, text: describeReplacement(event) }];
		case "control.applied": {
			// A resume that called off no pause changed nothing the attempt did, so it is not steering.
			if (text(event.action) === "resume" && event.cleared !== true) {
				return [];
			}
			const line = describeControl(event);
			return line ? [{ at, text: line }] : [];
		}
		case "request.check": {
			// D-75: a check that found nothing, or could not be used, changed nothing the attempt did.
			const unmet = unmetOf(event);
			return unmet.length > 0
				? [
						{
							at,
							text: `checked against the request at turn ${number(event.turn) ?? "?"}, and sent back for ${plural(unmet.length, "detail")} it may not meet: ${unmet.map((detail) => `"${detail.length > 160 ? `${detail.slice(0, 157)}...` : detail}"`).join("; ")}`,
						},
					]
				: [];
		}
		case "task.rebased":
			return [
				{
					at,
					text: `built on ${upstreamWords(event.dependsOn) ?? "the base branch"} instead of ${text(event.passedOver) ?? "its upstream"}, which stopped`,
				},
			];
		case "task.retry":
			return text(event.outcome) === "blocked"
				? [
						{
							at,
							text: "the agent wrote BLOCKED.md; its note went to a second try, told what BLOCKED.md is for",
						},
					]
				: [];
		case "task.parked": {
			const outcome = text(event.outcome);
			if (outcome === "blocked") {
				return [{ at, text: `the agent wrote BLOCKED.md, and the task needs you: ${text(event.reason) ?? ""}` }];
			}
			return outcome === "stuck" ? [{ at, text: `the task stopped as stuck: ${text(event.reason) ?? ""}` }] : [];
		}
		default:
			return [];
	}
}

/** A `review.final` event (D-49), or undefined. */
function reviewOf(event: LoggedEvent | undefined): ReportReview | undefined {
	if (!event) {
		return undefined;
	}
	const summary = text(event.summary);
	const decider = text(event.decider);
	const skipped = text(event.skipped);
	const note = text(event.note);
	const changes = Array.isArray(event.changes)
		? event.changes.flatMap((change: unknown) => {
				if (typeof change !== "object" || change === null) return [];
				const { path, major, reason } = change as Record<string, unknown>;
				return typeof path === "string" && typeof major === "boolean"
					? [{ path, major, reason: typeof reason === "string" ? reason : "" }]
					: [];
			})
		: [];
	const needsYou = Array.isArray(event.needsYou)
		? event.needsYou.filter((item: unknown): item is string => typeof item === "string")
		: [];
	return {
		at: timeOf(event),
		...(summary ? { summary } : {}),
		...(decider ? { decider } : {}),
		needsYou,
		changes,
		costUsd: number(event.costUsd) ?? 0,
		...(skipped ? { skipped } : {}),
		...(note ? { note } : {}),
	};
}

/**
 * Each consult of the Decider in a task's events (D-48): what set it off, the direction it gave, and what came next. The
 * attempt that has just ended has no `attempt.finished` yet, so its outcome comes from `pending`.
 */
function consultsOf(events: readonly LoggedEvent[], pending: AttemptRecord | undefined): ReportConsult[] {
	const consults: ReportConsult[] = [];
	events.forEach((event, index) => {
		if (event.type !== "consult.request") {
			return;
		}
		const reason = text(event.reason) ?? "unknown";
		const attempt = number(event.attempt) ?? 0;
		const sameAttempt = (candidate: LoggedEvent) => (number(candidate.attempt) ?? 0) === attempt;
		const later = events.slice(index + 1);
		const nextRequest = later.findIndex(
			(candidate) => candidate.type === "consult.request" && sameAttempt(candidate),
		);
		const window = nextRequest < 0 ? later : later.slice(0, nextRequest);
		const skipped = text(event.skipped);
		const answer = skipped
			? undefined
			: window.find((candidate) => candidate.type === "consult.direction" && sameAttempt(candidate));
		const finished = later.find((candidate) => candidate.type === "attempt.finished" && sameAttempt(candidate));
		const outcome = text(finished?.outcome) ?? (pending?.attempt === attempt ? pending.outcome : undefined);
		const after =
			nextRequest >= 0
				? "then the Decider was consulted again"
				: outcome
					? `then the try ended ${outcome in OUTCOME_LABELS ? endedWord(outcome as AttemptOutcome) : outcome}`
					: undefined;
		const detail = text(event.detail);
		const direction = text(answer?.direction);
		const instructions = text(answer?.instructions);
		const decider = text(answer?.decider);
		const note = text(answer?.note);
		consults.push({
			at: timeOf(event),
			attempt,
			reason,
			...(detail ? { detail } : {}),
			...(direction ? { direction } : {}),
			...(instructions ? { instructions } : {}),
			...(decider ? { decider } : {}),
			costUsd: number(answer?.costUsd) ?? 0,
			...(skipped ? { skipped } : {}),
			...(note ? { note } : {}),
			...(after ? { after } : {}),
		});
	});
	return consults;
}

/** "The worker claimed done. Decider ($0.01): carry on. Then the try ended done." */
function describeConsult(consult: ReportConsult): string {
	const parts = [consultCause(consult), consultAnswer(consult)];
	if (consult.after) {
		parts.push(`${consult.after.charAt(0).toUpperCase()}${consult.after.slice(1)}`);
	}
	const sentences = parts.map((part) => (/[.!?]["”]?$/u.test(part) ? part : endSentence(part))).join(" ");
	return sentences.charAt(0).toUpperCase() + sentences.slice(1);
}

function consultCause(consult: ReportConsult): string {
	const detail = consult.detail ? cut(consult.detail.replace(/\s+/gu, " "), MAX_CONSULT_TEXT_CHARS) : undefined;
	switch (consult.reason) {
		case "design_choice":
			return detail ? `the worker had a design question: "${detail}"` : "the worker had a design question";
		case "stuck":
			return `the session looked stuck${detail ? ` (${detail})` : ""}`;
		case "check_failed_twice":
			return `${detail ? `\`${detail}\`` : "a check"} failed twice`;
		case "diff_size":
			return `the diff grew past twice the expected size${detail ? ` (${detail})` : ""}`;
		case "claimed_done":
			return "the worker claimed done";
		default:
			return `the Decider was consulted (${consult.reason})`;
	}
}

function consultAnswer(consult: ReportConsult): string {
	if (consult.skipped === "budget") {
		return "The Decider was not asked, because its budget was used up";
	}
	if (consult.skipped) {
		return `The Decider was not asked (${consult.skipped})`;
	}
	const instructions = consult.instructions
		? cut(consult.instructions.replace(/\s+/gu, " "), MAX_CONSULT_TEXT_CHARS)
		: "";
	const cost = consult.costUsd > 0 ? ` (${formatUsd(consult.costUsd)})` : "";
	switch (consult.direction) {
		case "continue":
			return `Decider${cost}: carry on${instructions ? `. ${instructions}` : ""}`;
		case "change_approach":
			return `Decider${cost}: change approach. ${instructions}`;
		case "split":
			return `Decider${cost}: split the task. ${instructions}`;
		case "escalate":
			return `Decider${cost}: a person must decide. ${instructions}`;
		default:
			return `The Decider gave no usable direction${consult.note ? ` (${consult.note})` : ""}${cost}`;
	}
}

function cut(value: string, max: number): string {
	return value.length > max ? `${value.slice(0, max - 3)}...` : value;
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
				...(record.followed && record.followed.length > 0 ? { followed: stringsOf(record.followed) } : {}),
			}
		: undefined;
}

function providerLimitOf(value: unknown): ReportData["providerLimit"] {
	if (!value || typeof value !== "object") {
		return undefined;
	}
	const limit = value as Record<string, unknown>;
	const message = text(limit.message);
	const retryAt = number(limit.retryAt);
	const what = text(limit.what);
	const nextStep = text(limit.nextStep);
	return message
		? {
				message,
				...(retryAt === undefined ? {} : { retryAt }),
				...(what ? { what } : {}),
				...(nextStep ? { nextStep } : {}),
			}
		: undefined;
}

function describeCancel(note: string | undefined): string {
	return note ? `cancelled by a person: ${note}` : "cancelled by a person";
}

/** A command a person sent the run through the control channel, as the run applied it. */
function describeControl(event: LoggedEvent): string | undefined {
	switch (text(event.action)) {
		case "message":
			return `a person told the session: "${cut((text(event.text) ?? "").replace(/\s+/gu, " "), MAX_CONSULT_TEXT_CHARS)}"`;
		case "budget": {
			const turns = number(event.turns);
			const usd = number(event.usd);
			const set = [
				turns === undefined ? "" : `${plural(turns, "turn")}`,
				usd === undefined ? "" : `${formatUsd(usd)} of spend`,
			].filter(Boolean);
			return set.length > 0 ? `a person set the attempt's budget to ${set.join(" and ")}` : undefined;
		}
		case "cancel":
			return `a person cancelled the attempt${text(event.note) ? `: ${text(event.note)}` : ""}`;
		case "pause":
			if (event.atStart === true) {
				return `a person paused the attempt, which stopped before its session made a model call${text(event.reason) ? `: ${text(event.reason)}` : ""}`;
			}
			return `a person paused the attempt, which stopped at the end of turn ${number(event.turn) ?? "?"}${text(event.reason) ? `: ${text(event.reason)}` : ""}`;
		case "resume":
			return event.cleared === true
				? "a person resumed the queue before the attempt reached the end of its turn, so it went on"
				: "a person resumed the queue";
		default:
			return undefined;
	}
}

/** A `decider.replaced` event (D-61): the provider refused the Decider's model, and the next team model took over. */
function describeReplacement(event: LoggedEvent): string {
	const reason = text(event.reason);
	return `the provider refused the Decider's model ${text(event.from) ?? "?"}, so ${text(event.to) ?? "?"} was the Decider from then on${reason ? `. The provider said: ${cut(reason.replace(/\s+/gu, " "), MAX_CONSULT_TEXT_CHARS)}` : ""}`;
}

function describePlan(plan: ReportPlan): string {
	return `planned before this run, on ${new Date(plan.at).toISOString().slice(0, 10)}, by ${plan.decider}: ${plan.taskIds.join(", ")} from the prompt "${shortTitle(plan.prompt)}", for ${formatUsd(plan.costUsd)}`;
}

function describeEvent(event: LoggedEvent): string {
	const task = text(event.taskId) ?? "";
	switch (event.type) {
		case "run.started":
			return `run started with ${text(event.model) ?? "the default model"} on ${text(event.base) ?? "the base branch"}`;
		case "run.finished": {
			const cancelled = number(event.cancelled) ?? 0;
			const paused = number(event.paused) ?? 0;
			// D-115: tasks with a requirement marked not met are counted apart.
			const partly = number(event.partlyProven) ?? 0;
			return `run finished: ${(number(event.verified) ?? 0) - partly} done, ${partly > 0 ? `${partly} partly done, ` : ""}${number(event.parked) ?? 0} stopped or needing you, ${number(event.retried) ?? 0} tried again${cancelled > 0 ? `, ${cancelled} cancelled` : ""}${paused > 0 ? `, ${paused} paused` : ""}, ${formatUsd(number(event.costUsd) ?? 0)} spent`;
		}
		case "consult.request":
			return `${task} consulted the Decider: ${text(event.reason) ?? "no reason"}${text(event.skipped) ? ", not asked" : ""}`;
		case "consult.direction":
			return `${task} Decider's direction: ${text(event.direction) ?? "none"}`;
		case "review.final":
			return `${task ? `${task} ` : ""}${task ? "task" : "run"} reviewed by the Decider${text(event.summary) ? "" : ", without a review"}`;
		case "route.assigned":
			return `${task} routed to the ${text(event.tier) ?? "?"} tier, ${text(event.model) ?? "an unnamed model"}`;
		case "attempt.started":
			return `${task} try ${number(event.attempt) ?? "?"} started on ${text(event.branch) ?? "its branch"}`;
		case "attempt.finished": {
			const outcome = text(event.outcome);
			const turns = number(event.turns);
			const cost = number(event.costUsd);
			return `${task} try ${number(event.attempt) ?? "?"} ended: ${outcome && outcome in OUTCOME_LABELS ? endedWord(outcome as AttemptOutcome) : "unknown"}${turns === undefined ? "" : `, ${plural(turns, "turn")}`}${cost === undefined ? "" : `, ${formatUsd(cost)}`}`;
		}
		case "check.sandbox": {
			const usd = number(event.usd);
			return `${task} checks ran in sandbox ${text(event.sandboxId) ?? "?"} for ${number(event.minutes) ?? 0} min${usd === undefined ? "" : `, about ${formatUsd(usd)} at E2B's prices`}`;
		}
		case "attempt.sandbox":
			return `${task} try ${number(event.attempt) ?? "?"} worked in E2B sandbox ${text(event.sandboxId) ?? "?"} for ${Math.max(1, Math.round((number(event.seconds) ?? 0) / 60))} min, about ${formatUsd(number(event.usd) ?? 0)} at E2B's prices`;
		case "check.fallback":
			return `${task} checks ran local, not sandboxed: ${text(event.reason) ?? "no reason recorded"}`;
		case "check.runner": {
			const target = text(event.target) ?? "?";
			const kind = text(event.kind);
			const where =
				kind === "ssh"
					? `on ${target} over ssh`
					: kind === "github_actions"
						? `on GitHub Actions (${target})`
						: `by your command (${target})`;
			const url = text(event.runUrl);
			return `${task} checks ran ${where} in ${formatDuration(number(event.durationMs) ?? 0)}${url ? `: ${url}` : ""}`;
		}
		case "check.tests": {
			const tests = number(event.tests) ?? 0;
			const failed = number(event.failed) ?? 0;
			const skipped = number(event.skipped) ?? 0;
			return `${task} tests from \`${shortCommand(text(event.command) ?? "a gate")}\`: ${tests - failed - skipped} pass, ${failed} fail, ${skipped} skipped`;
		}
		case "fix.tried": {
			const command = `\`${shortCommand(text(event.command) ?? "the command")}\``;
			const branch = text(event.branch) ?? "its branch";
			const outcome = text(event.outcome);
			return outcome === "passed"
				? `${task} ${command} passes on ${branch}`
				: outcome === "not tried"
					? `${task} ${command} could not be tried on ${branch}`
					: `${task} ${command} still fails on ${branch}`;
		}
		case "task.verified":
			// D-115: a requirement Relay's own checks marked not met makes the task partly done.
			return `${task} ${event.partlyProven === true ? "partly done" : "done"}${text(event.pullRequest) ? `: ${text(event.pullRequest)}` : ""}`;
		case "check.final": {
			const unmet = Array.isArray(event.unmet) ? event.unmet.length : 0;
			return text(event.note)
				? `final check of the request could not be used: ${text(event.note)}`
				: `final check of the request: ${number(event.met) ?? 0} of ${number(event.total) ?? 0} stated details met${unmet > 0 ? `, ${unmet} not met` : ""}`;
		}
		case "task.parked":
			return `${task} ${text(event.outcome) === "blocked" ? "needs you" : "stopped"}: ${text(event.reason) ?? "no reason recorded"}`;
		case "task.retry":
			return `${task} gets another try`;
		case "task.rebased":
			return `${task} builds on ${upstreamWords(event.dependsOn) ?? "the base branch"} instead: ${text(event.passedOver) ?? "its upstream"} stopped`;
		case "request.check": {
			const unmet = unmetOf(event);
			return text(event.note)
				? `${task} request check could not be used`
				: unmet.length > 0
					? `${task} request check sent the work back: ${plural(unmet.length, "detail")} may not be met`
					: `${task} request check found every stated detail met`;
		}
		case "task.interrupted":
			return `${task} interrupted, back in the queue`;
		case "task.paused":
			return `${task} paused, back in the queue; the next run resumes its session`;
		case "task.cancelled":
			return `${task} ${describeCancel(text(event.note))}`;
		case "control.applied":
			return `${task} ${describeControl(event) ?? "a control command was applied"}`;
		case "task.requeued":
			return `${task} back in the queue: ${text(event.reason) ?? "a previous run stopped"}`;
		case "attempt.stuck":
			return `${task} looked stuck: ${text(event.detail) ?? "no detail"}`;
		case "attempt.viability":
			return `${task} its model said the task ${event.viable === true ? "can" : "cannot"} still be finished`;
		case "attempt.handoff":
			return `${task} started a fresh session`;
		case "decider.replaced":
			return describeReplacement(event);
		// D-92: written only while the adapter is on.
		case "task.adapted":
			return `${task} fitted by the adapter: ${text(event.tier) ?? "?"} tier, ${event.plan === "checked" ? "a checked plan" : "a single run"}, sub-agents to depth ${number(event.subagentDepth) ?? "?"}`;
		// D-88: written only while the pinning is enforced.
		case "release.pinned":
			return `${task} pinned to Relay ${text(event.version) ?? "?"} (${text(event.build) ?? "?"})`;
		case "release.held":
			return `${task} held: ${text(event.reason) ?? "it started on another release of Relay"}`;
		default:
			return `${task ? `${task} ` : ""}${event.type}`;
	}
}

/** The request's words for each detail a `request.check` event says may not be met (D-75). */
function unmetOf(event: LoggedEvent): string[] {
	return Array.isArray(event.unmet)
		? event.unmet.flatMap((entry: unknown) => {
				const requirement =
					typeof entry === "object" && entry !== null ? (entry as Record<string, unknown>).requirement : undefined;
				return typeof requirement === "string" && requirement.trim() ? [requirement.trim()] : [];
			})
		: [];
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
		const where = text(gate.where);
		return [
			{
				command,
				exitCode: exitCode ?? null,
				timedOut: gate.timedOut === true,
				durationMs: number(gate.durationMs) ?? 0,
				...(where ? { where } : {}),
				...(typeof gate.test === "boolean" ? { test: gate.test } : {}),
				...(gate.noTests === true ? { noTests: true as const } : {}),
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

/** A `task.rebased` event's upstreams in words: one as the event always held it, or several as a list (D-97). */
function upstreamWords(value: unknown): string | undefined {
	if (Array.isArray(value)) {
		const ids = value.filter((id): id is string => typeof id === "string" && id.length > 0);
		return ids.length > 0 ? andList(ids) : undefined;
	}
	return text(value);
}

function number(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}
