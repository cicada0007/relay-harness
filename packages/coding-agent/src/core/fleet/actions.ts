/**
 * The controls `relay panel` and `relay remote` share (D-56, D-57). Each is one engine call, or a command on the control
 * channel of the run working a queue, so a command sent from relayevals.com can do nothing the panel cannot, and is held
 * to the same ceilings. These act; the caller writes the audit line.
 *
 * A refusal is an HttpError: the panel answers with its status, and `relay remote` acks the command as refused with its
 * message. Engine refusals keep the engine's own words.
 */

import {
	type AddedTask,
	type ControlCommand,
	formatUsd,
	type NewTask,
	pausingAttempts,
	type QueueFile,
	type QueuePause,
	type QueueQuarantine,
	QueueStore,
	type RepoPolicy,
	resumeQueueWork,
	runningSupervisor,
	type SuggestedTask,
	sendControl,
	type Task,
	type TaskBudgets,
} from "@relay/supervisor";
import { APP_NAME } from "../../config.js";
import type { AuditLog } from "../../panel/audit.js";
import {
	HttpError,
	optionalInteger,
	optionalNumber,
	optionalText,
	priorityOf,
	refused,
	refusedAsync,
	stringList,
	text,
} from "../../panel/http.js";
import { type ModelsServices, setTiers } from "../../panel/models-view.js";
import { repoPolicyFrom, saveOrgPolicy } from "../../panel/policies-view.js";
import type { PanelState } from "../../panel/state.js";
import {
	applyConnectionCommand,
	type ConnectionCommandDeps,
	checkConnectionArgs,
	connectionAuditTarget,
	isConnectionAction,
} from "../connections/actions.js";
import { MAX_SCHEDULE_LABEL_LENGTH } from "../cron-jobs.js";
import {
	applyGitHubIssueCommand,
	applyGitHubPullRequestCommand,
	applyGitHubRequirementsCommand,
	applyGitHubStopCommand,
	type GitHubCommandDeps,
	readGitHubIssueArgs,
	readGitHubPullRequestArgs,
	readGitHubRequirementsArgs,
	readGitHubStopArgs,
} from "../meta/github/command.js";
import { type AttachedRuns, startUnattendedRun, stopQueueRun, type UnattendedStart } from "../queue/control.js";
import { checkQueuePlan, PlanRefusal, type QueueDoor, type QueueWork } from "../queue/plan-gate.js";
import {
	checkTaskBudgets,
	type EffectivePolicy,
	effectivePolicy,
	type OrgPolicy,
	readOrgPolicy,
	readTeamCeilings,
} from "../queue/policy.js";
import type { PlanState } from "../relay-account/plan.js";
import type { SettingsManager } from "../settings-manager.js";
import type { FleetScheduleControl } from "./schedule-commands.js";
import { FLEET_ACTIONS, type FleetAction, type FleetCommand } from "./snapshot.js";

/** A request body or a command's arguments: untrusted fields, checked by each action. */
export type ActionArgs = Readonly<Record<string, unknown>>;

export interface QueueScope {
	key: string;
	dir: string;
	store: QueueStore;
	file: QueueFile;
	agentDir: string;
	/** Where every queue on this machine lives, for the plan's count of the others. */
	home: string;
}

export async function openQueueScope(state: PanelState, agentDir: string, key: string): Promise<QueueScope> {
	const dir = state.queueDir(key);
	const file = await state.readQueueFile(key);
	if (!dir || !file) throw new HttpError(404, "No such queue on this machine.");
	return { key, dir, store: new QueueStore(dir), file, agentDir, home: state.home };
}

/**
 * The plan's gate (D-63), asked for this queue the way `relay queue` asks it, so the panel and relayevals.com are held
 * to the same limits as the terminal. A refusal is 402: the request was fine, and the plan is what says no. Answers
 * with the plan, so a caller that needs it does not ask again.
 */
async function checkScopePlan(
	scope: QueueScope,
	work: Pick<QueueWork, "what" | "unattended" | "door">,
): Promise<PlanState> {
	// The key is the queue's folder, `<owner>/<name>`, which is how the gate tells this queue from the others.
	const [owner = "", name = ""] = scope.key.split("/");
	try {
		return await checkQueuePlan({ agentDir: scope.agentDir, home: scope.home, repo: { owner, name }, ...work });
	} catch (error) {
		if (error instanceof PlanRefusal) throw new HttpError(402, error.message);
		throw error;
	}
}

/** The ceilings in force, read at the moment of the change, since either layer may have changed since the scope opened. */
export async function queueCeilings(scope: QueueScope): Promise<EffectivePolicy> {
	// D-64, C13: the team's pulled policy sits above both, and can only lower a ceiling.
	return effectivePolicy(
		await readOrgPolicy(scope.agentDir),
		(await scope.store.read()).policy,
		readTeamCeilings(scope.agentDir),
	);
}

export async function findQueueTask(scope: QueueScope, id: string): Promise<Task> {
	const task = (await scope.store.read()).tasks.find((candidate) => candidate.id === id);
	if (!task) throw new HttpError(404, `No task ${id} in this queue.`);
	return task;
}

