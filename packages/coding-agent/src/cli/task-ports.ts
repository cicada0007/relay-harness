/**
 * THE TASK VERBS ON TODAY'S RECORDS (V1). `queueTaskPorts` gives `task-verbs.ts` the repository here: its queue's
 * tasks as `TaskView`s through `taskViewFromRecords` (D-104), built from the queue file, every run's event log
 * (`<queue>/runs/<run>/events.jsonl`) and the arm outcome store (`<queue>/meta/arm-outcomes.jsonl`). Changes go through
 * the same calls as `relay queue`: `retry` is `queue retry`, `stop` is `queue cancel`, and a stop of a running task
 * reaches its run on the control channel. Nothing here creates a queue: a repository without one has no tasks.
 *
 * `merge` asks GitHub to squash-merge the pull request with the token `relay queue` already uses (GH_TOKEN, GITHUB_TOKEN
 * or the GitHub CLI's). A proven task with no pull request (no GitHub here) is merged on this machine instead
 * (`mergeLocal`, C12): its branch squashed into the base branch, which must be checked out with nothing uncommitted.
 */

import { execFile } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import {
	QueueStore,
	queueDirFor,
	type RepoIdentity,
	readTaskLog,
	resolveGitHubToken,
	resolveRepoIdentity,
	runningSupervisor,
	sendControl,
	TASK_REPORTS_DIR,
	type TaskLogEntry,
	tryWord,
} from "@relay/supervisor";
import { APP_NAME, getAgentDir } from "../config.js";
import { gitHubPullReader, type PullFile } from "../core/client/pulls.js";
import { forgetProposal, keepProposal } from "../core/learning/proposals.js";
import { lessonLines } from "../core/learning/view.js";
import { lessonSourceWords } from "../core/meta/lessons/index.js";
import { type LessonWriter, modelLessonWriter, writePendingLessons } from "../core/meta/lessons/propose.js";
import { afterMerge } from "../core/meta/lessons/record.js";
import {
	acceptLesson as acceptRepoLesson,
	dropLesson as dropRepoLesson,
	listLessons,
	type RepoLesson,
	type SyncResult,
	syncLessons,
} from "../core/meta/lessons/store.js";
import { metaLessonsEnabled } from "../core/meta/lessons/switch.js";
import { readOutcomes } from "../core/meta/router/store.js";
import type { ArmOutcome } from "../core/meta/types.js";
import { understandEnabled } from "../core/meta/understand/switch.js";
import { type ProofLevelRecord, readProofLevel } from "../core/meta/verify/levels.js";
import { verifierModel } from "../core/meta/verify/switch.js";
import { ModelHealth } from "../core/model-team.js";
import { PlanUsageStore } from "../core/plan-usage/store.js";
import { toPlanUsage } from "../core/plan-usage/types.js";
import { resolveModel } from "../core/queue/models.js";
import { loadRouting } from "../core/queue/router.js";
import { forgetLearningEntry, listLearning } from "../core/refinement/learning-store.js";
import { getGlobalHarnessStateDir } from "../core/refinement/refinement.js";
import { cachedPlan, PLAN_LABELS } from "../core/relay-account/plan.js";
import { oneTaskLimitUsd, TASK_LIMIT_USD, taskLimitAdjustable } from "../core/relay-credits/limits.js";
import { createAgentSessionServices } from "../core/sdk.js";
import { storeAnswer } from "../core/tasks/answers.js";
import { type LoggedTaskEvent, taskViewFromRecords } from "../core/tasks/from-records.js";
import type { PlanUsage } from "../core/tasks/view.js";
import { openUrl } from "../utils/open-url.js";
import { logLinesOfRecords } from "./task-log.js";
import type { TaskBoard, TaskDiff, TaskLessons, TaskVerbPorts } from "./task-verbs.js";
import { cut } from "./task-words.js";
import { whyEvidence } from "./why-evidence.js";

const execFileAsync = promisify(execFile);
const GITHUB_API = "https://api.github.com";
const KINDS = ["prompt", "memory", "skill", "subagent"] as const;

/** Where every repository's queue lives: the same folder `relay queue` uses. */
function supervisorHome(): string {
	return join(getAgentDir(), "supervisor");
}

