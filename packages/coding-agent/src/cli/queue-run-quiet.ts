/**
 * WHAT `relay queue run` SAYS AT A TERMINAL (TUI craft spec §1, §2 and §6, 25 Nov 2026). A person who runs the queue
 * by hand reads one calm line per phase, in the words the chat uses, and not the run's log: no timestamps, no paths, no
 * model names. "● Checking shop-ux's tests on main…", "✓ Tests run on main · 4 pass", "● Working: <title>" (or "○ Waiting:
 * Relay's models aren't answering · trying again" while every model call fails), then the done or stopped words of the
 * board and the cards, and one summary line with one next step.
 *
 * The log is unchanged wherever a script may read it: with --verbose, --unattended, in CI, with TERM=dumb, or when any
 * of stdin, stdout or stderr is not a terminal. Either way the run report and `relay log` keep everything.
 */

import {
	BLUEPRINT_PATH,
	type MissingTool,
	missingToolLine,
	type StopReason,
	type SupervisorSummary,
	type Task,
} from "@relay/supervisor";
import { isPlainOutput } from "@relay/tui";
import { APP_NAME } from "../config.js";
import type { PreparedBlueprint } from "../core/queue/control.js";
import { type ModelsTrouble, modelsWaitingWords } from "../core/queue/models-trouble.js";
import type { TaskView } from "../core/tasks/view.js";
import { doneWords, notDoneWords, STATE_WORDS } from "../modes/interactive/components/loop-words.js";
import { keptSentence } from "../modes/interactive/components/stop-card.js";
import { durationWords, taskRef } from "./task-words.js";

/** A title in a progress line is cut here, so the line stays one line on most terminals. */
const TITLE_MAX = 60;
/** Elapsed time is said only past this (§1.6). */
const ELAPSED_AFTER_MS = 5000;

type SetupOutcome = Pick<PreparedBlueprint, "blueprint" | "steps" | "notYetVerified" | "failingOnBase">;

/**
 * Whether `relay queue run` speaks in progress lines rather than its log: a person at a terminal on every stream, who
 * did not ask for --verbose, outside CI. Anything else keeps the log, since scripts may read it.
 */
export function quietRunWanted(input: { verbose: boolean; attended: boolean }): boolean {
	return (
		!input.verbose &&
		input.attended &&
		process.stdin.isTTY === true &&
		process.stdout.isTTY === true &&
		process.stderr.isTTY === true &&
		!isPlainOutput()
	);
}

/** "● Checking shop-ux's tests on main…": said once, when setup starts trying commands. */
export function setupStartLine(repo: string, base: string): string {
	return `${STATE_WORDS.working.glyph} Checking ${repo}'s tests on ${base}…`;
}

/** The tool a check waits for, when setup found one missing: a test command's first. */
export function setupMissingTool(setup: Pick<SetupOutcome, "notYetVerified">): MissingTool | undefined {
	const waiting = setup.notYetVerified.filter((command) => command.missing);
	return (waiting.find((command) => command.field === "test") ?? waiting[0])?.missing;
}

/**
 * What setup found, in one line: "✓ Tests run on main · 4 pass", "✓ Tests run on main · 2 of 6 fail there already",
 * "✗ pytest isn't installed here, so the tests can't run yet · → pip install pytest" (§2 rule 8), or that no test
 * command could run.
 */
export function setupResultLine(setup: SetupOutcome, base: string): string {
	const { blueprint } = setup;
	const lastStep = (command: string) =>
		[...setup.steps].reverse().find((step) => step.field === "test" && step.command === command);
	const failing = setup.failingOnBase ?? [];
	if (failing.length > 0) {
		const totals = lastStep(failing[0]!)?.tests;
		const counted = totals && totals.tests > 0 ? `${totals.failed} of ${totals.tests} fail` : "some fail";
		return `${STATE_WORDS.done.glyph} Tests run on ${base} · ${counted} there already`;
	}
	if (blueprint.test.length > 0) {
		const totals = lastStep(blueprint.test[0]!)?.tests;
		const passed = totals ? totals.tests - totals.failed - totals.skipped : undefined;
		return `${STATE_WORDS.done.glyph} Tests run on ${base}${passed !== undefined && passed > 0 ? ` · ${passed} pass` : ""}`;
	}
	const missing = setupMissingTool(setup);
	if (missing) return `${STATE_WORDS.stopped.glyph} ${missingToolLine(missing)}`;
	const others = (["lint", "build"] as const).filter((field) => blueprint[field].length > 0);
	if (others.length > 0) {
		return `${STATE_WORDS.done.glyph} ${others.length === 2 ? "Lint and build run" : `${capital(others[0]!)} runs`} on ${base} · no test command found`;
	}
	const tried = setup.steps.find((step) => step.field === "test" && step.outcome !== "passed");
	return tried
		? `${STATE_WORDS.stopped.glyph} The tests couldn't run on ${base} · \`${tried.command}\` ${tried.outcome === "timed out" ? "timed out" : `exit ${tried.exitCode ?? "?"}`}`
		: `${STATE_WORDS.stopped.glyph} No test command found on ${base}`;
}