/** A run reads only the commands sent after it started, so a command reaches an attempt only while a run works it. */
export async function isTaskLive(scope: QueueScope, task: Task): Promise<boolean> {
	return task.status === "running" && (await runningSupervisor(scope.dir)) !== undefined;
}

function notLive(task: Task, what: string): HttpError {
	return new HttpError(
		409,
		task.status === "running"
			? `Task ${task.id} stopped mid-attempt and no run is working it, so ${what} would never arrive. Start the run first.`
			: `Task ${task.id} is ${task.status}. ${what[0]?.toUpperCase()}${what.slice(1)} reaches only a running task.`,
	);
}

function budgetsFrom(args: ActionArgs): Partial<TaskBudgets> {
	const turns = optionalInteger(args.turns, "turns");
	const usd = optionalNumber(args.usd, "usd");
	return { ...(turns === undefined ? {} : { turns }), ...(usd === undefined ? {} : { usd }) };
}

export async function addQueueTask(
	scope: QueueScope,
	args: ActionArgs,
	/** The task it builds on, as `relay queue add --after` says it: the panel's own page names one, never a remote action. */
	options: { dependsOn?: string } = {},
): Promise<{ task: Task; budgets: Partial<TaskBudgets> }> {
	const brief = text(args.text, "text");
	const priority = priorityOf(args.priority);
	const budgets = budgetsFrom(args);
	await checkScopePlan(scope, { what: "add" });
	const ceilings = await queueCeilings(scope);
	refused(() => checkTaskBudgets(ceilings, budgets));
	const added = await refusedAsync(() =>
		scope.store.addTask({
			title: brief,
			brief,
			...(priority ? { priority } : {}),
			...(Object.keys(budgets).length > 0 ? { budgets } : {}),
			...(options.dependsOn ? { dependsOn: options.dependsOn } : {}),
		}),
	);
	return { task: added.task, budgets };
}

/**
 * A first task the suggester offered (REPO-11), added as `relay queue suggest` adds it: past the plan's gate, with the
 * brief built from what was found. An issue already in the queue is left as it is, as an import leaves it (D-28).
 */
export async function addSuggestedQueueTask(scope: QueueScope, task: SuggestedTask | NewTask): Promise<AddedTask> {
	await checkScopePlan(scope, { what: "add" });
	return refusedAsync(() => scope.store.addTask(task));
}

export async function retryQueueTask(
	scope: QueueScope,
	id: string,
	args: ActionArgs,
): Promise<{ task: Task; budgets: Partial<TaskBudgets>; note?: string }> {
	const budgets = budgetsFrom(args);
	const note = optionalText(args.note);
	const ceilings = await queueCeilings(scope);
	refused(() => checkTaskBudgets(ceilings, budgets));
	const task = await refusedAsync(() => scope.store.retryTask(id, { ...(note ? { note } : {}), budgets }));
	return { task, budgets, ...(note ? { note } : {}) };
}

export async function setQueueTaskPriority(
	scope: QueueScope,
	id: string,
	args: ActionArgs,
): Promise<{ task: Task; priority: Task["priority"] }> {
	const priority = priorityOf(args.priority);
	if (!priority) throw new HttpError(400, "Priority is high, normal or low.");
	const task = await refusedAsync(() => scope.store.setPriority(id, priority));
	return { task, priority };
}

export type TaskMove = { before: string } | { position: "top" | "bottom" };

export async function moveQueueTask(
	scope: QueueScope,
	id: string,
	args: ActionArgs,
): Promise<{ task: Task; to: TaskMove }> {
	const before = optionalText(args.before);
	const position = args.position === "top" || args.position === "bottom" ? args.position : undefined;
	if (!before && !position) throw new HttpError(400, "Say where to move the task: before a task, top or bottom.");
	const to: TaskMove = before ? { before } : { position: position ?? "top" };
	const task = await refusedAsync(() => scope.store.moveTask(id, to));
	return { task, to };
}

/** Saves the budgets for the next attempt, and sends them to a running attempt when a run works it. */
export async function budgetQueueTask(
	scope: QueueScope,
	id: string,
	args: ActionArgs,
): Promise<{ task: Task; before: Task; command?: ControlCommand }> {
	const budgets = budgetsFrom(args);
	if (budgets.turns === undefined && budgets.usd === undefined) {
		throw new HttpError(400, "Give turns, a spend budget, or both.");
	}
	const ceilings = await queueCeilings(scope);
	refused(() => checkTaskBudgets(ceilings, budgets));
	const before = await findQueueTask(scope, id);
	const task = await refusedAsync(() => scope.store.setBudgets(id, budgets));
	const command = (await isTaskLive(scope, before))
		? await sendControl(scope.dir, { action: "budget", taskId: id, ...budgets })
		: undefined;
	return { task, before, ...(command ? { command } : {}) };
}