/**
 * Added 30 Oct 2026 (T24): every agent outcome recorded in the repository at `cwd` (the router's store, D-101), for
 * /config's "6 of 7 proven here". Empty outside a git repository.
 */
export async function repoOutcomes(cwd: string): Promise<ArmOutcome[]> {
	try {
		return readOutcomes(queueDirFor(supervisorHome(), await resolveRepoIdentity(cwd)));
	} catch {
		return [];
	}
}

interface Here {
	identity: RepoIdentity;
	dir: string;
	store: QueueStore;
}

/** The ports for the repository at `cwd`, printing with `print`. */
export function queueTaskPorts(
	cwd: string,
	options: {
		print?: (line: string) => void;
		chat?: boolean;
		width?: number;
		/** Output is not a live terminal (M01): `watch` adds one plain line per state change. */
		plain?: boolean;
		/** The chat's start of the queue's run (`queueStartPorts().run`), so a retry there works the task at once. */
		startRun?: () => Promise<"started" | "already-running">;
	} = {},
): TaskVerbPorts {
	let here: Promise<Here | undefined> | undefined;
	const repoHere = () => {
		here ??= (async () => {
			try {
				const identity = await resolveRepoIdentity(cwd);
				const dir = queueDirFor(supervisorHome(), identity);
				return { identity, dir, store: new QueueStore(dir) };
			} catch {
				return undefined;
			}
		})();
		return here;
	};
	const needRepo = async (): Promise<Here> => {
		const found = await repoHere();
		if (!found) throw new Error(`${cwd} is not inside a git repository.`);
		return found;
	};
	const print = options.print ?? ((line: string) => console.log(line));
	const harnessDir = () => getGlobalHarnessStateDir(getAgentDir());

	return {
		print,
		now: () => Date.now(),
		clock: localClock,
		...(options.width === undefined ? {} : { width: options.width }),
		...(options.chat ? { chat: true } : {}),
		...(options.plain ? { plain: true } : {}),
		...(options.startRun ? { startRun: options.startRun } : {}),
		async board() {
			const found = await repoHere();
			if (!found) return undefined;
			return readBoard(found);
		},
		async logLines(taskId) {
			const found = await repoHere();
			return found ? logLinesOfRecords(readRunEvents(found.dir), taskId) : [];
		},
		async records(view) {
			const { dir, store } = await needRepo();
			const queue = (await store.exists()) ? await store.read() : undefined;
			return {
				task: queue?.tasks.find((task) => task.id === view.id),
				events: readRunEvents(dir).filter((event) => event.taskId === view.id),
				outcomes: readOutcomes(dir).filter((outcome) => outcome.taskId === view.id),
			};
		},
		async whyEvidence(view) {
			const found = await repoHere();
			if (!found) return undefined;
			const board = await readBoard(found);
			return whyEvidence({ view, outcomes: readOutcomes(found.dir), views: board.views });
		},
		async storeAnswer(answer) {
			storeAnswer((await needRepo()).dir, answer);
		},
		openUrl,
		async merge(view) {
			const { identity, store } = await needRepo();
			if (!view.pullRequest) throw new Error(`${view.name} has no pull request.`);
			if (!identity.github)
				throw new Error(`${identity.path} is not a GitHub repository, so there is nothing to merge.`);
			const token = await resolveGitHubToken();
			if (!token) {
				throw new Error("Merging needs GitHub: sign in with gh auth login, or set GH_TOKEN, then run this again.");
			}
			const base = (await store.read()).baseBranch;
			return { base, ...(await mergePullRequest(token.token, identity.github, view.pullRequest.number)) };
		},
		async mergeWhenApproved(view) {
			const { identity } = await needRepo();
			if (!view.pullRequest) throw new Error(`${view.name} has no pull request.`);
			if (!identity.github)
				throw new Error(`${identity.path} is not a GitHub repository, so there is nothing to merge.`);
			const token = await resolveGitHubToken();
			if (!token) {
				throw new Error("Merging needs GitHub: sign in with gh auth login, or set GH_TOKEN, then run this again.");
			}
			await mergePullRequestWhenApproved(token.token, identity.github, view.pullRequest.number);
		},
		async mergeLocal(view) {
			const { identity, store } = await needRepo();
			const base = (await store.read()).baseBranch;
			const sha = await squashMergeLocally(identity.path, base, view.branch, `${view.title} (${view.name})`);
			return { base, sha };
		},
		async diff(view) {
			const { identity, store } = await needRepo();
			const base = (await store.read()).baseBranch;
			const branch = view.state === "stopped" && view.stop?.branch ? view.stop.branch : view.branch;
			return branchDiff(identity.path, base, branch);
		},
		async retry(view) {
			const { store } = await needRepo();
			const task = await store.retryTask(view.id);
			return { try: tryWord(task.attempts + 1) };
		},
		async raiseLimit(view, usd) {
			const agentDir = getAgentDir();
			const plan = cachedPlan(agentDir).plan.plan;
			if (!taskLimitAdjustable(plan)) {
				throw new Error(
					`A task's limit on ${PLAN_LABELS[plan]} stays at $${TASK_LIMIT_USD[plan].toFixed(2)}. Run ${APP_NAME} retry ${view.id} to go on, or run it on your own Claude or ChatGPT plan (${APP_NAME} agents connects one).`,
				);
			}
			// 23 Nov 2026: this task's own limit (the gateway is told it, above the plan's too); every other task keeps the
			// plan's. Its budget is raised to match, so the queue's own spend budget does not stop it first.
			const limit = oneTaskLimitUsd(usd);
			const { store } = await needRepo();
			await store.setRelayLimit(view.id, limit);
			const task = (await store.read()).tasks.find((each) => each.id === view.id);
			if (task?.budgets.usd !== undefined && task.budgets.usd < limit)
				await store.setBudgets(view.id, { usd: limit });
			return limit;
		},
		async stopTask(view) {
			const { dir, store } = await needRepo();
			const task = (await store.read()).tasks.find((each) => each.id === view.id);
			if (task?.status !== "running") {
				await store.cancelTask(view.id);
				return "now";
			}
			if (!(await runningSupervisor(dir))) {
				throw new Error(
					`${view.name} is marked running, but no run is working the queue. The next run puts it back in the queue; stop it then.`,
				);
			}
			await sendControl(dir, { action: "cancel", taskId: view.id });
			return "end-of-turn";
		},
		async stopArm(view, arm) {
			const { dir } = await needRepo();
			if (!(await runningSupervisor(dir))) {
				throw new Error(`${view.name} is marked running, but no run is working the queue.`);
			}
			await sendControl(dir, { action: "stop-arm", taskId: view.id, arm });
		},
		async snapshot(args) {
			// E6: `--add <pkg>` and `--allow-failing` change the blueprint the snapshot is made from.
			const { isSnapshotEdit, runSnapshotEdit } = await import("./snapshot-edit.js");
			if (isSnapshotEdit(args)) return runSnapshotEdit(args, cwd, { print });
			if (!understandEnabled()) {
				print(
					`The snapshot comes with Understand, which is off on this machine. Try it once with RELAY_META_UNDERSTAND=1 ${APP_NAME} snapshot.`,
				);
				return 0;
			}
			const { runQueueRunnable } = await import("./queue-runnable.js");
			return runQueueRunnable(args, cwd, { print });
		},
		async lessons() {
			const machine = await readLessons(harnessDir());
			const repo = await repoLessonsHere();
			if (!repo) return machine;
			return {
				proposed: [...repo.proposed, ...machine.proposed],
				active: [...repo.active, ...machine.active],
				here: { repo: repo.name },
			};
		},
		async acceptLesson(id, text) {
			if (id.startsWith(REPO_LESSON)) {
				const { identity } = await needRepo();
				const { lesson, sync } = acceptRepoLesson(identity.path, id.slice(REPO_LESSON.length), {
					...(text ? { text } : {}),
				});
				return `Accepted "${lesson.text}"\n${filesWords(sync)} · every agent here sees it.`;
			}
			if (text) throw new Error("Only a lesson about this repository can be accepted in new words.");
			const kept = keepProposal(harnessDir(), id);
			return `Accepted "${kept.title}". Every session that starts from now on sees it.`;
		},
		async removeLesson(id) {
			if (id.startsWith(REPO_LESSON)) {
				const { identity } = await needRepo();
				const { lesson, was, sync } = dropRepoLesson(identity.path, id.slice(REPO_LESSON.length));
				return was === "active"
					? `Dropped "${lesson.text}"\nTaken out of ${filesWords(sync, "out")} · no agent here is told it any more.`
					: `Dropped "${lesson.text}"\nIt was never applied, so nothing changes.`;
			}
			const [kind, entry] = splitKey(id);
			if (kind && entry) {
				await forgetLearningEntry(kind, entry);
				return `Removed ${id}. Sessions that start from now on no longer see it.`;
			}
			const forgotten = forgetProposal(harnessDir(), id);
			return `Removed "${forgotten.title}". It changes nothing.`;
		},
		async afterMerge(view) {
			if (!metaLessonsEnabled()) return [];
			const { identity, dir, store } = await needRepo();
			const task = (await store.read()).tasks.find((each) => each.id === view.id);
			const number = view.pullRequest?.number;
			if (!task) return [];
			// A local merge (C12) has no pull request: no edit on GitHub to read, the outcome is still recorded.
			const edit =
				identity.github && number !== undefined
					? await personsEdit(identity.github, number, task.commit)
					: undefined;
			const usage: Record<string, number> = {};
			for (const arm of view.arms) if (arm.usage5hPct !== undefined) usage[arm.name] = arm.usage5hPct;
			const messages = readRunEvents(dir)
				.filter(
					(event) =>
						event.taskId === view.id &&
						event.type === "control.applied" &&
						(event as { action?: unknown }).action === "message",
				)
				.flatMap((event) => {
					const text = (event as { text?: unknown }).text;
					return typeof text === "string" ? [text] : [];
				});
			const { evidence, recorded } = afterMerge({
				repoDir: identity.path,
				taskId: view.id,
				title: task.title,
				request: task.brief,
				...(number !== undefined ? { pr: number } : {}),
				usage,
				outcomes: readOutcomes(dir),
				...(edit ? { edit } : {}),
				messages,
			});
			const lines =
				recorded > 0 ? ["Recorded in .relay/outcomes.jsonl · one line per agent · stays on this machine"] : [];
			if (evidence.length === 0) return lines;
			const writer = await lessonWriterHere(identity.path).catch(() => undefined);
			if (!writer) return lines;
			const written = await writePendingLessons(identity.path, writer, { taskId: view.id });
			for (const lesson of written.proposed) {
				lines.push(
					`Lesson proposed · ${lessonSourceWords(lesson)}: "${lesson.text}" · ${APP_NAME} lessons accept, or drop it`,
				);
			}
			return lines;
		},
		sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
	};

	/** D-109: this repository's lessons, as rows, while lessons for arms are on. A hand edit to the files is read first. */
	async function repoLessonsHere(): Promise<(TaskLessons & { name: string }) | undefined> {
		if (!metaLessonsEnabled()) return undefined;
		const found = await repoHere();
		if (!found) return undefined;
		const repoDir = found.identity.path;
		syncLessons(repoDir);
		const listed = listLessons(repoDir);
		const row = (lesson: RepoLesson) => ({
			id: `${REPO_LESSON}${lesson.id}`,
			text: `"${lesson.text}"`,
			source: lessonSourceWords(lesson),
		});
		return {
			name: found.identity.github ? found.identity.name : basename(repoDir),
			proposed: listed.proposed.map(row),
			active: listed.active.map(row),
		};
	}
}

