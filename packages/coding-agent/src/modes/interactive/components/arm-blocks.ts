/**
 * THE LIVE ARM BLOCKS (C04, T08; wave 2 C-c, 30 Oct 2026). While a task of this repository is worked, the chat shows
 * its agents just above the prompt, and the chat stays open: anything asked meanwhile is answered as usual, above them.
 *
 * Wide (100 columns and 30 rows or more), one block per agent, as C04:
 *
 *     upload-limits  ⠹ Working  4m 12s · 59.1k tok · claude 5% · codex 4% of 5h · pauses at 25% of a window
 *     codex gpt-6.1-sol · your ChatGPT plan · sandbox a · 4% of 5h
 *     ● Write src/lib/ratelimit.ts  +36
 *     ● Bash pnpm test tests/api  419 passing · its own run, Relay re-runs the proof
 *     ⠙ Working  4m 12s · plan 4/6 · running the API tests for R1–R3 ·  31.2k tok
 *     …
 *     s stop   w watch   ctrl+o transcript   ^D detach · the agents keep running if you close this
 *
 * Narrow (T08, T23 at 80×24), one row per agent, columns dropping from the right (tokens, then the plan step):
 *
 *     upload-limits  ⠹ Working  4m 12s · 59.1k tok · claude 5% · codex 4% of 5h
 *       codex    ⠙ Working       4m 12s  Edit src/middleware/rateLimit.ts +21   4/6 · running the API tests
 *
 * - **Where the lines come from.** The task's `TaskView` (D-104) and its own log (E1, `TaskBoard.logs`, read by
 *   `queueTaskPorts`), latest attempt only. Folded tool lines are each agent's own edits and commands from the log; an
 *   agent's test count is its claim, never Relay's proof, and says so. Green is only ever Relay's own checks.
 * - **Motion (M01).** One shared clock (`motionClock`); one moving cell per working agent and one for the task, frames
 *   offset per row; timers in 7-cell slots, counters in 6-cell slots. Reduced or off motion draws ● and still counts.
 *   A stalled agent (M02, no output for 90 s) shows ◌ and its silence, in the attention colour, and never moves.
 * - **Keys, on an empty prompt only** (letters typed into a sentence stay the sentence's):
 *   - `s` asks "Stop upload-limits?" in the block: y stops it (each agent at the end of its turn, branches kept),
 *     n or ↵ keeps it running. With two tasks running, 1–9 picks the task first.
 *   - `w` asks to watch: ↵ runs `/watch` on it. Both keep typing safe: any other key goes into the prompt after the
 *     letter, so "so what…" and "why…" are typed as written.
 *   - `ctrl+o` opens one agent's transcript (C05, `arm-transcript.ts`) as an overlay that Esc closes.
 *   - `^D` leaves the chat as it always has; while agents work, the shell is told they keep running and how to follow.
 * - It fits the live region (`LIVE_REGION_MAX_ROWS`): the folded tool lines shrink first, then it goes narrow.
 *
 * It reads only the chat surface's board; it never reads the queue itself.
 */

import type { TaskLogEntry } from "@relay/supervisor";
import {
	type Component,
	counterSlot,
	elapsedSlot,
	formatCount,
	formatSilence,
	matchesKey,
	motionClock,
	runningGlyph,
	STALLED_GLYPH,
	truncateToWidth,
	visibleWidth,
} from "@relay/tui";
import type { TaskBoard } from "../../../cli/task-verbs.js";
import { taskRef } from "../../../cli/task-words.js";
import { APP_NAME } from "../../../config.js";
import { taskEventsOfLog } from "../../../core/tasks/log.js";
import { reduceTaskEvents } from "../../../core/tasks/reduce.js";
import type { ArmView, PlanProvider, TaskView } from "../../../core/tasks/view.js";
import { theme } from "../theme/theme.js";
import { ArmTranscript } from "./arm-transcript.js";
import { type ChatSurface, type ChatSurfaceHost, type ChatSurfacePart, LIVE_REGION_MAX_ROWS } from "./chat-surface.js";
import { withOverlayVerbs } from "./overlays-part.js";