export async function splitQueueTask(scope: QueueScope, id: string, args: ActionArgs): Promise<Task[]> {
	const parts = stringList(args.parts, "parts")
		.map((part) => part.trim())
		.filter(Boolean);
	return refusedAsync(() => scope.store.splitTask(id, parts));
}

export type CancelResult = { command: ControlCommand; note?: string } | { task: Task; note?: string };

/** A waiting task is removed; a running one is cancelled through its run's control channel, and only while a run works it. */
export async function cancelQueueTask(scope: QueueScope, id: string, args: ActionArgs): Promise<CancelResult> {
	const note = optionalText(args.note);
	const task = await findQueueTask(scope, id);
	if (task.status === "running") {
		if (!(await isTaskLive(scope, task))) throw notLive(task, "a cancel");
		const command = await sendControl(scope.dir, { action: "cancel", taskId: id, ...(note ? { note } : {}) });
		return { command, ...(note ? { note } : {}) };
	}
	const cancelled = await refusedAsync(() => scope.store.cancelTask(id, note));
	return { task: cancelled, ...(note ? { note } : {}) };
}

export async function messageQueueTask(scope: QueueScope, id: string, args: ActionArgs): Promise<ControlCommand> {
	const message = text(args.text, "text").trim();
	const task = await findQueueTask(scope, id);
	if (!(await isTaskLive(scope, task))) throw notLive(task, "a message");
	// DASH-10: an attempt paused now stops at the end of this turn and would never read the message: the next run reads
	// only what is sent after it starts. Refused, rather than lost. A drained queue sends no pause, and its running
	// attempt reads messages to its end.
	if ((await pausingAttempts(scope.store)).has(id)) throw pausingRefusal(id);
	return sendControl(scope.dir, { action: "message", taskId: id, text: message });
}

/** Why a message to an attempt that is stopping at the end of its turn for a pause is refused. */
export function pausingRefusal(id: string): HttpError {
	return new HttpError(
		409,
		`${id} is pausing and would stop before reading the message. Resume the queue first, then send it.`,
	);
}

/**
 * Drains the queue: it takes no new task, and the attempts a run is working finish (DASH-10 keeps this the queue's
 * pause). The queue page's Drain, Fleet's Drain and a remote `queue.pause` drain; only a run page's Pause and
 * `relay queue pause --now` stop a running attempt at the end of its turn (`pauseQueueNow`).
 */
export function drainQueue(scope: QueueScope, reason: string): Promise<QueuePause> {
	return scope.store.pause(reason);
}

/**
 * Lifts the queue's pause, drained or paused now, and lets an attempt still finishing the turn it was asked to pause at
 * go on. `resumed` says whether the queue was paused; a quarantined queue is refused.
 */
export function resumeQueue(scope: QueueScope): Promise<{ resumed: boolean; commands: ControlCommand[] }> {
	return refusedAsync(() => resumeQueueWork(scope.store));
}

/** The pid signalled, or undefined when no run was working the queue. */
export function stopQueue(scope: QueueScope): Promise<number | undefined> {
	return stopQueueRun(scope.dir);
}

export interface QueueRunStart extends UnattendedStart {
	/** The run is attached to the panel that started it, and stops when the panel does (Free, D-64). */
	attached?: boolean;
}

export interface RunQueueOptions {
	/** Starts the run in the background; tests replace it. */
	start?: typeof startUnattendedRun;
	/** The panel's attached runs, which it stops when it shuts down. */
	attached?: AttachedRuns;
}

/** Said when the panel starts a run on Free that the person was not told would be attached to it (D-64). */
export const ATTACHED_UNCONFIRMED =
	"This machine is on Free, so this run would work only while the panel is open: closing the panel stops it and puts its task back in the queue. Nothing started. Start it again to confirm.";

/**
 * Starts a run working the queue, in the background.
 *
 * ── WHO MAY START ONE, AND HOW LONG IT LIVES (D-54, D-63, D-64) ──
 *
 * On a paid plan the run is detached, as `relay queue run --unattended` is: it keeps working after the panel closes.
 *
 * On Free, work runs only while something the person has open is running it — a terminal, or the panel. From the
 * panel, the run is attached to the panel's process: the panel stops it as it shuts down, and the run stops itself
 * once the panel is gone however it went (`stopWhenAsked`). Either way its running attempt goes back to the queue, as
 * after `relay queue stop`.
 *
 * The panel says so before it starts, and the request says the person confirmed it (`confirmedAttached`). The page
 * reads the plan from the cache, and the gate may have just heard otherwise from Relay — a trial that ended — so an
 * attached run the page did not announce is refused rather than started, and the page asks again.
 *
 * From relayevals.com, a run is unattended by nature: nobody is at the machine. So the gate is asked the unattended
 * question, and on Free it refuses with its own sentence, offline rule included, and nothing starts.
 *
 * The plan is the one the gate answered with, so it is asked once.
 */
