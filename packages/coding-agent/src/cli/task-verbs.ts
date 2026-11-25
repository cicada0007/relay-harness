/**
 * THE TASK VERBS (V1 of the redesign: Main §10, T11, T17, C11). One small command per thing a person does with a task:
 *
 *   relay status            the tasks here, by what they need          relay why <task>      the agents, the pick, the proof
 *   relay log <task>        every line of it, with exit codes          relay watch [task]    follow it as it happens
 *   relay answer <t> <text> answer a question an agent asked           relay open <task>     open its pull request
 *   relay merge <task>      merge its proven pull request              relay diff <task>     its change, against the base
 *   relay retry <task>      run a stopped task again                   relay stop <task>     stop it, its branch kept
 *   relay snapshot          the clean machine its checks run in        relay lessons         what Relay learned here
 *
 * Each prints what it did in plain words, takes `--json` for the records instead, and exits 0 when it did it and 1
 * when it did not. The chat's /status, /why, /log, … run the same code with the chat's print (`chat: true`), where
 * /watch prints what is there and does not follow.
 *
 * Everything reads tasks as `TaskView`s (D-104) through `TaskVerbPorts`: `task-ports.ts` builds them from today's
 * queue records, the tests from the canvas fixtures.
 */

import { parseArgs } from "node:util";
import type { TaskLogEntry } from "@relay/supervisor";
import { PlainStatusLog, type PlainTaskRow } from "@relay/tui";
import { APP_NAME } from "../config.js";
import { isNoTaskLimit, NO_TASK_LIMIT_USD } from "../core/relay-credits/limits.js";
import type { TaskAnswer } from "../core/tasks/answers.js";
import type { PlanUsage, TaskView } from "../core/tasks/view.js";
import type { TaskLogLine } from "./task-log.js";
import {
	awaitsReview,
	boardOrder,
	type Clock,
	cut,
	formatBoard,
	formatDiff,
	formatLessons,
	formatLog,
	formatLogLine,
	formatRows,
	type LessonRow,
	reattachLines,
	taskRef,
	taskRow,
	watchEndLine,
} from "./task-words.js";
import type { WhyEvidence } from "./why-evidence.js";
import { formatWhy } from "./why-words.js";

export const TASK_VERBS = [
	"status",
	"log",
	"why",
	"watch",
	"answer",
	"open",
	"merge",
	"diff",
	"retry",
	"stop",
	"snapshot",
	"lessons",
] as const;

export type TaskVerb = (typeof TASK_VERBS)[number];

/** The verbs the chat runs as slash commands (C11, T18): /status, /why, … */
export const TASK_SLASH_VERBS: readonly TaskVerb[] = [
	"why",
	"log",
	"watch",
	"answer",
	"retry",
	"stop",
	"diff",
	"merge",
	"status",
	"lessons",
];

/** The verbs whose lines are rows or log lines, cut rather than wrapped at a terminal's width. */
const ROW_VERBS: readonly TaskVerb[] = ["status", "why", "log", "watch", "lessons"];

/** What `relay watch` prints of a task's log before it follows it. */
export const WATCH_TAIL = 10;
/** How often `relay watch` looks for new lines. */
export const WATCH_POLL_MS = 1000;

export interface TaskBoard {
	/** How the repository is named on screen: "acme-app". */
	repo: string;
	views: TaskView[];
	/** The plan usage line (E2): the plan meter's latest readings. Unset when it has read nothing yet. */
	planUsage?: PlanUsage[];
	/**
	 * C-c (wave 2): the per-task log (E1, `<queue>/tasks/<id>/log.jsonl`) of each task being worked (running or with a
	 * parked question), by task id, oldest line first. The chat's live arm blocks (C04, T08) fold its tool lines and C05's
	 * transcript shows it whole. Unset for tasks at rest, and on a board that read none.
	 */
	logs?: Record<string, TaskLogEntry[]>;
}

export interface TaskDiff {
	branch: string;
	base: string;
	files: Array<{ path: string; added: number; removed: number }>;
	patch: string;
}

export interface TaskLessons {
	proposed: LessonRow[];
	active: LessonRow[];
	/**
	 * Added by D-109. While lessons for arms are on: the repository's name, so the rows say where they apply and that
	 * active ones are written to AGENTS.md with CLAUDE.md kept in sync (T16).
	 */
	here?: { repo: string };
}