/** At this width and height and above, each agent gets its own block (C04); below, one row each (T08). */
export const ARM_BLOCKS_WIDE_COLUMNS = 100;
export const ARM_BLOCKS_WIDE_ROWS = 30;
/** At most this many folded tool lines per agent, when the live region has room. */
export const ARM_TOOL_LINES = 3;
/** Decision 4: a task may use this much of a 5-hour window, then it pauses. */
const TASK_WINDOW_PCT = 25;

/** One of an agent's own edits or commands, folded to a line. */
export interface ArmToolLine {
	at: number;
	verb: "Edit" | "Write" | "Delete" | "Bash";
	target: string;
	/** "+36 −2", "exit 1", "419 passing · its own run". */
	detail?: string;
}

/** One agent as the blocks show it: its view, merged with what its log says, and its own lines. */
export interface ArmActivity {
	arm: ArmView;
	/** When it started on this attempt. */
	startedAt?: number;
	/** Its last line in the log, for the stalled row's silence. */
	lastAt?: number;
	tools: ArmToolLine[];
	/** Every line of the attempt by it or about it (Relay's checks of it), oldest first: C05's transcript. */
	entries: TaskLogEntry[];
}

/** A task being worked, with its agents. */
export interface WorkedTask {
	view: TaskView;
	arms: ArmActivity[];
	/** The attempt's lines by Relay itself: its states, gates, checks and verdicts. C05's proof tab. */
	relay: TaskLogEntry[];
}

/** The lines of the task's latest attempt: from its first `running` line with that attempt's number. */
export function latestAttemptLines(log: readonly TaskLogEntry[], taskId: string): TaskLogEntry[] {
	const lines = log.filter((entry) => entry.taskId === taskId);
	let attempt: number | undefined;
	for (let index = lines.length - 1; index >= 0; index--) {
		const entry = lines[index];
		if (entry?.kind === "state" && entry.state === "running" && entry.attempt !== undefined) {
			attempt = entry.attempt;
			break;
		}
	}
	if (attempt === undefined) return lines;
	const start = lines.findIndex(
		(entry) => entry.kind === "state" && entry.state === "running" && entry.attempt === attempt,
	);
	return lines.slice(Math.max(0, start));
}

/** An agent's own line: something it did, rather than Relay's line about it. */
function isAgentLine(entry: TaskLogEntry): boolean {
	if (entry.kind === "run") return entry.clean !== true;
	return (
		entry.kind === "edit" ||
		entry.kind === "plan" ||
		entry.kind === "start" ||
		entry.kind === "tokens" ||
		entry.kind === "stall" ||
		entry.kind === "active" ||
		entry.kind === "ended" ||
		(entry.kind === "said" && entry.actor !== "relay")
	);
}

function toolLineOf(entry: TaskLogEntry): ArmToolLine | undefined {
	if (entry.kind === "edit") {
		const verb = entry.deleted ? "Delete" : entry.write ? "Write" : "Edit";
		const size = [
			entry.added ? `+${entry.added}` : "",
			entry.removed ? `−${entry.removed}` : entry.added && !entry.write ? "−0" : "",
		]
			.filter(Boolean)
			.join(" ");
		return { at: entry.at, verb, target: entry.path, ...(size ? { detail: size } : {}) };
	}
	if (entry.kind === "run" && entry.clean !== true) {
		const said = entry.timedOut
			? "timed out"
			: entry.summary
				? `${entry.summary} · its own run, Relay re-runs the proof`
				: entry.exitCode !== null && entry.exitCode !== 0
					? `exit ${entry.exitCode}`
					: undefined;
		return { at: entry.at, verb: "Bash", target: entry.command, ...(said ? { detail: said } : {}) };
	}
	return undefined;
}