export async function runQueue(
	scope: QueueScope,
	input: {
		hours?: number;
		spendCapUsd?: number;
		/** The panel said the run would be attached to it, and the person confirmed (D-64). */
		confirmedAttached?: boolean;
	},
	door: Exclude<QueueDoor, "terminal">,
	options: RunQueueOptions = {},
): Promise<QueueRunStart> {
	const queue = await scope.store.read();
	if (queue.quarantined) throw new HttpError(409, "The repository is quarantined. Lift the quarantine first.");
	if (queue.paused) throw new HttpError(409, "The queue is paused. Resume it first.");
	const { plan } = await checkScopePlan(scope, {
		what: "run",
		...(door === "remote" ? { unattended: true, door } : {}),
	});
	const attach = door === "panel" && !plan.limits.unattended;
	if (attach && input.confirmedAttached !== true) throw new HttpError(409, ATTACHED_UNCONFIRMED);
	const holder = options.attached?.holder ?? process.pid;
	const start = options.start ?? startUnattendedRun;
	const started = await start({
		repoPath: scope.file.repo.path,
		queueDir: scope.dir,
		...(input.hours === undefined ? {} : { deadline: Date.now() + input.hours * 3_600_000 }),
		...(input.spendCapUsd === undefined ? {} : { spendCapUsd: input.spendCapUsd }),
		...(attach ? { attachedTo: holder } : {}),
	});
	// A run already working the queue was started by someone else, and this start changed nothing about it.
	if (!attach || started.alreadyRunning !== undefined) return started;
	if (started.pid !== undefined) options.attached?.add(scope.dir, started.pid);
	return { ...started, attached: true };
}

/** Pauses the queue until a person lifts the quarantine, and stops the run working it. */
export async function quarantineQueue(
	dir: string,
	reason: string | undefined,
): Promise<{ quarantined: QueueQuarantine; stopped?: number }> {
	const quarantined = await new QueueStore(dir).quarantine(reason);
	const stopped = await stopQueueRun(dir);
	return { quarantined, ...(stopped ? { stopped } : {}) };
}

export function unquarantineQueue(scope: QueueScope): Promise<boolean> {
	return scope.store.liftQuarantine();
}

/** Replaces the repository's ceilings, which must stay at or below the organization's. */
export async function setQueuePolicy(
	scope: QueueScope,
	args: ActionArgs,
): Promise<{ before?: RepoPolicy; saved?: RepoPolicy }> {
	const next = await refusedAsync(() => repoPolicyFrom(scope.agentDir, args));
	const before = (await scope.store.read()).policy;
	const saved = await refusedAsync(() => scope.store.setPolicy(next));
	return { ...(before ? { before } : {}), ...(saved ? { saved } : {}) };
}

/** Replaces the organization's ceilings. */
export async function setOrganizationPolicy(
	agentDir: string,
	args: ActionArgs,
): Promise<{ before: OrgPolicy; saved: OrgPolicy }> {
	const before = await readOrgPolicy(agentDir);
	const saved = await refusedAsync(() => saveOrgPolicy(agentDir, args));
	return { before, saved };
}

export async function setLearningEnabled(
	settings: Pick<SettingsManager, "setAutoRefineEnabled" | "flush">,
	enabled: boolean,
): Promise<void> {
	settings.setAutoRefineEnabled(enabled);
	await settings.flush();
}

/** Every queue stops taking tasks; running attempts finish. Pause all drains every queue (DASH-10). */
export async function pauseAllQueues(state: PanelState, reason: string): Promise<string[]> {
	const keys = await state.queueKeys();
	for (const key of keys) {
		const dir = state.queueDir(key);
		if (dir) await new QueueStore(dir).pause(reason);
	}
	return keys;
}

/** Every queue pauses and every queue run stops; their attempts go back to their queues. */
export async function stopAllQueues(state: PanelState, reason: string): Promise<{ keys: string[]; stopped: number[] }> {
	const keys = await state.queueKeys();
	const stopped: number[] = [];
	for (const key of keys) {
		const dir = state.queueDir(key);
		if (!dir) continue;
		await new QueueStore(dir).pause(reason);
		const pid = await stopQueueRun(dir);
		if (pid) stopped.push(pid);
	}
	return { keys, stopped };
}

// ---------------------------------------------------------------------------
// Commands from relayevals.com (D-57)
// ---------------------------------------------------------------------------

/** A command older than this when it arrives is refused: whoever sent it has stopped waiting for it. */
export const COMMAND_TTL_MS = 10 * 60 * 1000;

export const CONTROL_OFF_MESSAGE = `This machine does not take commands from relayevals.com. Turn it on with \`${APP_NAME} remote on --control\`.`;

const COMMAND_ID = /^fc_[0-9a-f]{24}$/;
const TASK_ID = /^t\d{4,}$/;
const QUEUE_ACTIONS = new Set<FleetAction>([
	"queue.pause",
	"queue.resume",
	"queue.stop",
	"queue.run",
	"queue.quarantine",
	"queue.unquarantine",
	"queue.add",
	"policy.repo",
]);