/** Why nothing ran, and the one step that changes it, when no test, lint or build command can check a task. */
export function nothingRanLine(setup: Pick<SetupOutcome, "notYetVerified">): string {
	const missing = setupMissingTool(setup);
	if (missing) {
		return `Nothing ran: Relay checks every task with your tests. Install ${missing.tool}, then run ${APP_NAME} queue run again.`;
	}
	return `Nothing ran: Relay checks every task with your tests. Put a test command that works under test: in ${BLUEPRINT_PATH}, then run ${APP_NAME} queue run again.`;
}

/**
 * "○ Waiting: Relay's models aren't answering · trying again": a task whose every model call fails, while it tries
 * again (25 Nov 2026). It waits; it does not work.
 */
export function modelsWaitingLine(trouble: Pick<ModelsTrouble, "who">): string {
	return `${STATE_WORDS.waiting.glyph} Waiting: ${modelsWaitingWords(trouble)}`;
}

/** "● Working: Make slug() drop punctuation", and "● Trying again: …" for a task's next try (§6: "try" only then). */
export function workingLine(title: string, again = false): string {
	return `${STATE_WORDS.working.glyph} ${again ? "Trying again" : "Working"}: ${cutTitle(title)}`;
}

/**
 * How a task this run worked ended, in the board's and the cards' words: "✓ <title> · done · tests pass · ready for
 * your review · 2m 05s"; "✗ <title> · not done: …", what is kept and the one next step; "? <title> · needs you: …".
 * Undefined while it is still being worked.
 */
export function taskEndLines(view: TaskView, now: number): string[] | undefined {
	const title = cutTitle(view.title);
	const ref = taskRef(view);
	const took = tookWords(view, now);
	switch (view.state) {
		case "proven":
			return [`${STATE_WORDS.done.glyph} ${title} · ${lowerFirst(doneWords(view))}${took}`];
		case "stopped": {
			const next = view.stop?.next ?? `${APP_NAME} retry ${ref}`;
			return [
				`${STATE_WORDS.stopped.glyph} ${title} · ${lowerFirst(notDoneWords(view))}`,
				`  ${keptSentence(view)} → ${next}`,
			];
		}
		case "needs-answer": {
			const question = view.question?.text;
			return [
				`${STATE_WORDS.needsYou.glyph} ${title} · ${STATE_WORDS.needsYou.word}${question ? `: "${cut(question, 80)}"` : ""}`,
				`  → ${APP_NAME} answer ${ref} <answer>`,
			];
		}
		case "waiting":
			return [`${STATE_WORDS.waiting.glyph} ${title} · ${STATE_WORDS.waiting.word} · work saved`];
		case "queued":
			return [`${STATE_WORDS.waiting.glyph} ${title} · back in the queue · work saved`];
		default:
			return undefined;
	}
}

/** The same, from the task's own record, when the board could not be read: never silent about how a task ended. */
export function taskEndFallback(task: Task): string[] | undefined {
	const title = cutTitle(task.title);
	switch (task.status) {
		case "verified":
			return [`${STATE_WORDS.done.glyph} ${title} · done · tests pass · ready for your review`];
		case "parked":
			return [
				`${STATE_WORDS.needsYou.glyph} ${title} · ${STATE_WORDS.needsYou.word} · ${APP_NAME} why ${task.slug}`,
			];
		default:
			return undefined;
	}
}

/**
 * The run's last words: one summary line with the one next step, "1 done · 0 need you · relay status shows them", and
 * at most one quiet row under it, "relay log make-slug shows everything".
 */