/** The agents of one worked task, from its view and its log's latest attempt. */
export function workedTaskOf(view: TaskView, log: readonly TaskLogEntry[] | undefined): WorkedTask {
	const lines = log ? latestAttemptLines(log, view.id) : [];
	const seed: TaskView = { ...view, state: "running", arms: [], requirements: [] };
	delete seed.phase;
	const logged = lines.length > 0 ? reduceTaskEvents(seed, taskEventsOfLog(lines)) : undefined;
	const arms: ArmView[] = view.arms.map((arm) => {
		const from = logged?.arms.find((each) => each.name === arm.name);
		if (!from) return arm;
		return {
			...arm,
			...(arm.model === "default" && from.model && from.model !== "default" ? { model: from.model } : {}),
			...(arm.step || !from.step ? {} : { step: from.step }),
			...(arm.tokens !== undefined || from.tokens === undefined ? {} : { tokens: from.tokens }),
			...(arm.phase || !from.phase || arm.ended ? {} : { phase: from.phase }),
			...(arm.change || !from.change ? {} : { change: from.change }),
			...(arm.ended || !from.ended ? {} : { ended: from.ended }),
		};
	});
	for (const arm of logged?.arms ?? []) if (!arms.some((each) => each.name === arm.name)) arms.push(arm);
	// The queue's own worker is Relay's agent (decision 5): it writes its edits and commands as "relay", with no start.
	if (arms.length === 0 && lines.some((entry) => entry.actor === "relay" && toolLineOf(entry))) {
		arms.push({ name: "relay", model: "", sandbox: "a" });
	}
	const activities = arms.map((arm): ArmActivity => {
		const own = lines.filter((entry) => entry.actor === arm.name && (arm.name !== "relay" || isAgentLine(entry)));
		const about = lines.filter((entry) => entry.actor === "relay" && entry.about === arm.name);
		const entries = [...own, ...about].sort((left, right) => left.seq - right.seq || left.at - right.at);
		const start = own.find((entry) => entry.kind === "start");
		const startedAt = start?.at ?? view.times.startedAt;
		const lastAt = own.at(-1)?.at;
		return {
			arm,
			...(startedAt === undefined ? {} : { startedAt }),
			...(lastAt === undefined ? {} : { lastAt }),
			tools: own.flatMap((entry) => {
				const line = toolLineOf(entry);
				return line ? [line] : [];
			}),
			entries,
		};
	});
	const relay = lines.filter(
		(entry) => entry.actor === "relay" && !(arms.length === 1 && arms[0]?.name === "relay" && isAgentLine(entry)),
	);
	return { view, arms: activities, relay };
}

/** The tasks being worked on a board, newest start first: running, or with a question while others keep going. */
export function workedTasks(board: TaskBoard | undefined): WorkedTask[] {
	if (!board) return [];
	return board.views
		.filter(
			(view) => view.state === "running" || (view.state === "needs-answer" && view.arms.some((arm) => !arm.ended)),
		)
		.sort((left, right) => (right.times.startedAt ?? 0) - (left.times.startedAt ?? 0))
		.map((view) => workedTaskOf(view, board.logs?.[view.id]));
}

const PLAN_WORDS: Record<PlanProvider, string> = { claude: "your Claude plan", codex: "your ChatGPT plan" };
const PROVIDER_WORDS: Record<PlanProvider, string> = { claude: "claude", codex: "codex" };

/** "your ChatGPT plan", or the plan's own name once the meter knows it: "your Claude Max". */
export function planWords(arm: ArmView): string | undefined {
	if (!arm.plan) return undefined;
	return arm.plan.name ? `your ${arm.plan.name}` : PLAN_WORDS[arm.plan.provider];
}

