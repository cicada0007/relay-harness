/**
 * THE TASK CARD ON TODAY'S RECORDS (C-b of the redesign, 30 Oct 2026). What the card reads and changes, as the queue
 * already does it; the card itself (`task-card.ts`) knows none of this.
 *
 * - **Reading** a request (`chatDraftPorts`): git at HEAD, as Understand reads it (`gitRepoFacts`), the arm outcome
 *   store for similar tasks, and E4's contract call on the verifier's tier, only while Understand is on
 *   (`RELAY_META_UNDERSTAND`, on with `RELAY_META`). Off, nothing is asked of a model and the request's clauses stand.
 *   The route's agents are first run's own `detect`, only while the meta-harness is on: off, the queue works a task
 *   with Relay's own agent.
 * - **Adding** a task (`queueStartPorts().add`): the plan's gate (`checkQueuePlan`, every door asks it), then
 *   `QueueStore.addTask`, as `relay queue add` does, with the card's requirements as the task's done criteria. The card's
 *   list is kept where E4 keeps a task's understanding (`<queue>/meta/understanding/<task>.json`) with the request the
 *   run will read (`taskText`), so Understand reuses it at the start and the verifier holds every attempt to the R1..Rn
 *   the person said yes to.
 * - **Starting** it (`run`): the plan's gate for a run, then the queue's own run, attached to this chat (D-64), as first
 *   run starts its first task (`startUnattendedRun` with `attachedTo`). A run already working the queue takes it.
 */

import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { RELAY_MODELS_PROVIDER, relayModelLabel } from "@relay/ai";
import {
	type Blueprint,
	defaultBaseBranch,
	loadBlueprint,
	QueueStore,
	queueDirFor,
	type RepoIdentity,
	resolveRepoIdentity,
} from "@relay/supervisor";
import { getAgentDir } from "../../../config.js";
import { createAgentSessionServices } from "../../../core/agent-session-services.js";
import { relayArch } from "../../../core/arch/arch.js";
import { armProvenIn, readOutcomes } from "../../../core/meta/router/store.js";
import { metaEnabled } from "../../../core/meta/switch.js";
import type { HarnessId, TaskDifficulty, TaskKind } from "../../../core/meta/types.js";
import { fastTierModel } from "../../../core/meta/understand/model.js";
import { gitRepoFacts } from "../../../core/meta/understand/repo-facts.js";
import { RUNNABLE_FILE } from "../../../core/meta/understand/snapshot.js";
import { understandEnabled } from "../../../core/meta/understand/switch.js";
import {
	type StoredUnderstanding,
	saveUnderstanding,
	similarTasks,
	UNDERSTANDING_VERSION,
} from "../../../core/meta/understand/understanding.js";
import { verifyRules } from "../../../core/meta/verify/switch.js";
import { PlanUsageStore } from "../../../core/plan-usage/store.js";
import { toPlanUsage } from "../../../core/plan-usage/types.js";
import { startUnattendedRun, type UnattendedStart, waitForRunStart } from "../../../core/queue/control.js";
import { resolveDefaultModel } from "../../../core/queue/models.js";
import { checkQueuePlan } from "../../../core/queue/plan-gate.js";
import { taskText } from "../../../core/queue/task-text.js";
import { relayTaskPicks } from "../../../core/relay-models/picks.js";
import { relayModelsState } from "../../../core/relay-models/roster.js";
import { fixRepoIssue, preflightRepo, type RepoIssue, type RepoPreflight } from "../../../core/repo-preflight.js";
import { SettingsManager } from "../../../core/settings-manager.js";
import type { DraftAgent, DraftPorts, RelayDraftPicks, TaskDraft } from "../../../core/tasks/draft.js";
import type { PlanProvider } from "../../../core/tasks/view.js";
import { AGENT_NAMES, defaultAgentsPorts } from "../onboarding-agents.js";

const execFileAsync = promisify(execFile);

export type { RepoIssue, RepoPreflight };

