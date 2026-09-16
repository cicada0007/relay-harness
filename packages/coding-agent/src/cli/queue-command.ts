/**
 * `relay queue`: a backlog in, verified branches and pull requests out.
 *
 * A repository's queue lives under the agent directory at `supervisor/<owner>/<repo>/`, beside its task worktrees,
 * sessions, run logs and run reports. Nothing is written into the repository except the blueprint and the task branches.
 */

import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import {
	acquireSupervisorLock,
	BLUEPRINT_PATH,
	type Blueprint,
	chooseTier,
	defaultBaseBranch,
	describeProfile,
	describeStopReason,
	formatDuration,
	formatUsd,
	GitHubPublisher,
	gateCommands,
	getIssue,
	HEARTBEAT_STALE_MS,
	type IssueDetails,
	listOpenIssuesWithLabel,
	type ModelPolicy,
	newPlanId,
	newRunId,
	orderedTasks,
	type PlannedTask,
	QueueStore,
	queueDirFor,
	type RepoIdentity,
	RunEventLog,
	resolveGitHubToken,
	resolveRepoIdentity,
	runDirFor,
	runningSupervisor,
	runSupervisor,
	type SupervisorSummary,
	startSupervisorHeartbeat,
	type Task,
	type TaskPriority,
	writePlanRecord,
	writeRunReport as writeReport,
} from "@relay/supervisor";
import { APP_NAME, getAgentDir } from "../config.js";
import { prepareBlueprint, startUnattendedRun, stopQueueRun } from "../core/queue/control.js";
import { planRequest, readPlanContext } from "../core/queue/decider.js";
import { readTaskLearning } from "../core/queue/learning.js";
import { QueueReviewer } from "../core/queue/reviewer.js";
import { DeciderBudget, describeTiers, loadRouting, QueueRouter, type Routing } from "../core/queue/router.js";
import { DEFAULT_QUEUE_LIMITS, QueueTaskRunner, resolveModel } from "../core/queue/task-runner.js";
import { QueueUsageReporter } from "../core/queue/usage.js";
import { loadRelayAccount, relayAccountPath } from "../core/relay-account/store.js";
import { reportSessionUsageInBackground } from "../core/relay-account/usage.js";
import { BrokerClient } from "../core/sandbox/broker.js";
import { SandboxCheckRunner } from "../core/sandbox/check-runner.js";
import { createAgentSessionServices } from "../core/sdk.js";
import type { SettingsManager } from "../core/settings-manager.js";

const PRIORITIES: ReadonlySet<string> = new Set<TaskPriority>(["high", "normal", "low"]);
/** The session checks its own time limit only between turns, so an attempt gets ten more minutes to wrap up. */
const ATTEMPT_GRACE_MS = 10 * 60 * 1000;
const MAX_TITLE_COLUMN = 56;
const STATUS_ORDER = ["running", "queued", "verified", "parked"] as const;

interface OpenQueue {
	identity: RepoIdentity;
	dir: string;
	store: QueueStore;
}

/** Runs `relay queue <add|plan|list|rm|run|stop|pause|resume|retry|priority>`. Returns the process exit code. */
export async function runQueueCommand(args: string[], cwd = process.cwd()): Promise<number> {
	const [subcommand, ...rest] = args;
	switch (subcommand) {
		case "add":
			return queueAdd(rest, cwd);
		case "plan":
			return queuePlan(rest, cwd);
		case "list":
			return queueList(rest, cwd);
		case "rm":
			return queueRemove(rest, cwd);
		case "run":
			return queueRun(rest, cwd);
		case "stop":
			return queueStop(rest, cwd);
		case "pause":
			return queuePause(rest, cwd);
		case "resume":
			return queueResume(rest, cwd);
		case "retry":
			return queueRetry(rest, cwd);
		case "priority":
			return queuePriority(rest, cwd);
		default:
			throw new Error(subcommand ? `Unknown queue command: ${subcommand}` : "Missing queue command.");
	}
}

/** Where every repository's queue lives. */
export function supervisorHome(): string {
	return join(getAgentDir(), "supervisor");
}

/**
 * The queue section of `relay status` (D-15): counts by status, what is running, and the last run report. Empty when
 * the directory is not in a git repository or its repository has no queue; it never creates one.
 */
export async function queueStatusLines(cwd = process.cwd()): Promise<string[]> {
	let identity: RepoIdentity;
	try {
		identity = await resolveRepoIdentity(cwd);
	} catch {
		return [];
	}
	const dir = queueDirFor(supervisorHome(), identity);
	const store = new QueueStore(dir);
	if (!(await store.exists())) {
		return [];
	}
	const queue = await store.read();
	const run = await runningSupervisor(dir);
	return formatQueueStatus({
		name: displayName(identity),
		tasks: queue.tasks,
		...(run ? { pid: run.pid, heartbeatAgeMs: Date.now() - run.heartbeatAt } : {}),
		lastRunReport: await latestRunReport(dir),
	});
}