/** What an agent is doing, as M02 words it, with its glyph. `moving` is true when the glyph is the spinner. */
export function armState(
	activity: ArmActivity,
	now: number,
): { word: string; glyph: "spinner" | "stalled" | "said" | "proven" | "ended"; moving: boolean } {
	const { arm } = activity;
	if (arm.ended) {
		if (arm.ended.proven) return { word: "proven", glyph: "proven", moving: false };
		if (arm.ended.proven === false) return { word: "proof failed", glyph: "ended", moving: false };
		return { word: arm.ended.ending, glyph: "ended", moving: false };
	}
	if (arm.phase === "stalled") {
		const silence = activity.lastAt === undefined ? "" : ` for ${formatSilence(now - activity.lastAt)}`;
		return { word: `no output${silence}`, glyph: "stalled", moving: false };
	}
	const checks = arm.checks ?? [];
	if (arm.phase === "verifying" || checks.length > 0) {
		const done = checks.filter((check) => check.passed !== null).length;
		return {
			word: checks.length > 0 ? `Verifying ${done}/${checks.length}` : "Verifying",
			glyph: "spinner",
			moving: true,
		};
	}
	if (arm.phase === "said-done") return { word: "said done · not verified yet", glyph: "said", moving: false };
	return { word: "Working", glyph: "spinner", moving: true };
}

function glyphOf(state: ReturnType<typeof armState>, tick: number, offset: number): string {
	switch (state.glyph) {
		case "spinner":
			return theme.fg("working", runningGlyph(tick, { offset }));
		case "stalled":
			return theme.fg("warning", STALLED_GLYPH);
		case "said":
			return theme.fg("dim", "◇");
		case "proven":
			return theme.fg("success", "✓");
		case "ended":
			return theme.fg("dim", "·");
	}
}

function armElapsed(activity: ArmActivity, now: number): number | undefined {
	if (activity.arm.ended?.durationMs !== undefined) return activity.arm.ended.durationMs;
	return activity.startedAt === undefined ? undefined : now - activity.startedAt;
}

function cutTo(text: string, width: number): string {
	if (width <= 0) return "";
	return visibleWidth(text) <= width ? text : truncateToWidth(text, width, "…");
}

function padTo(text: string, width: number): string {
	const cut = cutTo(text, width);
	return cut + " ".repeat(Math.max(0, width - visibleWidth(cut)));
}

/** Joins parts with " · ", dropping the last ones until the line fits `width`; the first part always stays. */
function fitParts(parts: readonly string[], width: number, separator = " · "): string {
	const kept = parts.filter((part) => visibleWidth(part) > 0);
	while (kept.length > 1 && visibleWidth(kept.join(separator)) > width) kept.pop();
	return cutTo(kept.join(separator), width);
}

function toolText(tool: ArmToolLine): string {
	return `${tool.verb} ${tool.target}${tool.detail ? `  ${tool.detail}` : ""}`;
}

/** The task's usage words: "claude 5% · codex 4% of 5h", from each agent's share. */
function usageWords(task: WorkedTask): string | undefined {
	const byProvider = new Map<PlanProvider, number>();
	for (const { arm } of task.arms) {
		if (arm.plan && arm.usage5hPct !== undefined) {
			byProvider.set(arm.plan.provider, (byProvider.get(arm.plan.provider) ?? 0) + arm.usage5hPct);
		}
	}
	if (byProvider.size === 0) return undefined;
	return `${[...byProvider].map(([provider, pct]) => `${PROVIDER_WORDS[provider]} ${Math.round(pct)}%`).join(" · ")} of 5h`;
}

/** What `s` or `w` is waiting on, shown as the block's last row. */
type Pending = { kind: "stop"; letter: string; taskId?: string } | { kind: "watch"; letter: string; taskId?: string };

export interface ArmBlocksOptions {
	/** Where the detach note goes once the chat has closed. By default the shell, after the chat's own last words. */
	afterExit?: (text: string) => void;
}

/** The live arm blocks. One per chat; `armBlocksPart` puts it in the live region and gives it its keys. */
export class ArmBlocks implements Component {
	private tasks: WorkedTask[] = [];
	private tick = 0;
	private stopClock: (() => void) | undefined;
	private pending: Pending | undefined;
	private transcript: { component: ArmTranscript; hide: () => void } | undefined;
	private detaching = false;