/** How the card adds and starts a task. Real ones are `queueStartPorts`; tests give fakes. */
export interface TaskStartPorts {
	/**
	 * Adds the task to this repository's queue, not started. Says its id and the name rows give it. `only` is C03's
	 * "Just codex": the agents the person chose, kept with the task's understanding for the run.
	 */
	add(draft: TaskDraft, choice?: { only?: string[]; budgetUsd?: number }): Promise<{ taskId: string; name: string }>;
	/**
	 * Starts the queue's run, attached to this chat. "already-running" when a run is working the queue and takes it.
	 * With `watch`, it waits a moment for the run to take that task and throws `RunDidNotStartError` when the run stops
	 * without it; a run still getting ready after the wait calls `watch.stopped` if it stops later (3 Nov 2026).
	 */
	run(watch?: RunWatch): Promise<"started" | "already-running">;
	/** Is the folder ready for a task (git, a commit, a branch, a clean tree)? Checked before `add` (1 Nov 2026). */
	preflight?(): Promise<RepoPreflight>;
	/** The fix behind an issue's one key (git init, a first commit, committing the changes). */
	fix?(issue: RepoIssue): Promise<void>;
}

/** The task a start watches, and what to call when its run stops without it after `run` has returned. */
export interface RunWatch {
	taskId: string;
	stopped(error: RunDidNotStartError): void;
}

/**
 * The run the card started stopped before it took the queue (3 Nov 2026, decision 21): the task is added and still
 * queued. Its message is the one line the card shows (`startProblem`).
 */
export class RunDidNotStartError extends Error {
	constructor(
		readonly reason: string | undefined,
		readonly logFile: string,
	) {
		super(`the run stopped before it took the task${reason ? `: ${reason.replace(/\.$/u, "")}` : ""}`);
		this.name = "RunDidNotStartError";
	}
}

export interface QueueStartOptions {
	/** `~/.relay/agent`. */
	agentDir?: string;
	/** Where every repository's queue lives: `<agentDir>/supervisor`. */
	supervisorHome?: string;
	/** The queue's run; attached to this process unless given. */
	startRun?: (input: { repoPath: string; queueDir: string }) => Promise<UnattendedStart>;
	/** How long `run` waits for the run to take the queue (`waitForRunStart`); its own default unless given. */
	startWaitMs?: number;
	now?: () => number;
}

/** The card's adds and starts, for the repository at `cwd`, through the queue's own calls. */
export function queueStartPorts(cwd: string, options: QueueStartOptions = {}): TaskStartPorts {
	const agentDir = options.agentDir ?? getAgentDir();
	const home = options.supervisorHome ?? join(agentDir, "supervisor");
	const now = options.now ?? Date.now;
	let identity: Promise<RepoIdentity> | undefined;
	const here = () => {
		identity ??= resolveRepoIdentity(cwd).catch(() => {
			identity = undefined;
			throw new Error(`${cwd} is not inside a git repository, so there is no queue to add a task to.`);
		});
		return identity;
	};
	return {
		preflight: () => preflightRepo(cwd),
		fix: (issue) => fixRepoIssue(cwd, issue),
		async add(draft, choice) {
			const repo = await here();
			await checkQueuePlan({ agentDir, home, repo, what: "add" });
			const queueDir = queueDirFor(home, repo);
			const store = await QueueStore.init(queueDir, { repo, baseBranch: await defaultBaseBranch(repo.path) });
			const { task } = await store.addTask({
				title: draft.title,
				brief: draft.request,
				doneCriteria: draft.requirements.map((requirement) => requirement.text),
				// D-118: a task on Relay's models carries its spend limit, so the queue stops it there.
				...(choice?.budgetUsd !== undefined ? { budgets: { usd: choice.budgetUsd } } : {}),
			});
			const at = new Date(now()).toISOString();
			const understanding: StoredUnderstanding = {
				version: UNDERSTANDING_VERSION,
				taskId: task.id,
				// What the run will read as the request, so Understand reuses this list rather than writing another.
				request: taskText(task),
				baseCommit: draft.baseCommit,
				at,
				requirements: draft.requirements.map((requirement) => ({ ...requirement })),
				assumptions: [...draft.understanding.assumptions],
				...(draft.understanding.similar ? { similar: { ...draft.understanding.similar, taskIds: [] } } : {}),
				lessons: [...draft.understanding.lessons],
				writtenBy: draft.writtenBy,
				...(draft.writtenBy === "person" ? { editedAt: at } : {}),
				...(draft.model ? { model: draft.model } : {}),
				...(draft.costUsd ? { costUsd: draft.costUsd } : {}),
				...(draft.readShare ? { readShare: { ...draft.readShare } } : {}),
				...(choice?.only && choice.only.length > 0
					? { onlyAgents: choice.only.map((agent) => (agent === "claude" ? "claude-code" : agent) as HarnessId) }
					: {}),
			};
			await saveUnderstanding(queueDir, understanding);
			return { taskId: task.id, name: task.slug };
		},
		async run(watch) {
			const repo = await here();
			await checkQueuePlan({ agentDir, home, repo, what: "run" });
			const queueDir = queueDirFor(home, repo);
			const start = options.startRun ?? ((input) => startUnattendedRun({ ...input, attachedTo: process.pid }));
			const started = await start({ repoPath: repo.path, queueDir });
			if (started.alreadyRunning) return "already-running";
			if (!watch) return "started";
			// Never a silent vanish (3 Nov 2026): a run that stops before it takes the task is said, with its cause.
			const outcome = await waitForRunStart(queueDir, started, {
				taskId: watch.taskId,
				...(options.startWaitMs === undefined ? {} : { waitMs: options.startWaitMs }),
			});
			if (outcome.kind === "stopped") throw new RunDidNotStartError(outcome.cause, outcome.logFile);
			if (outcome.kind === "starting") {
				void outcome.later.then((later) => {
					if (later.kind === "stopped") watch.stopped(new RunDidNotStartError(later.cause, later.logFile));
				});
			}
			return "started";
		},
	};
}