export interface FleetCommandDeps {
	agentDir: string;
	state: PanelState;
	settingsManager: Pick<SettingsManager, "setAutoRefineEnabled" | "flush">;
	audit: AuditLog;
	/** Whether this machine takes commands, as `remote.json` says now. */
	controlEnabled: boolean;
	/** When the sync that carried the command was answered. */
	receivedAt: number;
	/** Starts a queue run in the background; tests replace it. */
	startRun?: typeof startUnattendedRun;
	/**
	 * PRO-02. What `schedule.add|edit|cancel` goes through: the machine's agent daemons, as `relay schedule` reaches
	 * them (`core/fleet/schedule-commands.ts`). Absent on a caller that does not offer them, and then a schedule
	 * command is refused by name rather than dropped.
	 */
	schedules?: FleetScheduleControl;
	/**
	 * PRO-02. What `models.tiers` writes through: the panel's own Models page function, so a tier set from
	 * relayevals.com is the tier set in `relay panel`. Absent has the same meaning as above.
	 */
	models?: ModelsServices;
	/**
	 * What the connection commands reach (`core/connections/actions.ts`): sign-ins, settings, the environment store and
	 * the background sign-ins. Absent on a caller that does not offer them, and then each is refused by name.
	 */
	connections?: ConnectionCommandDeps;
	/**
	 * D-102: what `github.issue`, `github.pull_request`, `github.stop` and `github.requirements` record a GitHub task through
	 * (`core/meta/github/command.ts`). Absent on a caller that does not offer them, and then each is refused by name.
	 */
	github?: GitHubCommandDeps;
}

export interface FleetCommandResult {
	status: "applied" | "refused";
	message: string;
	/** Words of the message to keep as they are when it is cleaned for the ack (`FleetAck.keep`). */
	keep?: string[];
}

/**
 * A command as the server sent it, or undefined when it is not one this machine can read or ack. An unknown action is
 * kept, so it can be refused by name.
 */
export function readFleetCommand(value: unknown): FleetCommand | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const record = value as Record<string, unknown>;
	const { id, createdAt, createdBy, queueKey, taskId, action, args } = record;
	if (typeof id !== "string" || !COMMAND_ID.test(id)) return undefined;
	if (typeof createdAt !== "number" || !Number.isFinite(createdAt)) return undefined;
	if (typeof action !== "string") return undefined;
	return {
		id,
		createdAt,
		createdBy: typeof createdBy === "string" ? createdBy.slice(0, 60) : "unknown",
		...(typeof queueKey === "string" ? { queueKey } : {}),
		...(typeof taskId === "string" ? { taskId } : {}),
		// Checked against FLEET_ACTIONS before anything is applied, and refused by name when it is not one of them.
		action: action as FleetAction,
		args: args && typeof args === "object" && !Array.isArray(args) ? (args as Record<string, unknown>) : {},
	};
}

/**
 * Applies one command through the same functions as the panel, and writes it to the audit log as `remote.<action>`.
 * Resolves with what happened; never rejects.
 */
export async function applyFleetCommand(command: FleetCommand, deps: FleetCommandDeps): Promise<FleetCommandResult> {
	let result: FleetCommandResult;
	try {
		result = await decide(command, deps);
	} catch (error) {
		result = { status: "refused", message: error instanceof Error ? error.message : String(error) };
	}
	const known = isFleetAction(command.action);
	// A connection command's target is a name (a provider, a server, a variable and its scope), never its arguments:
	// those may hold a sealed secret or an address.
	const target = !known
		? ""
		: isConnectionAction(command.action)
			? (connectionAuditTarget(command) ?? "")
			: isGitHubAction(command.action)
				? githubAuditTarget(command.action, command.args)
				: [command.queueKey, command.taskId].filter(Boolean).join(" ");
	try {
		await deps.audit.append(`remote.${known ? command.action : "unknown"}`, target || undefined, {
			command: command.id,
			by: command.createdBy,
			status: result.status,
		});
	} catch (error) {
		result = {
			...result,
			message: `${result.message} The audit log could not be written: ${error instanceof Error ? error.message : String(error)}`,
		};
	}
	return result;
}

const GITHUB_ACTIONS = ["github.issue", "github.pull_request", "github.stop", "github.requirements"] as const;

function isGitHubAction(action: FleetAction): action is (typeof GITHUB_ACTIONS)[number] {
	return (GITHUB_ACTIONS as readonly string[]).includes(action);
}

/**
 * A GitHub task's line in the audit log names its issue or pull request, `owner/name#<n>`, and nothing it carries
 * besides; a stop and a correction name the task's ref, the one id each carries to name it by.
 */
function githubAuditTarget(action: (typeof GITHUB_ACTIONS)[number], args: Readonly<Record<string, unknown>>): string {
	if (action === "github.stop") {
		const read = readGitHubStopArgs(args);
		return typeof read === "string" ? "" : read.ref;
	}
	if (action === "github.requirements") {
		const read = readGitHubRequirementsArgs(args);
		return typeof read === "string" ? "" : read.ref;
	}
	if (action === "github.pull_request") {
		const read = readGitHubPullRequestArgs(args);
		return typeof read === "string" ? "" : `${read.repo}#${read.pullRequest}`;
	}
	const read = readGitHubIssueArgs(args);
	return typeof read === "string" ? "" : `${read.repo}#${read.issue}`;
}