	constructor(
		private readonly host: ChatSurfaceHost,
		private readonly options: ArmBlocksOptions = {},
	) {}

	setBoard(board: TaskBoard | undefined): void {
		this.tasks = workedTasks(board);
		if (this.pending?.taskId && !this.tasks.some((task) => task.view.id === this.pending?.taskId))
			this.pending = undefined;
		if (this.tasks.length === 0) this.pending = undefined;
		this.syncClock();
		this.host.requestRender();
	}

	worked(): WorkedTask[] {
		return this.tasks;
	}

	pendingKind(): Pending["kind"] | undefined {
		return this.pending?.kind;
	}

	transcriptOpen(): boolean {
		return this.transcript !== undefined;
	}

	render(width: number): string[] {
		const tasks = this.tasks;
		if (tasks.length === 0) return [];
		const now = this.host.now();
		const budget = LIVE_REGION_MAX_ROWS;
		const others = tasks.slice(1);
		const first = tasks[0]!;
		const fixed = 3 + others.length; // the blank row, the task line, the keys row, one row per other task
		const armCount = first.arms.length;
		const roomy = width >= ARM_BLOCKS_WIDE_COLUMNS && this.host.rows() >= ARM_BLOCKS_WIDE_ROWS;
		const toolRows = armCount > 0 ? Math.floor((budget - fixed - armCount * 2) / armCount) : 0;
		const wide = roomy && armCount > 0 && toolRows >= 0;
		const lines: string[] = [""];
		lines.push(this.taskLine(first, width, now, 0, !wide));
		if (wide) {
			const shown = Math.min(ARM_TOOL_LINES, toolRows);
			first.arms.forEach((activity, index) => {
				lines.push(...this.armBlock(activity, width, now, index + 1, shown));
			});
		} else {
			const room = budget - fixed;
			const shownArms = first.arms.length > room ? first.arms.slice(0, Math.max(0, room - 1)) : first.arms;
			shownArms.forEach((activity, index) => {
				lines.push(this.armRow(activity, width, now, index + 1));
			});
			if (shownArms.length < first.arms.length) {
				lines.push(
					cutTo(
						`  ${theme.fg("dim", `… ${first.arms.length - shownArms.length} more agents · ctrl+o shows each`)}`,
						width,
					),
				);
			}
		}
		others.forEach((task, index) => {
			lines.push(this.taskLine(task, width, now, (index + 1) * 7, true));
		});
		lines.push(this.keysLine(width));
		return lines.slice(0, budget).map((line) => truncateToWidth(line, width, ""));
	}

	invalidate(): void {
		this.transcript?.component.invalidate();
	}

	/** Told each key before the prompt is (`ChatKeyHandler`). True when it took the key. */
	handleKey(data: string, context: { editorFocused: boolean; editorEmpty: boolean; streaming: boolean }): boolean {
		if (this.tasks.length === 0 || this.transcript) return false;
		if (this.pending) return this.pendingKey(data);
		if (matchesKey(data, "ctrl+d")) {
			// ^D leaves the chat as it always has; the shell is told the agents keep going.
			if (context.editorEmpty) this.detaching = true;
			return false;
		}
		if (matchesKey(data, "ctrl+o")) {
			if (!context.editorFocused || context.streaming) return false;
			this.openTranscript();
			return true;
		}
		if (!context.editorEmpty) return false;
		if (data === "s" || data === "w") {
			const only = this.tasks.length === 1 ? this.tasks[0]?.view.id : undefined;
			this.pending = { kind: data === "s" ? "stop" : "watch", letter: data, ...(only ? { taskId: only } : {}) };
			this.host.requestRender();
			return true;
		}
		return false;
	}

