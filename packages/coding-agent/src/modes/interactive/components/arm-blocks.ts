/**
 * THE AGENTS WHILE THEY WORK, ABOVE THE PROMPT (C04, T08, T10, T11, P2; wave 2 C-c, rebuilt to match the canvas on
 * 30 Oct 2026). While a task of this repository is worked, the chat stays open and shows its agents:
 *
 * - **C04, tall terminals** (`raceBlocksAt`: 100 columns and 42 rows or more): each agent is a block in the chat
 *   (`race-block.ts`), and above the prompt one line per task:
 *
 *       ⠹ Working on upload-limits · 2 agents 4m 12s · Claude 5% · codex 4% of 5h · esc to interrupt
 *
 * - **T08, shorter ones**: the task's line, one row per agent (its status word, the tool it is on, its plan step, its
 *   tokens), and the keys:
 *
 *       upload-limits  ⠹ Working 4m 12s · 79.4k tok · Claude 9% · Codex 6% of 5h · esc to interrupt · pauses at 25% of a window
 *         codex          ⠙ Editing         Edit src/middleware/rateLimit.ts  +57 −2    3/6 · adding the limiter middleware      38.4k tok
 *       s stop an agent   w watch   ctrl+o full transcript   ^D detach · agents keep running if you close this
 *
 *   Once an agent says it is done (T10, T11), the rows compare the agents' work instead: detail, change, files, usage.
 *
 * - **Where the lines come from.** The task's `TaskView` (D-104) and its own log (E1, `TaskBoard.logs`), latest attempt
 *   only, folded by `race-rows.ts`. An agent's own test count is its claim, never Relay's proof, and says so.
 * - **Motion (M01).** One shared clock (`motionClock`); one moving cell per working agent and one per task. Reduced or
 *   off motion draws ● and still counts. A stalled agent (M02) shows ◌ and never moves.
 * - **Keys, on an empty prompt only** (letters typed into a sentence stay the sentence's):
 *   - `s` or esc asks T10's question, "Stop which agent?": ↑↓ choose, y stops it (interrupted like esc, its current
 *     tool call finishes, its work committed to `relay/<task>-<agent>`; the others keep running), N or ↵ keeps it,
 *     esc cancels. Any other key after `s` was typing, and goes into the prompt as written ("so what…").
 *   - `w` then ↵ opens the task's log, full screen (T09). Any other key after `w` was typing ("what does…").
 *   - `ctrl+o` opens one agent's transcript, full screen (C05, `arm-transcript.ts`).
 *   - `^D` (P2): the first puts the walk-away card in the chat (`walk-away.ts`) and the chat stays open; the second
 *     leaves, and the shell is told the agents keep running and how you will hear (T11, decision 11: bell for now).
 * - It fits the live region (`LIVE_REGION_MAX_ROWS`).
 * - **The canvas stack's wiring (30 Oct 2026).** While Home is live at the end of the chat (T04, T23), Home's Running
 *   section is the only one drawn: these rows, and their keys, wait until something follows Home. Tasks already worked
 *   when the chat opened get no race block (Home has them), so Home stays live. T10's question row ("? Stop claude?
 *   y stop   N keep running   esc cancel") stands in the prompt's place between two rules, through `replacePrompt`.
 *
 * It reads only the chat surface's board; it never reads the queue itself.
 */

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { queueDirFor, resolveRepoIdentity, type TaskLogEntry } from "@relay/supervisor";
import {
	type Component,
	formatCount,
	formatElapsed,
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
import { APP_NAME, getAgentDir } from "../../../config.js";
import { RUNNABLE_FILE } from "../../../core/meta/understand/snapshot.js";
import { taskEventsOfLog } from "../../../core/tasks/log.js";
import { reduceTaskEvents } from "../../../core/tasks/reduce.js";
import type { ArmView, PlanProvider, TaskView } from "../../../core/tasks/view.js";
import { theme } from "../theme/theme.js";
import { ArmTranscript } from "./arm-transcript.js";
import { rule } from "./card-frame.js";
import { type ChatSurface, type ChatSurfaceHost, type ChatSurfacePart, LIVE_REGION_MAX_ROWS } from "./chat-surface.js";
import { withOverlayVerbs } from "./overlays-part.js";
import { baseBranchOf, machineKind, RaceBlock, raceBlocksAt } from "./race-block.js";
import { type AgentItem, agentRows, editSize, isTestFile, liveWord, pathList, providerWord } from "./race-rows.js";
import { WalkAwayCard } from "./walk-away.js";
import { walkAwayProjection } from "./walk-away-projection.js";

export const TASK_WINDOW_PCT = 25;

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

/**
 * The agent that parked the task's question (C06): it waits on the person, so it is not working. Its name when the
 * question says it, else the task's only agent still going. Spec 1 Nov 2026 (Foundations §3): needs your answer is
 * static, never a spinner or "Working".
 */
export function askerOf(view: TaskView): string | undefined {
	if (view.state !== "needs-answer") return undefined;
	if (view.question?.arm) return view.question.arm;
	const going = view.arms.filter((arm) => !arm.ended);
	return going.length === 1 ? going[0]?.name : undefined;
}

/** True while this agent waits on the person's answer. */
export function isParked(view: TaskView, arm: ArmView): boolean {
	return !arm.ended && askerOf(view) === arm.name;
}

/** Relay checks the task's attempts and no agent is still working on it: the verifying card's moment (C07, T12). */
export function relayChecking(view: TaskView): boolean {
	return (
		view.phase === "verifying" &&
		view.arms.length > 0 &&
		view.arms.every(
			(arm) =>
				arm.ended !== undefined ||
				arm.phase === "said-done" ||
				arm.phase === "verifying" ||
				(arm.checks?.length ?? 0) > 0,
		)
	);
}

/** The tasks being worked on a board, newest start first: running, or with a question while others keep going. */
export function workedTasks(board: TaskBoard | undefined): WorkedTask[] {
	if (!board) return [];
	return board.views
		.filter(
			(view) =>
				view.state === "running" ||
				(view.state === "needs-answer" && view.arms.some((arm) => !arm.ended && !isParked(view, arm))),
		)
		.sort((left, right) => (right.times.startedAt ?? 0) - (left.times.startedAt ?? 0))
		.map((view) => workedTaskOf(view, board.logs?.[view.id]));
}

const PLAN_WORDS: Record<PlanProvider, string> = { claude: "your Claude plan", codex: "your ChatGPT plan" };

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

function cutTo(text: string, width: number): string {
	if (width <= 0) return "";
	return visibleWidth(text) <= width ? text : truncateToWidth(text, width, "…");
}

function padTo(text: string, width: number): string {
	const cut = cutTo(text, width);
	return cut + " ".repeat(Math.max(0, width - visibleWidth(cut)));
}

/** Each provider's share of its 5-hour window this task used, Claude first as the canvas writes it: [["claude", 5], ["codex", 4]]. */
function providerShares(task: WorkedTask): Array<[PlanProvider, number]> {
	const byProvider = new Map<PlanProvider, number>();
	for (const { arm } of task.arms) {
		if (arm.plan && arm.usage5hPct !== undefined) {
			byProvider.set(arm.plan.provider, (byProvider.get(arm.plan.provider) ?? 0) + arm.usage5hPct);
		}
	}
	const order: PlanProvider[] = ["claude", "codex"];
	return [...byProvider].sort((left, right) => order.indexOf(left[0]) - order.indexOf(right[0]));
}

/** An agent has said it is done, is being verified, or ended: the rows compare the agents' work (T10, T11). */
export function racing(task: WorkedTask): boolean {
	return task.arms.some(
		({ arm }) => arm.ended !== undefined || arm.phase === "said-done" || arm.phase === "verifying",
	);
}

/** T08's column widths: the agent's name, its state word, its tool and its plan step. */
const NAME_COLUMN = 15;
const WORD_COLUMN = 16;
const TOOL_COLUMN = 44;
const PLAN_COLUMN = 41;
/** T10's: the state word, the detail (with the rule in `detailWidth`), the change and the files. */
const RACE_WORD_COLUMN = 11;
const DETAIL_COLUMN = 70;
const CHANGE_COLUMN = 9;
const FILES_COLUMN = 10;

/** T10: the detail column is 70 wide, or a detail that comes within four of it keeps two spaces after it. */
function detailWidth(length: number): number {
	return DETAIL_COLUMN - length >= 4 ? DETAIL_COLUMN : length + 2;
}

/**
 * The state word in its column: padded to `column`, or, when it is longer, whole and followed by two spaces. A state
 * word is never cut: "◌ no output for 1m30s" cut to "no output …" says nothing (T04, T08; design spec 1 Nov 2026).
 */
export function wordCell(word: string, column: number): string {
	const width = visibleWidth(word);
	return width < column ? word + " ".repeat(column - width) : `${word}  `;
}

/** What an agent is doing, as T08 and T10 word it, with whether its cell moves. */
export function rowState(activity: ArmActivity, now: number): { word: string; moving: boolean; stalled: boolean } {
	const { arm } = activity;
	const state = armState(activity, now);
	if (state.glyph === "stalled") return { word: state.word, moving: false, stalled: true };
	if (arm.ended) return { word: state.word, moving: false, stalled: false };
	// Relay checking its commit (said done, checks running): "Verifying", whole, in the 11-cell column (T04 "⠹
	// Verifying", T10 "⠧ Verifying  said done · not verified yet · Relay checking a clean copy", T12).
	if (
		state.word.startsWith("Verifying") ||
		arm.phase === "verifying" ||
		(arm.phase === "said-done" && state.glyph === "spinner")
	) {
		return { word: "Verifying", moving: true, stalled: false };
	}
	if (arm.phase === "said-done") return { word: state.word, moving: false, stalled: false };
	const { live } = agentRows(activity.entries, arm.name);
	return { word: liveWord(live), moving: true, stalled: false };
}

/** The tool an agent is on (or last finished), with its size: "Edit src/middleware/rateLimit.ts  +57 −2". */
function toolColumn(activity: ArmActivity): { tool: string; size: string } | undefined {
	const { items, live } = agentRows(activity.entries, activity.arm.name);
	const edits = items.filter((item): item is Extract<AgentItem, { kind: "edit" }> => item.kind === "edit");
	const sized = (path: string) => {
		const edit = edits.filter((each) => each.path === path).at(-1);
		if (!edit) return "";
		const size = editSize(edit);
		return [size.added, size.removed].filter(Boolean).join(" ");
	};
	if (live?.kind === "tool") return { tool: `${live.verb} ${live.target}`, size: sized(live.target) };
	const last = items.filter((item) => item.kind !== "think" && item.kind !== "plan").at(-1);
	if (!last) return undefined;
	if (last.kind === "edit") return { tool: `${last.verb} ${last.path}`, size: sized(last.path) };
	if (last.kind === "run") return { tool: `Bash ${last.command}`, size: "" };
	// Foundations §8: the targets, then "+N" for the rest; never a bare count, never the rest dropped.
	if (last.kind === "read") {
		const { shown, more } = pathList(last.paths);
		return { tool: `Read ${shown}${more > 0 ? ` +${more}` : ""}`, size: "" };
	}
	if (last.kind === "search") return { tool: `Grep "${last.pattern}"`, size: "" };
	return undefined;
}

/** T10's stop picker: which agent, and the question under it. */
interface Picking {
	taskId: string;
	/** The agents it offers, working ones first; `selected` indexes it. */
	arms: string[];
	selected: number;
}

/** What `s` or `w` is waiting on. */
type Pending = { kind: "stop"; letter: string } | { kind: "watch"; letter: string; taskId?: string };

export interface ArmBlocksOptions {
	/** Where the detach note goes once the chat has closed. By default the shell, after the chat's own last words. */
	afterExit?: (text: string) => void;
	/** Opens the C05 transcript; by default `ArmTranscript` over the whole terminal. */
	openTranscript?: (task: WorkedTask, arm: string | undefined) => void;
	/** Puts P2's walk-away card in the chat on the first ^D; by default `WalkAwayCard`. */
	walkAway?: () => Component;
	/** The branch the agents' copies come from, and the kind of machine, for C04's started line. */
	base?: () => string | undefined;
	machine?: () => string;
	/** True while another block shows these tasks (Home live at the end of the chat, T04/T23): draw nothing then. */
	hidden?: () => boolean;
	/** Added 31 Oct 2026 (canvas round 2): the repository's runnable snapshot, for the race block's Snapshot step. */
	snapshot?: () => { id: string; cached: boolean } | undefined;
}

/** T10's question row in the prompt's place: the question between two rules, as the canvas draws it. */
export class StopQuestionPrompt implements Component {
	focused = false;

	constructor(private readonly name: () => string | undefined) {}

	render(width: number): string[] {
		const name = this.name();
		if (!name) return [];
		return [rule(width), truncateToWidth(stopQuestion(name), width, ""), rule(width)];
	}

	/** Its keys are the arm blocks' (they see every key first); nothing else reaches it. */
	handleInput(_data: string): void {}

	invalidate(): void {}
}

/** The live arm blocks. One per chat; `armBlocksPart` puts it in the live region and gives it its keys. */
export class ArmBlocks implements Component {
	private tasks: WorkedTask[] = [];
	private tick = 0;
	private stopClock: (() => void) | undefined;
	private pending: Pending | undefined;
	private picking: Picking | undefined;
	private transcriptShown = false;
	/** P2: the first ^D put the walk-away card in the chat; the next one leaves. */
	private walkedAway = false;
	private detaching = false;
	/** The race blocks put in the chat (C04), by task id. */
	private readonly raced = new Set<string>();
	/** False until the first board: tasks worked when the chat opened are Home's to show. */
	private started = false;
	/** T10's question, while it stands in the prompt's place. */
	private question: StopQuestionPrompt | undefined;
	/**
	 * Tasks already worked when the chat opened: Home has them, until the person says something in the chat. Then
	 * their race blocks go in first, above what was said (C04: the agents, then "› while that runs — …").
	 */
	private readonly deferred = new Set<string>();
	/** C04's ctrl+t: the race blocks' task lines unfolded into their steps. */
	private expanded = false;
	/**
	 * Tasks Relay was already verifying when the chat opened. Any other task Relay verifies has the verifying card in
	 * the chat (`task-cards.ts`), with its own live line, so its agents' lines go (C07, T12: one line per task).
	 */
	private readonly verifyingAtOpen = new Set<string>();

	constructor(
		private readonly host: ChatSurfaceHost,
		private readonly options: ArmBlocksOptions = {},
	) {}

	setBoard(board: TaskBoard | undefined): void {
		if (!this.started && board) {
			for (const view of board.views) if (relayChecking(view)) this.verifyingAtOpen.add(view.id);
		}
		this.tasks = workedTasks(board).filter(
			(task) => this.verifyingAtOpen.has(task.view.id) || !relayChecking(task.view),
		);
		if (this.picking && !this.tasks.some((task) => task.view.id === this.picking?.taskId)) this.picking = undefined;
		if (this.tasks.length === 0) {
			this.pending = undefined;
			this.picking = undefined;
		}
		const first = !this.started;
		if (board) this.started = true;
		for (const task of this.tasks) {
			// Already worked when the chat opened: Home's Running section has it (T04), so no block after Home.
			if (first && board) {
				this.raced.add(task.view.id);
				this.deferred.add(task.view.id);
			} else this.raceBlockFor(task);
		}
		this.syncQuestion();
		this.syncClock();
		this.host.requestRender();
	}

	/** True while Home shows these tasks and nothing of this block's is open. */
	private hidden(): boolean {
		return !this.picking && !this.pending && (this.options.hidden?.() ?? false);
	}

	/** T10: the question stands in the prompt's place while the picker is open, and gives it back after. */
	private syncQuestion(): void {
		const replace = this.host.replacePrompt;
		if (!replace) return;
		if (this.picking && !this.question) {
			if (this.host.promptReplacement?.() !== undefined) return;
			this.question = new StopQuestionPrompt(() => {
				const picking = this.picking;
				return picking ? picking.arms[picking.selected] : undefined;
			});
			replace.call(this.host, this.question);
			return;
		}
		if (!this.picking && this.question) {
			const question = this.question;
			this.question = undefined;
			const now = this.host.promptReplacement?.();
			if (now === undefined || now === question) replace.call(this.host, undefined);
		}
	}

	worked(): WorkedTask[] {
		return this.tasks;
	}

	pendingKind(): "stop" | "watch" | undefined {
		return this.picking ? "stop" : this.pending?.kind;
	}

	transcriptOpen(): boolean {
		return this.transcriptShown;
	}

	/** True after the first ^D: the walk-away card is in the chat and the next ^D leaves (P2). */
	awayShown(): boolean {
		return this.walkedAway;
	}

	render(width: number): string[] {
		const tasks = this.tasks;
		if (tasks.length === 0 || this.walkedAway || this.hidden()) return [];
		const now = this.host.now();
		// The blank row above is dropped while T10's question needs the room.
		const lines: string[] = this.picking ? [] : [""];
		if (raceBlocksAt(this.host.columns(), this.host.rows())) {
			// C04: the agents are in the chat; above the prompt, one line per task.
			tasks.forEach((task, index) => {
				lines.push(this.workingLine(task, width, now, index * 7 + 1));
			});
		} else {
			// T08, T10: the task's line, then one row per agent.
			tasks.forEach((task, index) => {
				if (index > 0) lines.push("");
				lines.push(this.taskLine(task, width, now, index * 7 + 1), "");
				task.arms.forEach((activity, armIndex) => {
					lines.push(this.armRow(task, activity, width, now, armIndex * 3));
				});
			});
		}
		const picker = this.pickerRows(width, now);
		if (picker.length > 0) lines.push("", ...picker);
		else if (!raceBlocksAt(this.host.columns(), this.host.rows())) lines.push("", this.keysLine(width));
		return lines.slice(0, LIVE_REGION_MAX_ROWS).map((line) => truncateToWidth(line, width, ""));
	}

	invalidate(): void {}

	/** Told each key before the prompt is (`ChatKeyHandler`). True when it took the key. */
	handleKey(data: string, context: { editorFocused: boolean; editorEmpty: boolean; streaming: boolean }): boolean {
		if (this.tasks.length === 0 || this.transcriptShown) return false;
		if (this.picking) return this.pickingKey(data);
		if (matchesKey(data, "enter") && context.editorFocused && !context.editorEmpty) {
			// Something said while agents work: their blocks go in above it (never taken: the prompt sends it).
			if (!this.host.editorText().trimStart().startsWith("/")) this.raceDeferred();
			return false;
		}
		if (matchesKey(data, "ctrl+t") && this.raced.size > this.deferred.size && !this.hidden()) {
			if (!raceBlocksAt(this.host.columns(), this.host.rows())) return false;
			// C04 "(ctrl+t to expand)": the task lines unfold into their steps, and fold again.
			this.expanded = !this.expanded;
			this.host.requestRender();
			return true;
		}
		if (this.hidden()) return false;
		if (this.pending) return this.pendingKey(data);
		if (matchesKey(data, "ctrl+d")) {
			if (!context.editorEmpty) return false;
			if (!this.walkedAway) {
				// P2: the first ^D says what happens if you leave; the chat stays open.
				this.walkedAway = true;
				const card = this.options.walkAway?.();
				if (card) this.host.appendToChat(card);
				this.host.requestRender();
				return true;
			}
			// T11: the second leaves; the shell is told the agents keep going.
			this.detaching = true;
			return false;
		}
		if (matchesKey(data, "ctrl+o")) {
			if (!context.editorFocused || context.streaming) return false;
			this.openTranscript();
			return true;
		}
		if (!context.editorEmpty) return false;
		if (matchesKey(data, "escape") && !context.streaming) {
			// C04, T08 "esc to interrupt": Relay interrupts an agent only as T10 says, after asking which.
			return this.startPicking();
		}
		if (data === "s") {
			this.pending = { kind: "stop", letter: data };
			if (this.startPicking()) return true;
			this.pending = undefined;
			return false;
		}
		if (data === "w") {
			const only = this.tasks.length === 1 ? this.tasks[0]?.view.id : undefined;
			this.pending = { kind: "watch", letter: data, ...(only ? { taskId: only } : {}) };
			this.host.requestRender();
			return true;
		}
		return false;
	}

	/** Opens one agent's transcript (C05) over the whole terminal; Esc closes it. */
	openTranscript(taskId?: string, armName?: string): void {
		const task = this.tasks.find((each) => each.view.id === (taskId ?? this.tasks[0]?.view.id));
		if (!task) return;
		if (this.options.openTranscript) {
			this.options.openTranscript(task, armName);
			return;
		}
		// The agent still at work (C05 opens on claude while codex waits for its proof), else any not ended. **Amendment,
		// 31 Oct 2026 (round 2b):** one with something to show first: an agent that has written nothing yet (stalled, no
		// output) would open on an empty screen, so the transcript opens on one that has, and ← → still reach the other.
		const open = (activity: ArmActivity) => !activity.arm.ended;
		const busy = (activity: ArmActivity) => open(activity) && !saidDone(activity);
		const shows = (activity: ArmActivity) => {
			const { items, live } = agentRows(activity.entries, activity.arm.name);
			// A plan step is the block's, not a transcript row (C05 draws calls, results and thinking).
			return items.some((item) => item.kind !== "plan") || live !== undefined;
		};
		const first = (...tests: ((activity: ArmActivity) => boolean)[]) =>
			tests.map((test) => task.arms.findIndex(test)).find((index) => index >= 0) ?? -1;
		const working = first(
			(activity) => busy(activity) && shows(activity),
			(activity) => open(activity) && shows(activity),
			busy,
			open,
		);
		const named = armName ? task.arms.findIndex((activity) => activity.arm.name === armName) : -1;
		const id = task.view.id;
		const view = new ArmTranscript({
			host: this.host,
			task: () => this.tasks.find((each) => each.view.id === id) ?? task,
			tab: named >= 0 ? named : Math.max(0, working),
			tick: () => this.tick,
			onClose: () => {
				this.transcriptShown = false;
			},
		});
		view.open();
		this.transcriptShown = true;
		this.host.requestRender();
	}

	dispose(): void {
		this.stopClock?.();
		this.stopClock = undefined;
		if (this.detaching && this.tasks.length > 0) {
			detachNoteGiven = true;
			const note = detachNote(this.tasks);
			const write =
				this.options.afterExit ?? ((text: string) => process.once("exit", () => process.stdout.write(text)));
			write(note);
		}
	}

	/** The race blocks of the tasks Home had, put in the chat now (see `deferred`). */
	private raceDeferred(): void {
		for (const id of this.deferred) {
			const task = this.tasks.find((each) => each.view.id === id);
			if (!task) continue;
			this.raced.delete(id);
			this.raceBlockFor(task);
		}
		this.deferred.clear();
	}

	/** C04: the race's block, put in the chat once per task while it is worked. */
	private raceBlockFor(task: WorkedTask): void {
		if (this.raced.has(task.view.id)) return;
		this.raced.add(task.view.id);
		const id = task.view.id;
		const block = new RaceBlock({
			task: () => this.tasks.find((each) => each.view.id === id),
			now: () => this.host.now(),
			tick: () => this.tick,
			columns: () => this.host.columns(),
			rows: () => this.host.rows(),
			base: () => this.options.base?.(),
			machine: () => this.options.machine?.() ?? "machine",
			snapshot: () => this.options.snapshot?.(),
			expanded: () => this.expanded,
		});
		this.host.appendToChat(block);
	}

	/**
	 * T10's question for one task, asked from elsewhere (the watch view's `/stop`, T09): the chat shows it with `arm`
	 * chosen. False when the task is not worked here or none of its agents can be stopped.
	 */
	askStop(taskId: string, arm?: string): boolean {
		if (this.picking) return false;
		this.pending = undefined;
		return this.startPicking(taskId, arm);
	}

	/** `s` or esc: T10's question, which agent to stop. False when nothing could be stopped. */
	private startPicking(taskId?: string, chosen?: string): boolean {
		const task = taskId ? this.tasks.find((each) => each.view.id === taskId) : this.tasks[0];
		if (!task) return false;
		const arms = task.arms.filter((activity) => !activity.arm.ended);
		if (arms.length === 0) return false;
		// Working agents first: the one a person most likely means.
		const ordered = [...arms].sort((left, right) => Number(saidDone(left)) - Number(saidDone(right)));
		const names = ordered.map((activity) => activity.arm.name);
		this.picking = { taskId: task.view.id, arms: names, selected: Math.max(0, chosen ? names.indexOf(chosen) : 0) };
		this.pickedAt = this.host.now();
		this.syncQuestion();
		this.host.requestRender();
		return true;
	}

	/** When T10's question was last asked (`prompt-answers.ts`: the newest question takes a typed answer). */
	pickedAt = 0;

	/** True while T10's "Stop claude? y stop   N keep running   esc cancel" asks. */
	askingStop(): boolean {
		return this.picking !== undefined;
	}

	/** A typed answer to T10's question ("yes", "no"): its key, as if pressed. */
	answerStop(key: string): void {
		if (this.picking) this.pickingKey(key);
	}

	private pickingKey(data: string): boolean {
		const picking = this.picking!;
		const close = () => {
			this.picking = undefined;
			this.pending = undefined;
			this.syncQuestion();
			this.host.requestRender();
			return true;
		};
		if (matchesKey(data, "escape")) return close();
		if (matchesKey(data, "up")) {
			picking.selected = (picking.selected + picking.arms.length - 1) % picking.arms.length;
			this.host.requestRender();
			return true;
		}
		if (matchesKey(data, "down") || matchesKey(data, "tab")) {
			picking.selected = (picking.selected + 1) % picking.arms.length;
			this.host.requestRender();
			return true;
		}
		const task = this.tasks.find((each) => each.view.id === picking.taskId);
		const arm = picking.arms[picking.selected];
		if ((data === "y" || data === "Y") && task && arm) {
			close();
			void this.host.runTaskVerb("stop", `${taskRef(task.view)} ${arm}`);
			return true;
		}
		if (data === "n" || data === "N" || matchesKey(data, "enter")) return close();
		// Anything else was typing ("so what…"): the letter that opened it and this key go into the prompt.
		const letter = this.pending?.letter;
		close();
		if (letter) {
			this.host.typeIntoEditor(letter);
			this.host.typeIntoEditor(data);
			return true;
		}
		return false;
	}

	private pendingKey(data: string): boolean {
		const pending = this.pending!;
		if (matchesKey(data, "escape")) {
			this.pending = undefined;
			this.host.requestRender();
			return true;
		}
		if (pending.kind === "watch" && !pending.taskId && /^[1-9]$/u.test(data)) {
			const task = this.tasks[Number(data) - 1];
			if (task) return this.watch(task.view);
		}
		const task =
			pending.kind === "watch" && pending.taskId
				? this.tasks.find((each) => each.view.id === pending.taskId)
				: undefined;
		if (task && matchesKey(data, "enter")) return this.watch(task.view);
		// Anything else was typing: the letter and this key go into the prompt, as written.
		this.pending = undefined;
		this.host.typeIntoEditor(pending.letter);
		this.host.typeIntoEditor(data);
		this.host.requestRender();
		return true;
	}

	private watch(view: TaskView): boolean {
		this.pending = undefined;
		this.host.requestRender();
		void this.host.runTaskVerb("watch", taskRef(view));
		return true;
	}

	/** C04's line above the prompt: "⠹ Working on upload-limits · 2 agents 4m 12s · Claude 5% · codex 4% of 5h · esc to interrupt". */
	private workingLine(task: WorkedTask, width: number, now: number, offset: number): string {
		const { view } = task;
		const count =
			task.arms.filter((activity) => !activity.arm.ended && !isParked(view, activity.arm)).length ||
			task.arms.length;
		const glyph = runningGlyph(this.tick, { offset });
		const elapsed = view.times.startedAt === undefined ? "" : formatElapsed(now - view.times.startedAt);
		const shares = providerShares(task);
		const usage =
			shares.length === 0
				? ""
				: `${shares.map(([provider, pct]) => `${provider === "claude" ? "Claude" : "codex"} ${Math.round(pct)}%`).join(" · ")} of 5h`;
		const head = theme.fg("working", `${glyph} Working on ${view.name} · ${count} agent${count === 1 ? "" : "s"}`);
		const tail = [elapsed, usage, "esc to interrupt"].filter(Boolean).join(" · ");
		return cutTo(`${head} ${theme.fg("muted", tail)}`, width);
	}

	/** T08's and T10's task line: "upload-limits  ⠹ Working 4m 12s · 79.4k tok · Claude 9% · Codex 6% of 5h · …". */
	private taskLine(task: WorkedTask, width: number, now: number, offset: number): string {
		const { view } = task;
		const stalled =
			task.arms.length > 0 && task.arms.every((activity) => armState(activity, now).glyph === "stalled");
		const glyph = stalled
			? theme.fg("warning", STALLED_GLYPH)
			: theme.fg("text", runningGlyph(this.tick, { offset }));
		const elapsed = view.times.startedAt === undefined ? "" : ` ${formatElapsed(now - view.times.startedAt)}`;
		const word = view.state === "needs-answer" ? "Working · a question waits" : "Working";
		const shares = providerShares(task).map(([provider, pct]) => `${providerWord(provider)} ${Math.round(pct)}%`);
		const parts: string[] = [];
		if (racing(task)) {
			parts.push(`${task.arms.length} agent${task.arms.length === 1 ? "" : "s"}`);
			if (shares.length > 0) parts.push(shares.join(" · "));
		} else {
			const tokens = task.arms.reduce((sum, { arm }) => sum + (arm.tokens ?? 0), 0);
			if (tokens > 0) parts.push(`${formatCount(tokens)} tok`);
			if (shares.length > 0) parts.push(`${shares.join(" · ")} of 5h`);
			parts.push("esc to interrupt");
			if (task.arms.some(({ arm }) => arm.plan)) parts.push(`pauses at ${TASK_WINDOW_PCT}% of a window`);
		}
		const head = `${theme.bold(theme.fg("text", view.name))}  ${glyph} ${theme.fg("text", `${word}${elapsed}`)}`;
		let tail = parts;
		while (tail.length > 0 && visibleWidth(`${head} · ${tail.join(" · ")}`) > width) tail = tail.slice(0, -1);
		return cutTo(tail.length > 0 ? `${head} ${theme.fg("muted", `· ${tail.join(" · ")}`)}` : head, width);
	}

	/** One agent's row: T08 (what it does, its plan step, its tokens) or T10 (its detail, change, files and usage). */
	private armRow(task: WorkedTask, activity: ArmActivity, width: number, now: number, offset: number): string {
		const { arm } = activity;
		if (isParked(task.view, arm)) {
			// C06, T08: the asker is static and loud, its question in quotes; the others keep going.
			const asked = task.view.question?.text;
			return cutTo(
				`${theme.fg("text", `  ${padTo(arm.name, NAME_COLUMN)}`)}${theme.bold(theme.fg("warning", "?"))} ${theme.fg("warning", "needs your answer")}${asked ? ` ${theme.fg("text", `"${asked}"`)}` : ""}`,
				width,
			);
		}
		const state = rowState(activity, now);
		const glyph = state.stalled
			? theme.fg("warning", STALLED_GLYPH)
			: state.moving
				? runningGlyph(this.tick, { offset })
				: arm.ended?.proven
					? theme.fg("success", "✓")
					: "◇";
		const name = `  ${padTo(arm.name, NAME_COLUMN)}`;
		if (racing(task)) {
			const doneish = arm.phase === "said-done" || arm.phase === "verifying";
			const tool = toolColumn(activity);
			const step = arm.step ? `${arm.step.index}/${arm.step.of} · ${arm.step.text}` : "";
			const detailText = doneish
				? "said done · not verified yet · Relay checking a clean copy"
				: [step, tool?.tool].filter(Boolean).join(" · ");
			const detail = doneish
				? theme.fg("muted", detailText)
				: `${theme.fg("text", step)}${tool ? theme.fg("muted", `${step ? " · " : ""}${tool.tool}`) : ""}`;
			const change = arm.change
				? [`+${arm.change.added}`, arm.change.removed ? `−${arm.change.removed}` : ""].filter(Boolean).join(" ")
				: "";
			const files = arm.change ? `${arm.change.files} file${arm.change.files === 1 ? "" : "s"}` : "";
			const usage = arm.usage5hPct === undefined ? "" : `${providerWord(arm.name)} ${Math.round(arm.usage5hPct)}%`;
			const pad = " ".repeat(Math.max(0, detailWidth(visibleWidth(detailText)) - visibleWidth(detailText)));
			const tail = [padTo(change, CHANGE_COLUMN), padTo(files, FILES_COLUMN), usage].join("");
			return cutTo(
				// A longer word ("no output for 14m20s", M02) keeps its whole self rather than being cut to the column.
				`${theme.fg("text", name)}${glyph}${(state.stalled ? (text: string) => theme.fg("warning", text) : (text: string) => theme.fg("text", text))(` ${wordCell(state.word, RACE_WORD_COLUMN)}`)}${detail}${pad}${theme.fg("text", tail.trimEnd())}`,
				width,
			);
		}
		const tool = toolColumn(activity);
		const toolText = tool ? `${tool.tool}${tool.size ? `  ${tool.size}` : ""}` : "";
		const step = arm.step ? `${arm.step.index}/${arm.step.of} · ${arm.step.text}` : "";
		const tokens = arm.tokens === undefined ? "" : `${formatCount(arm.tokens)} tok`;
		const head = `${name}${glyph} ${wordCell(state.word, WORD_COLUMN)}`;
		// Columns drop from the right as the row narrows: tokens, then the plan step (T23).
		const columns = [
			{ text: toolText, width: TOOL_COLUMN, colour: "text" as const },
			{ text: step, width: PLAN_COLUMN, colour: "muted" as const },
			{ text: tokens, width: 0, colour: "muted" as const },
		].filter((column) => column.text);
		const draw = (shown: typeof columns) =>
			`${theme.fg("text", head)}${shown
				.map((column, index) =>
					theme.fg(
						column.colour,
						index === shown.length - 1 || column.width === 0 ? column.text : padTo(column.text, column.width),
					),
				)
				.join("")}`;
		let shown = columns;
		while (shown.length > 1 && visibleWidth(draw(shown)) > width) shown = shown.slice(0, -1);
		return cutTo(draw(shown), width);
	}

	/** T10's rows while `s` asks which agent to stop. */
	private pickerRows(width: number, now: number): string[] {
		const picking = this.picking;
		if (picking) {
			const task = this.tasks.find((each) => each.view.id === picking.taskId);
			if (!task) return [];
			const options = picking.arms.map((name) => task.arms.find((activity) => activity.arm.name === name)!);
			const rows = options.map((activity) => `${padTo(activity.arm.name, NAME_COLUMN)}${stopWords(activity)}`);
			const wide = Math.max(...rows.map((row) => visibleWidth(row))) + 9;
			const lines = [theme.bold(theme.fg("text", "Stop which agent?"))];
			rows.forEach((row, index) => {
				lines.push(
					index === picking.selected
						? theme.bg("selectedBg", theme.fg("text", padTo(`› ${row}`, Math.min(width, wide))))
						: theme.fg("text", `  ${row}`),
				);
			});
			const chosen = options[picking.selected];
			if (chosen) {
				const name = chosen.arm.name;
				const others = task.arms.filter((activity) => activity.arm.name !== name && !activity.arm.ended);
				const elapsed = task.view.times.startedAt === undefined ? 0 : now - task.view.times.startedAt;
				const snapshot = `snap_${chosen.arm.sandbox}_${snapClock(elapsed)}`;
				lines.push(
					"",
					theme.fg(
						"muted",
						`Stopping is clean: Relay interrupts ${name} like esc, lets the current tool call finish, then commits to relay/${task.view.name}-${name}.`,
					),
					`${theme.fg("muted", `Kept: sandbox ${chosen.arm.sandbox}'s snapshot (${snapshot}), the transcript and the log. `)}${theme.fg("text", `/resume ${name}`)}${theme.fg("muted", ` picks up from exactly there.${others.length > 0 ? ` ${others.map((each) => each.arm.name).join(" and ")} ${others.length === 1 ? "keeps" : "keep"} running.` : ""}`)}`,
				);
				// In the prompt's place when the chat has one (T10); else the block's last row.
				if (!this.question) lines.push(stopQuestion(name));
			}
			return lines.map((line) => cutTo(line, width));
		}
		const pending = this.pending;
		if (pending?.kind === "watch") {
			const task = pending.taskId ? this.tasks.find((each) => each.view.id === pending.taskId) : undefined;
			const key = (label: string, verb: string) => `${theme.fg("text", label)} ${theme.fg("muted", verb)}`;
			if (!task) {
				const choices = this.tasks.slice(0, 9).map((each, index) => key(String(index + 1), each.view.name));
				return [
					cutTo(
						`${theme.fg("text", "Watch which task?")}  ${choices.join("  ")}   ${key("esc", "cancel")}`,
						width,
					),
				];
			}
			return [cutTo(`${key("enter", `watch ${task.view.name}`)}   ${theme.fg("muted", "or keep typing")}`, width)];
		}
		return [];
	}

	/** T08's keys row. */
	private keysLine(width: number): string {
		return cutTo(
			theme.fg(
				"muted",
				"s stop an agent   w watch   ctrl+o full transcript   ^D detach · agents keep running if you close this",
			),
			width,
		);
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

/** An agent said it is done, or is being verified. */
function saidDone(activity: ArmActivity): boolean {
	return activity.arm.phase === "said-done" || activity.arm.phase === "verifying";
}

/** "0720": minutes and seconds into the task, for the snapshot's name. */
function snapClock(ms: number): string {
	const total = Math.max(0, Math.floor(ms / 1000));
	return `${String(Math.floor(total / 60)).padStart(2, "0")}${String(total % 60).padStart(2, "0")}`;
}

/** T10's option words: "Claude 12% used · writing tests · 2 files changed · 13% left of its 25% budget". */
export function stopWords(activity: ArmActivity): string {
	const { arm } = activity;
	const used = arm.usage5hPct === undefined ? undefined : Math.round(arm.usage5hPct);
	const parts: string[] = [];
	if (used !== undefined) parts.push(`${providerWord(arm.name)} ${used}% used`);
	if (saidDone(activity)) {
		parts.push("said done · not verified yet · Relay's check is running");
		return parts.join(" · ");
	}
	const { items, live } = agentRows(activity.entries, arm.name);
	const lastEdit = [...items].reverse().find((item) => item.kind === "edit");
	const target = live?.kind === "tool" ? live.target : lastEdit?.kind === "edit" ? lastEdit.path : undefined;
	const doing = target && isTestFile(target) ? "writing tests" : liveWord(live).toLowerCase();
	parts.push(doing);
	if (arm.change) parts.push(`${arm.change.files} file${arm.change.files === 1 ? "" : "s"} changed`);
	if (used !== undefined && arm.plan)
		parts.push(`${Math.max(0, TASK_WINDOW_PCT - used)}% left of its ${TASK_WINDOW_PCT}% budget`);
	return parts.join(" · ");
}

/** T10's question row: "? Stop claude?   y stop   N keep running   esc cancel". */
export function stopQuestion(name: string): string {
	const key = (label: string, verb: string) => `${theme.bold(theme.fg("text", label))} ${theme.fg("muted", verb)}`;
	return `${theme.bold(theme.fg("text", `? Stop ${name}?`))}   ${key("y", "stop")}   ${key("N", "keep running")}   ${key("esc", "cancel")}`;
}

let detachNoteGiven = false;

/**
 * Whether the chat closing now has T11's "Detached. …" note to give (the second ^D while agents work). The chat then
 * says nothing more on its way out: M04's "relay closed · N agents running" is the ctrl+c ladder's words, not ^D's.
 */
export function detachNoteGivenOnExit(): boolean {
	return detachNoteGiven;
}

/** T11: what the shell is told after the second ^D while agents work. */
export function detachNote(tasks: readonly WorkedTask[]): string {
	const working = tasks.reduce((sum, task) => sum + task.arms.filter((activity) => !activity.arm.ended).length, 0);
	const who = working <= 1 ? "The agent keeps" : working === 2 ? "Both agents keep" : `All ${working} agents keep`;
	const lines = [
		theme.fg("muted", "^D"),
		theme.fg(
			"text",
			`Detached. ${who} running on this machine, even if you close this terminal. Leave it plugged in; ${APP_NAME === "relay" ? "Relay" : APP_NAME} keeps it awake.`,
		),
		// Decision 11: bell (and the desktop notice) until phone push exists.
		theme.fg(
			"muted",
			"You'll hear only when a task needs your answer, is proven, stops, or hits a limit: bell and desktop, naming the task and agent.",
		),
	];
	return `${lines.join("\n")}\n`;
}

/** The chat's T10 question, while the chat's arm blocks are installed (one chat per process). */
let stopAsker: ((taskId: string, arm?: string) => boolean) | undefined;

/**
 * Asks T10's "Stop which agent?" in the chat for a task, with `arm` chosen (the watch view's `/stop`, T09). False when
 * no chat is open or the task has no agent to stop; the caller then asks its own way.
 */
export function askStopInChat(taskId: string, arm?: string): boolean {
	return stopAsker?.(taskId, arm) ?? false;
}

/** The part that puts the arm blocks in the live region, feeds them each board, and gives them their keys. */
export function armBlocksPart(options: ArmBlocksOptions = {}): ChatSurfacePart {
	return {
		id: "arm-blocks",
		install(surface: ChatSurface, host: ChatSurfaceHost) {
			let base: string | undefined | null = null;
			let snapshot: { id: string; cached: boolean } | undefined;
			void readRunnableSnapshot(host.cwd()).then((read) => {
				snapshot = read;
				if (read) host.requestRender();
			});
			const blocks = new ArmBlocks(withOverlayVerbs(host), {
				snapshot: () => snapshot,
				base: () => {
					if (base === null) base = baseBranchOf(host.cwd());
					return base;
				},
				machine: machineKind,
				walkAway: () => new WalkAwayCard({ host, projection: () => walkAwayProjection(host.board(), host.now()) }),
				hidden: () => surface.homeShowing(),
				...options,
			});
			const stopBlock = surface.addLiveBlock({ id: "arm-blocks", order: 20, component: blocks });
			const asker = (taskId: string, arm?: string) => blocks.askStop(taskId, arm);
			stopAsker = asker;
			const stopBoard = surface.onBoard((board) => blocks.setBoard(board));
			const stopKeys = surface.addKeyHandler({
				id: "arm-blocks.keys",
				handle: (data, context) => blocks.handleKey(data, context),
			});
			// T10's question answers to "yes" and "no" typed into the prompt, and the "es" of a "yes" whose y stopped
			// the agent is not typed after it (1 Nov 2026, `prompt-answers.ts`).
			const stopPrompt = surface.addPrompt({
				id: "arm-blocks.stop",
				asking: () => blocks.askingStop(),
				askedAt: () => blocks.pickedAt,
				keys: () => [
					{ key: "y", yes: true, words: ["stop"] },
					{ key: "N", no: true, words: ["keep"] },
				],
				answer: (key) => blocks.answerStop(key),
				state: () => String(blocks.askingStop()),
			});
			return () => {
				stopPrompt();
				if (stopAsker === asker) stopAsker = undefined;
				stopKeys();
				stopBoard();
				stopBlock();
				blocks.dispose();
			};
		},
	};
}

/**
 * The repository's runnable snapshot as Understand last recorded it (`runnable.json` in the queue's folder): the race
 * block's Snapshot step, "snap_9f2c · cached". Undefined outside a repository or before Understand made one.
 */
export async function readRunnableSnapshot(cwd: string): Promise<{ id: string; cached: boolean } | undefined> {
	try {
		const repo = await resolveRepoIdentity(cwd);
		const queueDir = queueDirFor(join(getAgentDir(), "supervisor"), repo);
		const record = JSON.parse(await readFile(join(queueDir, RUNNABLE_FILE), "utf8")) as { snapshotId?: unknown };
		return typeof record.snapshotId === "string" && record.snapshotId
			? { id: record.snapshotId, cached: true }
			: undefined;
	} catch {
		return undefined;
	}
}