/** What `relay lessons` takes for a lesson about this repository (D-109): its id after this mark. */
const REPO_LESSON = "repo:";

/** "written to AGENTS.md, CLAUDE.md kept in sync", or for a drop "AGENTS.md and CLAUDE.md". */
function filesWords(sync: SyncResult, how: "in" | "out" = "in"): string {
	const files = [...sync.written, ...sync.removed];
	if (how === "out") return files.length > 0 ? files.join(" and ") : "AGENTS.md";
	if (files.length === 0) return "AGENTS.md already says it";
	const [first, ...rest] = files;
	return `Written to ${first}${rest.length > 0 ? `, ${rest.join(", ")} kept in sync` : sync.claudeSkipped ? ` (${sync.claudeSkipped})` : ""}`;
}

/**
 * The person's edit on top of Relay's commit (D-109): the files GitHub shows from Relay's commit to the pull request's
 * head, when the head moved on from it. Undefined when it did not, or GitHub could not be read.
 */
async function personsEdit(
	fullName: string,
	number: number,
	commit: string | undefined,
): Promise<PullFile[] | undefined> {
	if (!commit) return undefined;
	const reader = await gitHubPullReader({}).catch(() => undefined);
	if (!reader) return undefined;
	const pull = await reader.pull(fullName, number).catch(() => undefined);
	if (!pull?.headSha || pull.headSha === commit) return undefined;
	const compared = await reader.compare(fullName, commit, pull.headSha).catch(() => undefined);
	return compared && compared.files.length > 0 ? compared.files : undefined;
}