	/** Opens one agent's transcript (C05) over the chat; Esc closes it. */
	openTranscript(taskId?: string, armName?: string): void {
		const task = this.tasks.find((each) => each.view.id === (taskId ?? this.tasks[0]?.view.id));
		if (!task) return;
		const working = task.arms.findIndex((activity) => !activity.arm.ended);
		const named = armName ? task.arms.findIndex((activity) => activity.arm.name === armName) : -1;
		const id = task.view.id;
		let handle: { hide(): void } | undefined;
		const component = new ArmTranscript({
			task: () => this.tasks.find((each) => each.view.id === id) ?? task,
			tab: named >= 0 ? named : Math.max(0, working),
			rows: () => this.host.rows(),
			now: () => this.host.now(),
			tick: () => this.tick,
			requestRender: () => this.host.requestRender(),
			close: () => {
				handle?.hide();
				this.transcript = undefined;
				this.host.focusEditor();
				this.host.requestRender();
			},
		});
		handle = this.host.showOverlay(component, { width: "100%", maxHeight: "100%", row: 0, col: 0 });
		this.transcript = { component, hide: () => handle?.hide() };
		this.host.requestRender();
	}

	dispose(): void {
		this.stopClock?.();
		this.stopClock = undefined;
		this.transcript?.hide();
		this.transcript = undefined;
		if (this.detaching && this.tasks.length > 0) {
			const note = detachNote(this.tasks);
			const write =
				this.options.afterExit ?? ((text: string) => process.once("exit", () => process.stdout.write(text)));
			write(note);
		}
	}

	private pendingKey(data: string): boolean {
		const pending = this.pending!;
		if (matchesKey(data, "escape")) {
			this.pending = undefined;
			this.host.requestRender();
			return true;
		}
		if (!pending.taskId && /^[1-9]$/u.test(data)) {
			const task = this.tasks[Number(data) - 1];
			if (task) {
				pending.taskId = task.view.id;
				if (pending.kind === "watch") return this.act(pending.kind, task.view);
				this.host.requestRender();
				return true;
			}
		}
		const task = pending.taskId ? this.tasks.find((each) => each.view.id === pending.taskId) : undefined;
		if (task && pending.kind === "stop") {
			if (data === "y" || data === "Y") return this.act("stop", task.view);
			if (data === "n" || data === "N" || matchesKey(data, "enter")) {
				this.pending = undefined;
				this.host.requestRender();
				return true;
			}
		}
		if (task && pending.kind === "watch" && matchesKey(data, "enter")) return this.act("watch", task.view);
		// Anything else was typing: the letter and this key go into the prompt, as written.
		this.pending = undefined;
		this.host.typeIntoEditor(pending.letter);
		this.host.typeIntoEditor(data);
		this.host.requestRender();
		return true;
	}

	private act(verb: "stop" | "watch", view: TaskView): boolean {
		this.pending = undefined;
		this.host.requestRender();
		void this.host.runTaskVerb(verb, taskRef(view));
		return true;
	}

	private taskLine(task: WorkedTask, width: number, now: number, offset: number, narrow: boolean): string {
		const { view } = task;
		const moving = task.arms.some((activity) => armState(activity, now).moving);
		const stalled =
			task.arms.length > 0 && task.arms.every((activity) => armState(activity, now).glyph === "stalled");
		const glyph = stalled
			? theme.fg("warning", STALLED_GLYPH)
			: moving
				? theme.fg("working", runningGlyph(this.tick, { offset }))
				: theme.fg("dim", "◇");
		const word =
			view.state === "needs-answer"
				? "Working · a question waits"
				: view.phase === "verifying"
					? "Verifying"
					: "Working";
		const elapsed = view.times.startedAt === undefined ? "" : elapsedSlot(now - view.times.startedAt).trimStart();
		const tokens = task.arms.reduce((sum, { arm }) => sum + (arm.tokens ?? 0), 0);
		const onPlan = task.arms.some(({ arm }) => arm.plan);
		const parts = [
			`${theme.bold(theme.fg("text", view.name))}  ${glyph} ${theme.fg("text", `${word}${elapsed ? `  ${elapsed}` : ""}`)}`,
			tokens > 0 ? theme.fg("muted", `${formatCount(tokens)} tok`) : "",
			theme.fg("muted", usageWords(task) ?? ""),
			!narrow && onPlan ? theme.fg("dim", `pauses at ${TASK_WINDOW_PCT}% of a window`) : "",
			narrow && task.arms.length > 0 && task !== this.tasks[0] ? theme.fg("dim", `${task.arms.length} agents`) : "",
		];
		return fitParts(parts, width);
	}

