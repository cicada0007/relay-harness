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
import { join } from "node:path";
import { promisify } from "node:util";
import { defaultBaseBranch, QueueStore, queueDirFor, type RepoIdentity, resolveRepoIdentity } from "@relay/supervisor";
import { getAgentDir } from "../../../config.js";
import { createAgentSessionServices } from "../../../core/agent-session-services.js";
import { relayArch } from "../../../core/arch/arch.js";
import { metaEnabled } from "../../../core/meta/switch.js";
import { fastTierModel } from "../../../core/meta/understand/model.js";
import { gitRepoFacts } from "../../../core/meta/understand/repo-facts.js";
import { understandEnabled } from "../../../core/meta/understand/switch.js";
import {
	type StoredUnderstanding,
	saveUnderstanding,
	similarTasks,
	UNDERSTANDING_VERSION,
} from "../../../core/meta/understand/understanding.js";
import { verifyRules } from "../../../core/meta/verify/switch.js";
import { startUnattendedRun, type UnattendedStart } from "../../../core/queue/control.js";
import { checkQueuePlan } from "../../../core/queue/plan-gate.js";
import { taskText } from "../../../core/queue/task-text.js";
import type { DraftAgent, DraftPorts, TaskDraft } from "../../../core/tasks/draft.js";
import { AGENT_NAMES, defaultAgentsPorts } from "../onboarding-agents.js";

const execFileAsync = promisify(execFile);

/** How the card adds and starts a task. Real ones are `queueStartPorts`; tests give fakes. */
export interface TaskStartPorts {
	/** Adds the task to this repository's queue, not started. Says its id and the name rows give it. */
	add(draft: TaskDraft): Promise<{ taskId: string; name: string }>;
	/** Starts the queue's run, attached to this chat. "already-running" when a run is working the queue and takes it. */
	run(): Promise<"started" | "already-running">;
}

export interface QueueStartOptions {
	/** `~/.relay/agent`. */
	agentDir?: string;
	/** Where every repository's queue lives: `<agentDir>/supervisor`. */
	supervisorHome?: string;
	/** The queue's run; attached to this process unless given. */
	startRun?: (input: { repoPath: string; queueDir: string }) => Promise<UnattendedStart>;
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
		async add(draft) {
			const repo = await here();
			await checkQueuePlan({ agentDir, home, repo, what: "add" });
			const queueDir = queueDirFor(home, repo);
			const store = await QueueStore.init(queueDir, { repo, baseBranch: await defaultBaseBranch(repo.path) });
			const { task } = await store.addTask({
				title: draft.title,
				brief: draft.request,
				doneCriteria: draft.requirements.map((requirement) => requirement.text),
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
			};
			await saveUnderstanding(queueDir, understanding);
			return { taskId: task.id, name: task.slug };
		},
		async run() {
			const repo = await here();
			await checkQueuePlan({ agentDir, home, repo, what: "run" });
			const queueDir = queueDirFor(home, repo);
			const start = options.startRun ?? ((input) => startUnattendedRun({ ...input, attachedTo: process.pid }));
			const started = await start({ repoPath: repo.path, queueDir });
			return started.alreadyRunning ? "already-running" : "started";
		},
	};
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
		baseCommit: commit,
		...(commit ? { facts: gitRepoFacts(repo.path, commit) } : {}),
		similar: (kind) => similarTasks(queueDir, "", kind),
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
	return ports;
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
	return found
		.filter((status) => status?.installed === true && status.signedIn)
		.map((status) => ({ name: status!.name, ...(status!.plan ? { plan: status!.plan } : {}) }));
}