function isFleetAction(value: string): value is FleetAction {
	return FLEET_ACTIONS.some((action) => action === value);
}

const applied = (message: string): FleetCommandResult => ({ status: "applied", message });
const refusal = (message: string): FleetCommandResult => ({ status: "refused", message });

async function decide(command: FleetCommand, deps: FleetCommandDeps): Promise<FleetCommandResult> {
	if (!deps.controlEnabled) return refusal(CONTROL_OFF_MESSAGE);
	if (deps.receivedAt - command.createdAt > COMMAND_TTL_MS) {
		return refusal("The command expired: it was sent more than 10 minutes before this machine received it.");
	}
	if (!isFleetAction(command.action)) {
		return refusal(`This version of Relay does not know the action ${command.action}. Update Relay on this machine.`);
	}
	const problem = checkArgs(command);
	if (problem) return refusal(problem);
	if (isConnectionAction(command.action)) {
		if (!deps.connections) {
			return refusal(`This ${APP_NAME} cannot change connections from relayevals.com. Update it on this machine.`);
		}
		return applyConnectionCommand(command, deps.connections);
	}
	/* D-102: an issue, or a follow-up on a pull request Relay opened, that relayevals.com's GitHub App hands this
	   machine, or a task to stop. Recorded here; worked by the sync loop. */
	if (isGitHubAction(command.action)) {
		if (!deps.github) {
			return refusal(`This ${APP_NAME} cannot take GitHub tasks from relayevals.com. Update it on this machine.`);
		}
		if (command.action === "github.pull_request") return applyGitHubPullRequestCommand(command.args, deps.github);
		if (command.action === "github.stop") return applyGitHubStopCommand(command.args, deps.github);
		if (command.action === "github.requirements") return applyGitHubRequirementsCommand(command.args, deps.github);
		return applyGitHubIssueCommand(command.args, deps.github);
	}
	const { args, createdBy } = command;
	const by = createdBy.replace(/[^A-Za-z0-9-]/gu, "") || "someone";
	switch (command.action) {
		case "learning.pause":
		case "learning.resume":
			await setLearningEnabled(deps.settingsManager, command.action === "learning.resume");
			return applied(
				command.action === "learning.resume"
					? "Resumed learning; refine writes again from the next session."
					: "Paused learning; sessions still read what refine wrote.",
			);
		case "fleet.pause-all": {
			const keys = await pauseAllQueues(deps.state, `paused from relayevals.com by ${by}: pause all`);
			return applied(`Paused ${plural(keys.length, "queue")}; running attempts finish.`);
		}
		case "fleet.stop-all": {
			const { keys, stopped } = await stopAllQueues(deps.state, `paused from relayevals.com by ${by}: stop all`);
			return applied(`Paused ${plural(keys.length, "queue")} and stopped ${plural(stopped.length, "run")}.`);
		}
		case "policy.org": {
			await setOrganizationPolicy(deps.agentDir, args);
			return applied("Saved the organization's ceilings. Every queue is held to them from its next task.");
		}
		case "schedule.add":
		case "schedule.edit":
		case "schedule.cancel":
			return changeSchedule(command.action, args, deps);
		case "models.tiers":
			return setRouterTiers(args, deps);
		default:
			break;
	}
	if (!command.queueKey) return refusal("The command names no queue.");
	const scope = await openQueueScope(deps.state, deps.agentDir, command.queueKey);
	switch (command.action) {
		case "queue.pause":
			// A drain, as relayevals.com's Drain and its copy say (DASH-10). Pausing a live attempt now is the panel's and
			// the terminal's; a remote command for it would need a new action on relayevals.com.
			await drainQueue(scope, `paused from relayevals.com by ${by}`);
			return applied("Paused the queue; running attempts finish.");
		case "queue.resume": {
			const { resumed, commands } = await resumeQueue(scope);
			if (!resumed && commands.length === 0) return applied("The queue was not paused.");
			const run = await runningSupervisor(scope.dir);
			return applied(
				run
					? `Resumed the queue; the run working it goes on${commands.length > 0 ? " without pausing" : ""}.`
					: "Resumed the queue. No run is working it: start one to go on, and a paused attempt resumes its session.",
			);
		}
		case "queue.stop": {
			const pid = await stopQueue(scope);
			return applied(
				pid
					? `Stopped the run (pid ${pid}); its running attempts go back to the queue.`
					: "No run was working the queue.",
			);
		}
		case "queue.run": {
			const started = await runQueue(
				scope,
				{
					...numberArg("hours", optionalNumber(args.hours, "hours")),
					...numberArg("spendCapUsd", optionalNumber(args.spendCapUsd, "spendCapUsd")),
				},
				"remote",
				deps.startRun ? { start: deps.startRun } : {},
			);
			return applied(
				started.alreadyRunning
					? `A run is already working the queue (pid ${started.alreadyRunning}).`
					: `Started a run${started.pid ? ` (pid ${started.pid})` : ""}.`,
			);
		}
		case "queue.quarantine": {
			const { stopped } = await quarantineQueue(scope.dir, optionalText(args.reason));
			return applied(`Quarantined the queue${stopped ? ` and stopped its run (pid ${stopped})` : ""}.`);
		}
		case "queue.unquarantine":
			return applied((await unquarantineQueue(scope)) ? "Lifted the quarantine." : "The queue was not quarantined.");
		case "queue.add": {
			/* `#123` IS AN ISSUE, not a task's text. The panel and `relay queue add`
			   import it with its title, body and link (D-28); a remote command has no
			   job runner to do that here, and storing the four characters as a task
			   would queue work nobody asked for. */
			if (typeof args.text === "string" && /^#\d+$/u.test(args.text.trim())) {
				return refusal(
					`A remote add cannot import an issue. On that machine, add ${args.text.trim()} in ${APP_NAME} panel or run ${APP_NAME} queue add '${args.text.trim()}'.`,
				);
			}
			const { task } = await addQueueTask(scope, args);
			return applied(`Added ${task.id}.`);
		}
		case "policy.repo":
			await setQueuePolicy(scope, args);
			return applied("Saved the repository's ceilings.");
		default:
			break;
	}
	const id = command.taskId;
	if (!id) return refusal("The command names no task.");
	await findQueueTask(scope, id);
	switch (command.action) {
		case "task.retry":
			await retryQueueTask(scope, id, args);
			return applied(`Sent ${id} back to the queue for one more attempt.`);
		case "task.priority": {
			const { priority } = await setQueueTaskPriority(scope, id, args);
			return applied(`${id} is now ${priority} priority.`);
		}
		case "task.move": {
			const { to } = await moveQueueTask(scope, id, args);
			return applied("before" in to ? `Moved ${id} before ${to.before}.` : `Moved ${id} to the ${to.position}.`);
		}
		case "task.budget": {
			const { task, command: sent } = await budgetQueueTask(scope, id, args);
			const budget = `${plural(task.budgets.turns, "turn")}${task.budgets.usd === undefined ? "" : ` and ${formatUsd(task.budgets.usd)}`}`;
			return applied(
				`Set ${id}'s budget to ${budget}${sent ? "; the running attempt gets it at the end of its turn" : ""}.`,
			);
		}
		case "task.split": {
			const parts = await splitQueueTask(scope, id, args);
			return applied(`Split ${id} into ${parts.map((part) => part.id).join(", ")}.`);
		}
		case "task.cancel": {
			const result = await cancelQueueTask(scope, id, args);
			return applied(
				"command" in result ? `Asked the run to cancel ${id} at the end of its turn.` : `Cancelled ${id}.`,
			);
		}
		case "task.message":
			await messageQueueTask(scope, id, args);
			return applied(`Sent the message to ${id}; the run reads it at the end of its turn.`);
		default:
			return refusal(`The action ${command.action} is not one this machine applies.`);
	}
}