	private armBlock(activity: ArmActivity, width: number, now: number, offset: number, toolRows: number): string[] {
		const { arm } = activity;
		const tools = toolRows > 0 ? activity.tools.slice(-toolRows) : [];
		const earlier = activity.tools.length - tools.length;
		const header = fitParts(
			[
				`${theme.bold(theme.fg("text", arm.name))}${arm.model && arm.model !== "default" ? ` ${theme.fg("text", arm.model)}` : ""}`,
				theme.fg("muted", planWords(arm) ?? (arm.name === "relay" ? "Relay's own agent" : "")),
				theme.fg("muted", `sandbox ${arm.sandbox}`),
				arm.usage5hPct === undefined ? "" : theme.fg("muted", `${Math.round(arm.usage5hPct)}% of 5h`),
				earlier > 0 ? theme.fg("dim", `${earlier} earlier step${earlier === 1 ? "" : "s"} folded`) : "",
			],
			width,
		);
		const toolLines = tools.map((tool) =>
			cutTo(`${theme.fg("dim", "●")} ${theme.fg("text", toolText(tool))}`, width),
		);
		return [header, ...toolLines, this.liveLine(activity, width, now, offset)];
	}

	private liveLine(activity: ArmActivity, width: number, now: number, offset: number): string {
		const { arm } = activity;
		const state = armState(activity, now);
		const elapsed = armElapsed(activity, now);
		const colour = state.glyph === "stalled" ? "warning" : state.glyph === "proven" ? "success" : "text";
		const parts = [
			`${glyphOf(state, this.tick, offset)} ${theme.fg(colour, state.word)}${elapsed === undefined ? "" : ` ${theme.fg("muted", elapsedSlot(elapsed))}`}`,
			arm.step ? theme.fg("muted", `plan ${arm.step.index}/${arm.step.of} · ${arm.step.text}`) : "",
			arm.tokens === undefined ? "" : theme.fg("muted", `${counterSlot(arm.tokens)} tok`),
		];
		return fitParts(parts, width);
	}

	private armRow(activity: ArmActivity, width: number, now: number, offset: number): string {
		const { arm } = activity;
		const state = armState(activity, now);
		const elapsed = armElapsed(activity, now);
		const colour = state.glyph === "stalled" ? "warning" : state.glyph === "proven" ? "success" : "text";
		const head = `  ${theme.fg("muted", padTo(arm.name, 8))} ${glyphOf(state, this.tick, offset)} ${theme.fg(colour, padTo(state.word, 14))}${elapsed === undefined ? "" : theme.fg("muted", elapsedSlot(elapsed))}`;
		const last = activity.tools.at(-1);
		// Columns, each with its width; the last one shown is not padded, so a row never ends in spaces.
		const columns: Array<{ text: string; width: number; colour: "text" | "muted" }> = [];
		if (last) columns.push({ text: toolText(last), width: 36, colour: "text" });
		if (arm.step)
			columns.push({ text: `${arm.step.index}/${arm.step.of} · ${arm.step.text}`, width: 30, colour: "muted" });
		if (arm.tokens !== undefined)
			columns.push({ text: `${counterSlot(arm.tokens)} tok`, width: 10, colour: "muted" });
		const draw = (shown: typeof columns) =>
			[
				head,
				...shown.map((column, index) =>
					theme.fg(column.colour, index === shown.length - 1 ? column.text : padTo(column.text, column.width)),
				),
			].join("  ");
		// Columns drop from the right; the last one left takes the room there is and is cut there.
		while (columns.length > 1 && visibleWidth(draw(columns)) > width) columns.pop();
		return cutTo(draw(columns), width);
	}

