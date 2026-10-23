/**
 * The Board and the Morning note (D-87), read for the terminal's screens and the Relay window's, from what the queue
 * already keeps: its tasks, the newest run's events, and each attempt's record. Nothing is gathered again that the
 * panel's readers give; nothing comes from a log's text.
 *
 * - THE BOARD is every task of the queue still to do, being worked, waiting on the person or set aside, and those done
 *   in the newest run, each with its state and status in words (`core/self/work-words.ts`), its time and its cost.
 * - THE MORNING NOTE is the newest finished run, shown once after it finished while the person was away: what is ready
 *   with its pull request, what needs them, what it changed, and what it cost. Away means it finished after Relay last
 *   saw the person on Home, which Home notes as it is shown (`noteSeen`); once shown, the run is not shown again. Both
 *   are kept per project in `<agentDir>/morning-note.json`.
 */

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Task } from "@relay/supervisor";
import { pullRequestNumber, taskWords, type WorkTaskState } from "../core/self/work-words.js";
import type { PanelRunSummary, PanelTask, WindowBoardTask, WindowBoardView, WindowMorningView } from "./api-types.js";
import type { PanelState } from "./state.js";
import { tildePath } from "./state.js";

const DONE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

export async function readWorkBoard(state: PanelState, key: string, now = Date.now()): Promise<WindowBoardView> {
	const detail = await state.queueDetail(key);
	const dir = state.queueDir(key);
	if (!detail || !dir) throw new Error(`There is no queue ${key} on this computer.`);
	const run = detail.runs[0];
	const events = run ? await state.runEvents(key, run.id) : [];
	const inRun = new Set(run?.taskIds ?? []);
	const nextId = detail.tasks.find((task) => task.status === "queued")?.id;
	const source = tildePath(join(dir, "queue.json"));
	const runLog = run ? tildePath(join(dir, "runs", run.id, "events.jsonl")) : undefined;
	const tasks: WindowBoardTask[] = detail.tasks
		.filter((task) => task.status !== "removed")
		.filter(
			(task) => task.status !== "verified" || inRun.has(task.id) || now - (task.finishedAt ?? 0) < DONE_WINDOW_MS,
		)
		.map((task) => {
			const words = taskWords(task, detail.tasks, events, nextId);
			const number = pullRequestNumber(task.pullRequest);
			return {
				id: task.id,
				title: task.title,
				...words,
				...timeAndCost(task, now),
				...(number !== undefined && task.pullRequest ? { pullRequest: { number, url: task.pullRequest } } : {}),
				branch: task.branch,
				source: words.state === "working" && runLog ? runLog : source,
				at: task.progress?.at ?? task.updatedAt,
			};
		});
	return {
		queueKey: key,
		...(run ? { run: runOf(run, detail.queue.run !== undefined, detail.queue.run?.attached === true) } : {}),
		tasks,
		source,
		at: now,
	};
}

function runOf(run: PanelRunSummary, running: boolean, attached: boolean): NonNullable<WindowBoardView["run"]> {
	return {
		id: run.id,
		startedAt: run.startedAt,
		...(run.finishedAt !== undefined ? { finishedAt: run.finishedAt } : {}),
		running,
		...(attached ? { attached: true } : {}),
		costUsd: run.costUsd,
	};
}

/** How long it has worked or took, and what it cost: the attempts so far, and the one running now. */
function timeAndCost(task: PanelTask, now: number): { ms?: number; costUsd?: number } {
	const running = task.status === "running" && !task.stopped && task.startedAt !== undefined;
	const ms = running
		? now - (task.startedAt ?? now)
		: task.startedAt && task.finishedAt
			? task.finishedAt - task.startedAt
			: undefined;
	const costUsd = task.costUsd + (running ? (task.progress?.costUsd ?? 0) : 0);
	return { ...(ms !== undefined && ms > 0 ? { ms } : {}), ...(costUsd > 0 ? { costUsd } : {}) };
}

// ── The Morning note ──

export const MORNING_FILE = "morning-note.json";

interface MorningMarks {
	version: 1;
	queues: Record<string, { seenAt?: number; shownRun?: string }>;
}

