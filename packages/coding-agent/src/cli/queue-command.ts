/**
 * `relay queue`: a backlog in, verified branches and pull requests out.
 *
 * A repository's queue lives under the agent directory at `supervisor/<owner>/<repo>/`, beside its task worktrees,
 * sessions, run logs and run reports. Nothing is written into the repository except the blueprint and the task branches.
 */

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { parseArgs } from "node:util";
import { isRelayModelName } from "@relay/ai";
import {
	ActionsCheckRunner,
	AUTONOMY_LEVELS,
	type AutonomyLevel,
	acquireSupervisorLock,
	andList,
	BLUEPRINT_PATH,
	type Blueprint,
	bringsChecks,
	type CheckRunner,
	CommandCheckRunner,
	chooseTier,
	DependencyCache,
	defaultBaseBranch,
	describeProfile,
	describeStopReason,
	detectProject,
	formatDuration,
	formatUsd,
	GitHubPublisher,
	gateCommands,
	getIssue,
	HEARTBEAT_STALE_MS,
	type IssueDetails,
	issueBrief,
	LocalCheckRunner,
	listOpenIssuesWithLabel,
	loadBlueprint,
	type ModelPolicy,
	machineEnvironment,
	newPlanId,
	newRunId,
	orderedTasks,
	type PlannedTask,
	pauseQueueNow,
	pausingAttempts,
	priorityFromLabels,
	proofSummary,
	pruneQueueHistory,
	type QueueFile,
	QueueStore,
	queueDirFor,
	type RepoIdentity,
	type RepoPolicy,
	RUNNERS_NEED_TEAM,
	RunEventLog,
	RunnerNotUsed,
	type RunRequest,
	resolveGitHubToken,
	resolveRepoIdentity,
	resumeQueueWork,
	runDirFor,
	runningSupervisor,
	runningSupervisorPid,
	runSupervisor,
	SET_UP_PARKED_REASON,
	type SetUpOptions,
	type SetupAdvisor,
	SshCheckRunner,
	type SupervisorSummary,
	sendControl,
	setUpTaskOf,
	startSupervisorHeartbeat,
	statusWord,
	suggestFirstTasks,
	type Task,
	type TaskBudgets,
	type TaskPriority,
	type TaskSuggestion,
	type TaskWorkflow,
	type TokenBuckets,
	tryWord,
	upstreamsOf,
	writePlanRecord,
	writeRunReport as writeReport,
} from "@relay/supervisor";
import { APP_NAME, getAgentDir } from "../config.js";
import { describeClaudePlanSwitchRemap, remapAfterClaudePlanSwitch } from "../core/claude-plan/migrate.js";
import { isClaudePlanEnabled } from "../core/claude-plan/runtime.js";
import { configureClaudePlanStream } from "../core/claude-plan/stream.js";
import {
	claudePlanUnattendedRefusal,
	isClaudePlanModel,
	taskRunsOnClaudePlan,
} from "../core/claude-plan/unattended.js";
import { clientProjectFromIdentity } from "../core/client/model.js";
import { learnFromPullRequests } from "../core/client/pulls.js";
import { clientModelEnabled } from "../core/client/switch.js";
import { aboutThePerson, budgetHabitUsd, runClientWords } from "../core/client/view.js";
import { environmentFor } from "../core/connections/environment.js";
import { countBlocked, countQueueRunStart } from "../core/counts/sender.js";
import { countTaskMoment } from "../core/counts/task-moments.js";
import { ensureRemoteAgent } from "../core/fleet/remote.js";
import { readDeclaredHarnesses } from "../core/meta/arms/declared.js";
import { ARM_PORTS_DIR, ArmPortBlocks } from "../core/meta/arms/ports.js";
import { readNeverRules } from "../core/meta/arms/questions.js";
import { machinePool, providerPools } from "../core/meta/limits.js";
import { metaEnabled } from "../core/meta/parts.js";
import { queueRunnerFor } from "../core/meta/queue-runner.js";
import { fillPullOutcomes } from "../core/meta/router/pulls.js";
import { metaRouterEnabled } from "../core/meta/router/switch.js";
import { metaRunNote } from "../core/meta/switch.js";
import { understandEnabled } from "../core/meta/understand/switch.js";
import { type GitHubSource, refreshProofLevels, withProofLevels } from "../core/meta/verify/levels.js";
import { metaVerifyEnabled, verifierModel } from "../core/meta/verify/switch.js";
import { createRealParts } from "../core/meta/wire.js";
import { ModelHealth } from "../core/model-team.js";
import { connectedIn, ModelWatch, modelWatchEnabled, newModelWords, waitingModels } from "../core/model-watch.js";
import { PlanShares } from "../core/plan-usage/budget.js";
import { sharedKeepAwake } from "../core/plan-usage/keep-awake.js";
import { PlanUsageStore, setPlanUsageSink } from "../core/plan-usage/store.js";
import { formatUntrustedProjectNotice } from "../core/project-trust.js";
import { adapterEnabled, QueueAdapter, sessionSubagentDepth } from "../core/queue/adapter.js";
import { offerBlueprintCommit } from "../core/queue/blueprint-commit.js";
import type { DeciderAccess } from "../core/queue/consults.js";
import {
	contractResult,
	firstResultLines,
	firstTaskOf,
	type PushPorts,
	type TaskContract,
	taskContract,
} from "../core/queue/contract.js";
import {
	attachedProcessAlive,
	FAILED_WHEN_TRIED,
	type PreparedBlueprint,
	prepareBlueprint,
	type SetupProgress,
	startUnattendedRun,
	stopQueueRun,
	stopWhenAsked,
} from "../core/queue/control.js";
import { planRequest, readPlanContext } from "../core/queue/decider.js";
import { QueueFinalCheck } from "../core/queue/final-check.js";
import { type PlanSetUp, planSetUp, runSetUp, SET_UP_PLAN_NOTE, SET_UP_TASK } from "../core/queue/fresh-setup.js";
import { readTaskLearning } from "../core/queue/learning.js";
import { ceilingReached } from "../core/queue/ledger.js";
import { checkQueuePlan } from "../core/queue/plan-gate.js";
import {
	type Ceiling,
	checkAutonomyEnforced,
	checkRepoPolicy,
	checkTaskBudgets,
	type EffectivePolicy,
	effectivePolicy,
	type OrgPolicy,
	readOrgPolicy,
	readTeamCeilings,
} from "../core/queue/policy.js";
import { QueueReviewer } from "../core/queue/reviewer.js";
import { DeciderBudget, describeTiers, loadRouting, QueueRouter, type Routing } from "../core/queue/router.js";
import { ensureRuntime, runInstall } from "../core/queue/runtime-check.js";
import { sandboxImageSeen, startSandboxImage } from "../core/queue/sandbox-image.js";
import { createSetupAdvisor } from "../core/queue/setup-advisor.js";
import {
	currentCatalogIdentity,
	pinTaskReleaseEnabled,
	QueueReleasePinning,
	runningRelease,
	withoutUnshownRelease,
} from "../core/queue/task-release.js";
import {
	DEFAULT_QUEUE_LIMITS,
	QueueTaskRunner,
	type QueueTaskRunnerOptions,
	resolveDefaultModel,
	resolveModel,
} from "../core/queue/task-runner.js";
import { QueueUsageReporter } from "../core/queue/usage.js";
import { type PlanFreshness, type PlanState, refusalLine } from "../core/relay-account/plan.js";
import { spendGateHolds, spendGateNeedsYou, spendGateState } from "../core/relay-account/spend.js";
import { cachedTeamPolicy } from "../core/relay-account/team-policy.js";
import { reportSessionUsageInBackground } from "../core/relay-account/usage.js";
import type { TaskLimitSetting } from "../core/relay-credits/limits.js";
import { RelayCombination } from "../core/relay-models/combination.js";
import { relayFinalCheck } from "../core/relay-models/picks.js";
import { refreshRelayRoster, relayModelsState } from "../core/relay-models/roster.js";
import { SANDBOX_IMAGE_NOTICE, SandboxCheckRunner } from "../core/sandbox/check-runner.js";
import { e2bEstimateNote, e2bTasksEnabled, setUpE2BTasks } from "../core/sandbox/e2b-tasks.js";
import { relaySandboxAccess } from "../core/sandbox/relay-sandboxes.js";
import { type AgentSessionServices, createAgentSessionServices } from "../core/sdk.js";
import { passWords, readCapabilities } from "../core/self/self-model.js";
import { selfModelEnabled } from "../core/self/self-model-switch.js";
import { SettingsManager } from "../core/settings-manager.js";
import { afterIds } from "../core/workflows/switch.js";
import type { SelfCapability } from "../panel/api-types.js";
import { tildePath } from "../panel/state.js";
import {
	type Ask,
	askAtTerminal,
	CONTRACT_QUESTION,
	type ContractAnswer,
	choiceTask,
	type FirstTaskChoice,
	firstTaskHint,
	firstTaskQuestion,
	formatContract,
	formatFirstTasks,
	readContractAnswer,
	readFirstTaskChoice,
} from "./first-task-screen.js";
import { queuedRow } from "./queued-row.js";

/** Kept here for callers that read it from the queue command; it lives with the other issue rules (D-06, D-28). */
export { priorityFromLabels };

import {
	nothingRanLine,
	QuietRunProgress,
	quietRunWanted,
	runSummaryLines,
	setupResultLine,
	setupStartLine,
} from "./queue-run-quiet.js";
import { runQueueRunnable } from "./queue-runnable.js";
import { chooseRepository, reposHome, repositoryAt } from "./repository-step.js";
import { askInTerminal } from "./terminal-question.js";

const PRIORITIES: ReadonlySet<string> = new Set<TaskPriority>(["high", "normal", "low"]);
/** The session checks its own time limit only between turns, so an attempt gets ten more minutes to wrap up. */
const ATTEMPT_GRACE_MS = 10 * 60 * 1000;
const MAX_TITLE_COLUMN = 56;
const STATUS_ORDER = ["running", "queued", "verified", "parked"] as const;
const DAY_MS = 24 * 60 * 60 * 1000;
/**
 * How long the offer to commit a new blueprint waits for an answer. A foreground run is often left to work through the
 * night, so a question nobody answers must not hold it up.
 */
const COMMIT_OFFER_WAIT_MS = 60 * 1000;
/** How long the offer to install a missing runtime waits: unanswered, the run pauses the queue as an unattended one does. */
const RUNTIME_OFFER_WAIT_MS = 2 * 60 * 1000;

interface OpenQueue {
	identity: RepoIdentity;
	dir: string;
	store: QueueStore;
}

/**
 * Runs `relay queue <add|suggest|plan|list|rm|run|stop|pause|resume|retry|priority|move|budget|split|cancel|message|
 * quarantine|unquarantine|policy|prune>`. Returns the process exit code.
 */
export async function runQueueCommand(args: string[], cwd = process.cwd()): Promise<number> {
	const [subcommand, ...rest] = args;
	switch (subcommand) {
		case "add":
			return queueAdd(rest, cwd);
		case "suggest":
			return queueSuggest(rest, cwd);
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
		case "move":
			return queueMove(rest, cwd);
		case "budget":
			return queueBudget(rest, cwd);
		case "split":
			return queueSplit(rest, cwd);
		case "cancel":
			return queueCancel(rest, cwd);
		case "message":
			return queueMessage(rest, cwd);
		case "quarantine":
			return queueQuarantine(rest, cwd);
		case "unquarantine":
			return queueUnquarantine(rest, cwd);
		case "policy":
			return queuePolicy(rest, cwd);
		case "prune":
			return queuePrune(rest, cwd);
		case "runnable":
			// D-100: only while Understand is on; off, it is an unknown command as before.
			if (understandEnabled()) return runQueueRunnable(rest, cwd);
			throw new Error(`Unknown queue command: ${subcommand}`);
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
		return count > 0 ? [`${count} ${statusWord(status)}`] : [];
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
		// D-71: a run that ended with the machine waiting for a sign-in says so first; the next run waits for it.
		...signInNeedsYou(),
		// D-88: the Release line, while the pinning's switch is on.
		...(pinTaskReleaseEnabled() ? { showRelease: true } : {}),
		// D-92: the adapter's line for each task, while its switch is on.
		...(adapterEnabled() ? { showAdaptation: true } : {}),
	});
}

/** The run report's first Needs you item while a new run would wait for a sign-in (D-71, and D-81 when it is on). */
function signInNeedsYou(): { needsFirst?: string[] } {
	const gate = spendGateState();
	return spendGateHolds(gate) ? { needsFirst: [spendGateNeedsYou(gate.rule)] } : {};
}

/**
 * `queue add`, `queue plan` and `queue run` each ask the plan's gate once (D-63), with this machine's queues — the
 * same gate the panel and relayevals.com's commands ask.
 */
function queuePlanState(
	identity: Pick<RepoIdentity, "owner" | "name">,
	what: "add" | "run" = "add",
	unattended = false,
): Promise<PlanState> {
	return checkQueuePlan({ agentDir: getAgentDir(), home: supervisorHome(), repo: identity, what, unattended });
}

async function openQueue(cwd: string): Promise<OpenQueue> {
	let identity: RepoIdentity;
	try {
		identity = await resolveRepoIdentity(cwd);
	} catch {
		throw new Error(
			`${APP_NAME} queue works on a git repository, and ${cwd} is not inside one. Run it inside one, or clone one from GitHub with \`${APP_NAME} init --repo owner/name\`.`,
		);
	}
	const dir = queueDirFor(supervisorHome(), identity);
	const store = await QueueStore.init(dir, { repo: identity, baseBranch: await defaultBaseBranch(identity.path) });
	return { identity, dir, store };
}

/**
 * THE REPOSITORY STEP OF A FIRST RUN (LOGIN_PLAN §2 F2, REPO-04). A run started inside a repository asks nothing. One
 * started where there is none offers the person at this terminal a clone of a public GitHub repository, into
 * `~/.relay/agent/repos/<owner>/<name>` (D-64), and works that; a run nobody is at is refused as before, with how to
 * clone one.
 */
async function repositoryForRun(cwd: string, attachedTo: number | undefined): Promise<string> {
	if ((await repositoryAt(cwd)) || !personAtTerminal(attachedTo)) {
		return cwd;
	}
	const path = await chooseRepository({
		cwd,
		reposDir: reposHome(),
		ask: askAtTerminal(),
		print: (line) => console.log(line),
	});
	if (path === undefined) {
		throw new Error(`Nothing to work on: ${cwd} is not inside a git repository, and nothing was cloned.`);
	}
	console.log(`Working the queue of ${path}. Next time, run \`${APP_NAME} queue\` there.`);
	return path;
}

/**
 * T11: `relay queue "<text>"` and `relay queue "#219"`, a sentence or an issue said to the queue: added as `queue add`
 * adds it, and said as the canvas's "Queued …" row (`queued-row.ts`).
 */