/** Everything a verb reads or changes. Real ones read the queue (`task-ports.ts`); tests give fixtures. */
export interface TaskVerbPorts {
	print(line: string): void;
	now(): number;
	clock: Clock;
	/** The terminal's width, when output goes to one; rows never pass it. */
	width?: number;
	/** In the chat: /watch prints what is there instead of following. */
	chat?: boolean;
	/**
	 * Added 1 Nov 2026 (M01). Output is not a live terminal (not a TTY, TERM=dumb, CI): `watch` adds M01's plain state
	 * lines, one per state change plus a heartbeat per running task every 60 s ("17:52:04 upload-limits codex running
	 * 4m12s").
	 */
	plain?: boolean;
	/** The tasks of the repository here, or undefined when here is not a git repository. */
	board(): Promise<TaskBoard | undefined>;
	/** The log of one task, or of every task, oldest first. */
	logLines(taskId?: string): Promise<TaskLogLine[]>;
	/** The raw records a view was built from, for `why --json`. */
	records?(view: TaskView): Promise<unknown>;
	/**
	 * Added 30 Oct 2026 (T17): what the router had to go on for this task, from this repository's outcomes
	 * (`why-evidence.ts`). Unset, or undefined, when there is nothing to go on: the table keeps its columns, empty.
	 */
	whyEvidence?(view: TaskView): Promise<WhyEvidence | undefined>;
	storeAnswer(answer: TaskAnswer): Promise<void>;
	openUrl(url: string): void;
	/** Merges the task's pull request; says into which branch and with which commit. */
	merge(view: TaskView): Promise<{ base: string; sha?: string }>;
	/**
	 * Added 1 Nov 2026 (P4 option 2, P5's first line): asks GitHub to merge the pull request once its reviewer approves
	 * and CI is green (GitHub's auto-merge, squash), so Relay never merges before the approval. Throws GitHub's reason
	 * when it will not, and then nothing is merged.
	 */
	mergeWhenApproved?(view: TaskView): Promise<void>;
	/**
	 * Added 30 Oct 2026 (C12, match the canvas). Merges a proven task that has no pull request on this machine: its
	 * branch, squashed, into the base branch checked out here. Unset where Relay can only merge through GitHub.
	 */
	mergeLocal?(view: TaskView): Promise<{ base: string; sha?: string }>;
	/** The task's change against the base, or undefined when its branch has nothing yet. */
	diff(view: TaskView): Promise<TaskDiff | undefined>;
	/** Puts a stopped task back in the queue; says which try it gets. */
	retry(view: TaskView): Promise<{ try: string }>;
	/**
	 * Added 20 Nov 2026 (D-118): `relay retry <task> --limit <usd>` for a task stopped at its spend limit on Relay's
	 * models. Since 23 Nov 2026 it gives this task alone its own limit (`Task.relayLimitUsd`), `NO_TASK_LIMIT_USD` for
	 * `--no-limit`, and raises its budget to match; other tasks keep the plan's. Returns the limit that now holds. Throws
	 * when the plan's limit is not the person's to change (Free).
	 */
	raiseLimit?(view: TaskView, usd: number): Promise<number>;
	/**
	 * Added 30 Oct 2026 (the audit's fixes). In the chat: starts the queue's run, attached to this chat, the way the task
	 * card's Y starts one, so a retry works the task rather than leaving it queued. "already-running" when a run is
	 * working the queue and takes it. Unset for `relay retry`, which only puts the task back, as `queue retry` does.
	 */
	startRun?(): Promise<"started" | "already-running">;
	/** Stops a task: now when nothing is working it, else at the end of the agent's turn. Its branch is kept. */
	stopTask(view: TaskView): Promise<"now" | "end-of-turn">;
	/**
	 * Added 30 Oct 2026 (T10): stops one agent of a running task, by its name ("claude"): it is interrupted, its current
	 * tool call finishes, its work is kept on `relay/<task>-<agent>`, and the other agents keep running.
	 */
	stopArm?(view: TaskView, arm: string): Promise<void>;
	/** `relay snapshot`: `queue runnable`'s answer, printed through `print`. */
	snapshot(args: string[]): Promise<number>;
	lessons(): Promise<TaskLessons>;
	/** Accepts a proposed lesson; with `text` (D-109), in the person's own words. */
	acceptLesson(id: string, text?: string): Promise<string>;
	removeLesson(id: string): Promise<string>;
	/**
	 * Added by D-109. After a merge, while lessons are on: records the outcome, keeps the person's edit as what a lesson
	 * may be proposed from, and says what it learned, one line each.
	 */
	afterMerge?(view: TaskView, merged: { base: string; sha?: string }): Promise<string[]>;
	sleep(ms: number): Promise<void>;
}