/** `meta.race` (D-116) for this repository: off unless set. Never throws. */
function metaRaceOn(cwd: string, agentDir: string): boolean {
	try {
		return SettingsManager.create(cwd, agentDir).getMetaRace();
	} catch {
		return false;
	}
}

/** How the chat reads a request for the card, in the repository at `cwd`. Never throws: what cannot be read is left out. */
export async function chatDraftPorts(
	cwd: string,
	options: { agentDir?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<DraftPorts> {
	const env = options.env ?? process.env;
	const agentDir = options.agentDir ?? getAgentDir();
	const meta = metaEnabled(env);
	const max = verifyRules(relayArch()).maxRequirements;
	const repo = await resolveRepoIdentity(cwd).catch(() => undefined);
	if (!repo) return { meta, max };
	const commit = await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: repo.path })
		.then((result) => result.stdout.trim())
		.catch(() => "");
	const queueDir = queueDirFor(join(agentDir, "supervisor"), repo);
	const ports: DraftPorts = {
		meta,
		max,
		// D-116: whether a hard task's agents race, so the card says how they will work.
		...(metaRaceOn(repo.path, agentDir) ? { race: true } : {}),
		baseCommit: commit,
		...(commit ? { facts: gitRepoFacts(repo.path, commit) } : {}),
		similar: (kind) => similarTasks(queueDir, "", kind),
		record: (agent, kind) => agentRecord(queueDir, agent, kind),
		proof: async () => proofWords((await loadBlueprint(repo.path).catch(() => undefined)) ?? undefined),
		snapshot: async () => readSnapshot(queueDir),
		usage: () => new PlanUsageStore(agentDir).list().map(toPlanUsage),
		baseBranch: await defaultBaseBranch(repo.path).catch(() => undefined),
	};
	if (understandEnabled(env)) {
		const model = fastTierModel({
			services: () => createAgentSessionServices({ cwd: repo.path, agentDir }),
			agentDir,
			env,
		});
		if (model.requirements) {
			const requirements = model.requirements.bind(model);
			ports.requirements = (request) => requirements(request);
		}
	}
	if (meta) ports.agents = () => signedInAgents(agentDir, env);
	// D-117: Relay models, when they are offered and nothing of the person's own can run.
	if (meta && relayModelsState({ agentDir, env }).on) {
		ports.relayModels = (difficulty) => relayDraftPicks(repo.path, agentDir, env, difficulty);
	}
	return ports;
}

/** Auto's Relay models for a task this hard, by label, when the default model fell to a Relay model (D-117). */
async function relayDraftPicks(
	cwd: string,
	agentDir: string,
	env: NodeJS.ProcessEnv,
	difficulty: TaskDifficulty,
): Promise<RelayDraftPicks | undefined> {
	const state = relayModelsState({ agentDir, env });
	if (!state.on) return undefined;
	const services = await createAgentSessionServices({ cwd, agentDir });
	if (services.settingsManager.getDefaultProvider() === RELAY_MODELS_PROVIDER) return undefined;
	const model = await resolveDefaultModel(services.settingsManager, services.modelRegistry).catch(() => undefined);
	if (!model || model.provider !== RELAY_MODELS_PROVIDER) return undefined;
	const picks = relayTaskPicks(state, difficulty);
	if (!picks) return undefined;
	return {
		coder: relayModelLabel(picks.coder),
		...(picks.retry !== picks.coder ? { retry: relayModelLabel(picks.retry) } : {}),
		reviewer: relayModelLabel(picks.reviewer),
	};
}