/** The verifier's model, as `relay queue run` gives it, to write lessons after a merge (D-109). */
async function lessonWriterHere(repoDir: string): Promise<LessonWriter> {
	const services = await createAgentSessionServices({ cwd: repoDir, agentDir: getAgentDir() });
	const routing = await loadRouting({
		settings: services.settingsManager,
		registry: services.modelRegistry,
		health: ModelHealth.create(getAgentDir()),
	});
	return modelLessonWriter({
		model: resolveModel(routing.registry, verifierModel(routing.policy.tiers)),
		registry: routing.registry,
	});
}

/** The time of day on this machine: "09:14", or "09:14:05". */
export function localClock(at: number, seconds = false): string {
	const date = new Date(at);
	const two = (value: number) => String(value).padStart(2, "0");
	return `${two(date.getHours())}:${two(date.getMinutes())}${seconds ? `:${two(date.getSeconds())}` : ""}`;
}

async function readBoard({ identity, dir, store }: Here): Promise<TaskBoard> {
	const repo = identity.github ? identity.name : basename(identity.path);
	const planUsage = readPlanUsage();
	const withUsage = planUsage.length > 0 ? { planUsage } : {};
	if (!(await store.exists())) return { repo, views: [], ...withUsage };
	const queue = await store.read();
	const events = readRunEvents(dir);
	const outcomes = readOutcomes(dir);
	// C-c: a task being worked is read with its own log (E1), so its agents show their step, tokens, phase and change
	// rather than only "Working", and the chat's arm blocks can fold its tool lines. Tasks at rest skip the read.
	const logs: Record<string, TaskLogEntry[]> = {};
	await Promise.all(
		queue.tasks
			.filter((task) => task.status === "running" || task.question !== undefined)
			.map(async (task) => {
				const log = await readTaskLog(dir, task.id).catch(() => [] as TaskLogEntry[]);
				if (log.length > 0) logs[task.id] = log;
			}),
	);
	// E5 (match the canvas, 30 Oct 2026): a proven task's level is what was last read of its pull request (its CI and
	// approval, `meta/verify/levels.ts`), so the cards and Home read L2 and L3, not only L1. Read from disk, never GitHub.
	const levels: Record<string, ProofLevelRecord> = {};
	await Promise.all(
		queue.tasks
			.filter((task) => task.status === "verified" && task.pullRequest)
			.map(async (task) => {
				const level = await readProofLevel(dir, task.id).catch(() => undefined);
				if (level) levels[task.id] = level;
			}),
	);
	return {
		repo,
		views: queue.tasks.map((task) =>
			taskViewFromRecords({
				task,
				repo: { name: repo },
				events,
				outcomes,
				...withUsage,
				...(logs[task.id] ? { log: logs[task.id] } : {}),
				...(levels[task.id] ? { proofLevel: levels[task.id] } : {}),
			}),
		),
		...withUsage,
		...(Object.keys(logs).length > 0 ? { logs } : {}),
	};
}