export function formatQueueStatus(input: {
	name: string;
	tasks: readonly Task[];
	pid?: number;
	/** How long ago the run last touched its lock. */
	heartbeatAgeMs?: number;
	lastRunReport?: string;
}): string[] {
	const tasks = input.tasks.filter((task) => task.status !== "removed");
	const counts = STATUS_ORDER.flatMap((status) => {
		const count = tasks.filter((task) => task.status === status).length;
		return count > 0 ? [`${count} ${status}`] : [];
	});
	const lines = [
		`Queue for ${input.name}: ${counts.length > 0 ? counts.join(", ") : "empty"}  ·  ${describeRun(input.pid, input.heartbeatAgeMs, "run in progress")}`,
	];
	for (const task of orderedTasks(tasks).filter((candidate) => candidate.status === "running")) {
		lines.push(`  running          ${task.id} ${truncate(task.title, MAX_TITLE_COLUMN)} on ${task.branch}`);
	}
	if (input.lastRunReport) {
		lines.push(`  last run report  ${input.lastRunReport}`);
	}
	return lines;
}

/**
 * Writes the run report (D-14, D-44) to `<queue dir>/reports/`, whatever state the run ended in, with what refine wrote in
 * the task sessions since the run started. Returns its path.
 */
export async function writeRunReport(input: {
	dir: string;
	/** The main checkout. */
	repo: string;
	/** How the repository is named in the report, for example `acme/lib`. */
	repoName: string;
	fullName?: string;
	runId: string;
	startedAt: number;
	store: QueueStore;
	error?: string;
	eventsFile?: string;
	now?: number;
}): Promise<string> {
	return writeReport({
		dir: input.dir,
		runId: input.runId,
		repo: input.repo,
		repoName: input.repoName,
		...(input.fullName ? { fullName: input.fullName } : {}),
		store: input.store,
		...(input.eventsFile ? { eventsFile: input.eventsFile } : {}),
		startedAt: input.startedAt,
		...(input.now === undefined ? {} : { finishedAt: input.now }),
		...(input.error ? { error: input.error } : {}),
		readLearning: async (task) => readTaskLearning(task.sessionFile, input.startedAt),
	});
}

async function openQueue(cwd: string): Promise<OpenQueue> {
	let identity: RepoIdentity;
	try {
		identity = await resolveRepoIdentity(cwd);
	} catch {
		throw new Error(`${APP_NAME} queue works on a git repository, and ${cwd} is not inside one.`);
	}
	const dir = queueDirFor(supervisorHome(), identity);
	const store = await QueueStore.init(dir, { repo: identity, baseBranch: await defaultBaseBranch(identity.path) });
	return { identity, dir, store };
}