export async function queueSaid(args: string[], cwd = process.cwd()): Promise<number> {
	return queueAdd(args, cwd, true);
}

async function queueAdd(args: string[], cwd: string, said = false): Promise<number> {
	const { values, positionals } = parseArgs({
		args,
		allowPositionals: true,
		strict: true,
		options: {
			priority: { type: "string" },
			after: { type: "string", multiple: true },
			turns: { type: "string" },
			usd: { type: "string" },
			"from-label": { type: "string" },
		},
	});
	// D-97: with workflows on, a task may build on several.
	const after = afterIds(values.after);
	const priority = values.priority === undefined ? undefined : parsePriority(values.priority);
	const turns = values.turns === undefined ? undefined : positiveInteger(values.turns, "--turns");
	const usd = values.usd === undefined ? undefined : positiveNumber(values.usd, "--usd");
	const label = values["from-label"];
	const text = positionals.join(" ").trim();
	if (label !== undefined && text) {
		throw new Error("Give task text, an issue (#123) or --from-label <label>, not more than one.");
	}
	if (label === undefined && !text) {
		throw new Error(`Usage: ${APP_NAME} queue add <text | #issue | --from-label <label>>`);
	}

	const { identity, store, dir } = await openQueue(cwd);
	await queuePlanState(identity);
	const budgets = givenBudgets(turns, usd);
	const say = async (task: Task, created: boolean) => {
		if (!said) return formatAdded(task, created);
		const runAlive = (await runningSupervisorPid(dir)) !== undefined;
		return queuedRow(task, created, await store.read(), { runAlive });
	};
	// D-56: a budget above a ceiling in force is refused before anything is added.
	checkTaskBudgets(await policyOf(await store.read()), budgets);
	const shared = {
		...(after === undefined ? {} : { dependsOn: after }),
		...(Object.keys(budgets).length > 0 ? { budgets } : {}),
	};
	const issueNumber = text.match(/^#(\d+)$/u)?.[1];
	if (label === undefined && issueNumber === undefined) {
		const { task } = await store.addTask({ title: text, brief: text, ...(priority ? { priority } : {}), ...shared });
		console.log(await say(task, true));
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
		console.log(await say(task, created));
	}
	return 0;
}

/**
 * `relay queue suggest` (REPO-11): the F4 screen. Three things Relay could do first on the repository, from what setup
 * found, open issues, coverage and TODO notes, or a task of the person's own. At a terminal it asks which; `--pick <n>`
 * adds the nth without asking. Either way the choice is only added to the queue: nothing runs.
 */
async function queueSuggest(args: string[], cwd: string): Promise<number> {
	const { values } = parseArgs({
		args,
		allowPositionals: false,
		strict: true,
		options: { pick: { type: "string" } },
	});
	const pick = values.pick === undefined ? undefined : positiveInteger(values.pick, "--pick");
	const queue = await openQueue(cwd);
	const interactive = pick === undefined && process.stdin.isTTY === true && process.stdout.isTTY === true;
	const task = await offerFirstTask(queue, {
		print: (line) => console.log(line),
		...(interactive ? { ask: askAtTerminal() } : {}),
		...(pick === undefined ? {} : { pick }),
	});
	if (task) {
		console.log(`Queued, not started. \`${APP_NAME} queue run\` runs it.`);
	}
	return 0;
}

/**
 * The F4 screen (LOGIN_PLAN §2 F4, REPO-11), wherever the terminal shows it: `queue suggest`, and a queue's first run
 * once setup is done. It prints the suggestions, then asks which, when there is someone to ask; with nobody to ask it
 * says how to choose later. The choice is added to the queue and returned. Nothing is started here: in a first run the
 * contract comes next (REPO-12).
 */
export async function offerFirstTask(
	{ identity, dir, store }: OpenQueue,
	options: {
		print: (line: string) => void;
		/** Asks the question. Without it the screen only prints, with how to choose later. */
		ask?: Ask;
		/** Adds the suggestion with this number without asking. */
		pick?: number;
	},
): Promise<Task | undefined> {
	const queue = await store.read();
	const found = await suggestFirstTasks({
		repo: identity.path,
		queueDir: dir,
		...(identity.github ? { github: identity.github } : {}),
		existing: queue.tasks,
	});
	for (const line of formatFirstTasks(displayName(identity), found)) {
		options.print(line);
	}
	if (options.pick !== undefined || options.ask) {
		// D-63: the same gate `queue add` asks, before the question, so nobody chooses a task the plan then refuses.
		await queuePlanState(identity);
	}
	let choice: FirstTaskChoice;
	if (options.pick !== undefined) {
		choice = readFirstTaskChoice(String(options.pick), found.suggestions);
	} else if (options.ask) {
		choice = await askFirstTask(options.ask, found.suggestions, options.print);
	} else {
		options.print(firstTaskHint(found.suggestions.length));
		return undefined;
	}
	if (!choice) {
		options.print(`Nothing added. ${firstTaskHint(found.suggestions.length)}`);
		return undefined;
	}
	const { task, created } = await store.addTask(choiceTask(choice));
	options.print(formatAdded(task, created));
	return task;
}

/** Asks until the answer is a suggestion's number, a task, or nothing; a number with no suggestion is asked again. */
async function askFirstTask(
	ask: Ask,
	suggestions: readonly TaskSuggestion[],
	print: (line: string) => void,
): Promise<FirstTaskChoice> {
	for (;;) {
		const answer = await ask(`\n${firstTaskQuestion(suggestions.length)}`);
		try {
			return readFirstTaskChoice(answer, suggestions);
		} catch (error) {
			print(error instanceof Error ? error.message : String(error));
		}
	}
}

/**
 * The F4 screen in a queue's first run: asked at a terminal, and only printed to the log of a run nobody is at (one the
 * panel started, or an unattended one). Finding nothing to suggest, or failing to read what there is, never stops the
 * run.
 */
async function firstRunTask(queue: OpenQueue, signal: AbortSignal, attachedTo?: number): Promise<Task | undefined> {
	const atTerminal = personAtTerminal(attachedTo);
	try {
		return await offerFirstTask(queue, {
			print: atTerminal ? (line) => console.log(line) : log,
			...(atTerminal ? { ask: askAtTerminal(signal) } : {}),
		});
	} catch (error) {
		log(`could not suggest a first task: ${error instanceof Error ? error.message : String(error)}`);
		return undefined;
	}
}

/** Someone is at this terminal to answer: it is interactive, and the run is not one the panel holds open. */
function personAtTerminal(attachedTo: number | undefined): boolean {
	return attachedTo === undefined && process.stdin.isTTY === true && process.stdout.isTTY === true;
}

interface ContractConfirmation {
	store: QueueStore;
	task: Task;
	/** What the run may use: only the commands verified on this machine (REPO-03). */
	blueprint: Blueprint;
	/** `owner/name` on GitHub, when origin is there. */
	github?: string;
	policy: EffectivePolicy;
	plan: PlanState;
	spendCapUsd?: number;
	/** The task runs on the Claude plan route, so its spend is an estimate counted against the plan's limits. */
	claudePlan: boolean;
	/** The provider the task runs on, when known: on Relay's models its limit is said in credits. */
	provider?: string;
	/** The person's `credits.taskLimitUsd`. */
	creditsTaskLimit?: TaskLimitSetting;
	print: (line: string) => void;
	ask: Ask;
	/** Tests stand in for GitHub. */
	push?: PushPorts;
}

/**
 * THE CONTRACT AT THE TERMINAL (LOGIN_PLAN §2 F5, REPO-12). Before the queue's first task runs, it shows what the task
 * is held to and what comes back, then asks once: Enter runs it; e changes its brief or budgets and shows the contract
 * again; q leaves it queued, as leaving the question does. Resolves with the contract the person ran, or undefined for
 * not now, in which case nothing has started.
 */
async function confirmContract(input: ContractConfirmation): Promise<TaskContract | undefined> {
	const draft = input.policy.autonomy.value === "propose";
	const result = await contractResult({ ...(input.github ? { github: input.github } : {}), draft }, input.push);
	let task = input.task;
	for (let shown = 0; ; shown++) {
		const contract = taskContract({
			task,
			blueprint: input.blueprint,
			policy: input.policy,
			result,
			attached: !input.plan.plan.limits.unattended,
			...(input.spendCapUsd === undefined ? {} : { runCapUsd: input.spendCapUsd }),
			claudePlan: input.claudePlan,
			...(input.provider ? { provider: input.provider } : {}),
			...(input.creditsTaskLimit === undefined ? {} : { creditsTaskLimit: input.creditsTaskLimit }),
		});
		input.print("");
		// Where the run lives is said once, the first time (spec: the --unattended hint at most once).
		for (const line of formatContract(contract, { lifetime: shown === 0 })) {
			input.print(line);
		}
		let answer: ContractAnswer | undefined;
		while (!answer) {
			answer = readContractAnswer(await input.ask(CONTRACT_QUESTION));
			if (!answer) {
				input.print("Press Enter to run it, e to change its brief or budgets, or q to leave it in the queue.");
			}
		}
		if (answer === "run") {
			return contract;
		}
		if (answer === "not now") {
			input.print(
				`${task.id} stays in the queue, and nothing started. \`${APP_NAME} queue run\` shows it again when you are ready.`,
			);
			return undefined;
		}
		task = await editContractTask(input, task);
	}
}

/**
 * The contract's Edit at the terminal: a line to add to the brief, then the turn and spend budgets, each held to the
 * ceilings in force as `queue budget` holds them (D-56). Enter keeps each; leaving a question keeps the rest.
 */
async function editContractTask(input: ContractConfirmation, task: Task): Promise<Task> {
	const { store, print, ask, policy } = input;
	const added = await ask("Add to the brief (Enter adds nothing): ");
	if (added === undefined) {
		return task;
	}
	let current = added.trim() ? await store.setBrief(task.id, `${task.brief}\n\n${added.trim()}`) : task;
	const budgets = [
		{
			question: () => `Turns per attempt (Enter keeps ${current.budgets.turns}): `,
			read: (text: string): Partial<TaskBudgets> => ({ turns: positiveInteger(text, "The turn budget") }),
		},
		{
			question: () =>
				`Spend per attempt in US dollars (Enter keeps ${current.budgets.usd === undefined ? "none of its own" : formatUsd(current.budgets.usd)}): `,
			read: (text: string): Partial<TaskBudgets> => ({ usd: positiveNumber(text, "The spend budget") }),
		},
	];
	for (const budget of budgets) {
		for (;;) {
			const answer = await ask(budget.question());
			if (answer === undefined) {
				return current;
			}
			if (!answer.trim()) {
				break;
			}
			try {
				const given = budget.read(answer.trim());
				checkTaskBudgets(policy, given);
				current = await store.setBudgets(current.id, given);
				break;
			} catch (error) {
				print(error instanceof Error ? error.message : String(error));
			}
		}
	}
	return current;
}

/**
 * With no gate verified on this machine, whether the run still has a task it can verify (REPO-12): one chosen to fix a
 * failing setup command, which is its own gate, or on a new project its set-up task and the tasks built on it once it is
 * verified (D-84). At a terminal that is the queue's first task, if it has one.
 */
async function runsWithoutGates(
	store: QueueStore,
	first: Task | undefined,
	setUp: SetUpOptions | undefined,
): Promise<boolean> {
	const queue = await store.read();
	if (first) {
		return bringsChecks(first, queue, setUp);
	}
	return queue.tasks.some(
		(task) => (task.status === "queued" || task.status === "running") && bringsChecks(task, queue, setUp),
	);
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
			verbose: { type: "boolean" },
			priority: { type: "string" },
			after: { type: "string", multiple: true },
			turns: { type: "string" },
		},
	});
	const verbose = values.verbose === true;
	const after = afterIds(values.after);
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
	const plan = await queuePlanState(identity);
	checkTaskBudgets(await policyOf(await store.read()), givenBudgets(turns, undefined));
	for (const id of after ?? []) {
		const upstream = (await store.read()).tasks.find((task) => task.id === id);
		if (!upstream || upstream.status === "removed") {
			throw new Error(`There is no task ${id} in the queue to build on.`);
		}
	}
	// D-84: a project with nothing in it starts with Relay's set-up task, which the plan's tasks build on.
	const setUp = await planSetUp({ repo: identity.path, queue: await store.read() });
	const services = await createAgentSessionServices({ cwd: identity.path, agentDir: getAgentDir() });
	const routing = await loadRouting({
		settings: services.settingsManager,
		registry: services.modelRegistry,
		health: ModelHealth.create(getAgentDir()),
		// D-63: planning works on every plan. Without the router it is the
		// default model that splits the request, rather than the Decider tier.
		router: plan.plan.limits.router,
	});
	for (const warning of routing.priceWarnings) {
		console.error(`Warning: ${warning}.`);
	}
	for (const note of routerPlanNotes(routing, plan.freshness)) {
		console.log(note);
	}
	console.log(`Asking ${routing.policy.tiers.decider} to plan the request...`);
	routing.onDeciderReplaced = ({ from, to, reason }) => {
		console.log(`${from} was refused, so ${to} plans the request instead. The provider said: ${reason}`);
	};
	// D-96: what Relay knows about the person goes into the plan, while the client model is on.
	const about = clientModelEnabled()
		? aboutThePerson(getAgentDir(), clientProjectFromIdentity(identity), "plan").text
		: "";
	const answer = await planRequest(
		{
			model: resolveModel(routing.registry, routing.policy.tiers.decider),
			registry: routing.registry,
			onRefused: (model, refusal) => routing.replaceDecider(model, refusal),
			// D-117: planning a whole request, before any task exists: counted under the request's own id.
			relayTask: { id: `request-${createHash("sha256").update(request).digest("hex").slice(0, 12)}` },
		},
		request,
		{ ...(await readPlanContext(identity.path)), ...(setUp ? { note: SET_UP_PLAN_NOTE } : {}) },
		about || undefined,
	);
	const followed = answer.followed ?? [];
	const decider = answer.model;
	const spent = `${formatUsd(answer.costUsd)}, ${answer.calls} ${answer.calls === 1 ? "call" : "calls"}`;
	if (!answer.value) {
		throw new Error(`The plan could not be used (${spent}): ${answer.error ?? "no answer"}. Nothing was added.`);
	}
	const planned = answer.value;
	// D-91: how often tasks like each one passed here, from this computer's queues, while the self model is on.
	const capabilities = selfModelEnabled()
		? await readCapabilities(supervisorHome(), Date.now()).catch(() => undefined)
		: undefined;
	if (values["dry-run"]) {
		console.log(`Plan from ${decider} (${spent}). Nothing was added (--dry-run).`);
		if (setUp) console.log(formatSetUpLines(setUp, undefined).join("\n"));
		console.log(
			formatPlan(planned, routing.policy, new Map(), after && andList(after), verbose, capabilities).join("\n"),
		);
		if (followed.length > 0) console.log(followedLine(followed));
		printOneModelNote(routing, plan.freshness);
		return 0;
	}

	const added = await addPlannedTasks({
		store,
		dir,
		request,
		decider,
		tasks: planned,
		costUsd: answer.costUsd,
		tokens: answer.tokens,
		calls: answer.calls,
		...(after === undefined ? {} : { after }),
		...(priority ? { priority } : {}),
		...(turns === undefined ? {} : { turns }),
		...(setUp ? { setUp } : {}),
		...(followed.length > 0 ? { followed } : {}),
	});
	console.log(`${added.planId} from ${decider} (${spent}):`);
	if (setUp) console.log(formatSetUpLines(setUp, added.setUpId).join("\n"));
	console.log(
		formatPlan(
			planned,
			routing.policy,
			added.ids,
			after ? andList(after) : added.setUpId,
			verbose,
			capabilities,
		).join("\n"),
	);
	if (followed.length > 0) console.log(followedLine(followed));
	printOneModelNote(routing, plan.freshness);
	const count = added.ids.size + (setUp?.kind === "create" ? 1 : 0);
	console.log(
		`\nAdded ${count} ${count === 1 ? "task" : "tasks"}; the plan is kept in ${added.path}. Each task is given its model when it first runs, under the settings in force then. Run them with: ${APP_NAME} queue run`,
	);
	return 0;
}