/** The person's claude and codex, installed and signed in, with their plans: first run's own check. */
async function signedInAgents(agentDir: string, env: NodeJS.ProcessEnv): Promise<DraftAgent[]> {
	// Only `detect` is used: it runs each CLI's version and login checks quietly, and hands the terminal to nothing.
	const ports = defaultAgentsPorts({
		agentDir,
		env,
		runInTerminal: async () => null,
		runOnTerminal: async () => null,
	});
	const found = await Promise.all(AGENT_NAMES.map((name) => ports.detect(name).catch(() => undefined)));
	// The model each was set to with /model (decision 20), shown on the card in place of the router's pick.
	let pinned: { claude?: string; codex?: string } = {};
	try {
		pinned = SettingsManager.create(process.cwd(), agentDir).getAgentModels();
	} catch {
		// No settings: the router's pick.
	}
	return found
		.filter((status) => status?.installed === true && status.signedIn)
		.map((status) => {
			const model = pinned[status!.name as "claude" | "codex"];
			return { name: status!.name, ...(status!.plan ? { plan: status!.plan } : {}), ...(model ? { model } : {}) };
		});
}

/** How an agent did on tasks of a kind here, from the router's outcome store: proven of tried. */
export function agentRecord(
	queueDir: string,
	agent: PlanProvider,
	kind: TaskKind,
): { proven: number; of: number } | undefined {
	const harness = agent === "claude" ? "claude-code" : agent;
	const runs = readOutcomes(queueDir).filter((each) => each.kind === kind && each.arm.harness === harness);
	if (runs.length === 0) return undefined;
	return { proven: runs.filter((each) => armProvenIn(each)).length, of: runs.length };
}

/**
 * The blueprint's gates as C03 says them: "pnpm test · lint · typecheck", the runner named once when every command
 * starts with it.
 */
export function proofWords(blueprint: Pick<Blueprint, "test" | "lint" | "build"> | undefined): string[] {
	if (!blueprint) return [];
	const commands = [...blueprint.test, ...blueprint.lint, ...blueprint.build]
		.map((each) => each.trim())
		.filter(Boolean);
	const runner = commands[0]?.split(/\s+/u)[0];
	const shared = runner && commands.length > 1 && commands.every((each) => each.split(/\s+/u)[0] === runner);
	return commands.map((each, index) =>
		shared && index > 0
			? each
					.slice(runner.length)
					.trim()
					.replace(/^run\s+/u, "")
			: each,
	);
}

/** The repository's runnable snapshot as Understand last recorded it (T06's "snap_9f2c · tests pass on main"). */
async function readSnapshot(queueDir: string): Promise<TaskDraft["snapshot"]> {
	const text = await readFile(join(queueDir, RUNNABLE_FILE), "utf8").catch(() => undefined);
	if (!text) return undefined;
	try {
		const record = JSON.parse(text) as { ok?: unknown; snapshotId?: unknown };
		if (typeof record.snapshotId !== "string" || !record.snapshotId) return undefined;
		return { id: record.snapshotId, green: record.ok === true, cached: true };
	} catch {
		return undefined;
	}
}

/**
 * T07's "checked R4 is still testable: …": the changed line restated as the test Relay would run, by the model that
 * writes the requirements (Understand's contract call), while one is signed in. Undefined otherwise.
 */
export async function checkRequirement(
	cwd: string,
	requirement: string,
	options: { agentDir?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<string | undefined> {
	const env = options.env ?? process.env;
	const agentDir = options.agentDir ?? getAgentDir();
	if (!understandEnabled(env)) return undefined;
	const repo = await resolveRepoIdentity(cwd).catch(() => undefined);
	if (!repo) return undefined;
	const model = fastTierModel({
		services: () => createAgentSessionServices({ cwd: repo.path, agentDir }),
		agentDir,
		env,
	});
	if (!model.requirements) return undefined;
	const reply = await model
		.requirements({ request: requirement, lessons: [], files: [], max: 1 })
		.catch(() => undefined);
	return reply?.value?.requirements[0]?.text;
}