// ---------------------------------------------------------------------------
// Schedules and tiers, changed from relayevals.com (PRO-02)
// ---------------------------------------------------------------------------

/** A schedule's id, as the daemons make them and the snapshot sends them back. */
const SCHEDULE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** An agent, as `relay schedule add <agent>` names one. */
const AGENT_SELECTOR = /^[A-Za-z0-9._-]{1,64}$/;

/** A tier's model, as Relay's catalogue names it; empty takes the tier back to the default model. */
const CATALOGUE_MODEL = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._:@~/-]+$/;

const TIER_NAMES = ["decider", "strong", "fast"] as const;

/**
 * Adds, names or cancels one of this machine's schedules, through the daemons `relay schedule` asks (D-57's PRO-02
 * amendment).
 *
 * A COMMAND FOR A SCHEDULE THAT IS GONE IS REFUSED, not quietly dropped: `schedule-commands.ts` asks every daemon and
 * says so when none has it, so the person who sent it learns it was cancelled since the page last looked.
 *
 * THE PROMPT IS STORED AND NOT RUN. `schedule.add` registers a job with its own schedule; the daemon's scheduler sends
 * the prompt when that schedule says, never on arrival.
 */
async function changeSchedule(
	action: "schedule.add" | "schedule.edit" | "schedule.cancel",
	args: ActionArgs,
	deps: FleetCommandDeps,
): Promise<FleetCommandResult> {
	const schedules = deps.schedules;
	if (!schedules) {
		return refusal(`This ${APP_NAME} cannot change schedules from relayevals.com. Update it on this machine.`);
	}
	if (action === "schedule.add") {
		const label = optionalText(args.label);
		const outcome = await schedules.add({
			agent: text(args.agent, "agent"),
			when: text(args.when, "when"),
			prompt: text(args.prompt, "prompt"),
			...(label ? { label } : {}),
		});
		return applied(
			`Scheduled ${outcome.id}${outcome.nextRunAt ? `, next ${outcome.nextRunAt}` : ""}. Its prompt runs when it fires, not now.`,
		);
	}
	const id = text(args.id, "id");
	if (action === "schedule.cancel") {
		return applied(`Cancelled ${(await schedules.cancel({ id })).id}.`);
	}
	const label = typeof args.label === "string" ? args.label.trim() : "";
	const outcome = await schedules.edit({ id, label });
	return applied(outcome.label ? `Named ${outcome.id} "${outcome.label}".` : `Cleared the name of ${outcome.id}.`);
}