/**
 * The plan meter's latest reading per provider (D-107), as `TaskRecords.planUsage` and the board's usage line take it:
 * what any Relay process on this machine last read of the plan. Empty when it has read nothing yet. Never throws.
 */
export function readPlanUsage(agentDir: string = getAgentDir()): PlanUsage[] {
	try {
		return new PlanUsageStore(agentDir)
			.list()
			.filter((reading) => reading.fiveHourPct !== undefined || reading.weekPct !== undefined)
			.map(toPlanUsage);
	} catch {
		return [];
	}
}

/** Every line of every run's event log, runs in the order they started (their ids begin with the start time). */
export function readRunEvents(queueDir: string): LoggedTaskEvent[] {
	let runs: string[];
	try {
		runs = readdirSync(join(queueDir, "runs")).sort();
	} catch {
		return [];
	}
	return runs.flatMap((run) => {
		let text: string;
		try {
			text = readFileSync(join(queueDir, "runs", run, "events.jsonl"), "utf8");
		} catch {
			return [];
		}
		return text.split("\n").flatMap((line): LoggedTaskEvent[] => {
			if (!line.trim()) return [];
			try {
				const value: unknown = JSON.parse(line);
				return typeof value === "object" && value !== null && typeof (value as { type?: unknown }).type === "string"
					? [value as LoggedTaskEvent]
					: [];
			} catch {
				return [];
			}
		});
	});
}