async function queueAdd(args: string[], cwd: string): Promise<number> {
	const { values, positionals } = parseArgs({
		args,
		allowPositionals: true,
		strict: true,
		options: {
			priority: { type: "string" },
			after: { type: "string" },
			turns: { type: "string" },
			"from-label": { type: "string" },
		},
	});
	const priority = values.priority === undefined ? undefined : parsePriority(values.priority);
	const turns = values.turns === undefined ? undefined : positiveInteger(values.turns, "--turns");
	const label = values["from-label"];
	const text = positionals.join(" ").trim();
	if (label !== undefined && text) {
		throw new Error("Give task text, an issue (#123) or --from-label <label>, not more than one.");
	}
	if (label === undefined && !text) {
		throw new Error(`Usage: ${APP_NAME} queue add <text | #issue | --from-label <label>>`);
	}

	const { identity, store } = await openQueue(cwd);
	const shared = {
		...(values.after === undefined ? {} : { dependsOn: values.after }),
		...(turns === undefined ? {} : { budgets: { turns } }),
	};
	const issueNumber = text.match(/^#(\d+)$/u)?.[1];
	if (label === undefined && issueNumber === undefined) {
		const { task } = await store.addTask({ title: text, brief: text, ...(priority ? { priority } : {}), ...shared });
		console.log(formatAdded(task, true));
		return 0;
	}

	if (!identity.github) {
		throw new Error("origin is not a GitHub repository, so issues cannot be imported. Add the task as text instead.");
	}
	const token = await resolveGitHubToken();
	if (!token) {
		throw new Error("No GitHub token to read issues with. Set GH_TOKEN or GITHUB_TOKEN, or run `gh auth login`.");
	}
	const issues: IssueDetails[] =
		issueNumber === undefined
			? await listOpenIssuesWithLabel(token.token, identity.github, label ?? "")
			: [await getIssue(token.token, identity.github, Number(issueNumber))];
	if (issues.length === 0) {
		console.log(`No open issues in ${identity.github} carry the label "${label}".`);
		return 0;
	}
	for (const issue of issues) {
		const { task, created } = await store.addTask({
			title: issue.title,
			brief: issueBrief(issue),
			source: { kind: "issue", repo: identity.github, number: issue.number, url: issue.url },
			priority: priority ?? priorityFromLabels(issue.labels),
			...shared,
		});
		console.log(formatAdded(task, created));
	}
	return 0;
}

/** `relay queue plan` (D-47): the Decider splits a request into tasks, which are printed and added. */
async function queuePlan(args: string[], cwd: string): Promise<number> {
	const { values, positionals } = parseArgs({
		args,
		allowPositionals: true,
		strict: true,
		options: {
			file: { type: "string" },
			"dry-run": { type: "boolean" },
			priority: { type: "string" },
			after: { type: "string" },
			turns: { type: "string" },
		},
	});
	const priority = values.priority === undefined ? undefined : parsePriority(values.priority);
	const turns = values.turns === undefined ? undefined : positiveInteger(values.turns, "--turns");
	const text = positionals.join(" ").trim();
	if (values.file !== undefined && text) {
		throw new Error("Give the request as text or with --file, not both.");
	}
	const request = values.file === undefined ? text : (await readFile(values.file, "utf8")).trim();
	if (!request) {
		throw new Error(`Usage: ${APP_NAME} queue plan <request | --file <path>> [--dry-run]`);
	}

	const { identity, dir, store } = await openQueue(cwd);
	const after = values.after;
	if (after !== undefined) {
		const upstream = (await store.read()).tasks.find((task) => task.id === after);
		if (!upstream || upstream.status === "removed") {
			throw new Error(`There is no task ${after} in the queue to build on.`);
		}
	}
	const services = await createAgentSessionServices({ cwd: identity.path, agentDir: getAgentDir() });
	const routing = await loadRouting({ settings: services.settingsManager, registry: services.modelRegistry });
	const decider = routing.policy.tiers.decider;
	for (const warning of routing.priceWarnings) {
		console.error(`Warning: ${warning}.`);
	}
	console.log(`Asking ${decider} to plan the request...`);
	const answer = await planRequest(
		{ model: resolveModel(routing.registry, decider), registry: routing.registry },
		request,
		await readPlanContext(identity.path),
	);
	const spent = `${formatUsd(answer.costUsd)}, ${answer.calls} ${answer.calls === 1 ? "call" : "calls"}`;
	if (!answer.value) {
		throw new Error(`The plan could not be used (${spent}): ${answer.error ?? "no answer"}. Nothing was added.`);
	}
	const planned = answer.value;
	if (values["dry-run"]) {
		console.log(`Plan from ${decider} (${spent}). Nothing was added (--dry-run).`);
		console.log(formatPlan(planned, routing.policy, new Map(), after).join("\n"));
		printOneModelNote(routing);
		return 0;
	}

	const added = await addPlannedTasks({
		store,
		dir,
		request,
		decider,
		tasks: planned,
		costUsd: answer.costUsd,
		calls: answer.calls,
		...(after === undefined ? {} : { after }),
		...(priority ? { priority } : {}),
		...(turns === undefined ? {} : { turns }),
	});
	console.log(`${added.planId} from ${decider} (${spent}):`);
	console.log(formatPlan(planned, routing.policy, added.ids, after).join("\n"));
	printOneModelNote(routing);
	console.log(
		`\nAdded ${added.ids.size} ${added.ids.size === 1 ? "task" : "tasks"}; the plan is kept in ${added.path}. Each task is routed when it first runs, under the settings in force then. Run them with: ${APP_NAME} queue run`,
	);
	return 0;
}

/**
 * Adds a plan's tasks in plan order (D-47). A task builds on the task its plan names, or, when it names none, on
 * `after`. The plan is kept beside the queue with the ids it was given.
 */
export async function addPlannedTasks(input: {
	store: QueueStore;
	/** The queue's folder. */
	dir: string;
	request: string;
	decider: string;
	tasks: readonly PlannedTask[];
	costUsd: number;
	calls: number;
	after?: string;
	priority?: TaskPriority;
	turns?: number;
	now?: number;
}): Promise<{ planId: string; ids: Map<string, string>; path: string }> {
	const now = input.now ?? Date.now();
	const planId = newPlanId(now);
	const ids = new Map<string, string>();
	for (const task of input.tasks) {
		const dependsOn = task.dependsOn === undefined ? input.after : ids.get(task.dependsOn);
		const { task: saved } = await input.store.addTask(
			{
				title: task.title,
				brief: task.brief,
				doneCriteria: task.doneCriteria,
				profile: task.profile,
				suggestedTier: task.suggestedTier,
				planId,
				...(input.priority ? { priority: input.priority } : {}),
				...(dependsOn === undefined ? {} : { dependsOn }),
				...(input.turns === undefined ? {} : { budgets: { turns: input.turns } }),
			},
			now,
		);
		ids.set(task.key, saved.id);
	}
	const path = await writePlanRecord(input.dir, {
		id: planId,
		createdAt: now,
		prompt: input.request,
		decider: input.decider,
		costUsd: input.costUsd,
		calls: input.calls,
		taskIds: [...ids.values()],
	});
	return { planId, ids, path };
}

/** Each planned task with the tier the table gives it (D-46), its profile and its done-criteria. */
export function formatPlan(
	tasks: readonly PlannedTask[],
	policy: ModelPolicy,
	ids: ReadonlyMap<string, string>,
	after: string | undefined,
): string[] {
	return tasks.flatMap((task) => {
		const choice = chooseTier(task.profile, task.suggestedTier, policy.suitability);
		const upstream = task.dependsOn === undefined ? after : (ids.get(task.dependsOn) ?? task.dependsOn);
		return [
			`  ${ids.get(task.key) ?? task.key}  ${task.title}`,
			`      ${choice.tier} tier, ${policy.tiers[choice.tier]} (row ${choice.row})${upstream ? `, after ${upstream}` : ""}`,
			`      ${describeProfile(task.profile)}`,
			...task.doneCriteria.map((criterion) => `      done when: ${criterion}`),
		];
	});
}

function printOneModelNote(routing: Routing): void {
	if (routing.oneModel) {
		console.log(
			`Every tier is ${routing.defaultModel}, so every task runs on it. Set models.tiers in settings to route tasks by size and risk.`,
		);
	}
}

async function queueList(args: string[], cwd: string): Promise<number> {
	const { values } = parseArgs({
		args,
		strict: true,
		allowPositionals: false,
		options: { json: { type: "boolean" } },
	});
	const { identity, dir, store } = await openQueue(cwd);
	const queue = await store.read();
	const run = await runningSupervisor(dir);
	if (values.json) {
		const listing = {
			repo: queue.repo,
			baseBranch: queue.baseBranch,
			running: run?.pid ?? null,
			tasks: orderedTasks(queue.tasks),
		};
		console.log(JSON.stringify(listing, null, 2));
		return 0;
	}

	const tasks = orderedTasks(queue.tasks).filter((task) => task.status !== "removed");
	console.log(
		`${displayName(identity)}  ·  base ${queue.baseBranch}  ·  ${describeRun(run?.pid, run ? Date.now() - run.heartbeatAt : undefined, "running")}`,
	);
	if (tasks.length === 0) {
		console.log(`No tasks. Add one with: ${APP_NAME} queue add "<what to do>"`);
		return 0;
	}
	const rows = [
		["id", "status", "priority", "tier", "tries", "task", ""],
		...tasks.map((task) => [
			task.id,
			task.status,
			task.priority,
			task.route?.tier ?? "–",
			`${task.attempts}/${task.maxAttempts}`,
			truncate(task.title, MAX_TITLE_COLUMN),
			describeTask(task),
		]),
	];
	const widths = rows[0]?.map((_, column) => Math.max(...rows.map((row) => (row[column] ?? "").length))) ?? [];
	for (const row of rows) {
		console.log(
			row
				.map((value, column) => (column === row.length - 1 ? value : value.padEnd(widths[column] ?? 0)))
				.join("  ")
				.trimEnd(),
		);
	}
	const counts = new Map<string, number>();
	for (const task of tasks) {
		counts.set(task.status, (counts.get(task.status) ?? 0) + 1);
	}
	const spent = tasks.reduce(
		(total, task) => total + task.history.reduce((sum, entry) => sum + (entry.costUsd ?? 0), 0),
		0,
	);
	console.log(
		`\n${tasks.length} ${tasks.length === 1 ? "task" : "tasks"}: ${[...counts].map(([status, count]) => `${count} ${status}`).join(", ")}${spent > 0 ? `  ·  ${formatUsd(spent)} spent` : ""}`,
	);
	return 0;
}

async function queueRemove(args: string[], cwd: string): Promise<number> {
	const { positionals } = parseArgs({ args, strict: true, allowPositionals: true, options: {} });
	const [id, ...extra] = positionals;
	if (!id || extra.length > 0) {
		throw new Error(`Usage: ${APP_NAME} queue rm <id>`);
	}
	const { store } = await openQueue(cwd);
	const task = await store.removeTask(id);
	console.log(`${task.id} removed  ${task.title}`);
	return 0;
}

async function queueStop(args: string[], cwd: string): Promise<number> {
	parseArgs({ args, strict: true, allowPositionals: false, options: {} });
	const { dir } = await openQueue(cwd);
	const pid = await stopQueueRun(dir);
	console.log(
		pid === undefined
			? "No run is working this queue."
			: `Stopping the run (pid ${pid}). Its running attempts go back to the queue and resume on the next run.`,
	);
	return 0;
}

async function queuePause(args: string[], cwd: string): Promise<number> {
	const { positionals } = parseArgs({ args, strict: true, allowPositionals: true, options: {} });
	const { store } = await openQueue(cwd);
	const paused = await store.pause(positionals.join(" "));
	console.log(
		`Queue paused${paused.reason ? `: ${paused.reason}` : ""}. A run working it finishes its current attempts, then stops. Resume with ${APP_NAME} queue resume.`,
	);
	return 0;
}

async function queueResume(args: string[], cwd: string): Promise<number> {
	parseArgs({ args, strict: true, allowPositionals: false, options: {} });
	const { store } = await openQueue(cwd);
	const was = await store.resume();
	console.log(was ? `Queue resumed. Start it with ${APP_NAME} queue run.` : "The queue was not paused.");
	return 0;
}

async function queueRetry(args: string[], cwd: string): Promise<number> {
	const { values, positionals } = parseArgs({
		args,
		strict: true,
		allowPositionals: true,
		options: { turns: { type: "string" }, usd: { type: "string" }, note: { type: "string" } },
	});
	const [id, ...extra] = positionals;
	if (!id || extra.length > 0) {
		throw new Error(`Usage: ${APP_NAME} queue retry <id> [--turns <n>] [--usd <amount>] [--note <text>]`);
	}
	const turns = values.turns === undefined ? undefined : positiveInteger(values.turns, "--turns");
	const usd = values.usd === undefined ? undefined : positiveNumber(values.usd, "--usd");
	const { store } = await openQueue(cwd);
	const task = await store.retryTask(id, {
		...(values.note === undefined ? {} : { note: values.note }),
		budgets: { ...(turns === undefined ? {} : { turns }), ...(usd === undefined ? {} : { usd }) },
	});
	console.log(`${task.id} back in the queue for attempt ${task.attempts + 1}  ${task.title}`);
	return 0;
}

async function queuePriority(args: string[], cwd: string): Promise<number> {
	const { positionals } = parseArgs({ args, strict: true, allowPositionals: true, options: {} });
	const [id, level, ...extra] = positionals;
	if (!id || !level || extra.length > 0) {
		throw new Error(`Usage: ${APP_NAME} queue priority <id> <high|normal|low>`);
	}
	const { store } = await openQueue(cwd);
	const task = await store.setPriority(id, parsePriority(level));
	console.log(`${task.id} priority ${task.priority}  ${task.title}`);
	return 0;
}

async function queueRun(args: string[], cwd: string): Promise<number> {
	const { values } = parseArgs({
		args,
		strict: true,
		allowPositionals: false,
		options: {
			unattended: { type: "boolean" },
			until: { type: "string" },
			"spend-cap": { type: "string" },
		},
	});
	const deadline = values.until === undefined ? undefined : parseUntil(values.until, new Date());
	const spendCapUsd =
		values["spend-cap"] === undefined ? undefined : positiveNumber(values["spend-cap"], "--spend-cap");
	const queue = await openQueue(cwd);
	if (values.unattended) {
		return startUnattended(queue, deadline, spendCapUsd);
	}
	return runForeground(queue, deadline, spendCapUsd);
}

/** Starts a detached `relay queue run` that outlives this terminal (D-22), logging next to the queue. */
async function startUnattended(
	{ identity, dir }: OpenQueue,
	deadline: number | undefined,
	spendCapUsd: number | undefined,
): Promise<number> {
	const started = await startUnattendedRun({
		repoPath: identity.path,
		queueDir: dir,
		...(deadline === undefined ? {} : { deadline }),
		...(spendCapUsd === undefined ? {} : { spendCapUsd }),
	});
	if (started.alreadyRunning) {
		console.log(`A run is already working this queue (pid ${started.alreadyRunning}).`);
		return 0;
	}
	console.log(`Working the queue unattended (pid ${started.pid}). It keeps going after this terminal closes.`);
	console.log(`  progress  ${APP_NAME} queue list`);
	console.log(`  log       ${started.logFile}`);
	console.log(`  stop      ${APP_NAME} queue stop  (running attempts go back to the queue)`);
	return 0;
}

async function runForeground(
	{ identity, dir, store }: OpenQueue,
	deadline: number | undefined,
	spendCapUsd: number | undefined,
): Promise<number> {
	const release = await acquireSupervisorLock(dir);
	const stopHeartbeat = startSupervisorHeartbeat(dir);
	const controller = new AbortController();
	let signals = 0;
	const onSignal = () => {
		signals++;
		if (signals === 1) {
			log("stopping: running attempts go back to the queue (signal again to force)");
			controller.abort();
			return;
		}
		process.exit(130);
	};
	process.on("SIGINT", onSignal);
	process.on("SIGTERM", onSignal);
	const runId = newRunId();
	const startedAt = Date.now();
	const events = new RunEventLog(runDirFor(dir, runId), runId);
	let eventsStarted = false;
	let model: string | undefined;
	let summary: SupervisorSummary | undefined;
	let failure: string | undefined;
	try {
		const queue = await store.read();
		const blueprint = await ensureBlueprint(identity, dir, queue.baseBranch, controller.signal);
		const gates = gateCommands(blueprint);
		if (gates.length === 0) {
			failure = `${BLUEPRINT_PATH} has no test, lint or build command, so no task could be verified. Add one and run again.`;
			console.error(failure);
			return 1;
		}
		const services = await createAgentSessionServices({ cwd: identity.path, agentDir: getAgentDir() });
		const routing = await loadRouting({ settings: services.settingsManager, registry: services.modelRegistry });
		model = routing.defaultModel;
		// D-46: the Decider's share of the spend cap, and no limit without a cap.
		const deciderBudgetUsd =
			spendCapUsd === undefined ? undefined : Math.round(spendCapUsd * routing.policy.deciderShare * 1e6) / 1e6;
		// D-46, D-48, D-49: routing, consults and reviews share the Decider's budget. Consults and reviews are off when every
		// tier is one model, as routing's questions are.
		const budget = new DeciderBudget(deciderBudgetUsd);
		const decider = routing.oneModel ? undefined : { model: routing.policy.tiers.decider, budget };
		// D-24: queue sessions report what they cost, as interactive ones do; sandbox minutes go on the same rows (D-50).
		const usageReporter = new QueueUsageReporter((usage) =>
			reportSessionUsageInBackground({ agentDir: getAgentDir(), settingsManager: services.settingsManager, usage }),
		);
		const runner = new QueueTaskRunner({
			sessionDir: join(dir, "sessions"),
			log,
			...(decider ? { decider } : {}),
			onSessionUsage: (usage, task) => usageReporter.session(task, usage),
		});
		const checks = sandboxChecks({
			identity,
			dir,
			blueprint,
			settingsManager: services.settingsManager,
			onMinutes: (task, minutes, durationMs) => usageReporter.sandbox(task, minutes, durationMs),
		});
		const router = new QueueRouter({ routing, budget, log });
		const reviewer = decider ? new QueueReviewer({ routing, budget, log }) : undefined;
		const publisher = await publisherFor(identity);
		log(
			`run ${runId}: ${describeTiers(routing)} (policy ${routing.version}), base ${queue.baseBranch}, gates ${gates.join(" && ")}`,
		);
		log(checks.note);
		for (const warning of routing.priceWarnings) {
			log(warning);
		}
		if (services.settingsManager.getDefaultServiceTier() === "priority") {
			log(
				"workers run at the standard service tier: priority processing (/fast) is for sessions someone is waiting on, and costs 2 to 2.5 times as much per token",
			);
		}
		if (routing.oneModel) {
			// D-20: said once per run.
			log(
				`routing is using one model: every task runs on ${model}, and the Decider is not consulted. Set models.tiers in settings to route tasks by size and risk`,
			);
		}
		await events.append({
			type: "run.started",
			model,
			tiers: routing.policy.tiers,
			policyVersion: routing.version,
			...(deciderBudgetUsd === undefined ? {} : { deciderBudgetUsd }),
			sandboxChecks: checks.runner !== undefined,
			base: queue.baseBranch,
			gates,
			...(deadline === undefined ? {} : { until: new Date(deadline).toISOString() }),
			...(spendCapUsd === undefined ? {} : { spendCapUsd }),
		});
		eventsStarted = true;
		summary = await runSupervisor({
			repo: identity.path,
			store,
			runner,
			router,
			...(reviewer ? { reviewer } : {}),
			...(checks.runner ? { checkRunner: checks.runner } : {}),
			commands: {
				initialize: blueprint.initialize,
				maintenance: blueprint.maintenance,
				gates,
				scope: blueprint.scope,
				junit: blueprint.junit,
				tests: blueprint.test,
				...(blueprint.workingDirectory ? { workingDirectory: blueprint.workingDirectory } : {}),
			},
			worktreesDir: join(dir, "worktrees"),
			...(identity.github ? { fullName: identity.github } : {}),
			events,
			onTaskEvent: (task, event) => runner.recordTaskEvent(task, event),
			readLearning: async (task) => readTaskLearning(task.sessionFile, startedAt),
			...(deadline === undefined ? {} : { deadline }),
			...(spendCapUsd === undefined ? {} : { spendCapUsd }),
			attemptTimeoutMs: DEFAULT_QUEUE_LIMITS.timeoutMs + ATTEMPT_GRACE_MS,
			...(publisher ? { publisher } : {}),
			signal: controller.signal,
			log,
		});
		await events.append({ type: "run.finished", ...summary });
		log(
			`finished (${describeStopReason(summary.stopReason)}): ${summary.verified} verified, ${summary.parked} parked, ${summary.retried} retried, ${summary.interrupted} interrupted, ${formatUsd(summary.costUsd)} spent`,
		);
		// 3: the provider's usage limit stopped the run, and nothing is wrong with the tasks.
		return summary.parked > 0 ? 2 : summary.stopReason === "provider_limit" ? 3 : 0;
	} catch (error) {
		failure = error instanceof Error ? error.message : String(error);
		throw error;
	} finally {
		process.off("SIGINT", onSignal);
		process.off("SIGTERM", onSignal);
		// D-14: the morning report is written however the run ended.
		try {
			const path = await writeRunReport({
				dir,
				repo: identity.path,
				repoName: displayName(identity),
				...(identity.github ? { fullName: identity.github } : {}),
				runId,
				startedAt,
				store,
				...(failure ? { error: failure } : {}),
				...(eventsStarted ? { eventsFile: events.file } : {}),
			});
			log(`run report ${path}`);
		} catch (error) {
			log(`could not write the run report: ${error instanceof Error ? error.message : String(error)}`);
		}
		stopHeartbeat();
		await release();
		const status = await queueStatusLines(identity.path).catch(() => []);
		if (status.length > 0) {
			console.log(status.join("\n"));
		}
	}
}

/**
 * Sandbox checks (D-50) when this machine is signed in to Relay and they are not turned off. Returns the runner, if
 * any, and the sentence the run logs about where checks run.
 */
export function sandboxChecks(input: {
	identity: RepoIdentity;
	dir: string;
	blueprint: Blueprint;
	settingsManager: SettingsManager;
	onMinutes: (task: Task, minutes: number, durationMs: number) => void;
}): { runner?: SandboxCheckRunner; note: string } {
	const { identity, blueprint, settingsManager } = input;
	if (!settingsManager.getSandboxChecks()) {
		return { note: "checks run on this machine: sandboxChecks is off in settings" };
	}
	const account = loadRelayAccount(relayAccountPath(getAgentDir()));
	if (!account?.server) {
		return {
			note: "checks run on this machine: sign in with /account login to run them in Relay sandboxes",
		};
	}
	const repoKey = createHash("sha256")
		.update(identity.github ? `github:${identity.github.toLowerCase()}` : `local:${identity.owner}/${identity.name}`)
		.digest("hex");
	const runner = new SandboxCheckRunner({
		repo: identity.path,
		worktreesDir: join(input.dir, "worktrees"),
		repoKey,
		broker: new BrokerClient({ server: account.server, token: account.token }),
		...(blueprint.runtime ? { runtime: blueprint.runtime } : {}),
		secrets: blueprint.secrets,
		log,
		onMinutes: input.onMinutes,
	});
	return {
		runner,
		note: `checks run in Relay sandboxes (${account.server}); each check sends the commit's tracked files and its diff to E2B, and falls back to this machine when a sandbox cannot be had`,
	};
}

/** Loads the blueprint, or detects one, tries each command on the base branch, and writes what passed (D-09). */
async function ensureBlueprint(
	identity: RepoIdentity,
	dir: string,
	baseBranch: string,
	signal: AbortSignal,
): Promise<Blueprint> {
	const prepared = await prepareBlueprint({ identity, queueDir: dir, baseBranch, signal, log });
	if (prepared.written) {
		log(`wrote ${prepared.written}; it is not committed`);
	}
	for (const omitted of prepared.omitted) {
		log(`left out of ${omitted.field}: \`${omitted.command}\` ${omitted.reason}`);
	}
	return prepared.blueprint;
}

async function publisherFor(identity: RepoIdentity): Promise<GitHubPublisher | undefined> {
	if (!identity.github) {
		log("origin is not a GitHub repository: verified tasks keep their branches, and no pull requests are opened");
		return undefined;
	}
	const resolved = await resolveGitHubToken();
	if (!resolved) {
		log(
			"no GitHub token (GH_TOKEN, GITHUB_TOKEN, or `gh auth login`): verified tasks keep their branches, and no pull requests are opened",
		);
		return undefined;
	}
	log(`verified tasks open pull requests on ${identity.github} (token from ${resolved.source})`);
	return new GitHubPublisher({ repo: identity.path, fullName: identity.github, token: async () => resolved.token });
}

/**
 * `--until` (D-30): a time of day (`07:00`, the next time it comes round), a duration from now (`8h`, `90m`), or a date
 * and time (`2026-09-16T07:00`). Returns epoch milliseconds.
 */
export function parseUntil(text: string, now: Date): number {
	const value = text.trim();
	const duration = value.match(/^(\d+)(m|h)$/u);
	if (duration?.[1] && duration[2]) {
		const amount = Number(duration[1]);
		if (amount > 0) {
			return now.getTime() + amount * (duration[2] === "h" ? 3_600_000 : 60_000);
		}
	}
	const clock = value.match(/^([01]?\d|2[0-3]):([0-5]\d)$/u);
	if (clock?.[1] && clock[2]) {
		const at = new Date(now);
		at.setHours(Number(clock[1]), Number(clock[2]), 0, 0);
		if (at.getTime() <= now.getTime()) {
			at.setDate(at.getDate() + 1);
		}
		return at.getTime();
	}
	const parsed = Date.parse(value);
	if (/\d{4}-\d{2}-\d{2}/u.test(value) && Number.isFinite(parsed) && parsed > now.getTime()) {
		return parsed;
	}
	throw new Error("--until takes a time (07:00), a duration (8h, 90m), or a future date and time (2026-09-16T07:00).");
}

/** `priority:high` and `priority:low` labels set an imported issue's priority (D-06). */
export function priorityFromLabels(labels: readonly string[]): TaskPriority {
	const names = new Set(labels.map((label) => label.trim().toLowerCase()));
	if (names.has("priority:high")) return "high";
	if (names.has("priority:low")) return "low";
	return "normal";
}

/** "<running> (pid 123)"; "run not responding" once the run's lock has gone untouched too long; or "not running". */
function describeRun(pid: number | undefined, heartbeatAgeMs: number | undefined, running: string): string {
	if (!pid) {
		return "not running";
	}
	if (heartbeatAgeMs !== undefined && heartbeatAgeMs > HEARTBEAT_STALE_MS) {
		return `run not responding (pid ${pid}, silent for ${formatDuration(heartbeatAgeMs)})`;
	}
	return `${running} (pid ${pid})`;
}

function displayName(identity: RepoIdentity): string {
	return identity.github ?? `${identity.owner}/${identity.name}`;
}

/** The newest `<date>-run-<id>.md`; run ids begin with their start time, so the names sort in run order. */
async function latestRunReport(dir: string): Promise<string | undefined> {
	const reportsDir = join(dir, "reports");
	const names = await readdir(reportsDir).catch(() => []);
	const newest = names
		.filter((name) => /-run-.+\.md$/u.test(name))
		.sort()
		.at(-1);
	return newest ? join(reportsDir, newest) : undefined;
}

function issueBrief(issue: IssueDetails): string {
	return [issue.title, issue.body.trim(), `From ${issue.url}`].filter(Boolean).join("\n\n");
}

function describeTask(task: Task): string {
	switch (task.status) {
		case "verified":
			if (task.pullRequest) return task.pullRequest.url;
			return `${task.branch}${task.publishError ? "  (pull request failed)" : ""}`;
		case "parked":
			return task.parkedReason ?? "";
		case "running":
			return task.branch;
		case "queued":
			if (task.dependsOn) return `after ${task.dependsOn}`;
			return task.attempts > 0 ? "retrying" : "";
		default:
			return "";
	}
}

function formatAdded(task: Task, created: boolean): string {
	if (!created) {
		return `${task.id}  already in the queue (${task.status})  ${task.title}`;
	}
	return `${task.id}  queued  ${task.priority}  ${task.title}${task.dependsOn ? `  (after ${task.dependsOn})` : ""}`;
}

function parsePriority(value: string): TaskPriority {
	if (!PRIORITIES.has(value)) {
		throw new Error("--priority takes high, normal or low.");
	}
	return value as TaskPriority;
}

function positiveInteger(value: string, flag: string): number {
	const parsed = Number(value);
	if (!Number.isInteger(parsed) || parsed < 1) {
		throw new Error(`${flag} takes a positive whole number.`);
	}
	return parsed;
}

function positiveNumber(value: string, flag: string): number {
	const parsed = Number(value);
	if (!Number.isFinite(parsed) || parsed <= 0) {
		throw new Error(`${flag} takes a positive number.`);
	}
	return parsed;
}

function truncate(text: string, max: number): string {
	return text.length > max ? `${text.slice(0, max - 3)}...` : text;
}

function log(line: string): void {
	console.error(`[${new Date().toISOString()}] ${line}`);
}