/**
 * Sets the three tiers, through the panel's own `setTiers` (PRO-02): the same ceiling on which models this machine can
 * use, and the same refusal in its words for one it cannot. A task already routed keeps its model (D-46).
 */
async function setRouterTiers(args: ActionArgs, deps: FleetCommandDeps): Promise<FleetCommandResult> {
	const models = deps.models;
	if (!models) {
		return refusal(`This ${APP_NAME} cannot change the tiers from relayevals.com. Update it on this machine.`);
	}
	const tiers: { decider?: string; strong?: string; fast?: string } = {};
	for (const tier of TIER_NAMES) {
		const value = args[tier];
		if (value === undefined) continue;
		if (typeof value !== "string") throw new HttpError(400, `${tier} must be a model name.`);
		tiers[tier] = value.trim();
	}
	if (Object.keys(tiers).length === 0) throw new HttpError(400, "Name a model for at least one tier.");
	await setTiers(models, tiers);
	const said = TIER_NAMES.filter((tier) => tiers[tier] !== undefined).map((tier) =>
		tiers[tier] ? `${tier} ${tiers[tier]}` : `${tier} back to the default model`,
	);
	return applied(`Set ${said.join(", ")}. Tasks routed from now on use them; ones already routed keep their model.`);
}

/** The contract's limits on what a command may carry, checked again here: the server is not the only line. */
function checkArgs(command: FleetCommand): string | undefined {
	const { action, args } = command;
	if (isConnectionAction(action)) return checkConnectionArgs(command);
	const needsQueue = QUEUE_ACTIONS.has(action) || action.startsWith("task.");
	if (needsQueue && (typeof command.queueKey !== "string" || command.queueKey.length > 120)) {
		return "The command names no queue.";
	}
	if (action.startsWith("task.") && (typeof command.taskId !== "string" || !TASK_ID.test(command.taskId))) {
		return "The command names no task.";
	}
	const longer = (field: string, max: number): string | undefined => {
		const value = args[field];
		return typeof value === "string" && value.length > max ? `${field} is longer than ${max} characters.` : undefined;
	};
	/** A field that must be a string of Relay's own shape: an id, a selector (PRO-02). */
	const shaped = (field: string, pattern: RegExp): string | undefined => {
		const value = args[field];
		return typeof value === "string" && pattern.test(value) ? undefined : `${field} is not one this machine knows.`;
	};
	switch (action) {
		case "queue.add":
		case "task.message":
			return longer("text", 2000);
		case "task.retry":
		case "task.cancel":
			return longer("note", 500);
		case "queue.quarantine":
			return longer("reason", 120);
		case "task.split": {
			const parts = args.parts;
			if (!Array.isArray(parts) || parts.length < 2 || parts.length > 10) {
				return "A task splits into 2 to 10 parts.";
			}
			return parts.some((part) => typeof part !== "string" || part.length > 500)
				? "Each part is text of at most 500 characters."
				: undefined;
		}
		/* PRO-02. The site bounds these too; a machine that trusted only the site would take whatever reached it. */
		case "schedule.add":
			return (
				shaped("agent", AGENT_SELECTOR) ??
				longer("when", 80) ??
				longer("prompt", 2000) ??
				longer("label", MAX_SCHEDULE_LABEL_LENGTH) ??
				(typeof args.prompt === "string" && args.prompt.trim().length > 0
					? undefined
					: "A schedule needs the prompt it sends.")
			);
		case "schedule.edit":
			return shaped("id", SCHEDULE_ID) ?? longer("label", MAX_SCHEDULE_LABEL_LENGTH);
		case "schedule.cancel":
			return shaped("id", SCHEDULE_ID);
		case "models.tiers": {
			for (const tier of TIER_NAMES) {
				const value = args[tier];
				if (value === undefined) continue;
				if (typeof value !== "string" || value.length > 120) return `${tier} must be a model name.`;
				if (value.length > 0 && !CATALOGUE_MODEL.test(value)) {
					return `${tier} must be a model as the catalogue names it, provider/id.`;
				}
			}
			return TIER_NAMES.some((tier) => args[tier] !== undefined) ? undefined : "Name a model for at least one tier.";
		}
		default:
			return undefined;
	}
}

function numberArg<K extends string>(key: K, value: number | undefined): Partial<Record<K, number>> {
	return value === undefined ? {} : ({ [key]: value } as Partial<Record<K, number>>);
}

function plural(count: number, word: string): string {
	return `${count} ${word}${count === 1 ? "" : "s"}`;
}