/** How long a run waits to learn from its pull requests before it starts without them (D-96). */
const CLIENT_PULLS_WAIT_MS = 8_000;

/** The work's value, or undefined when it fails or takes longer than `ms`; it goes on either way. */
async function settleWithin<T>(work: Promise<T>, ms: number): Promise<T | undefined> {
	let timer: NodeJS.Timeout | undefined;
	const late = new Promise<undefined>((resolve) => {
		timer = setTimeout(() => resolve(undefined), ms);
		timer.unref?.();
	});
	try {
		return await Promise.race([work.catch(() => undefined), late]);
	} finally {
		clearTimeout(timer);
	}
}

/** D-96: what the planner said it followed of what Relay knows about the person. */
function followedLine(followed: readonly string[]): string {
	return `  Planned as you prefer: ${followed.join("; ").replace(/[.;\s]+$/u, "")}.`;
}

/** The set-up task's lines above a new project's plan (D-84): Relay's own first task, or the one the plan builds on. */
function formatSetUpLines(setUp: PlanSetUp, id: string | undefined): string[] {
	if (setUp.kind === "builds") {
		return [`  The plan builds on ${setUp.taskId}, which sets the project up so every change can be tested.`];
	}
	return [
		`  ${id ?? "first"}  ${SET_UP_TASK.title}`,
		"      Relay's own first task for a new project: a simple stack for the request, its first files, and a test command that passes",
	];
}

/**
 * Adds a plan's tasks in plan order (D-47). A task builds on the task its plan names, or, when it names none, on
 * `after`. The plan is kept beside the queue with the ids it was given.
 *
 * D-84: on a new project (`setUp`), a task that names none builds on its set-up task instead: a new one, added first and
 * kept first in the plan, or the one the queue has already. `after` still wins when it is given.
 */
export async function addPlannedTasks(input: {
	store: QueueStore;
	/** The queue's folder. */
	dir: string;
	request: string;
	decider: string;
	tasks: readonly PlannedTask[];
	costUsd: number;
	/** The planning calls' tokens by bucket (PRO-04). */
	tokens?: TokenBuckets;
	calls: number;
	/** What the plan's first tasks build on: one task, or several (D-97). */
	after?: string | readonly string[];
	priority?: TaskPriority;
	turns?: number;
	/** Each task's spend per attempt, in US dollars: a saved workflow's budget (D-97). */
	usd?: number;
	setUp?: PlanSetUp;
	/** What the Decider said it followed of what Relay knows about the person (D-96). */
	followed?: readonly string[];
	/** D-97: the saved workflow whose run the plan is. */
	workflow?: TaskWorkflow;
	now?: number;
}): Promise<{ planId: string; ids: Map<string, string>; path: string; setUpId?: string }> {
	const now = input.now ?? Date.now();
	const budgets: Partial<TaskBudgets> = {
		...(input.turns === undefined ? {} : { turns: input.turns }),
		...(input.usd === undefined ? {} : { usd: input.usd }),
	};
	const planId = newPlanId(now);
	const ids = new Map<string, string>();
	const taskIds: string[] = [];
	let setUpId = input.setUp?.kind === "builds" ? input.setUp.taskId : undefined;
	if (input.setUp?.kind === "create") {
		const { task: saved } = await input.store.addTask(
			{
				...SET_UP_TASK,
				planId,
				...(input.priority ? { priority: input.priority } : {}),
				...(input.after === undefined ? {} : { dependsOn: input.after }),
				...(Object.keys(budgets).length > 0 ? { budgets } : {}),
				...(input.workflow ? { workflow: input.workflow } : {}),
			},
			now,
		);
		setUpId = saved.id;
		taskIds.push(saved.id);
	}
	const after = input.after ?? setUpId;
	for (const task of input.tasks) {
		const dependsOn = task.dependsOn === undefined ? after : ids.get(task.dependsOn);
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
				...(Object.keys(budgets).length > 0 ? { budgets } : {}),
				...(input.workflow ? { workflow: input.workflow } : {}),
			},
			now,
		);
		ids.set(task.key, saved.id);
		taskIds.push(saved.id);
	}
	const path = await writePlanRecord(input.dir, {
		id: planId,
		createdAt: now,
		prompt: input.request,
		decider: input.decider,
		costUsd: input.costUsd,
		...(input.tokens ? { tokens: input.tokens } : {}),
		calls: input.calls,
		taskIds,
		...(input.followed && input.followed.length > 0 ? { followed: [...input.followed] } : {}),
	});
	return { planId, ids, path, ...(setUpId ? { setUpId } : {}) };
}

/**
 * Each planned task with its model (D-46), its profile, the request's parts it covers and its done-criteria. Its tier and
 * routing row are shown only with --verbose. With the self model's capabilities (D-91), each task also says how often
 * tasks of its kind passed on this computer, or that Relay does not know yet.
 */
export function formatPlan(
	tasks: readonly PlannedTask[],
	policy: ModelPolicy,
	ids: ReadonlyMap<string, string>,
	after: string | undefined,
	verbose = false,
	capabilities?: readonly SelfCapability[],
): string[] {
	return tasks.flatMap((task) => {
		const choice = chooseTier(task.profile, task.suggestedTier, policy.suitability);
		const passes = capabilities ? passWords(capabilities, task.profile.kind) : undefined;
		const upstream = task.dependsOn === undefined ? after : (ids.get(task.dependsOn) ?? task.dependsOn);
		// D-62: say why the plan's check put a task after another.
		const chained =
			task.chainedFor === undefined
				? ""
				: task.chainedFor.length > 0
					? ` (it also changes ${task.chainedFor.join(", ")})`
					: " (the plan is one line, so every branch merges cleanly)";
		return [
			`  ${ids.get(task.key) ?? task.key}  ${task.title}`,
			`      ${verbose ? `${choice.tier} tier, ${policy.tiers[choice.tier]} (row ${choice.row})` : `on ${policy.tiers[choice.tier]}`}${upstream ? `, after ${upstream}${chained}` : ""}`,
			`      ${describeProfile(task.profile)}`,
			...(passes ? [`      ${passes}`] : []),
			...(task.parts?.length
				? [`      covers ${task.parts.length === 1 ? "part" : "parts"} ${task.parts.join(", ")} of the request`]
				: []),
			...task.doneCriteria.map((criterion) => `      done when: ${criterion}`),
		];
	});
}

function printOneModelNote(routing: Routing, freshness: PlanFreshness): void {
	const planNotes = routerPlanNotes(routing, freshness);
	if (planNotes.length > 0) {
		for (const note of planNotes) console.log(note);
		return;
	}
	if (routing.oneModel) {
		console.log(
			`Every task runs on ${routing.defaultModel}. Set models.tiers in settings to choose a model for each task by size and risk.`,
		);
	}
}

/**
 * What a run says about routing when the plan does not include it (D-63).
 *
 * Two different facts, and both are said or neither: every task runs on one
 * model, and the tiers somebody wrote in settings were ignored rather than
 * obeyed or refused. The second is only true when there were tiers to ignore,
 * and saying it when there were none would be a puzzle rather than a note.
 */
function routerPlanNotes(routing: Routing, freshness: PlanFreshness | undefined): string[] {
	if (!routing.routerWithoutPlan) return [];
	return [
		`Every task runs on ${routing.defaultModel}: ${lowerFirst(refusalLine("choosing a model for each task, with one model planning and reviewing", freshness))}`,
		...(routing.ignoredTiers
			? ["models.tiers is set and is not being used on this plan; nothing else in settings is affected."]
			: []),
	];
}

function lowerFirst(line: string): string {
	return line.charAt(0).toLowerCase() + line.slice(1);
}