/**
 * The change on `branch` since it left `base`, or undefined when the branch is not here or has no commits of its own.
 * The task's run report (`.relay/reports/*.md`) is its own commit on the branch by design (D-35), and the pull request's
 * body is the same text, so the diff leaves it out, as the supervisor's own review diff does: the review shows the
 * agent's change only.
 */
export async function branchDiff(repo: string, base: string, branch: string): Promise<TaskDiff | undefined> {
	const git = (...args: string[]) =>
		execFileAsync("git", args, { cwd: repo, maxBuffer: 64 * 1024 * 1024 }).then((result) => result.stdout);
	try {
		await git("rev-parse", "--verify", "--quiet", `refs/heads/${branch}^{commit}`);
	} catch {
		return undefined;
	}
	const range = `${base}...${branch}`;
	const notReports = ["--", ".", `:(exclude)${TASK_REPORTS_DIR}`];
	const numstat = await git("diff", "--numstat", range, ...notReports);
	const files = numstat
		.split("\n")
		.filter(Boolean)
		.map((line) => {
			const [added, removed, ...path] = line.split("\t");
			// A binary file is "-": it counts as a file with no lines.
			return { path: path.join("\t"), added: Number(added) || 0, removed: Number(removed) || 0 };
		});
	return { branch, base, files, patch: files.length > 0 ? await git("diff", range, ...notReports) : "" };
}

/** Squash-merges a pull request; GitHub's own reason when it will not. */
export async function mergePullRequest(
	token: string,
	fullName: string,
	number: number,
	fetchImpl: typeof fetch = fetch,
): Promise<{ sha?: string }> {
	const response = await fetchImpl(`${GITHUB_API}/repos/${fullName}/pulls/${number}/merge`, {
		method: "PUT",
		headers: {
			Accept: "application/vnd.github+json",
			Authorization: `Bearer ${token}`,
			"User-Agent": "relay-queue",
			"X-GitHub-Api-Version": "2022-11-28",
			"Content-Type": "application/json",
		},
		body: JSON.stringify({ merge_method: "squash" }),
	});
	const body = (await response.json().catch(() => ({}))) as { sha?: unknown; message?: unknown };
	if (!response.ok) {
		const reason = typeof body.message === "string" ? body.message : `it answered ${response.status}`;
		throw new Error(`GitHub did not merge PR #${number}: ${reason}.`);
	}
	return typeof body.sha === "string" ? { sha: body.sha } : {};
}

/**
 * P4 option 2: asks GitHub to squash-merge a pull request once its required reviews and checks pass (auto-merge), so
 * nothing is merged before the approval. GitHub's own reason when it will not (auto-merge is off for the repository,
 * or the pull request is already mergeable and needs no wait); nothing is merged then either.
 */