/** What `relay retry --limit` or `--no-limit` says before the retry: the limit that holds now, for this task only. */
function limitLine(view: TaskView, limit: number): string {
	return isNoTaskLimit(limit)
		? `${view.name} has no spend limit on Relay's models now; your credits still stop it at zero. Other tasks keep theirs.`
		: `${view.name}'s spend limit on Relay's models is now $${limit.toFixed(2)}. Other tasks keep theirs.`;
}

/** Runs one verb. Returns the exit code; a mistake the person can fix is thrown as an Error with the fix in it. */
export async function runTaskVerb(verb: TaskVerb, args: string[], given: TaskVerbPorts): Promise<number> {
	// `snapshot` has its own flags (`--add webkit`, `--allow-failing`): its words go to it as they are. Parsed here, the
	// stop card's "Yes, add webkit and retry" failed with "Unknown option '--add'" (1 Nov 2026).
	if (verb === "snapshot") return given.snapshot(args);
	const { values, positionals } = parseArgs({
		args,
		strict: true,
		allowPositionals: true,
		options: { json: { type: "boolean" }, limit: { type: "string" }, "no-limit": { type: "boolean" } },
	});
	const json = values.json === true;
	if (values.limit !== undefined && verb !== "retry") throw new Error("--limit goes with retry only.");
	if (values["no-limit"] === true && verb !== "retry") throw new Error("--no-limit goes with retry only.");
	if (values["no-limit"] === true && values.limit !== undefined)
		throw new Error("Give --limit or --no-limit, not both.");
	// Rows and log lines never wrap (T23): at a terminal they are cut at its width. Sentences and --json are not.
	const rows = !json && (ROW_VERBS as readonly string[]).includes(verb);
	const ports: TaskVerbPorts = rows ? { ...given, print: (line) => given.print(toWidth(line, given.width)) } : given;
	const printJson = (value: unknown) => ports.print(JSON.stringify(value, null, 2));
	switch (verb) {
		case "status": {
			if (positionals.length > 0) throw usage("status [--json]");
			const board = await boardHere(ports);
			const views = boardOrder(board.views);
			if (json) {
				printJson({ repo: board.repo, tasks: views, ...(board.planUsage ? { planUsage: board.planUsage } : {}) });
				return 0;
			}
			for (const line of formatBoard({
				...board,
				views,
				now: ports.now(),
				clock: ports.clock,
				width: ports.width,
			})) {
				ports.print(line);
			}
			// T11: in a shell, how to get back to what runs (the chat has its own keys for it).
			const reattach = ports.chat ? [] : reattachLines(views);
			if (reattach.length > 0) for (const line of ["", ...reattach]) ports.print(line);
			return 0;
		}
		case "log": {
			const view = await oneTask(ports, positionals, "log <task> [--json]");
			const lines = await ports.logLines(view.id);
			if (json) {
				printJson({ task: view.id, lines });
				return 0;
			}
			for (const line of formatLog(view, lines, ports.clock)) ports.print(line);
			return 0;
		}
		case "why": {
			const view = await oneTask(ports, positionals, "why <task> [--json]");
			if (json) {
				const records = ports.records ? await ports.records(view) : undefined;
				printJson({ task: view, ...(records === undefined ? {} : { records }) });
				return 0;
			}
			const evidence = ports.whyEvidence ? await ports.whyEvidence(view).catch(() => undefined) : undefined;
			for (const line of formatWhy(view, evidence, { chat: ports.chat === true })) ports.print(line);
			return 0;
		}
		case "watch":
			if (positionals.length > 1) throw usage("watch [task] [--json]");
			return watch(ports, positionals[0], json);
		case "answer":
			return answer(ports, positionals, json);
		case "open": {
			const view = await oneTask(ports, positionals, "open <task> [--json]");
			if (!view.pullRequest) {
				throw new Error(
					`${view.name} has no pull request yet: it is ${view.state}. A pull request opens once it is done and its tests pass.`,
				);
			}
			ports.openUrl(view.pullRequest.url);
			if (json) printJson({ task: view.id, url: view.pullRequest.url });
			else ports.print(`Opened PR #${view.pullRequest.number}  ${view.pullRequest.url}`);
			return 0;
		}
		case "merge": {
			const view = await oneTask(ports, positionals, "merge <task> [--json]");
			const ref = taskRef(view);
			if (view.state !== "proven") {
				throw new Error(
					`${view.name} is ${view.state}, not done, so Relay won't merge it. ${APP_NAME} why ${ref} says where it is.`,
				);
			}
			if (!view.pullRequest) {
				if (!ports.mergeLocal) {
					throw new Error(
						`${view.name} is done but has no pull request yet. Its work is on ${view.branch}: ${APP_NAME} diff ${ref}.`,
					);
				}
				// No GitHub here (C12): its branch, squashed, into the base branch on this machine.
				const merged = await ports.mergeLocal(view);
				const learned = (await ports.afterMerge?.(view, merged).catch(() => undefined)) ?? [];
				if (json) {
					printJson({ task: view.id, branch: view.branch, merged: true, local: true, ...merged });
					return 0;
				}
				ports.print(
					`Merged ${view.branch} into ${merged.base} on this machine (squash)${merged.sha ? ` · ${merged.sha.slice(0, 7)}` : ""}`,
				);
				for (const line of learned) ports.print(line);
				return 0;
			}
			// P4: "Fine as is — merge once @api-team approves" never merges before the approval (L3).
			const reviewer = awaitsReview(view);
			if (reviewer) {
				if (!ports.mergeWhenApproved) {
					throw new Error(
						`PR #${view.pullRequest.number} waits on ${reviewer}, so Relay won't merge it before they approve. Merge it on GitHub once they do.`,
					);
				}
				await ports.mergeWhenApproved(view);
				if (json) {
					printJson({ task: view.id, pullRequest: view.pullRequest, merged: false, mergesWhenApproved: reviewer });
					return 0;
				}
				ports.print(
					`● PR #${view.pullRequest.number} is waiting on ${reviewer}. Relay will merge it when they approve and CI is green.`,
				);
				return 0;
			}
			const merged = await ports.merge(view);
			// D-109: what Relay learned from it, while lessons are on: the outcome recorded, and any lesson proposed.
			const learned = (await ports.afterMerge?.(view, merged).catch(() => undefined)) ?? [];
			if (json) {
				printJson({ task: view.id, pullRequest: view.pullRequest, merged: true, ...merged });
				return 0;
			}
			// P4's first line: "✓ Merged PR #233 · dark mode flicker · squash into main".
			ports.print(`✓ Merged PR #${view.pullRequest.number} · ${view.title} · squash into ${merged.base}`);
			for (const line of learned) ports.print(line);
			return 0;
		}
		case "diff": {
			const view = await oneTask(ports, positionals, "diff <task> [--json]");
			const diff = await ports.diff(view);
			if (!diff) {
				throw new Error(`${view.name} has no work to show yet: ${view.branch} has no commits of its own.`);
			}
			if (json) {
				printJson({ task: view.id, ...diff });
				return 0;
			}
			for (const line of formatDiff({ view, ...diff })) ports.print(line);
			return 0;
		}
		case "retry": {
			const view = await oneTask(ports, positionals, "retry <task> [--limit <usd> | --no-limit] [--json]");
			if (view.state !== "stopped") {
				throw new Error(
					view.state === "proven"
						? `${view.name} is already done; there is nothing to retry.`
						: `${view.name} is ${view.state}; only a stopped task runs again.`,
				);
			}
			// D-118: a stop at the task's own spend limit, or at zero credits, is the person's to go on from.
			if (view.stop?.whose === "you" && view.stop.kind !== "spend-limit" && view.stop.kind !== "out-of-credits") {
				throw new Error(
					`${view.name} was taken off the queue, so it does not run again. Hand it to Relay anew: ${APP_NAME} queue add "${view.title}"`,
				);
			}
			// D-118: going on with a higher limit, as the spend-limit stop offers (20 Nov 2026).
			let limit: number | undefined;
			if (values.limit !== undefined || values["no-limit"] === true) {
				const usd = values["no-limit"] === true ? NO_TASK_LIMIT_USD : Number(values.limit?.replace(/^[$]/u, ""));
				if (!Number.isFinite(usd) || usd <= 0) throw new Error("--limit takes an amount in dollars, like 10.00.");
				if (view.stop?.kind !== "spend-limit" || !ports.raiseLimit) {
					throw new Error(
						`${view.name} did not stop at a spend limit on Relay's models, so it has no limit to raise.`,
					);
				}
				limit = await ports.raiseLimit(view, usd);
			}
			const retried = await ports.retry(view);
			// In the chat the retry starts it too, as the task card's Y does: a retried task never sits at "1 queued".
			const run = ports.startRun ? await ports.startRun() : undefined;
			if (json) {
				printJson({
					task: view.id,
					state: run ? "running" : "queued",
					try: retried.try,
					...(limit !== undefined ? { limitUsd: limit } : {}),
					...(run ? { run } : {}),
				});
			} else if (run) {
				if (limit !== undefined) ports.print(limitLine(view, limit));
				const where =
					run === "already-running"
						? "the run already working this repo's queue took it"
						: "attached to this chat";
				ports.print(
					`Started ${view.name} again for its ${retried.try} · ${where} · /watch ${view.name}  ${view.title}`,
				);
			} else {
				if (limit !== undefined) ports.print(limitLine(view, limit));
				ports.print(`${view.name} is back in the queue for its ${retried.try}  ${view.title}`);
			}
			return 0;
		}
		case "stop": {
			// T10: `stop <task> <agent>` stops one agent; the others keep running.
			if (positionals.length === 2 && ports.stopArm) {
				const view = findTask(await boardHere(ports), positionals[0]!);
				const arm = view.arms.find((each) => each.name === positionals[1] && !each.ended);
				if (!arm) throw new Error(`${positionals[1]} is not working on ${view.name}.`);
				await ports.stopArm(view, arm.name);
				if (json) printJson({ task: view.id, arm: arm.name, stopping: "end-of-turn" });
				else
					ports.print(
						`Stopping ${arm.name} on ${view.name}: it finishes its current tool call, then its work is kept on relay/${view.name}-${arm.name}.`,
					);
				return 0;
			}
			const view = await oneTask(ports, positionals, "stop <task|agent> [--json]");
			if (view.state === "stopped" || view.state === "proven") {
				throw new Error(`${view.name} is already ${view.state}; nothing is working on it.`);
			}
			const when = await ports.stopTask(view);
			if (json) {
				printJson({ task: view.id, stopping: when });
				return 0;
			}
			ports.print(
				when === "now"
					? `Stopped ${view.name}: it is off the queue.`
					: `Stopping ${view.name}: each agent stops at the end of its turn, and its branch is kept.`,
			);
			return 0;
		}
		case "lessons":
			return lessons(ports, positionals, json);
	}
	return 1;
}