async function queueList(args: string[], cwd: string): Promise<number> {
	const { values } = parseArgs({
		args,
		strict: true,
		allowPositionals: false,
		options: { json: { type: "boolean" }, verbose: { type: "boolean" } },
	});
	const verbose = values.verbose === true;
	const { identity, dir, store } = await openQueue(cwd);
	const queue = await store.read();
	const run = await runningSupervisor(dir);
	if (values.json) {
		const listing = {
			repo: queue.repo,
			baseBranch: queue.baseBranch,
			running: run?.pid ?? null,
			// D-88: a task's pin is a record the listing shows only while the pinning's switch is on.
			tasks: orderedTasks(queue.tasks).map((task) => withoutUnshownRelease(task)),
		};
		console.log(JSON.stringify(listing, null, 2));
		return 0;
	}

	const tasks = orderedTasks(queue.tasks).filter((task) => task.status !== "removed");
	// Where, as the status line says it (§1.7): "shop-ux · main · not running".
	console.log(
		`${placeName(identity)} · ${queue.baseBranch} · ${describeRun(run?.pid, run ? Date.now() - run.heartbeatAt : undefined, "running")}`,
	);
	if (tasks.length === 0) {
		console.log(`No tasks. Add one with: ${APP_NAME} queue add "<what to do>"`);
		return 0;
	}
	// The tier a task was routed to is shown only with --verbose.
	const rows = [
		["id", "status", "priority", ...(verbose ? ["tier"] : []), "tries", "task", ""],
		...tasks.map((task) => [
			task.id,
			listWord(task.status),
			task.priority,
			...(verbose ? [task.route?.tier ?? "–"] : []),
			`${task.attempts} of ${task.maxAttempts} tries`,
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
	const counts = new Map<Task["status"], number>();
	for (const task of tasks) {
		counts.set(task.status, (counts.get(task.status) ?? 0) + 1);
	}
	const spent = tasks.reduce(
		(total, task) => total + task.history.reduce((sum, entry) => sum + (entry.costUsd ?? 0), 0),
		0,
	);
	console.log(
		`\n${tasks.length} ${tasks.length === 1 ? "task" : "tasks"}: ${[...counts].map(([status, count]) => `${count} ${listWord(status)}`).join(", ")}${spent > 0 ? ` · ${formatUsd(spent)} spent` : ""}`,
	);
	return 0;
}

/**
 * A task's status in `relay queue list`, in the words `relay status` uses (§6): queued, working, done, needs you. A
 * parked task needs the person whatever stopped it; `relay status` says which.
 */
function listWord(status: Task["status"]): string {
	switch (status) {
		case "running":
			return "working";
		case "verified":
			return "done";
		case "parked":
			return "needs you";
		default:
			return status;
	}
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

/**
 * ── TWO PAUSES (DASH-10) ──
 *
 * `relay queue pause` drains, as it always has: the queue takes no new task, and the attempts a run is working finish.
 * `--now` also stops each of those attempts at the end of its current turn: it keeps its session and goes back to the
 * queue, the run stops, and the next run resumes the session where it stopped (D-40).
 */
async function queuePause(args: string[], cwd: string): Promise<number> {
	const { values, positionals } = parseArgs({
		args,
		strict: true,
		allowPositionals: true,
		options: { now: { type: "boolean" } },
	});
	const { store } = await openQueue(cwd);
	const reason = positionals.join(" ");
	if (!values.now) {
		const paused = await store.pause(reason);
		console.log(
			`Queue paused${paused.reason ? `: ${paused.reason}` : ""}. A run working it finishes its current attempts, then stops. Resume with ${APP_NAME} queue resume.`,
		);
		return 0;
	}
	const { paused, commands } = await pauseQueueNow(store, reason);
	const attempts = commands.map((command) => command.taskId);
	const running =
		attempts.length === 0
			? "No run is working it, so no attempt had to stop. No task starts until it is resumed."
			: `${attempts.length === 1 ? `The running attempt (${attempts[0]}) stops` : `The running attempts (${attempts.join(", ")}) stop`} at the end of the current turn and go${attempts.length === 1 ? "es" : ""} back to the queue; the next run resumes ${attempts.length === 1 ? "its session" : "their sessions"}.`;
	console.log(
		`Queue paused${paused.reason ? `: ${paused.reason}` : ""}. ${running} Resume with ${APP_NAME} queue resume.`,
	);
	return 0;
}

async function queueResume(args: string[], cwd: string): Promise<number> {
	parseArgs({ args, strict: true, allowPositionals: false, options: {} });
	const { dir, store } = await openQueue(cwd);
	const { resumed, commands } = await resumeQueueWork(store);
	if (!resumed && commands.length === 0) {
		console.log("The queue was not paused.");
		return 0;
	}
	const run = await runningSupervisor(dir);
	console.log(
		run
			? `Queue resumed. The run working it (pid ${run.pid}) goes on${commands.length > 0 ? `, and ${commands.map((command) => command.taskId).join(", ")} ${commands.length === 1 ? "does" : "do"} not pause` : ""}.`
			: `Queue resumed. Start it with ${APP_NAME} queue run; a paused attempt resumes its session.`,
	);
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
	const budgets = givenBudgets(turns, usd);
	checkTaskBudgets(await policyOf(await store.read()), budgets);
	const task = await store.retryTask(id, {
		...(values.note === undefined ? {} : { note: values.note }),
		budgets,
	});
	console.log(`${task.id} back in the queue for its ${tryWord(task.attempts + 1)}  ${task.title}`);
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

async function queueMove(args: string[], cwd: string): Promise<number> {
	const { values, positionals } = parseArgs({
		args,
		strict: true,
		allowPositionals: true,
		options: { before: { type: "string" }, top: { type: "boolean" }, bottom: { type: "boolean" } },
	});
	const [id, ...extra] = positionals;
	const chosen = [values.before !== undefined, values.top === true, values.bottom === true].filter(Boolean).length;
	if (!id || extra.length > 0 || chosen !== 1) {
		throw new Error(`Usage: ${APP_NAME} queue move <id> (--before <id> | --top | --bottom)`);
	}
	const { store } = await openQueue(cwd);
	const task = await store.moveTask(
		id,
		values.before !== undefined ? { before: values.before } : { position: values.top ? "top" : "bottom" },
	);
	const where = values.before !== undefined ? `before ${values.before}` : `to the ${values.top ? "top" : "bottom"}`;
	console.log(`${task.id} moved ${where} of the ${task.priority} priority tasks  ${task.title}`);
	return 0;
}

async function queueBudget(args: string[], cwd: string): Promise<number> {
	const { values, positionals } = parseArgs({
		args,
		strict: true,
		allowPositionals: true,
		options: { turns: { type: "string" }, usd: { type: "string" } },
	});
	const [id, ...extra] = positionals;
	if (!id || extra.length > 0 || (values.turns === undefined && values.usd === undefined)) {
		throw new Error(`Usage: ${APP_NAME} queue budget <id> [--turns <n>] [--usd <amount>]`);
	}
	const turns = values.turns === undefined ? undefined : positiveInteger(values.turns, "--turns");
	const usd = values.usd === undefined ? undefined : positiveNumber(values.usd, "--usd");
	const { dir, store } = await openQueue(cwd);
	const budgets = givenBudgets(turns, usd);
	checkTaskBudgets(await policyOf(await store.read()), budgets);
	const task = await store.setBudgets(id, budgets);
	console.log(`${task.id} budgets: ${describeBudgets(task.budgets)}  ${task.title}`);
	if (task.status === "running") {
		// The attempt in progress started with the old budgets; the run applies these at the end of its turn.
		if (await runningSupervisor(dir)) {
			await sendControl(dir, { action: "budget", taskId: task.id, ...budgets });
			console.log("Sent to the run: the running attempt uses them from the end of its current turn.");
		} else {
			console.log("No run is working the queue, so the attempt uses them when it resumes.");
		}
	}
	return 0;
}

async function queueSplit(args: string[], cwd: string): Promise<number> {
	const { positionals } = parseArgs({ args, strict: true, allowPositionals: true, options: {} });
	const [id, ...parts] = positionals;
	if (!id || parts.length < 2) {
		throw new Error(`Usage: ${APP_NAME} queue split <id> <part> <part> [<part>...]`);
	}
	const { store } = await openQueue(cwd);
	const created = await store.splitTask(id, parts);
	console.log(`${id} split into ${created.map((task) => task.id).join(", ")}, which run in this order:`);
	for (const task of created) {
		console.log(`  ${formatAdded(task, true)}`);
	}
	return 0;
}

async function queueCancel(args: string[], cwd: string): Promise<number> {
	const { values, positionals } = parseArgs({
		args,
		strict: true,
		allowPositionals: true,
		options: { note: { type: "string" } },
	});
	const [id, ...extra] = positionals;
	if (!id || extra.length > 0) {
		throw new Error(`Usage: ${APP_NAME} queue cancel <id> [--note <text>]`);
	}
	const { dir, store } = await openQueue(cwd);
	const current = await taskIn(store, id);
	if (current.status !== "running") {
		const task = await store.cancelTask(id, values.note);
		console.log(`${task.id} ${task.removedReason ?? "cancelled"}  ${task.title}`);
		return 0;
	}
	const run = await runningSupervisor(dir);
	if (!run) {
		throw new Error(
			`Task ${id} is marked running, but no run is working the queue. The next run puts it back in the queue; cancel it then.`,
		);
	}
	const note = values.note?.trim();
	await sendControl(dir, { action: "cancel", taskId: id, ...(note ? { note } : {}) });
	console.log(
		`Cancelling ${id}: the run (pid ${run.pid}) stops its attempt at the end of the current turn and takes the task off the queue. Its branch is kept.`,
	);
	return 0;
}

async function queueMessage(args: string[], cwd: string): Promise<number> {
	const { positionals } = parseArgs({ args, strict: true, allowPositionals: true, options: {} });
	const [id, ...words] = positionals;
	const text = words.join(" ").trim();
	if (!id || !text) {
		throw new Error(`Usage: ${APP_NAME} queue message <id> <text>`);
	}
	const { dir, store } = await openQueue(cwd);
	const task = await taskIn(store, id);
	if (task.status !== "running" || !(await runningSupervisor(dir))) {
		throw new Error(
			`Task ${id} is not running in a live run, so nothing would read the message. Give it to the task's next attempt with ${APP_NAME} queue retry ${id} --note <text> once it is set aside.`,
		);
	}
	// DASH-10: an attempt paused with --now or from its run page stops at the end of its turn, before it would read the
	// message, and the next run reads only what is sent after it starts. Refused, rather than lost. A drained queue sends
	// no pause, so its running attempt reads messages to its end.
	if ((await pausingAttempts(store)).has(id)) {
		throw new Error(
			`${id} is pausing: it stops at the end of its turn before reading the message. Resume it with ${APP_NAME} queue resume first.`,
		);
	}
	await sendControl(dir, { action: "message", taskId: id, text });
	console.log(`Sent to ${id}: the session reads it at the end of its current turn.`);
	return 0;
}

async function queueQuarantine(args: string[], cwd: string): Promise<number> {
	const { positionals } = parseArgs({ args, strict: true, allowPositionals: true, options: {} });
	const { dir, store } = await openQueue(cwd);
	const quarantined = await store.quarantine(positionals.join(" "));
	console.log(
		`Queue quarantined${quarantined.reason ? `: ${quarantined.reason}` : ""}. It cannot be resumed or run until the quarantine is lifted with ${APP_NAME} queue unquarantine.`,
	);
	const pid = await stopQueueRun(dir);
	if (pid !== undefined) {
		console.log(`Stopping the run working it (pid ${pid}); its running attempts go back to the queue.`);
	}
	return 0;
}

async function queueUnquarantine(args: string[], cwd: string): Promise<number> {
	parseArgs({ args, strict: true, allowPositionals: false, options: {} });
	const { store } = await openQueue(cwd);
	const was = await store.liftQuarantine();
	console.log(
		was ? `Quarantine lifted. Start the queue with ${APP_NAME} queue run.` : "The queue was not quarantined.",
	);
	return 0;
}

/** `relay queue policy` (D-56): the repository's ceilings, under the organization's. Without flags, prints them. */
async function queuePolicy(args: string[], cwd: string): Promise<number> {
	const { values } = parseArgs({
		args,
		strict: true,
		allowPositionals: false,
		options: {
			turns: { type: "string" },
			usd: { type: "string" },
			"day-usd": { type: "string" },
			autonomy: { type: "string" },
			clear: { type: "boolean" },
		},
	});
	const given: RepoPolicy = {
		...(values.turns === undefined ? {} : { maxTurnsPerTask: positiveInteger(values.turns, "--turns") }),
		...(values.usd === undefined ? {} : { maxUsdPerTask: positiveNumber(values.usd, "--usd") }),
		...(values["day-usd"] === undefined ? {} : { maxUsdPerDay: positiveNumber(values["day-usd"], "--day-usd") }),
		...(values.autonomy === undefined ? {} : { autonomy: parseAutonomy(values.autonomy) }),
	};
	const changing = Object.keys(given).length > 0;
	if (values.clear && changing) {
		throw new Error("Give --clear alone, or the ceilings to set, not both.");
	}
	if (given.autonomy) {
		checkAutonomyEnforced(given.autonomy);
	}
	const { identity, store } = await openQueue(cwd);
	const org = await readOrgPolicy();
	if (values.clear) {
		await store.setPolicy(undefined);
		console.log("Cleared the repository's ceilings; this computer's limits still apply.");
	} else if (changing) {
		const merged: RepoPolicy = { ...(await store.read()).policy, ...given };
		checkRepoPolicy(org, merged);
		await store.setPolicy(merged);
		console.log("Saved the repository's ceilings.");
	}
	console.log(formatEffectivePolicy(displayName(identity), org, (await store.read()).policy).join("\n"));
	return 0;
}

async function queuePrune(args: string[], cwd: string): Promise<number> {
	const { values } = parseArgs({
		args,
		strict: true,
		allowPositionals: false,
		options: { days: { type: "string" }, "dry-run": { type: "boolean" } },
	});
	const org = await readOrgPolicy();
	const days = values.days === undefined ? org.retentionDays : positiveInteger(values.days, "--days");
	if (days === undefined) {
		throw new Error(
			`Give --days <n>, or set how long queues keep their history with ${APP_NAME} policy --retention-days <n>.`,
		);
	}
	const { dir } = await openQueue(cwd);
	const dryRun = values["dry-run"] === true;
	const result = await pruneQueueHistory(dir, { olderThanMs: days * DAY_MS, dryRun });
	console.log(
		`${dryRun ? "Would delete" : "Deleted"} ${plural(result.runs, "run")}, ${plural(result.reports, "run report")} and ${plural(result.sessions, "task session")} older than ${plural(days, "day")}, ${dryRun ? "freeing" : "which freed"} ${formatBytes(result.bytes)}.`,
	);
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
			"attached-to": { type: "string" },
			"started-unattended": { type: "boolean" },
			verbose: { type: "boolean" },
			model: { type: "string" },
		},
	});
	const verbose = values.verbose === true;
	/* --model <provider/id> IS THE CHAT'S, AND NOT IN THE HELP (first-run fixes, 30 Oct 2026). The chat's first task
	   runs on the model the chat is connected to, which need not be the saved default (a model chosen for this start
	   only, or none saved yet), so the chat names it. Only with --attached-to: a run of its own uses the default. */
	const chatModel = values.model?.trim() || undefined;
	if (chatModel !== undefined && values["attached-to"] === undefined) {
		throw new Error("--model is set only on the run the chat starts (with --attached-to).");
	}
	const deadline = values.until === undefined ? undefined : parseUntil(values.until, new Date());
	const spendCapUsd =
		values["spend-cap"] === undefined ? undefined : positiveNumber(values["spend-cap"], "--spend-cap");
	/* --attached-to <pid> IS THE PANEL'S, AND NOT IN THE HELP (D-64).

	   On Free, a run started from the panel lives as long as the panel. The panel spawns this command in the
	   background, detached, with its own pid. Two things hold the run to it:
	   - the panel's shutdown (Ctrl+C, SIGTERM, the terminal closing) stops it as `queue stop` does;
	   - the run watches the panel (stopWhenAsked) and stops itself once it is gone however it went, a SIGKILL or a
	     crash included.
	   Either way its running attempts go back to the queue.

	   The pid must be this process's parent, which the panel always is. A parent pid that no longer names it says
	   the panel is gone even when its pid has been reused (attachedProcessAlive), and no other process can hold a run
	   open by lending its pid. A run whose panel closed while it was starting does not start.

	   It is not unattended, so the plan does not refuse it. A run meant to outlive everything is `--unattended`, and
	   asking for both is a contradiction. */
	const attachedTo =
		values["attached-to"] === undefined ? undefined : positiveInteger(values["attached-to"], "--attached-to");
	if (attachedTo !== undefined && values.unattended) {
		throw new Error("--attached-to and --unattended cannot be used together.");
	}
	/* --started-unattended IS startUnattendedRun'S, AND NOT IN THE HELP (REPO-10). It marks the run a detached start
	   left with nobody at a terminal: it starts the sandbox image early, and a question it would ask pauses the queue
	   instead. */
	const startedUnattended = values["started-unattended"] === true;
	if (startedUnattended && (attachedTo !== undefined || values.unattended)) {
		throw new Error("--started-unattended is set only on the run `queue run --unattended` starts.");
	}
	if (attachedTo !== undefined && !attachedProcessAlive(attachedTo)) {
		throw new Error(
			`The panel that started this run (pid ${attachedTo}) has closed, or did not start it, so the run did not start. Its tasks are still in the queue.`,
		);
	}
	const queue = await openQueue(await repositoryForRun(cwd, attachedTo));
	const { quarantined } = await queue.store.read();
	if (quarantined) {
		throw new Error(
			`The queue is quarantined${quarantined.reason ? ` (${quarantined.reason})` : ""}, so it cannot run. Lift the quarantine with ${APP_NAME} queue unquarantine first.`,
		);
	}
	const plan = await queuePlanState(queue.identity, "run", values.unattended === true);
	// Sync with relayevals.com resumes with a run when it is on (D-57). Never fatal.
	await ensureRemoteAgent();
	if (values.unattended) {
		return startUnattended(queue, deadline, spendCapUsd, plan, verbose);
	}
	/* A PERSON AT A TERMINAL READS PROGRESS LINES, NOT THE LOG (TUI craft spec, 25 Nov 2026). Everywhere else, and with
	   --verbose, the log is as it was, since scripts read it; the run report and `relay log` keep it all either way. */
	quietRun = quietRunWanted({ verbose, attended: personAtTerminal(attachedTo) && !startedUnattended });
	try {
		return await runForeground(queue, deadline, spendCapUsd, plan, attachedTo, startedUnattended, verbose, chatModel);
	} finally {
		quietRun = false;
	}
}

/** Starts a detached `relay queue run` that outlives this terminal (D-22), logging next to the queue. */
async function startUnattended(
	{ identity, dir }: OpenQueue,
	deadline: number | undefined,
	spendCapUsd: number | undefined,
	plan: PlanState,
	verbose: boolean,
): Promise<number> {
	const started = await startUnattendedRun({
		repoPath: identity.path,
		queueDir: dir,
		...(deadline === undefined ? {} : { deadline }),
		...(spendCapUsd === undefined ? {} : { spendCapUsd }),
		...(verbose ? { verbose: true } : {}),
	});
	if (started.alreadyRunning) {
		console.log(`A run is already working this queue (pid ${started.alreadyRunning}).`);
		return 0;
	}
	console.log(`Working the queue unattended (pid ${started.pid}). It keeps going after this terminal closes.`);
	if (await sandboxImageAnnounced({ identity, dir }, plan)) {
		console.log(`${SANDBOX_IMAGE_NOTICE}.`);
	}
	console.log(`  progress  ${APP_NAME} queue list`);
	console.log(`  log       ${started.logFile}`);
	console.log(`  stop      ${APP_NAME} queue stop  (running attempts go back to the queue)`);
	return 0;
}

async function runForeground(
	{ identity, dir, store }: OpenQueue,
	deadline: number | undefined,
	spendCapUsd: number | undefined,
	/** The plan this machine is on (D-63): what the run may route and where its checks run. */
	plan: PlanState,
	/** The panel this run is attached to (Free, D-64): the run stops when it is gone. */
	attachedTo?: number,
	/** Started by `queue run --unattended` (or the panel or /control on a paid plan): nobody is at a terminal. */
	startedUnattended = false,
	/** --verbose: routing rows, tiers, the policy version and where each task's files are, which a run does not say otherwise. */
	verbose = false,
	/** The chat's model (`--model`, with `--attached-to`): every task runs on it, as the chat does. */
	chatModel?: string,
): Promise<number> {
	// Set by queueRun: progress lines at a person's terminal, the log everywhere else.
	const quiet = quietRun;
	const say = (line: string) => console.log(line);
	let policy = await policyOf(await store.read());
	// Nothing checks an autonomy level the engine does not enforce, so a run under one does not start.
	checkAutonomyEnforced(policy.autonomy.value);
	// A run never asks whether to trust the repository. Its own code stays out of every attempt until `relay trust`;
	// a task worktree follows the repository's trust while its code is the same.
	const projectTrust = SettingsManager.create(identity.path, getAgentDir()).getProjectCodeTrust();
	if (!projectTrust.trusted && projectTrust.code) {
		log(formatUntrustedProjectNotice(projectTrust.code));
	}
	const { retentionDays, learningAblation } = await readOrgPolicy();
	if (retentionDays !== undefined) {
		// D-56: before this run's lock is taken, since pruning refuses a queue a live run works. Never fatal.
		await pruneQueueHistory(dir, { olderThanMs: retentionDays * DAY_MS }).then(
			(pruned) => {
				if (pruned.runs + pruned.reports + pruned.sessions > 0) {
					log(
						`pruned history older than ${plural(retentionDays, "day")}: ${plural(pruned.runs, "run")}, ${plural(pruned.reports, "report")} and ${plural(pruned.sessions, "session")}, ${formatBytes(pruned.bytes)}`,
					);
				}
			},
			(error: unknown) => {
				log(`could not prune old history: ${error instanceof Error ? error.message : String(error)}`);
			},
		);
	}
	const release = await acquireSupervisorLock(dir);
	const stopHeartbeat = startSupervisorHeartbeat(dir);
	const stop = stopWhenAsked({ log, ...(attachedTo === undefined ? {} : { attachedTo }) });
	if (attachedTo !== undefined) {
		log(
			`attached to the panel (pid ${attachedTo}): this run stops when the panel closes, and running attempts go back to the queue`,
		);
	}
	const runId = newRunId();
	const startedAt = Date.now();
	// E1: the run's log also writes each task's own log beside the queue (`tasks/<id>/log.jsonl`).
	const events = new RunEventLog(runDirFor(dir, runId), runId, Date.now, { queueDir: dir });
	let eventsStarted = false;
	let model: string | undefined;
	let summary: SupervisorSummary | undefined;
	let failure: string | undefined;
	// The first result (F6), printed last, after the run's own lines and the queue's status.
	let firstResult: string[] | undefined;
	// A quiet run's last words, said after everything else (they replace the queue's status and the first result).
	let quietEnd: string[] | undefined;
	// A quiet run's task lines, and its tasks as the board shows them.
	const progress = quiet
		? new QuietRunProgress({
				say,
				view: async (taskId) => {
					const { queueTaskPorts } = await import("./task-ports.js");
					return (await queueTaskPorts(identity.path).board())?.views.find((view) => view.id === taskId);
				},
			})
		: undefined;
	try {
		const queue = await store.read();
		// Made once, when first needed: by setup's model pass (REPO-05), which most runs never need, or by the run.
		let made: AgentSessionServices | undefined;
		const sessionServices = async (): Promise<AgentSessionServices> => {
			made ??= await createAgentSessionServices({ cwd: identity.path, agentDir: getAgentDir() });
			return made;
		};
		/* THE RUNTIME FIRST (REPO-10). Setup and every task run the repository's commands on the runtime it pins; on
		   another, setup would record commands as failing that only need the right one. A person here is offered the
		   install; with nobody to ask, the queue is paused with the command to run. */
		const atTerminal = personAtTerminal(attachedTo) && !startedUnattended;
		const runtime = await ensureRuntime({
			...(await wantedRuntimeOf(identity.path)),
			environment: machineEnvironment(),
			...(atTerminal
				? {
						ask: (question: string) => askInTerminal(question, RUNTIME_OFFER_WAIT_MS, stop.signal),
						install: runInstall,
					}
				: {}),
			store,
			log,
		});
		if (!runtime.proceed) {
			failure = runtime.message;
			console.error(runtime.message);
			return 1;
		}
		let setupSaid = false;
		const prepared = await ensureBlueprint(
			identity,
			dir,
			queue.baseBranch,
			stop.signal,
			createSetupAdvisor({
				services: sessionServices,
				router: plan.plan.limits.router,
				agentDir: getAgentDir(),
				log,
				signal: stop.signal,
			}),
			quiet
				? (event) => {
						if (setupSaid || (event.type !== "detected" && event.type !== "running")) return;
						setupSaid = true;
						say(setupStartLine(placeName(identity), queue.baseBranch));
					}
				: undefined,
		);
		if (setupSaid) say(setupResultLine(prepared, queue.baseBranch));
		const blueprint = prepared.blueprint;
		const gates = gateCommands(blueprint);
		// D-121: main is red, and nothing else passes there, so the failing test command is every task's check.
		if (prepared.failingOnBase && prepared.failingOnBase.length > 0) {
			log(failingOnBaseRunLine(prepared.failingOnBase, queue.baseBranch));
		}
		// REPO-07: at the end of a setup that wrote the blueprint and ended with a gate, the one offer to commit it, asked
		// only of a person at this terminal, before the first-task screen. A run the panel started has no one here, and the
		// setup screen makes the offer instead. The offer is a courtesy, so nothing it runs into stops the run.
		if (prepared.written && gates.length > 0 && attachedTo === undefined) {
			await offerBlueprintCommit({
				repoPath: identity.path,
				queueDir: dir,
				ask: (question) => askInTerminal(question, COMMIT_OFFER_WAIT_MS, stop.signal),
				log,
			}).catch((error: unknown) => {
				log(`could not offer to commit the blueprint: ${error instanceof Error ? error.message : String(error)}`);
			});
		}
		/* THE FIRST RUN ENDS SETUP WITH THE F4 SCREEN (REPO-11). A queue that has never had a task has nothing to run,
		   so once setup is done the run offers three first tasks, at a terminal that can answer; its log gets the same
		   lines and how to choose. */
		if (queue.tasks.length === 0) {
			await firstRunTask({ identity, dir, store }, stop.signal, attachedTo);
		}
		/* THEN THE CONTRACT (REPO-12). Before the queue's first task runs, whether it was just chosen or added before,
		   the person at this terminal is shown what it is held to and what comes back, and runs it, changes it or leaves
		   it queued. A run nobody is at does not ask: the panel shows its own contract before it starts one. */
		const first = personAtTerminal(attachedTo) ? firstTaskOf(await store.read()) : undefined;
		// D-84: while its switch is on, a new project's set-up task is checked by Relay's setup, and on a project with
		// nothing in it yet it runs without a gate.
		const setUp = await runSetUp({ repo: identity.path, baseBranch: queue.baseBranch, gates });
		if (gates.length === 0 && !(await runsWithoutGates(store, first, setUp))) {
			const parkedSetUp = setUp ? setUpTaskOf(await store.read()) : undefined;
			failure =
				parkedSetUp?.status === "parked"
					? `${SET_UP_PARKED_REASON}, so nothing after it can be checked yet. Send it back with \`${APP_NAME} queue retry ${parkedSetUp.id}\` and run the queue again.`
					: noGatesMessage(prepared);
			// The run report keeps the whole message; a person at the terminal reads why nothing ran, and the one step.
			console.error(quiet && parkedSetUp?.status !== "parked" ? nothingRanLine(prepared) : failure);
			return 1;
		}
		// 25 Nov 2026: which models the task runs on, so its limit is said in their money (credits on Relay's models).
		const firstRunsOn = first
			? await sessionServices()
					.then((made) =>
						resolveDefaultModel(made.settingsManager, made.modelRegistry, first.route?.model ?? chatModel),
					)
					.then((model) => model.provider)
					.catch(() => undefined)
			: undefined;
		const contractSettings = SettingsManager.create(identity.path, getAgentDir());
		const creditsTaskLimit = contractSettings.getCreditsTaskLimitUsd();
		const contract = first
			? await confirmContract({
					store,
					task: first,
					blueprint,
					...(identity.github ? { github: identity.github } : {}),
					policy,
					plan,
					...(spendCapUsd === undefined ? {} : { spendCapUsd }),
					claudePlan: taskRunsOnClaudePlan(first.route?.model, contractSettings),
					...(firstRunsOn ? { provider: firstRunsOn } : {}),
					...(creditsTaskLimit === undefined ? {} : { creditsTaskLimit }),
					print: (line) => console.log(line),
					ask: askAtTerminal(stop.signal),
				})
			: undefined;
		if (first && !contract) {
			return 0;
		}
		const services = await sessionServices();
		// Signed in to the Claude plan after the removed Claude sign-in: saved anthropic/<id> choices move to the route.
		const movedToClaudePlan = remapAfterClaudePlanSwitch({
			settings: services.settingsManager,
			authStorage: services.modelRegistry.authStorage,
			agentDir: getAgentDir(),
		});
		if (movedToClaudePlan) {
			await services.settingsManager.flush();
			console.log(describeClaudePlanSwitchRemap(movedToClaudePlan));
		}
		// D-93: the catalogue's new models are recorded before routing, so the team never chooses one that has not passed
		// the exam, and each one of a connected provider is said once.
		const modelWatch = modelWatchEnabled() ? ModelWatch.forAgentDir(getAgentDir()) : undefined;
		modelWatch?.observeCatalogue();
		const newModels = modelWatch
			? waitingModels(modelWatch, connectedIn(services.modelRegistry)).map((entry) => entry.model)
			: [];
		for (const name of newModels) log(newModelWords(name));
		// D-117: what Relay's model service offers this account, asked (at most hourly) before routing, so a person with
		// no model of their own gets Relay models.
		await refreshRelayRoster({ agentDir: getAgentDir() }).catch(() => undefined);
		const routing = await loadRouting({
			settings: services.settingsManager,
			registry: services.modelRegistry,
			health: ModelHealth.create(getAgentDir()),
			// D-63: without the router every tier is the default model, which is
			// also what turns the Decider's routing, consults and reviews off.
			router: plan.plan.limits.router,
			...(chatModel ? { model: chatModel } : {}),
		});
		model = routing.defaultModel;
		// The Claude plan route (on unless RELAY_CLAUDE_PLAN=0) counts against the person's plan: a queue on it needs their opt-in,
		// runs its calls with their claude.executable, and works its plan tasks one at a time.
		// A run the chat started on its own model is attended: the person is at the chat, which already runs on the plan,
		// and chose to start the task there (first-run fixes, 30 Oct 2026).
		const planRefusal =
			chatModel !== undefined && attachedTo !== undefined
				? undefined
				: claudePlanUnattendedRefusal(
						[routing.defaultModel, ...Object.values(routing.policy.tiers)],
						services.settingsManager,
					);
		if (planRefusal) {
			failure = planRefusal;
			console.error(planRefusal);
			return 1;
		}
		// D-72: a person started this run (here, from the panel or from relayevals.com): a day of use, once, at its start.
		// The tasks' own turns are not.
		countQueueRunStart(routing.defaultModel, services.modelRegistry);
		if (isClaudePlanEnabled()) {
			configureClaudePlanStream({
				agentDir: getAgentDir(),
				executableOverride: services.settingsManager.getClaudeExecutable(),
				npmCommand: services.settingsManager.getNpmCommand(),
			});
		}
		const defaultModel = routing.defaultModel;
		// D-117: Relay's own agent works on Relay models when nothing of the person's own can run (the default model fell
		// to one, rather than the person choosing it with /model): auto then picks a model for each task's job.
		const relayRun =
			isRelayModelName(routing.defaultModel) && services.settingsManager.getRelayHandPicked() === undefined;
		const relayCombination = relayRun ? new RelayCombination() : undefined;
		const relayCall = (name: string) => {
			try {
				return { model: resolveModel(routing.registry, name), registry: routing.registry };
			} catch {
				return undefined;
			}
		};
		if (relayRun) {
			log(
				"Relay's own agent works on Relay models, paid from your Relay credits: no model of your own is set, so auto picks one for each task.",
			);
		}
		// D-46: the Decider's share of the spend cap, and no limit without a cap.
		const deciderBudgetUsd =
			spendCapUsd === undefined ? undefined : Math.round(spendCapUsd * routing.policy.deciderShare * 1e6) / 1e6;
		// D-46, D-48, D-49: routing, consults and reviews share the Decider's budget. Consults and reviews are off when every
		// tier is one model, as routing's questions are.
		const budget = new DeciderBudget(deciderBudgetUsd);
		// D-61: a refused Decider the team chose is replaced for the rest of the run, so consults read the current one.
		const decider: DeciderAccess | undefined = routing.oneModel
			? undefined
			: {
					get model() {
						return routing.policy.tiers.decider;
					},
					budget,
					onRefused: (refused, refusal) => routing.replaceDecider(refused, refusal),
				};
		routing.onDeciderReplaced = async ({ from, to, reason }) => {
			log(`${from} was refused, so ${to} is the planner for the rest of this run: ${reason}`);
			await events.append({ type: "decider.replaced", from, to, reason });
		};
		// D-24: queue sessions report what they cost, as interactive ones do; sandbox minutes go on the same rows (D-50).
		const usageReporter = new QueueUsageReporter((usage) =>
			reportSessionUsageInBackground({ agentDir: getAgentDir(), settingsManager: services.settingsManager, usage }),
		);
		const runCommands = {
			initialize: blueprint.initialize,
			maintenance: blueprint.maintenance,
			gates,
			scope: blueprint.scope,
			junit: blueprint.junit,
			tests: blueprint.test,
			// REPO-08: started before the test gates in each check, and brought down after. Setup left them out, and the
			// test commands with them, when Docker is not here.
			services: blueprint.services,
			...(blueprint.workingDirectory ? { workingDirectory: blueprint.workingDirectory } : {}),
			// E6: the tests the blueprint allows to fail on main (`relay snapshot --allow-failing`), while the meta-harness is
			// on: a gate whose every failed test is one of them passes, and its proof lists them.
			...(metaEnabled() && blueprint.allowedFailures && blueprint.allowedFailures.length > 0
				? { allowedFailures: blueprint.allowedFailures }
				: {}),
			// D-121: the test checks whose tests fail on the base already, so a task that leaves them failing is told so.
			...(prepared.failingOnBase && prepared.failingOnBase.length > 0
				? { failingOnBase: { base: queue.baseBranch, commands: prepared.failingOnBase } }
				: {}),
		};
		// D-98, round 3: while the meta-harness is on, every E2B machine of every task on this machine takes a slot of one
		// pool, and every model call of an arm in E2B one of its provider's (limits across tasks). Off, none is made.
		const metaSlots = metaEnabled()
			? {
					machines: machinePool({
						agentDir: getAgentDir(),
						...(services.settingsManager.getMetaMachines() === undefined
							? {}
							: { setting: services.settingsManager.getMetaMachines() }),
						log,
					}),
					calls: providerPools({
						agentDir: getAgentDir(),
						...(services.settingsManager.getMetaProviderCalls() === undefined
							? {}
							: { setting: services.settingsManager.getMetaProviderCalls() }),
						log,
					}),
				}
			: undefined;
		// D-89: with its switch on and an E2B key, each task attempt works in its own E2B sandbox, and its checks run in
		// a fresh one. Off, or without a key, the run is what it was.
		const e2b = await setUpE2BTasks({
			enabled: e2bTasksEnabled(services.settingsManager.getE2BTasks()),
			repo: identity.path,
			repoKey: sandboxRepoKey(identity),
			queueDir: dir,
			agentDir: getAgentDir(),
			commands: runCommands,
			...(blueprint.runtime ? { runtime: blueprint.runtime } : {}),
			secrets: blueprint.secrets,
			log,
			...(metaSlots ? { slots: metaSlots.machines } : {}),
		});
		const e2bTasks = e2b.state === "on" ? e2b.tasks : undefined;
		// D-88: every task is pinned to the release and lessons it started with; held to them only while the switch is on.
		const pinning = new QueueReleasePinning({ queueDir: dir, agentDir: getAgentDir() });
		const runnerOptions: QueueTaskRunnerOptions = {
			sessionDir: join(dir, "sessions"),
			log,
			...(decider ? { decider } : {}),
			onSessionUsage: (usage, task) => usageReporter.session(task, usage),
			// D-56: people steer live attempts through the queue's control channel, and ceilings hold each attempt.
			controlDir: dir,
			controlSince: startedAt,
			ceilings: () => ({
				...(policy.maxTurnsPerTask ? { turns: policy.maxTurnsPerTask.value } : {}),
				...(policy.maxUsdPerTask ? { usd: policy.maxUsdPerTask.value } : {}),
				// D-80: the release's wall clock per attempt, which no layer below raises.
				...(policy.maxMinutesPerTask ? { minutes: policy.maxMinutesPerTask.value } : {}),
			}),
			release: pinning,
			...(chatModel ? { model: chatModel } : {}),
			// The person's rules, from the working tree's .relay/config.toml, as the blueprint is read (first-run fixes).
			rules: () => readNeverRules(identity.path),
			// 25 Nov 2026: a task whose model calls keep failing is said to wait, not work, while it tries again.
			...(progress ? { onModels: (task, trouble) => progress.models(task, trouble) } : {}),
		};
		const runner = new QueueTaskRunner({
			...runnerOptions,
			...(e2bTasks ? { taskSandbox: (request: RunRequest) => e2bTasks.open(request) } : {}),
		});
		// D-69: a runner the blueprint names takes the sandbox's place; `sandboxChecks` decides only without one.
		const ownRunner = runnerChecks({ identity, dir, blueprint, plan });
		const checks: { runner?: SandboxCheckRunner; note: string } = ownRunner
			? { note: ownRunner.note }
			: e2bTasks
				? { runner: e2bTasks.checks, note: E2B_CHECKS_NOTE }
				: sandboxChecks({
						identity,
						dir,
						blueprint,
						settingsManager: services.settingsManager,
						plan,
						onMinutes: (task, minutes, durationMs) => usageReporter.sandbox(task, minutes, durationMs),
					});
		const checkRunner: CheckRunner | undefined = ownRunner?.runner ?? checks.runner;
		// REPO-10: a new task worktree takes a kept install where skipping `initialize` loses nothing.
		const dependencyCache = services.settingsManager.getDependencyCache()
			? new DependencyCache({
					dir: join(getAgentDir(), "cache"),
					repository: identity.path,
					...(blueprint.runtime ? { runtime: blueprint.runtime } : {}),
					...(runtime.machine ? { machine: runtime.machine } : {}),
					maxBytes: services.settingsManager.getDependencyCacheMaxBytes(),
				})
			: undefined;
		const router = new QueueRouter({ routing, budget, log });
		// D-96: while the client model is on, what happened to Relay's pull requests here is learned first, so the
		// run's sessions are given what Relay knows now.
		const clientProject = clientModelEnabled() ? clientProjectFromIdentity(identity) : undefined;
		if (clientProject) {
			const learned = await settleWithin(
				learnFromPullRequests({ agentDir: getAgentDir(), project: clientProject, queue: await store.read() }),
				CLIENT_PULLS_WAIT_MS,
			);
			const taught = learned ? learned.learned.length + learned.held.length : 0;
			if (taught > 0) {
				log(
					`Relay learned ${taught === 1 ? "1 thing" : `${taught} things`} about how you work from its pull requests here: ${APP_NAME} me shows ${taught === 1 ? "it" : "them"}`,
				);
			}
		}
		// D-101: while the router is on, the arm outcomes of pull requests whose outcome became final are filled in: from
		// the client model's watch just above while it is on, else from the router's own read of GitHub (25 Oct 2026).
		if (metaRouterEnabled()) {
			try {
				await settleWithin(
					fillPullOutcomes({
						agentDir: getAgentDir(),
						projectKey: `${identity.owner}/${identity.name}`,
						queueDir: dir,
						queue: await store.read(),
						now: Date.now(),
					}),
					CLIENT_PULLS_WAIT_MS,
				);
			} catch {
				// The weekly rebuild fills them in again; a run never waits on it.
			}
		}
		// D-92: while its switch is on, each task is fitted to this repository and its budget before it starts.
		const adapter = adapterEnabled()
			? new QueueAdapter({
					oneModel: routing.oneModel,
					tiers: { strong: routing.policy.tiers.strong, fast: routing.policy.tiers.fast },
					ownTable: services.settingsManager.getModelsSettings().suitability !== undefined,
					decider: decider !== undefined,
					requestCheck: true,
					depth: sessionSubagentDepth(services.settingsManager),
					ceilingUsd: () => policy.maxUsdPerTask?.value,
					...(clientProject ? { habitUsd: () => budgetHabitUsd(getAgentDir(), clientProject) } : {}),
					source: tildePath(join(dir, "queue.json")),
				})
			: undefined;
		const reviewer = decider ? new QueueReviewer({ routing, budget, log, runId }) : undefined;
		const draft = policy.autonomy.value === "propose";
		// D-64, C13: the version of the team policy whose ceilings this run started under.
		const teamPolicyVersion = cachedTeamPolicy()?.version;
		const github = await publisherFor(identity, { draft });
		const plainPublisher = github?.publisher;
		// D-98: while RELAY_META is on, each task is worked by several attempts at once, and the pull request says which
		// one was kept and why. Off, the runner and the publisher are the ones above, unchanged.
		const worked = queueRunnerFor({
			enabled: metaEnabled(),
			runner,
			...(plainPublisher ? { publisher: plainPublisher } : {}),
			meta: () => {
				// The person's environment for checks (relay env), as the supervisor gives its own: the verifier's checks
				// and Understand's checks on this machine get it (D-103, D-100).
				const commandEnv = environmentFor(getAgentDir(), identity.github);
				// Round 3 (D-98, D-101): the harnesses the person declared, read only while the router may start them.
				const declared = metaRouterEnabled()
					? readDeclaredHarnesses({
							agentDir: getAgentDir(),
							settings: services.settingsManager.getMetaHarnesses(),
						})
					: { harnesses: [], problems: [] };
				for (const problem of declared.problems) log(`a harness you declared is not used: ${problem}`);
				return {
					repo: identity.path,
					projectKey: `${identity.owner}/${identity.name}`,
					queueDir: dir,
					commands: runCommands,
					// The model a "default" Relay arm runs on, so its row names it from the start.
					relayModel: routing.defaultModel,
					// Decision 20: the model each official agent runs on, as /model set it, read fresh for every run.
					agentModels: SettingsManager.create(identity.path, getAgentDir()).getAgentModels(),
					relayRunner: (arm, since, start) => {
						if (arm.where === "e2b" && !e2bTasks) return undefined;
						return new QueueTaskRunner({
							...runnerOptions,
							controlSince: since,
							// D-117: on Relay models, a "default" Relay arm runs on auto's pick for the task.
							...(arm.model !== "default"
								? { model: arm.model }
								: arm.auto?.model
									? { model: arm.auto.model }
									: {}),
							// Round 3: from the repository's runnable snapshot when it is current (D-98, D-100).
							...(arm.where === "e2b" && e2bTasks
								? { taskSandbox: (request: RunRequest) => e2bTasks.open(request, start?.snapshotId) }
								: {}),
						});
					},
					// Round 3: each provider's model calls at once from the arms in E2B, for every task on this machine.
					...(metaSlots ? { callSlots: metaSlots.calls } : {}),
					// Round 3: the verifier's E2B checks start from the repository's runnable snapshot too.
					...(e2bTasks && !ownRunner
						? { snapshotChecks: (snapshotId: string) => e2bTasks.checksFrom(snapshotId) }
						: {}),
					...(e2bTasks
						? {
								openSandbox: (input: { worktree: string; taskId: string; signal: AbortSignal }) =>
									e2bTasks.openAt(input),
							}
						: {}),
					...(checkRunner ? { checkRunner } : {}),
					// D-99, amended: the verifier runs on the person's own runner only where it runs one command per run.
					...(blueprint.runner
						? { ownRunner: { kind: blueprint.runner.kind, used: ownRunner?.used === true } }
						: {}),
					worktreesDir: join(dir, "worktrees"),
					...(services.settingsManager.getMetaAttempts() === undefined
						? {}
						: { attempts: services.settingsManager.getMetaAttempts() }),
					// D-116: one attempt by default; a hard task's attempts go at once only when the person turned racing on.
					...(services.settingsManager.getMetaRace() ? { race: true } : {}),
					e2b: e2bTasks !== undefined,
					ceilingUsd: () => policy.maxUsdPerTask?.value,
					commandEnv,
					...(declared.harnesses.length > 0 ? { harnesses: declared.harnesses } : {}),
					// E8: each arm here gets its own block of ports, shared with every Relay process on this machine, a clean
					// environment with the names the person allowed, and Codex the network only when the person says so.
					ports: new ArmPortBlocks({ dir: join(getAgentDir(), ARM_PORTS_DIR) }),
					armEnv: services.settingsManager.getMetaArmEnv(),
					...(services.settingsManager.getMetaArmNetwork() ? { armNetwork: true } : {}),
					// The Claude plan route works its tasks one at a time, so such a task gets one attempt at a time too.
					singleArm: (task) => isClaudePlanModel(task.route?.model ?? defaultModel),
					// D-103: the real parts, each while its switch is on (RELAY_META=1 turns on every one its own variable
					// does not turn off), made from what this run already has.
					real: createRealParts({
						agentDir: getAgentDir(),
						services: sessionServices,
						planRouter: plan.plan.limits.router,
						plan,
						commandEnv,
						e2b: e2bTasks !== undefined,
						...(metaSlots ? { machineSlots: metaSlots.machines } : {}),
						...(declared.harnesses.length > 0 ? { harnesses: declared.harnesses } : {}),
						verifierCall: () => ({
							model: resolveModel(routing.registry, verifierModel(routing.policy.tiers)),
							registry: routing.registry,
						}),
						...(relayRun
							? {
									relayModels: {
										state: () => relayModelsState({ agentDir: getAgentDir() }),
										call: relayCall,
										...(services.settingsManager.getMetaRace() ? { race: true } : {}),
										...(relayCombination ? { combination: relayCombination } : {}),
									},
								}
							: {}),
						log,
					}),
					// D-107: Claude Code and Codex arms on the person's plan run on a share of it, readings go into the
					// machine's plan meter, and the machine is kept awake while a task works or waits for a reset.
					plan: { store: planUsageStore(), shares: new PlanShares() },
					keepAwake: sharedKeepAwake(log),
					log,
				};
			},
		});
		// D-99's amendment of 30 Oct 2026 (E5): with the verifier on, each pull request's CI and approval are read with the
		// publisher's own token, for its proof level (L2, L3); and those of earlier tasks that can still rise, once.
		const levelled =
			worked.meta && worked.publisher && github && metaVerifyEnabled()
				? withProofLevels(worked.publisher, { source: github.source, queueDir: dir, log })
				: undefined;
		const publisher = levelled ?? worked.publisher;
		if (levelled && github) {
			void store
				.read()
				.then((file) => refreshProofLevels({ source: github.source, queueDir: dir, tasks: file.tasks, log }))
				.catch(() => undefined);
		}
		log(
			`run ${runId}: ${verbose ? `${describeTiers(routing)} (policy ${routing.version}), ` : ""}base ${queue.baseBranch}, checks ${gates.length > 0 ? gates.join(" && ") : "none verified on this machine"}`,
		);
		log(checks.note);
		if (worked.meta) log(metaRunNote());
		if (e2b.state === "unavailable") {
			log(e2b.note);
		} else if (e2bTasks) {
			log(E2B_TASKS_NOTE);
			log(e2bEstimateNote((await store.read()).tasks));
		}
		for (const warning of routing.priceWarnings) {
			log(warning);
		}
		if (verbose && services.settingsManager.getDefaultServiceTier() === "priority") {
			log(
				"workers run at the standard service tier: priority processing (/fast) is for sessions someone is waiting on, and costs 2 to 2.5 times as much per token",
			);
		}
		log(
			`autonomy ${policy.autonomy.value} (${describeLayer(policy.autonomy.from)}): verified tasks open ${draft ? "draft pull requests" : "pull requests ready for review"}; ${describeCeilings(policy)}`,
		);
		if (learningAblation) {
			// TEAM-15: said once per run, because a third of its tasks will run with no learning at all and a third with
			// the learning store held still.
			log(
				"the learning ablation is on: each task runs in one of three arms (off, on, frozen), fixed by its id, and the panel's Learning page compares them",
			);
		}
		if (routing.routerWithoutPlan) {
			// D-63: said once per run, and it names the plan rather than a setting
			// that would change nothing on this one.
			for (const note of routerPlanNotes(routing, plan.freshness)) log(note);
		} else if (routing.oneModel) {
			// D-20: said once per run.
			log(
				`every task runs on ${model}, and no planner is asked. Set models.tiers in settings to choose a model for each task by size and risk`,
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
			// PRO-01: a run nobody is at a terminal for is listed with the machine's schedules, by this mark.
			...(startedUnattended ? { unattended: true } : {}),
			...runPolicyManifest(policy, teamPolicyVersion),
			// D-88: the Relay this run is and the model catalogue it loaded. Each task's lessons are pinned on the task.
			release: {
				...runningRelease(),
				catalog: currentCatalogIdentity(getAgentDir()),
			},
			// D-93: the new models routing waits to use, while model watch is on. The report says them.
			...(modelWatch ? { modelWatch: { waiting: newModels } } : {}),
			// D-96: what Relay knows about the person that its sessions are given; the run report, and only it, says so.
			...(clientProject ? { client: { used: runClientWords(getAgentDir(), clientProject) } } : {}),
		});
		eventsStarted = true;
		// LOGIN_PLAN §3 P3: an unattended run starts the sandbox image now, and checks here until it is ready.
		const sandboxImage =
			startedUnattended && checks.runner
				? await startSandboxImage({
						runner: checks.runner,
						repo: identity.path,
						baseBranch: queue.baseBranch,
						queueDir: dir,
						commands: runCommands,
						signal: stop.signal,
						log,
					})
				: undefined;
		// The person's environment store for this repository (core/connections/environment.ts), read as the run starts.
		// Its checks get the values, and a sandbox never does, so with any value (a global one counts for every
		// repository) its checks run on this machine. Said once per run, with the names only.
		const productEnv = environmentFor(getAgentDir(), identity.github);
		if (Object.keys(productEnv).length > 0) {
			log(
				ownRunner?.used
					? `your environment variables (${Object.keys(productEnv).sort().join(", ")}, from ${APP_NAME} env) stay on this machine: checks on your runner get the runner's own environment`
					: `your environment variables (${Object.keys(productEnv).sort().join(", ")}, from ${APP_NAME} env) apply to this repository, so its checks run on this machine, not in a sandbox: sandboxes never get your variables`,
			);
		}
		summary = await runSupervisor({
			repo: identity.path,
			store,
			runner: worked.runner,
			router,
			...(adapter ? { adapter } : {}),
			...(reviewer ? { reviewer } : {}),
			// D-115: with the meta-harness's verifier on, each planned request this run finishes is checked once, whole,
			// against its combined result, by the verifier's model, before the final summary.
			...(metaEnabled() && metaVerifyEnabled()
				? {
						finalChecker: new QueueFinalCheck({
							call: () => {
								// D-117: on Relay models, a model of a family none of the kept pieces was written in.
								const state = relayRun ? relayModelsState({ agentDir: getAgentDir() }) : undefined;
								const relay =
									state?.on && relayCombination
										? relayFinalCheck(state, relayCombination.codeModels())
										: undefined;
								const call = relay ? relayCall(relay) : undefined;
								// D-117: the whole request's check, counted under the run's id and its spend cap.
								const relayTask = {
									id: runId,
									...(spendCapUsd !== undefined ? { limitUsd: () => spendCapUsd } : {}),
								};
								if (call && relay) {
									relayCombination?.recordFinalCheck(relay);
									return { ...call, relayTask };
								}
								return {
									model: resolveModel(routing.registry, verifierModel(routing.policy.tiers)),
									registry: routing.registry,
									relayTask,
								};
							},
							log,
						}),
					}
				: {}),
			...(checkRunner ? { checkRunner } : {}),
			...(dependencyCache ? { dependencyCache } : {}),
			// D-89: an E2B task's sandbox comes with `initialize` done, and runs `maintenance` itself.
			...(e2bTasks ? { runnerPrepares: true } : {}),
			commands: runCommands,
			worktreesDir: join(dir, "worktrees"),
			...(identity.github ? { fullName: identity.github } : {}),
			events,
			onTaskEvent: (task, event) => {
				// D-72: a task the queue had to park.
				if (event.type === "task.parked") countBlocked("TASK_PARKED");
				// The proof events (30 Oct 2026): started, proven and stopped, with where the task came from.
				void countTaskMoment({
					task,
					event,
					queueDir: dir,
					agentDir: getAgentDir(),
					attached: attachedTo !== undefined,
				});
				runner.recordTaskEvent(task, event);
				return progress?.taskEvent(task, event);
			},
			readLearning: async (task) => readTaskLearning(task.sessionFile, startedAt),
			// TEAM-15: the organization's policy decides whether this run splits its tasks between the learning arms.
			...(learningAblation ? { learningAblation: true } : {}),
			...(setUp ? { setUp } : {}),
			release: pinning,
			...(deadline === undefined ? {} : { deadline }),
			...(spendCapUsd === undefined ? {} : { spendCapUsd }),
			attemptTimeoutMs: DEFAULT_QUEUE_LIMITS.timeoutMs + ATTEMPT_GRACE_MS,
			runsAlone: (task) => isClaudePlanModel(task.route?.model ?? defaultModel),
			...(Object.keys(productEnv).length > 0 ? { env: productEnv } : {}),
			...(publisher ? { publisher } : {}),
			// D-56: the ceilings are read again before each task, so a change made during the run holds at once.
			beforeClaim: async () => {
				policy = await policyOf(await store.read());
				return ceilingReached({ home: supervisorHome(), queueDir: dir, policy });
			},
			signal: stop.signal,
			log,
			...(verbose ? { verbose: true } : {}),
		});
		if (sandboxImage) {
			// A build left running when the process exits is lost, and the next run would start it again.
			let over = false;
			void sandboxImage.done.then(() => {
				over = true;
			});
			await Promise.resolve();
			if (!over) {
				log("waiting for the sandbox image to finish building, so the next run can use it");
			}
			await sandboxImage.done;
		}
		await events.append({ type: "run.finished", ...summary });
		const why = `${describeStopReason(summary.stopReason, summary.providerLimit)}${summary.ceiling ? `: ${summary.ceiling}` : ""}`;
		// D-115: a task with a requirement Relay's own checks marked "not met" is partly proven, counted apart; and the
		// run's last words say what was proven of what, each requirement that was not, and what the final check found.
		const partly = summary.partlyProven ?? 0;
		log(
			`finished (${why}): ${summary.verified - partly} verified, ${partly > 0 ? `${partly} partly proven, ` : ""}${summary.parked} set aside, ${summary.retried} retried, ${summary.interrupted} interrupted${summary.paused ? ` (${summary.paused} paused)` : ""}, ${summary.cancelled ?? 0} cancelled, ${formatUsd(summary.costUsd)} spent`,
		);
		for (const line of proofSummary(summary).lines) log(line);
		if (progress) {
			const { queueTaskPorts } = await import("./task-ports.js");
			const board = await queueTaskPorts(identity.path)
				.board()
				.catch(() => undefined);
			const views = progress.workedIds.flatMap((id) => board?.views.find((view) => view.id === id) ?? []);
			quietEnd = runSummaryLines({
				views,
				summary,
				...(spendCapUsd === undefined ? {} : { spendCapUsd }),
			});
		}
		// D-117: how the run combined Relay models, when it worked on them.
		if (relayCombination) {
			const planned = (await store.read()).tasks.some((task) => task.planId !== undefined);
			if (planned) relayCombination.setPlanner(routing.policy.tiers.decider);
			const combined = relayCombination.words();
			if (combined) log(`Relay models: ${combined}.`);
		}
		if (contract) {
			// F6 (REPO-12): the task the person ran from the contract, as its attempt records left it.
			const task = (await store.read()).tasks.find((each) => each.id === contract.taskId);
			if (task) {
				firstResult = firstResultLines({
					task,
					since: startedAt,
					stopReason: summary.stopReason,
					...(summary.providerLimit?.what ? { providerLimitWhat: summary.providerLimit.what } : {}),
					...(summary.ceiling ? { ceiling: summary.ceiling } : {}),
					...(spendCapUsd === undefined ? {} : { spendCapUsd }),
					plan,
					...(contract.result.kind === "branch" ? { branchOnly: contract.result.why } : {}),
					claudePlan: isClaudePlanModel(task.route?.model ?? defaultModel),
				});
			}
		}
		// 3: the provider's usage limit stopped the run, and nothing is wrong with the tasks. 4: a spending ceiling did.
		return summary.parked > 0
			? 2
			: summary.stopReason === "provider_limit"
				? 3
				: summary.stopReason === "ceiling"
					? 4
					: 0;
	} catch (error) {
		failure = error instanceof Error ? error.message : String(error);
		throw error;
	} finally {
		stop.dispose();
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
		if (quiet) {
			if (quietEnd) say(["", ...quietEnd].join("\n"));
		} else {
			const status = await queueStatusLines(identity.path).catch(() => []);
			if (status.length > 0) {
				console.log(status.join("\n"));
			}
			if (firstResult) {
				console.log(["", ...firstResult].join("\n"));
			}
		}
	}
}

/** What names a repository to a sandbox service (D-50, D-89): a hash of its GitHub name, or of its local one. */
export function sandboxRepoKey(identity: RepoIdentity): string {
	return createHash("sha256")
		.update(identity.github ? `github:${identity.github.toLowerCase()}` : `local:${identity.owner}/${identity.name}`)
		.digest("hex");
}

/** What a run says about its tasks and checks when they work in E2B (D-89). */
export const E2B_TASKS_NOTE =
	"each task attempt works in its own E2B sandbox in your E2B account (E2B_API_KEY): its commands, file edits and subagents run there with no keys or tokens, model calls stay on this machine, and its work comes back to the task's branch here";
export const E2B_CHECKS_NOTE =
	"checks run in fresh E2B sandboxes in your E2B account; each check sends the commit's tracked files and its diff to E2B, and falls back to this machine when a sandbox cannot be had";

/**
 * Sandbox checks (D-50) when this machine is signed in to Relay and they are not turned off. Returns the runner, if
 * any, and the sentence the run logs about where checks run.
 */
export function sandboxChecks(input: {
	identity: RepoIdentity;
	dir: string;
	blueprint: Blueprint;
	settingsManager: SettingsManager;
	/** The plan this machine is on (D-63). Sandbox checks are part of Pro; Free checks here. */
	plan?: PlanState;
	onMinutes: (task: Task, minutes: number, durationMs: number) => void;
}): { runner?: SandboxCheckRunner; note: string } {
	const { identity, blueprint, settingsManager } = input;
	/* D-63: the agent refuses first, and the broker refuses too (402
	   `plan_required`). Both, on purpose — this one keeps a Free run from
	   sending a repository's files to a service that will not run them, and the
	   broker's keeps the promise true for a machine running an older build.
	   Understand's runnable snapshot asks the same question (D-100). */
	const access = relaySandboxAccess({
		agentDir: getAgentDir(),
		setting: settingsManager.getSandboxChecks(),
		...(input.plan !== undefined ? { plan: input.plan } : {}),
	});
	if (access.state === "off") {
		return { note: "checks run on this machine: sandboxChecks is off in settings" };
	}
	if (access.state === "signed-out") {
		return {
			note: `checks run on this machine: sign in with ${APP_NAME} login to run them in Relay sandboxes`,
		};
	}
	if (access.state === "plan") {
		return {
			note: `checks run on this machine: ${lowerFirst(refusalLine("running them in Relay sandboxes", access.freshness))}`,
		};
	}
	const repoKey = sandboxRepoKey(identity);
	const runner = new SandboxCheckRunner({
		repo: identity.path,
		worktreesDir: join(input.dir, "worktrees"),
		repoKey,
		broker: access.broker,
		...(blueprint.runtime ? { runtime: blueprint.runtime } : {}),
		secrets: blueprint.secrets,
		log,
		onMinutes: input.onMinutes,
	});
	return {
		runner,
		note: `checks run in Relay sandboxes (${access.server}); each check sends the commit's tracked files and its diff to E2B, and falls back to this machine when a sandbox cannot be had`,
	};
}

/**
 * CHECKS ON YOUR OWN RUNNERS (D-69, D-70): the blueprint's `runner`, on Team or Enterprise, used instead of a Relay
 * sandbox. Undefined when the blueprint names no runner, so `sandboxChecks` decides as before. A runner that cannot be
 * used this run, because the plan does not include runners or a workflow has no GitHub repository to run in, keeps every
 * check on this machine and says why in each check's `check.fallback`. The plan is asked here, where the runner is
 * chosen, and never on the verdict's path: a verdict that read a licence would be a verdict somebody could buy.
 *
 * `testing` is for tests only: a fake GitHub API's address and token, and shorter waits. `relay queue run` never passes
 * it, and nothing in the blueprint reaches it.
 */
export function runnerChecks(input: {
	identity: RepoIdentity;
	dir: string;
	blueprint: Blueprint;
	plan: PlanState;
	testing?: {
		githubApi?: string;
		githubToken?: () => Promise<string | undefined>;
		actionsTiming?: { firstPollMs?: number; maxPollMs?: number; appearMs?: number };
	};
}): { runner: CheckRunner; note: string; used: boolean } | undefined {
	const { identity, blueprint, plan } = input;
	const configured = blueprint.runner;
	if (!configured) {
		return undefined;
	}
	const worktreesDir = join(input.dir, "worktrees");
	const local = new LocalCheckRunner({ repo: identity.path, worktreesDir, log });
	// First, so a machine off Team never pushes a branch or asks GitHub anything.
	if (plan.freshness === "signed-out" || !plan.plan.limits.runners) {
		return {
			runner: new RunnerNotUsed(local, configured.kind, RUNNERS_NEED_TEAM),
			note: `checks run on this machine: ${lowerFirst(refusalLine("running them on your own runners", plan.freshness, "team"))}`,
			used: false,
		};
	}
	const timeout = configured.timeoutMs === undefined ? {} : { timeoutMs: configured.timeoutMs };
	if (configured.kind === "github_actions") {
		const { workflow } = configured;
		if (!identity.github) {
			const reason = `${workflow} runs on GitHub Actions, and this repository's origin is not on github.com: point origin at the GitHub repository, or use \`ssh\` or \`command\``;
			return {
				runner: new RunnerNotUsed(local, configured.kind, reason),
				note: `checks run on this machine: ${reason}`,
				used: false,
			};
		}
		const { testing } = input;
		return {
			runner: new ActionsCheckRunner({
				repo: identity.path,
				worktreesDir,
				workflow,
				fullName: identity.github,
				token: testing?.githubToken ?? (async () => (await resolveGitHubToken())?.token),
				...(testing?.githubApi ? { api: testing.githubApi } : {}),
				...(testing?.actionsTiming ? { timing: testing.actionsTiming } : {}),
				...timeout,
				log,
			}),
			note: `checks run on GitHub Actions: each check pushes the task's commit to its branch on ${identity.github} before its checks pass, starts ${workflow} there and waits for the run on that commit; it falls back to this machine when the workflow cannot be started`,
			used: true,
		};
	}
	if (configured.kind === "ssh") {
		return {
			runner: new SshCheckRunner({
				repo: identity.path,
				worktreesDir,
				host: configured.host,
				...(configured.workdir ? { workdir: configured.workdir } : {}),
				repoFolder: `${identity.owner}-${identity.name}`,
				...timeout,
				log,
			}),
			note: `checks run on ${configured.host} over ssh, with your own ssh config and keys; each check sends the commit's tracked files and no environment variables, and falls back to this machine when ${configured.host} cannot be reached`,
			used: true,
		};
	}
	return {
		runner: new CommandCheckRunner({
			repo: identity.path,
			worktreesDir,
			command: configured.command,
			...timeout,
			log,
		}),
		note: `checks run by your command \`${configured.command}\`, in a clean checkout of each commit; its exit code is the verdict`,
		used: true,
	};
}

/**
 * Whether the terminal that starts an unattended run says the sandbox image is being built (LOGIN_PLAN §3 P3): until a
 * run has seen it ready, and only where checks would run in sandboxes — the setting, a Relay sign-in, the plan, and a
 * blueprint that names no secrets and no runner of its own (D-50, D-69). The run's own log says what really happens.
 */
export async function sandboxImageAnnounced(
	{ identity, dir }: { identity: RepoIdentity; dir: string },
	plan: PlanState,
	settingsManager: SettingsManager = SettingsManager.create(identity.path, getAgentDir()),
): Promise<boolean> {
	if (sandboxImageSeen(dir)) {
		return false;
	}
	let blueprint: Blueprint | undefined;
	try {
		blueprint = await loadBlueprint(identity.path);
	} catch {
		// A blueprint that does not load is setup's to report; the run says what happens.
		return false;
	}
	if (blueprint && (blueprint.secrets.length > 0 || blueprint.runner)) {
		return false;
	}
	const checks = sandboxChecks({
		identity,
		dir,
		blueprint: blueprint ?? EMPTY_BLUEPRINT,
		settingsManager,
		plan,
		onMinutes: () => undefined,
	});
	return checks.runner !== undefined;
}

const EMPTY_BLUEPRINT: Blueprint = {
	initialize: [],
	maintenance: [],
	test: [],
	lint: [],
	build: [],
	browserTests: [],
	services: [],
	secrets: [],
	scope: { allow: [], deny: [] },
	junit: {},
};

/**
 * The runtime the run checks for (REPO-10): the blueprint's, or, before there is one, what detection reads from the
 * repository's files, which is what setup is about to write into it.
 */
async function wantedRuntimeOf(
	repo: string,
): Promise<{ runtime?: string; packageManager?: string; cwd: string; toolVersions: boolean }> {
	const toolVersions = existsSync(join(repo, ".tool-versions"));
	let blueprint: Blueprint | undefined;
	try {
		blueprint = await loadBlueprint(repo);
	} catch {
		// A blueprint that does not load is setup's to report, and what detection reads is not what it says.
		return { cwd: repo, toolVersions };
	}
	if (blueprint) {
		return {
			...(blueprint.runtime ? { runtime: blueprint.runtime } : {}),
			...(blueprint.packageManager ? { packageManager: blueprint.packageManager } : {}),
			cwd: blueprint.workingDirectory ? join(repo, blueprint.workingDirectory) : repo,
			toolVersions,
		};
	}
	const detected = await detectProject(repo).catch(() => undefined);
	if (!detected) {
		return { cwd: repo, toolVersions };
	}
	return {
		...(detected.runtime ? { runtime: detected.runtime } : {}),
		...(detected.packageManager ? { packageManager: detected.packageManager.name } : {}),
		cwd: repo,
		toolVersions,
	};
}

/**
 * Loads the blueprint, or detects one, tries each command on the base branch, and writes what passed (D-09). Setup logs
 * its own lines as they happen: the repository, one timed line per command, the save, and how to retry (REPO-03). A
 * blueprint being detected is offered to the model pass for what its files leave out (REPO-05).
 */
async function ensureBlueprint(
	identity: RepoIdentity,
	dir: string,
	baseBranch: string,
	signal: AbortSignal,
	advisor: SetupAdvisor,
	onProgress?: (progress: SetupProgress) => void,
): Promise<PreparedBlueprint> {
	return prepareBlueprint({
		identity,
		queueDir: dir,
		baseBranch,
		signal,
		log,
		advisor,
		...(onProgress ? { onProgress } : {}),
	});
}

/**
 * The run's line when the check of every task is a test command whose tests fail on the base (D-121): it says the
 * tests were failing before any task, and what a task is held to.
 */
export function failingOnBaseRunLine(commands: readonly string[], baseBranch: string): string {
	const named = commands.map((command) => `\`${command}\``).join(", ");
	return `${named} ${commands.length === 1 ? "fails" : "fail"} on ${baseBranch} already, and no other test, lint or build command passes there, so every task is held to ${commands.length === 1 ? "it" : "them"}: a task is proven only when ${commands.length === 1 ? "it passes" : "they pass"} after its change`;
}

/** Why a queue cannot run without a gate, and, when one is only waiting to be verified, what verifies it. */
export function noGatesMessage(prepared: Pick<PreparedBlueprint, "notYetVerified">): string {
	if (prepared.notYetVerified.length === 0) {
		return `${BLUEPRINT_PATH} has no test, lint or build command, so no task could be verified. Add one and run again.`;
	}
	// D-121: a command that failed is named with how, since one that runs and fails its tests would be a check: this one
	// could not run here.
	const waiting = prepared.notYetVerified
		.map(
			(command) =>
				`${command.field} \`${command.command}\`${command.needsServices ? " (needs services)" : command.missing ? ` (${command.missing.tool} isn't installed here)` : command.reason.startsWith(FAILED_WHEN_TRIED) ? ` (${command.reason})` : ""}`,
		)
		.join(", ");
	// Spec §2 rule 8: a command that waits for a tool is not fixed in the file; it runs once the tool is installed.
	if (prepared.notYetVerified.every((command) => command.missing)) {
		const tools = [...new Set(prepared.notYetVerified.map((command) => command.missing?.tool ?? ""))];
		const next = prepared.notYetVerified.find((command) => command.missing?.next)?.missing?.next;
		return `${BLUEPRINT_PATH} has no test, lint or build command verified on this machine yet, so no task could be verified. Not yet verified: ${waiting}. Install ${andList(tools)}${next ? ` (${next})` : ""} and run \`${APP_NAME} queue run\` again, which tries ${prepared.notYetVerified.length === 1 ? "it" : "each"} first.`;
	}
	// REPO-08: a command waiting for its services is not fixed in the file; it waits for them to come up here.
	const services = prepared.notYetVerified.find((command) => command.needsServices);
	const why = services ? ` A command that needs services waits until they can be up here: it ${services.reason}.` : "";
	return `${BLUEPRINT_PATH} has no test, lint or build command verified on this machine yet, so no task could be verified. Not yet verified: ${waiting}.${why} Fix what failed in the file and run \`${APP_NAME} queue run\` again; each is tried once on the base branch first.`;
}

/** The run's publisher, and the same repository and token for reading its pull requests' CI (D-99, E5). */
async function publisherFor(
	identity: RepoIdentity,
	options: { draft: boolean },
): Promise<{ publisher: GitHubPublisher; source: GitHubSource } | undefined> {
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
	log(
		`verified tasks open ${options.draft ? "draft " : ""}pull requests on ${identity.github} (token from ${resolved.source})`,
	);
	const token = async () => resolved.token;
	return {
		publisher: new GitHubPublisher({
			repo: identity.path,
			fullName: identity.github,
			token,
			...(options.draft ? { draft: true } : {}),
		}),
		source: { fullName: identity.github, token },
	};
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

/** The repository as a person names it, as `relay status` does: "shop-ux", never local/shop-ux-a20b00a8. */
function placeName(identity: RepoIdentity): string {
	return identity.github ? identity.name : basename(identity.path);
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
			if (upstreamsOf(task).length > 0) return `after ${andList(upstreamsOf(task))}`;
			return task.attempts > 0 ? "retrying" : "";
		default:
			return "";
	}
}

function formatAdded(task: Task, created: boolean): string {
	if (!created) {
		return `${task.id}  already in the queue (${statusWord(task.status)})  ${task.title}`;
	}
	return `${task.id}  queued  ${task.priority}  ${task.title}${upstreamsOf(task).length > 0 ? `  (after ${andList(upstreamsOf(task))})` : ""}`;
}

/** The ceilings in force for the queue: the organization's policy over the repository's (D-56). */
export async function policyOf(queue: QueueFile): Promise<EffectivePolicy> {
	return effectivePolicy(await readOrgPolicy(), queue.policy, readTeamCeilings());
}

function givenBudgets(turns: number | undefined, usd: number | undefined): Partial<TaskBudgets> {
	return { ...(turns === undefined ? {} : { turns }), ...(usd === undefined ? {} : { usd }) };
}

async function taskIn(store: QueueStore, id: string): Promise<Task> {
	const task = (await store.read()).tasks.find((candidate) => candidate.id === id);
	if (!task) {
		throw new Error(`Unknown task: ${id}`);
	}
	return task;
}

function describeBudgets(budgets: TaskBudgets): string {
	return `${plural(budgets.turns, "turn")}${budgets.usd === undefined ? "" : ` and ${formatUsd(budgets.usd)}`} per attempt`;
}

/**
 * WHICH POLICIES BOUND A RUN, for its `run.started` event — the manifest
 * LOGIN_BUILD §7.5 asks to record the policy version on.
 *
 * The autonomy level and the ceilings as they were AFTER every layer was
 * applied, plus the team policy's version when one of those layers was a team's
 * (D-64, C13). The version is a number beside them, and deliberately not folded
 * into `policyVersion`, which is the model-routing policy's hash: two different
 * documents, two different fields, so a reader is never left guessing which one
 * a number belongs to.
 *
 * ABSENT IS NOT ZERO. A run no team policy applied to leaves the field out
 * rather than recording a version 0 that was never published.
 */
export function runPolicyManifest(
	policy: EffectivePolicy,
	teamPolicyVersion: number | undefined,
): { autonomy: AutonomyLevel; ceilings: Record<string, number>; teamPolicyVersion?: number } {
	return {
		autonomy: policy.autonomy.value,
		ceilings: ceilingsOf(policy),
		...(teamPolicyVersion === undefined ? {} : { teamPolicyVersion }),
	};
}

/** The ceilings a run started under, for its `run.started` event. */
function ceilingsOf(policy: EffectivePolicy): Record<string, number> {
	return {
		...(policy.maxTurnsPerTask ? { turnsPerTask: policy.maxTurnsPerTask.value } : {}),
		...(policy.maxUsdPerTask ? { usdPerTask: policy.maxUsdPerTask.value } : {}),
		...(policy.repoMaxUsdPerDay === undefined ? {} : { repoUsdPerDay: policy.repoMaxUsdPerDay }),
		...(policy.orgMaxUsdPerDay === undefined ? {} : { orgUsdPerDay: policy.orgMaxUsdPerDay }),
		...(policy.maxUsdPerMonth ? { usdPerMonth: policy.maxUsdPerMonth.value } : {}),
	};
}

function describeCeilings(policy: EffectivePolicy): string {
	const parts = [
		policy.maxTurnsPerTask ? `${plural(policy.maxTurnsPerTask.value, "turn")} per task` : "",
		policy.maxUsdPerTask ? `${formatUsd(policy.maxUsdPerTask.value)} per task` : "",
		policy.maxUsdPerDay ? `${formatUsd(policy.maxUsdPerDay.value)} per day` : "",
		policy.maxUsdPerMonth ? `${formatUsd(policy.maxUsdPerMonth.value)} per month` : "",
	].filter(Boolean);
	return parts.length > 0 ? `ceilings: ${parts.join(", ")}` : "no ceilings";
}

function describeLayer(from: EffectivePolicy["autonomy"]["from"] | "release"): string {
	if (from === "release") return "Relay release";
	return from === "team" ? "team" : from === "org" ? "this computer" : from === "repo" ? "repository" : "default";
}

/** The ceilings in force for a repository, and the layer that sets each. */
export function formatEffectivePolicy(name: string, org: OrgPolicy, repo: RepoPolicy | undefined): string[] {
	const effective = effectivePolicy(org, repo);
	const row = (label: string, ceiling: Ceiling<number> | undefined, format: (value: number) => string) =>
		`  ${label.padEnd(18)}${ceiling ? `${format(ceiling.value)} (${describeLayer(ceiling.from)})` : "none"}`;
	return [
		`Ceilings for ${name}:`,
		row("turns per task", effective.maxTurnsPerTask, String),
		row("spend per task", effective.maxUsdPerTask, formatUsd),
		row("spend per day", effective.maxUsdPerDay, formatUsd),
		row("spend per month", effective.maxUsdPerMonth, formatUsd),
		`  ${"autonomy".padEnd(18)}${effective.autonomy.value} (${describeLayer(effective.autonomy.from)})`,
		`Change this repository's with ${APP_NAME} queue policy, and this computer's with ${APP_NAME} policy.`,
	];
}

/** An autonomy level, as a flag gives it. */
export function parseAutonomy(value: string): AutonomyLevel {
	const level = AUTONOMY_LEVELS.find((candidate) => candidate === value);
	if (!level) {
		throw new Error(`--autonomy takes ${AUTONOMY_LEVELS.join(", ")}.`);
	}
	return level;
}

function plural(count: number, word: string): string {
	return `${count} ${word}${count === 1 ? "" : "s"}`;
}

function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
	return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

function parsePriority(value: string): TaskPriority {
	if (!PRIORITIES.has(value)) {
		throw new Error("--priority takes high, normal or low.");
	}
	return value as TaskPriority;
}

export function positiveInteger(value: string, flag: string): number {
	const parsed = Number(value);
	if (!Number.isInteger(parsed) || parsed < 1) {
		throw new Error(`${flag} takes a positive whole number.`);
	}
	return parsed;
}

export function positiveNumber(value: string, flag: string): number {
	const parsed = Number(value);
	if (!Number.isFinite(parsed) || parsed <= 0) {
		throw new Error(`${flag} takes a positive number.`);
	}
	return parsed;
}

function truncate(text: string, max: number): string {
	return text.length > max ? `${text.slice(0, max - 3)}...` : text;
}

/** A quiet run (queue-run-quiet.ts) keeps the log off the terminal: its progress lines say the run instead. */
let quietRun = false;

function log(line: string): void {
	if (quietRun) return;
	console.error(`[${new Date().toISOString()}] ${line}`);
}

let queuePlanUsage: PlanUsageStore | undefined;

/** D-107: this process's plan meter, made once and installed as its sink for readings. */
function planUsageStore(): PlanUsageStore {
	if (!queuePlanUsage) {
		queuePlanUsage = new PlanUsageStore(getAgentDir());
		setPlanUsageSink(queuePlanUsage);
	}
	return queuePlanUsage;
}