export async function mergePullRequestWhenApproved(
	token: string,
	fullName: string,
	number: number,
	fetchImpl: typeof fetch = fetch,
): Promise<void> {
	const headers = {
		Accept: "application/vnd.github+json",
		Authorization: `Bearer ${token}`,
		"User-Agent": "relay-queue",
		"X-GitHub-Api-Version": "2022-11-28",
		"Content-Type": "application/json",
	};
	const pull = await fetchImpl(`${GITHUB_API}/repos/${fullName}/pulls/${number}`, { headers });
	const read = (await pull.json().catch(() => ({}))) as { node_id?: unknown; message?: unknown };
	if (!pull.ok || typeof read.node_id !== "string") {
		const reason = typeof read.message === "string" ? read.message : `it answered ${pull.status}`;
		throw new Error(`GitHub did not say which pull request #${number} is: ${reason}.`);
	}
	const response = await fetchImpl(`${GITHUB_API}/graphql`, {
		method: "POST",
		headers,
		body: JSON.stringify({
			query: "mutation($id: ID!) { enablePullRequestAutoMerge(input: { pullRequestId: $id, mergeMethod: SQUASH }) { pullRequest { number } } }",
			variables: { id: read.node_id },
		}),
	});
	const body = (await response.json().catch(() => ({}))) as { errors?: Array<{ message?: unknown }> };
	if (!response.ok || body.errors?.length) {
		const reason =
			body.errors?.map((error) => (typeof error.message === "string" ? error.message : "")).join("; ") ||
			`it answered ${response.status}`;
		throw new Error(`GitHub won't merge PR #${number} once it is approved: ${reason}. Nothing was merged.`);
	}
}

/** Lessons waiting for the person (D-90's held proposals), then the ones every session uses. */
async function readLessons(harnessDir: string): Promise<TaskLessons> {
	const proposed = lessonLines(harnessDir)
		.filter((line) => line.status === "held")
		.map((line) => ({ id: line.id, text: `"${line.title}"`, source: `from ${line.source} · ${line.gate}` }));
	const { entries } = await listLearning();
	const active = entries
		.filter((entry) => entry.inUse !== false)
		.map((entry) => ({
			id: `${entry.kind}:${entry.id}`,
			text: entry.title,
			source: cut(entry.content.replace(/\s+/gu, " ").trim(), 100),
		}));
	return { proposed, active };
}

function splitKey(id: string): [(typeof KINDS)[number] | undefined, string | undefined] {
	const at = id.indexOf(":");
	if (at < 0) return [undefined, undefined];
	const kind = KINDS.find((each) => each === id.slice(0, at));
	return [kind, kind ? id.slice(at + 1) : undefined];
}

/**
 * C12: merges `branch` into `base` on this machine, squashed into one commit, the way GitHub's squash merge would. The
 * base branch has to be the one checked out, with nothing uncommitted, so nothing of the person's is touched; anything
 * else is said with the fix. Returns the new commit. A conflict leaves the tree as it was (`merge --abort`).
 */
export async function squashMergeLocally(repo: string, base: string, branch: string, message: string): Promise<string> {
	const git = async (...args: string[]) =>
		(await execFileAsync("git", args, { cwd: repo, maxBuffer: 64 * 1024 * 1024 })).stdout.trim();
	const current = await git("rev-parse", "--abbrev-ref", "HEAD").catch(() => "");
	if (current !== base) {
		throw new Error(
			`Merging here needs ${base} checked out (this folder is on ${current || "no branch"}): git switch ${base}`,
		);
	}
	if ((await git("status", "--porcelain", "--untracked-files=no")) !== "") {
		throw new Error(`${base} has changes that are not committed. Commit or stash them, then merge again.`);
	}
	await git("rev-parse", "--verify", "--quiet", `refs/heads/${branch}^{commit}`).catch(() => {
		throw new Error(`The task's branch ${branch} is not here any more, so there is nothing to merge.`);
	});
	try {
		await git("merge", "--squash", branch);
	} catch (error) {
		await git("merge", "--abort").catch(() => git("reset", "--merge").catch(() => ""));
		throw new Error(
			`${branch} does not merge cleanly into ${base}; nothing was changed. ${error instanceof Error ? error.message.split("\n")[0] : ""}`.trim(),
		);
	}
	if ((await git("diff", "--cached", "--name-only")) === "") {
		throw new Error(`${branch} has nothing that ${base} does not have already.`);
	}
	try {
		await git("commit", "--quiet", "-m", message);
	} catch (error) {
		// The tree was clean before: put it back exactly, so a refused commit (a hook of the person's) changes nothing.
		await git("reset", "--hard", "--quiet", "HEAD").catch(() => "");
		throw new Error(
			`The commit on ${base} was refused, so nothing was merged: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`,
		);
	}
	return git("rev-parse", "HEAD");
}