export function runSummaryLines(input: {
	views: readonly TaskView[];
	summary?: Pick<SupervisorSummary, "stopReason" | "ceiling" | "providerLimit">;
	spendCapUsd?: number;
}): string[] {
	const { views } = input;
	const why = input.summary ? stopWords(input.summary, input.spendCapUsd) : undefined;
	if (views.length === 0) {
		return [[why, `Nothing was waiting to run · ${APP_NAME} status shows the queue`].filter(Boolean).join(" · ")];
	}
	const done = views.filter((view) => view.state === "proven").length;
	const needYou = views.filter((view) => view.state === "needs-answer").length;
	const stopped = views.filter((view) => view.state === "stopped").length;
	const counts = [
		`${done} done`,
		...(stopped > 0 ? [`${stopped} ${STATE_WORDS.stopped.word}`] : []),
		`${needYou} ${needYou === 1 ? "needs" : "need"} you`,
	];
	const lines = [[why, ...counts, `${APP_NAME} status shows them`].filter(Boolean).join(" · ")];
	lines.push(
		views.length === 1
			? `${APP_NAME} log ${taskRef(views[0]!)} shows everything`
			: `${APP_NAME} log <task> shows everything`,
	);
	return lines;
}

/** Why a run ended early, in plain words; undefined when it ended because nothing was left. */
function stopWords(
	summary: Pick<SupervisorSummary, "stopReason" | "ceiling" | "providerLimit">,
	spendCapUsd: number | undefined,
): string | undefined {
	const reason: StopReason = summary.stopReason;
	switch (reason) {
		case "drained":
			return undefined;
		case "spend_cap":
			return spendCapUsd === undefined ? "Paused at its limit" : `Paused at its $${spendCapUsd.toFixed(2)} limit`;
		case "ceiling":
			return `Paused at a spending limit${summary.ceiling ? ` (${summary.ceiling})` : ""}`;
		case "provider_limit":
			return capital(summary.providerLimit?.what ?? "the model provider's usage limit was reached");
		case "until":
			return "Stopped at the --until time";
		case "paused":
			return "The queue is paused";
		case "stopped":
			return "Stopped";
	}
}

function tookWords(view: TaskView, now: number): string {
	const started = view.times.startedAt;
	if (started === undefined) return "";
	const ms = (view.times.finishedAt ?? now) - started;
	return ms > ELAPSED_AFTER_MS ? ` · ${durationWords(ms)}` : "";
}

function cutTitle(title: string): string {
	return cut(title.split("\n")[0] ?? title, TITLE_MAX);
}

function cut(text: string, max: number): string {
	return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

function lowerFirst(text: string): string {
	return `${text.charAt(0).toLowerCase()}${text.slice(1)}`;
}

function capital(text: string): string {
	return `${text.charAt(0).toUpperCase()}${text.slice(1)}`;
}

/**
 * The progress lines of one quiet run, as its tasks start and end: "● Working: …" when a task's first try starts,
 * "● Trying again: …" for the next, and its end line once it is done, stopped or needs the person. `view` reads the
 * task as the board shows it; a task it cannot read is said from its own record.
 */
export class QuietRunProgress {
	private readonly worked = new Map<string, string>();
	private readonly again = new Set<string>();
	/** The tasks whose model calls fail now, said once per streak. */
	private readonly waiting = new Set<string>();

	constructor(
		private readonly options: {
			say: (line: string) => void;
			view: (taskId: string) => Promise<TaskView | undefined>;
			now?: () => number;
		},
	) {}

	/** The tasks this run worked, by id, in the order they started. */
	get workedIds(): string[] {
		return [...this.worked.keys()];
	}

	/**
	 * A task's model calls started failing (`trouble`), or answer again (undefined): "○ Waiting: Relay's models aren't
	 * answering · trying again", then "● Working: <title>" once they answer. Said once each way.
	 */
	models(task: Task, trouble: Pick<ModelsTrouble, "who"> | undefined): void {
		if (trouble) {
			if (this.waiting.has(task.id)) return;
			this.waiting.add(task.id);
			this.options.say(modelsWaitingLine(trouble));
			return;
		}
		if (!this.waiting.delete(task.id)) return;
		this.options.say(workingLine(this.worked.get(task.id) ?? task.title));
	}

	async taskEvent(task: Task, event: { type: string }): Promise<void> {
		switch (event.type) {
			case "attempt.started": {
				const again = this.worked.has(task.id) && this.again.delete(task.id);
				if (this.worked.has(task.id) && !again) return;
				this.worked.set(task.id, task.title);
				this.options.say(workingLine(task.title, again));
				return;
			}
			case "task.retry":
				this.again.add(task.id);
				return;
			case "task.verified":
			case "task.parked": {
				this.waiting.delete(task.id);
				const view = await this.options.view(task.id).catch(() => undefined);
				const lines =
					(view ? taskEndLines(view, this.options.now?.() ?? Date.now()) : undefined) ?? taskEndFallback(task);
				for (const line of lines ?? []) this.options.say(line);
				return;
			}
			case "task.cancelled":
				this.options.say(`${STATE_WORDS.stopped.glyph} ${cutTitle(task.title)} · cancelled`);
				return;
		}
	}
}