	private keysLine(width: number): string {
		const pending = this.pending;
		const key = (label: string, verb: string) => `${theme.fg("muted", label)} ${theme.fg("dim", verb)}`;
		if (pending) {
			const task = pending.taskId ? this.tasks.find((each) => each.view.id === pending.taskId) : undefined;
			if (!task) {
				const choices = this.tasks.slice(0, 9).map((each, index) => key(String(index + 1), each.view.name));
				const ask = pending.kind === "stop" ? "Stop which task?" : "Watch which task?";
				return fitParts(
					[
						`${theme.fg("text", ask)}  ${choices.join("  ")}`,
						key("esc", "cancel"),
						theme.fg("dim", "or keep typing"),
					],
					width,
				);
			}
			if (pending.kind === "stop") {
				return fitParts(
					[
						`${theme.fg("text", `? Stop ${task.view.name}?`)}  ${key("y", "stop")}  ${key("N", "keep running")}`,
						theme.fg("dim", "each agent stops at the end of its turn and its branch is kept"),
						theme.fg("dim", "or keep typing"),
					],
					width,
				);
			}
			return fitParts(
				[
					`${theme.fg("text", `Watch ${task.view.name}?`)}  ${key("↵", "watch")}  ${key("esc", "cancel")}`,
					theme.fg("dim", "or keep typing"),
				],
				width,
			);
		}
		const keys = [key("s", "stop"), key("w", "watch"), key("ctrl+o", "transcript"), key("^D", "detach")].join("   ");
		return fitParts([keys, theme.fg("dim", "the agents keep running if you close this")], width);
	}

	/** One shared clock (M01), held only while something is worked. Reduced motion redraws once a second. */
	private syncClock(): void {
		if (this.tasks.length > 0 && !this.stopClock) {
			this.stopClock = motionClock.subscribe((tick) => {
				this.tick = tick.tick;
				if (tick.mode === "full" || tick.timers) this.host.requestRender();
			});
		} else if (this.tasks.length === 0 && this.stopClock) {
			this.stopClock();
			this.stopClock = undefined;
		}
	}
}

/** T11: what the shell is told after ^D while agents work. */
export function detachNote(tasks: readonly WorkedTask[]): string {
	const lines = tasks.map((task) => {
		const working = task.arms.filter((activity) => !activity.arm.ended).length;
		const agents = working === 1 ? "1 agent keeps" : `${working} agents keep`;
		// Short lines: this goes to the shell, which wraps (T23).
		return `Detached. ${task.view.name}: ${working > 0 ? agents : "Relay keeps"} running.\nRelay re-runs the proof itself when they say done.`;
	});
	const first = tasks[0];
	const follow = first
		? `${APP_NAME} status shows where it is · ${APP_NAME} watch ${taskRef(first.view)} follows it`
		: "";
	return `${[...lines, follow].filter(Boolean).join("\n")}\n`;
}

/** The part that puts the arm blocks in the live region, feeds them each board, and gives them their keys. */
export function armBlocksPart(options: ArmBlocksOptions = {}): ChatSurfacePart {
	return {
		id: "arm-blocks",
		install(surface: ChatSurface, host: ChatSurfaceHost) {
			// `w` opens the watch overlay (C-f) rather than printing the log.
			const blocks = new ArmBlocks(withOverlayVerbs(host), options);
			const stopBlock = surface.addLiveBlock({ id: "arm-blocks", order: 20, component: blocks });
			const stopBoard = surface.onBoard((board) => blocks.setBoard(board));
			const stopKeys = surface.addKeyHandler({
				id: "arm-blocks.keys",
				handle: (data, context) => blocks.handleKey(data, context),
			});
			return () => {
				stopKeys();
				stopBoard();
				stopBlock();
				blocks.dispose();
			};
		},
	};
}