/** A slash command's words, the way a shell would split them: "answer 230 \"UTC, please\"" is three. */
export function splitSlashArgs(text: string): string[] {
	return [...text.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/gu)].map((match) => match[1] ?? match[2] ?? match[3] ?? "");
}

/** Whether `ref` names a task of the repository here, for verbs that also take an agent (`stop`). */
export async function namesTask(ports: Pick<TaskVerbPorts, "board">, ref: string): Promise<boolean> {
	const board = await ports.board();
	return board !== undefined && matchTask(board.views, ref) !== undefined;
}

/**
 * The task a word names: its id, its name ("upload-limits", "#214", "214"), its pull request's number ("231", "#231")
 * or its branch. Ids and names come first, so an issue number wins over the same pull request number.
 */
export function matchTask(views: readonly TaskView[], ref: string): TaskView | undefined {
	const word = ref.trim();
	const bare = word.replace(/^(PR\s*)?#/iu, "");
	return (
		views.find((view) => view.id === word) ??
		views.find((view) => view.name === word || view.name === `#${bare}`) ??
		views.find((view) => view.pullRequest !== undefined && String(view.pullRequest.number) === bare) ??
		views.find((view) => view.branch === word || view.branch === `relay/${word}`)
	);
}

async function boardHere(ports: Pick<TaskVerbPorts, "board">): Promise<TaskBoard> {
	const board = await ports.board();
	if (!board) {
		throw new Error(
			`Not a repo, so there are no tasks here. Run ${APP_NAME} inside a git repository, or set one up with ${APP_NAME} init.`,
		);
	}
	return board;
}

async function oneTask(ports: TaskVerbPorts, positionals: readonly string[], shape: string): Promise<TaskView> {
	if (positionals.length !== 1) throw usage(shape);
	return findTask(await boardHere(ports), positionals[0]!);
}

function findTask(board: TaskBoard, ref: string): TaskView {
	const view = matchTask(board.views, ref);
	if (!view) {
		throw new Error(`No task "${ref}" in ${board.repo}. ${APP_NAME} status lists them.`);
	}
	return view;
}

/** `relay watch [task]`: the task's row, its last lines, then each new line, until it needs you or is done. */
async function watch(ports: TaskVerbPorts, ref: string | undefined, json: boolean): Promise<number> {
	let board = await boardHere(ports);
	let view = ref === undefined ? undefined : findTask(board, ref);
	const names = (current: TaskBoard) => new Map(current.views.map((each) => [each.id, each.name] as const));
	const emit = (line: TaskLogLine, current: TaskBoard) => {
		if (json) ports.print(JSON.stringify({ type: "log", ...line }));
		else ports.print(formatLogLine(line, ports.clock, view ? undefined : names(current).get(line.taskId)));
	};
	if (view && !json) {
		for (const line of formatRows([taskRow(view, ports.now(), ports.clock)], ports.width)) ports.print(line);
	}
	let lines = await ports.logLines(view?.id);
	for (const line of lines.slice(-WATCH_TAIL)) emit(line, board);
	let seen = lines.length;
	// M01: with no live terminal, one plain line per state change, and a heartbeat per running task every 60 s.
	const states = ports.plain && !json && !ports.chat ? new PlainStatusLog() : undefined;
	const stateLines = (current: TaskBoard) => {
		if (!states) return;
		const shown = view ? current.views.filter((each) => each.id === view?.id) : current.views;
		// The time as the log lines around it say it (the person's time zone), not the process's.
		const now = ports.now();
		for (const line of states.update(shown.map(plainRow), now))
			ports.print(`${ports.clock(now, true)}${line.slice(line.indexOf(" "))}`);
	};
	stateLines(board);
	for (;;) {
		if (view) {
			const end = watchEndLine(view);
			if (end) {
				ports.print(json ? JSON.stringify({ type: "state", task: view }) : end);
				return 0;
			}
		} else if (!board.views.some((each) => each.state === "running" || each.state === "waiting")) {
			const queued = board.views.filter((each) => each.state === "queued").length;
			if (!json) {
				ports.print(
					`Nothing is running in ${board.repo}${queued > 0 ? `; ${queued} queued, and ${APP_NAME} queue run starts them` : ""}.`,
				);
			}
			return 0;
		}
		if (ports.chat) {
			ports.print(`To follow it as it happens, run ${APP_NAME} watch${view ? ` ${taskRef(view)}` : ""} in a shell.`);
			return 0;
		}
		await ports.sleep(WATCH_POLL_MS);
		board = await boardHere(ports);
		if (view) {
			const id = view.id;
			view = board.views.find((each) => each.id === id) ?? view;
		}
		lines = await ports.logLines(view?.id);
		for (const line of lines.slice(seen)) emit(line, board);
		seen = Math.max(seen, lines.length);
		stateLines(board);
	}
}

/**
 * M01's state word, with no spaces: running, needs-answer, said-done, proven, stopped, waiting, queued, stalled. A task
 * whose model calls keep failing is "waiting models-not-answering" (25 Nov 2026).
 */
function plainRow(view: TaskView): PlainTaskRow {
	const agent = view.arms.filter((arm) => !arm.ended).map((arm) => arm.name)[0] ?? view.arms[0]?.name;
	const base = { id: view.id, name: view.name, ...(agent ? { agent } : {}) };
	if (view.state === "running") {
		if (view.phase === "said-done") return { ...base, state: "said-done", detail: "not-verified" };
		if (view.phase === "stalled") return { ...base, state: "stalled" };
		if (view.phase === "models-failing") return { ...base, state: "waiting", detail: "models-not-answering" };
		if (view.phase === "verifying") return { ...base, state: "verifying" };
		return {
			...base,
			state: "running",
			...(view.times.startedAt === undefined ? {} : { startedAt: view.times.startedAt }),
		};
	}
	if (view.state === "needs-answer")
		return { ...base, state: "needs-answer", ...(view.question ? { detail: `"${view.question.text}"` } : {}) };
	return { ...base, state: view.state };
}

/** `relay answer <task> <text>`: keeps the answer for the agent that asked; a choice's number picks that choice. */
async function answer(ports: TaskVerbPorts, positionals: readonly string[], json: boolean): Promise<number> {
	const [ref, ...words] = positionals;
	const text = words.join(" ").trim();
	if (!ref || !text) throw usage("answer <task> <text> [--json]");
	const view = findTask(await boardHere(ports), ref);
	const question = view.state === "needs-answer" ? view.question : undefined;
	const number = /^\d+$/u.test(text) ? Number(text) : undefined;
	const choice =
		question && number !== undefined && number >= 1 && number <= question.choices.length ? number - 1 : undefined;
	const record: TaskAnswer = {
		taskId: view.id,
		at: ports.now(),
		answer: choice === undefined ? text : question!.choices[choice]!.label,
		...(choice === undefined ? {} : { choice }),
		...(question ? { question: question.text } : {}),
		...(question?.arm ? { arm: question.arm } : {}),
	};
	await ports.storeAnswer(record);
	if (json) {
		ports.print(JSON.stringify(record, null, 2));
		return 0;
	}
	ports.print(
		question
			? `Answered ${view.name}: "${record.answer}". ${question.arm ?? "The agent that asked"} picks it up from here.`
			: `${view.name} has no question waiting, so the answer "${record.answer}" is kept for the next one it asks.`,
	);
	return 0;
}

export const LESSONS_USAGE = "lessons [accept <n> [new wording] | drop <n>] [--json]";

/**
 * `relay lessons [accept <n> [new wording] | drop <n>]`. Amended by D-109: `drop` takes a lesson out (`remove` still
 * does), and `accept` with words after the number accepts it in those words ("Yes, but let me reword it", C12).
 */
async function lessons(ports: TaskVerbPorts, positionals: readonly string[], json: boolean): Promise<number> {
	const [action, which, ...extra] = positionals;
	if (action === undefined) {
		const listed = await ports.lessons();
		if (json) ports.print(JSON.stringify(listed, null, 2));
		else for (const line of formatLessons(listed)) ports.print(line);
		return 0;
	}
	const drop = action === "drop" || action === "remove";
	if ((action !== "accept" && !drop) || !which || (drop && extra.length > 0) || json) {
		throw usage(LESSONS_USAGE);
	}
	const listed = await ports.lessons();
	const rows = [...listed.proposed, ...listed.active];
	const number = /^\d+$/u.test(which) ? Number(which) : undefined;
	const row = number !== undefined ? rows[number - 1] : rows.find((each) => each.id === which);
	if (!row) {
		throw new Error(`No lesson ${which}. ${APP_NAME} lessons lists them, numbered.`);
	}
	if (action === "accept" && !listed.proposed.includes(row)) {
		throw new Error(`Lesson ${which} is already active; only a proposed lesson waits to be accepted.`);
	}
	const wording = extra.join(" ").trim();
	const said =
		action === "accept"
			? await (wording ? ports.acceptLesson(row.id, wording) : ports.acceptLesson(row.id))
			: await ports.removeLesson(row.id);
	// D-109: what it did may take two lines, each cut at the terminal's width, never wrapped.
	for (const line of said.split("\n")) ports.print(line);
	return 0;
}

/** A line that would wrap is cut at the terminal's width instead (T23); output to a file or pipe is never cut. */
function toWidth(line: string, width: number | undefined): string {
	return width === undefined ? line : cut(line, width);
}

function usage(shape: string): Error {
	return new Error(`Usage: ${APP_NAME} ${shape}`);
}