export function morningPath(agentDir: string): string {
	return join(agentDir, MORNING_FILE);
}

async function readMarks(agentDir: string): Promise<MorningMarks> {
	try {
		const value = JSON.parse(await readFile(morningPath(agentDir), "utf8")) as MorningMarks;
		return value?.version === 1 && value.queues ? value : { version: 1, queues: {} };
	} catch {
		return { version: 1, queues: {} };
	}
}

async function writeMarks(agentDir: string, marks: MorningMarks): Promise<void> {
	const file = morningPath(agentDir);
	await mkdir(dirname(file), { recursive: true });
	const temp = `${file}.${process.pid}.tmp`;
	await writeFile(temp, `${JSON.stringify(marks, null, 2)}\n`, { mode: 0o600 });
	await rename(temp, file);
}

/** The person is looking at this project's Home now: a run that finishes from here on was not finished while away. */
export async function noteSeen(agentDir: string, key: string, at = Date.now()): Promise<void> {
	const marks = await readMarks(agentDir);
	marks.queues[key] = { ...marks.queues[key], seenAt: at };
	await writeMarks(agentDir, marks);
}

/** The note for this run was shown: it is not shown again. */
export async function noteShown(agentDir: string, key: string, runId: string): Promise<void> {
	const marks = await readMarks(agentDir);
	marks.queues[key] = { ...marks.queues[key], shownRun: runId };
	await writeMarks(agentDir, marks);
}

/** The newest finished run, as the note says it, and whether it is due: finished while away, and not shown yet. */
export async function readMorningNote(state: PanelState, agentDir: string, key: string): Promise<WindowMorningView> {
	const detail = await state.queueDetail(key);
	const dir = state.queueDir(key);
	const file = await state.readQueueFile(key);
	if (!detail || !dir || !file) throw new Error(`There is no queue ${key} on this computer.`);
	const run = detail.runs.find((each) => each.finishedAt !== undefined);
	if (!run || run.finishedAt === undefined) return { queueKey: key, due: false, tasks: [] };
	const marks = (await readMarks(agentDir)).queues[key] ?? {};
	const finishedAt = run.finishedAt;
	const due = marks.shownRun !== run.id && finishedAt > (marks.seenAt ?? 0);
	const views = new Map(detail.tasks.map((task) => [task.id, task]));
	const full = new Map(file.tasks.map((task) => [task.id, task]));
	let workMs = 0;
	const tasks = run.taskIds.flatMap((id) => {
		const task = views.get(id);
		const record = full.get(id);
		if (!task || task.status === "removed") return [];
		const tries = (record?.history ?? []).filter(
			(entry) => entry.startedAt >= run.startedAt - 1000 && entry.startedAt <= finishedAt,
		);
		workMs += tries.reduce((sum, entry) => sum + Math.max(0, entry.finishedAt - entry.startedAt), 0);
		const last = tries.at(-1);
		const words = taskWords(task, detail.tasks, [], undefined);
		const number = pullRequestNumber(task.pullRequest);
		return [
			{
				id,
				title: task.title,
				state: words.state as WorkTaskState,
				words: words.state === "ready" ? "ready to review" : words.state === "waits" ? "needs you" : words.words,
				...(words.why ? { why: words.why } : {}),
				...(number !== undefined && task.pullRequest ? { pullRequest: { number, url: task.pullRequest } } : {}),
				...(last?.diff
					? { change: { added: last.diff.added, deleted: last.diff.deleted, files: last.diff.files } }
					: {}),
				...(testsOf(last) ? { tests: testsOf(last) } : {}),
			},
		];
	});
	return {
		queueKey: key,
		due,
		run: {
			id: run.id,
			startedAt: run.startedAt,
			finishedAt,
			costUsd: run.costUsd,
			workMs,
			source: tildePath(join(dir, "runs", run.id, "events.jsonl")),
		},
		tasks,
	};
}

function testsOf(entry: Task["history"][number] | undefined): "pass" | "fail" | undefined {
	const gates = entry?.gates ?? [];
	if (gates.length === 0) return undefined;
	return gates.every((gate) => gate.exitCode === 0 && !gate.timedOut) ? "pass" : "fail";
}
