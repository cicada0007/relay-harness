/**
 * C04 · THE AGENTS RACING, AS ROWS IN THE CHAT (the canvas match, 30 Oct 2026). When a task of this repository starts
 * its agents, the chat gets one block, after everything said so far, that keeps itself live while they work; the chat
 * stays open under it, and anything asked meanwhile is answered below it:
 *
 *     ● Started 2 agents on this laptop, each in its own sandboxed copy of main · sandbox a / b · 09:14
 *
 *     │  codex  gpt-6.1-sol · your ChatGPT plan · sandbox a · 4% of 5h
 *     │ plan  4/6 · running the API tests for R1–R3
 *     │ ● Read src/api/upload.ts, src/lib/redis.ts, src/middleware/index.ts
 *     │ ● Write src/lib/ratelimit.ts  +36
 *     │   └  sliding window with INCR + EXPIRE on the shared client
 *     │ ⠙ Bash pnpm test tests/api  Running tests · 38s · the agent's own run; Relay runs your tests itself at the end
 *
 * - Each agent's bar and chip are its own colour (codex blue, claude amber). Its header is its model, whose plan, its
 *   sandbox and its share of the 5-hour window; then its plan step, its last `RACE_TOOL_ITEMS` reads, edits and
 *   commands (an edit's one-line reason under it), and what it is in the middle of, with one moving cell (M01).
 * - A command's own test result is the agent's claim: the live row says Relay runs the proof itself at the end.
 * - It is drawn on terminals of `RACE_BLOCK_ROWS` rows or more (C04, 140×44). On shorter ones the live region's rows
 *   say the same in less room (T08, `arm-blocks.ts`), so this draws nothing there.
 *
 * It reads only what the arm blocks hand it from the chat surface's board.
 */

import { execFileSync } from "node:child_process";
import { type Component, formatElapsed, runningGlyph, truncateToWidth, visibleWidth } from "@relay/tui";
import { planTaskRuleWords, windowShareShortWords } from "../../../core/plan-usage/words.js";
import { shortModelName } from "../onboarding-agents.js";
import { theme } from "../theme/theme.js";
import { type ArmActivity, racing, TASK_WINDOW_PCT, type WorkedTask } from "./arm-blocks.js";
import { detailsHintText, formatKeyText } from "./keybinding-hints.js";
import {
	type AgentItem,
	agentChip,
	agentColour,
	agentRows,
	editSize,
	isTestCommand,
	liveWord,
	noteText,
	pathList,
	planPhrase,
} from "./race-rows.js";

/** At this many rows and more (and `RACE_BLOCK_COLUMNS` columns), the race is drawn as blocks in the chat (C04). */
export const RACE_BLOCK_ROWS = 42;
export const RACE_BLOCK_COLUMNS = 100;
/** The reads, edits and commands each agent's block shows, its latest. */
export const RACE_TOOL_ITEMS = 3;

/** Whether the race is drawn as C04's blocks in the chat at this size, rather than T08's rows above the prompt. */
export function raceBlocksAt(columns: number, rows: number): boolean {
	return columns >= RACE_BLOCK_COLUMNS && rows >= RACE_BLOCK_ROWS;
}

export interface RaceBlockSource {
	/** The task as last read, while it is on the board. */
	task(): WorkedTask | undefined;
	now(): number;
	tick(): number;
	columns(): number;
	rows(): number;
	/** The branch the sandboxes copied ("main"), and the kind of machine ("laptop"). */
	base(): string | undefined;
	machine(): string;
	/**
	 * Added 31 Oct 2026 (canvas round 2): the repository's runnable snapshot as Understand last recorded it, for the
	 * Snapshot step (T08 "snap_9f2c · cached"). Unset or undefined: the step is left out.
	 */
	snapshot?(): { id: string; cached: boolean } | undefined;
	/** Added 31 Oct 2026 (same): true while ctrl+t has the task line unfolded into its steps (C04). */
	expanded?(): boolean;
}

/** "09:14", local time. */
export function clockAt(at: number): string {
	const date = new Date(at);
	return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

/** C04's first row: how many agents started, where, on which branch's copy, in which sandboxes, when. */
export function startedLine(task: WorkedTask, base: string | undefined, machine: string): string {
	const count = task.arms.length;
	// §6: the agents by their own names, never the sandbox's letter.
	const names = task.arms.map((activity) => activity.arm.name).join(" / ");
	const startedAt = task.view.times.startedAt;
	const words = `Started ${count} agent${count === 1 ? "" : "s"} on this ${machine}, ${count === 1 ? "in its" : "each in its"} own copy of `;
	const tail = [names, startedAt === undefined ? "" : clockAt(startedAt)].filter(Boolean).join(" · ");
	return `${theme.fg("success", "●")} ${theme.fg("text", words)}${theme.fg("text", base ?? "main")}${theme.fg("muted", ` · ${tail}`)}`;
}

/** The plan's rule, on a plan only (§6): "a task pauses at 25% of a 5-hour window". */
function windowWords(task: WorkedTask): string | undefined {
	if (!task.arms.some((activity) => activity.arm.plan)) return undefined;
	return planTaskRuleWords(TASK_WINDOW_PCT);
}

/** "R1–R4", "R1", or nothing before the requirements are known. */
export function requirementSpan(count: number): string | undefined {
	if (count <= 0) return undefined;
	return count === 1 ? "R1" : `R1–R${count}`;
}

/** "feature · hard · R1–R4": what Understand made of the task. */
function understoodWords(task: WorkedTask): string {
	const { view } = task;
	return [view.profile?.kind, view.profile?.difficulty, requirementSpan(view.requirements.length)]
		.filter(Boolean)
		.join(" · ");
}

/** "a, b and c". */
function andList(words: readonly string[]): string {
	if (words.length <= 1) return words.join("");
	return `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`;
}

/**
 * C04's folded task line, above the agents: "● Task upload-limits · feature · hard · R1–R4 · a task pauses at 25% of
 * a 5-hour window · Ctrl+T shows details".
 */
export function foldedTaskLine(task: WorkedTask): string {
	const window = windowWords(task);
	const tail = [understoodWords(task), window ?? "", detailsHintText(formatKeyText("ctrl+t"), false)]
		.filter(Boolean)
		.join(" · ");
	return `${theme.fg("success", "●")} ${theme.bold("Task")} ${theme.fg("text", task.view.name)}${theme.fg("muted", ` · ${tail}`)}`;
}

/** The steps' text column (T08: "● Understood    feature · …") and the column their quiet tail starts at. */
const STEP_LABEL_COLUMN = 16;
const STEP_TAIL_COLUMN = 64;

/**
 * T08's and T10's steps under the request: Understood, Snapshot, Route, Started. They are quiet dots: these are
 * finished steps, not Relay's checks. While every agent still works the Understood row offers "/why to expand" (T08);
 * once one has said it is done it doesn't (T10, T12).
 *
 * **Amendment, 1 Nov 2026 (design spec K18, decision 14).** T10, T11 and T12 draw these steps as green ticks once an
 * agent has said it is done. Green is only for Relay's own checks, so a finished setup step stays a quiet ●.
 */
export function stepRows(
	task: WorkedTask,
	options: { snapshot?: { id: string; cached: boolean } | undefined; machine: string; started?: boolean },
): string[] {
	const done = racing(task);
	// `follows`: the tail goes on after the text ("09:14 · gpt-6.1-sol and opus-5.5, as configured"); otherwise it
	// stands at its own column ("/why to expand").
	const row = (label: string, text: string, tail?: string, follows = false) => {
		const head = theme.fg("muted", `● ${label}`);
		const pad = " ".repeat(Math.max(1, STEP_LABEL_COLUMN - visibleWidth(`● ${label}`)));
		let line = `${head}${pad}${theme.fg("text", text)}`;
		if (tail) {
			const gap = follows ? 1 : Math.max(1, STEP_TAIL_COLUMN - STEP_LABEL_COLUMN - visibleWidth(text));
			line += `${" ".repeat(gap)}${theme.fg("muted", tail)}`;
		}
		return line;
	};
	const rows: string[] = [];
	const understood = understoodWords(task);
	if (understood) rows.push(row("Understood", understood, done ? undefined : "/why shows details"));
	if (options.snapshot) {
		// §2.3: the task's setup, never "snapshot" or its id.
		rows.push(row("Setup", `ready${options.snapshot.cached ? " · cached" : ""}`));
	}
	if (task.arms.length > 0) {
		const window = windowWords(task);
		const names = task.arms.map((activity) => activity.arm.name).join(" + ");
		// §6's rule, as every place says it: one share for the task, all its agents together.
		rows.push(row("Route", window ? `${names} · ${window}` : names));
	}
	if (options.started !== false && task.arms.length > 0) {
		const count = task.arms.length;
		const names = task.arms.map((activity) => activity.arm.name).join(", ");
		const startedAt = task.view.times.startedAt;
		const where = [
			`${count} agent${count === 1 ? "" : "s"}`,
			`${names} on this ${options.machine}`,
			startedAt === undefined ? "" : clockAt(startedAt),
		]
			.filter(Boolean)
			.join(" · ");
		const models = task.arms
			.map((activity) => activity.arm.model)
			.filter((model) => model && model !== "default")
			.map(shortModelName);
		rows.push(row("Started", where, models.length > 0 ? `· ${andList(models)}, as configured` : undefined, true));
	}
	return rows;
}

/** The C04 block. One per started task; `armBlocksPart` puts it in the chat. */
export class RaceBlock implements Component {
	private last: WorkedTask | undefined;

	constructor(private readonly source: RaceBlockSource) {}

	render(width: number): string[] {
		const task = this.source.task() ?? this.last;
		if (!task) return [];
		this.last = task;
		const snapshot = this.source.snapshot?.();
		const machine = this.source.machine();
		const lines = [""];
		if (!raceBlocksAt(this.source.columns(), this.source.rows())) {
			// T08, T10: the task's steps; its agents are the live region's rows.
			lines.push(...stepRows(task, { snapshot, machine }));
			return lines.map((line) => truncateToWidth(line, width, ""));
		}
		// C04: the task folded to one line (ctrl+t unfolds its steps), then the agents' blocks.
		lines.push(foldedTaskLine(task));
		if (this.source.expanded?.()) lines.push(...stepRows(task, { snapshot, machine, started: false }));
		if (task.arms.length === 0) return lines.map((line) => truncateToWidth(line, width, ""));
		const now = this.source.now();
		lines.push(startedLine(task, this.source.base(), machine));
		task.arms.forEach((activity, index) => {
			lines.push("", ...armBlockRows(activity, now, this.source.tick(), index + 1));
		});
		return lines.map((line) => truncateToWidth(line, width, ""));
	}

	invalidate(): void {}
}

/** One agent's rows: header, plan step, its latest reads, edits and commands, and what it is doing now. */
export function armBlockRows(activity: ArmActivity, now: number, tick: number, offset: number): string[] {
	const { arm } = activity;
	const colour = agentColour(arm.name);
	const bar = theme.fg(colour, "│");
	const header = [
		arm.model && arm.model !== "default" ? shortModelName(arm.model) : "",
		planPhrase(arm) ?? "",
		arm.usage5hPct === undefined ? "" : windowShareShortWords(arm.usage5hPct),
	]
		.filter(Boolean)
		.join(" · ");
	const rows = [`${bar} ${agentChip(arm.name)} ${theme.fg("muted", header)}`];
	if (arm.step) {
		rows.push(
			`${bar} ${theme.fg("muted", "plan")}  ${theme.fg("text", `${arm.step.index}/${arm.step.of} · ${arm.step.text}`)}`,
		);
	}
	const { items, live } = agentRows(activity.entries, arm.name);
	const tools = items.filter((item) => item.kind !== "think" && item.kind !== "plan").slice(-RACE_TOOL_ITEMS);
	for (const item of tools) rows.push(...toolRows(item, bar));
	if (!arm.ended) {
		const glyph = theme.fg(colour, runningGlyph(tick, { offset }));
		if (live?.kind === "think") {
			rows.push(
				`${bar} ${glyph} ${theme.fg("muted", `Thinking ${formatElapsed(now - live.at)} — "${live.text.replace(/\n/gu, " ")}"`)}`,
			);
		} else if (live?.kind === "tool") {
			const word = liveWord(live);
			const claim =
				live.verb === "Bash" && isTestCommand(live.target)
					? " · the agent's own run; Relay runs your tests itself at the end"
					: "";
			rows.push(
				`${bar} ${glyph} ${theme.bold(theme.fg("text", live.verb))} ${theme.fg("text", live.target)}  ${theme.fg("muted", `${word} · ${formatElapsed(now - live.at)}${claim}`)}`,
			);
		}
	}
	return rows;
}

/** One read, edit or command as C04's rows: "● Write src/lib/ratelimit.ts  +36", with an edit's reason under it. */
function toolRows(item: AgentItem, bar: string): string[] {
	const dot = theme.fg("success", "●");
	const verb = (word: string) => theme.bold(theme.fg("text", word));
	switch (item.kind) {
		case "read": {
			const { shown, more } = pathList(item.paths);
			const tail =
				more > 0
					? ` ${theme.fg("muted", `+${more}`)}`
					: item.lines !== undefined && item.paths.length === 1
						? `  ${theme.fg("muted", `${item.lines} lines`)}`
						: "";
			return [`${bar} ${dot} ${verb("Read")} ${theme.fg("text", shown)}${tail}`];
		}
		case "search": {
			const { shown, more } = pathList(item.paths, 1);
			const where = shown ? ` in ${shown}${more > 0 ? ` +${more}` : ""}` : "";
			const matches = item.matches === undefined ? "" : `  ${theme.fg("muted", `${item.matches} matches`)}`;
			return [`${bar} ${dot} ${verb("Grep")} ${theme.fg("text", `"${item.pattern}"${where}`)}${matches}`];
		}
		case "edit": {
			const size = editSize(item);
			const sizeText = [
				size.added ? theme.fg("success", size.added) : "",
				size.removed ? theme.fg("error", size.removed) : "",
			]
				.filter(Boolean)
				.join(" ");
			const rows = [
				`${bar} ${dot} ${verb(item.verb)} ${theme.fg("text", item.path)}${sizeText ? `  ${sizeText}` : ""}`,
			];
			if (item.note) rows.push(`${bar}   ${theme.fg("muted", "└  ")}${noteText(item.note)}`);
			return rows;
		}
		case "run": {
			const said = item.timedOut
				? "timed out"
				: item.summary
					? `${item.summary} · its own run, not Relay's check`
					: item.exitCode !== null && item.exitCode !== 0
						? `exit ${item.exitCode}`
						: "";
			return [
				`${bar} ${dot} ${verb("Bash")} ${theme.fg("text", item.command)}${said ? `  ${theme.fg("muted", said)}` : ""}`,
			];
		}
		default:
			return [];
	}
}

/** The branch the chat's folder is on, read once ("main"). */
export function baseBranchOf(cwd: string): string | undefined {
	try {
		const branch = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
			cwd,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
			timeout: 2000,
		}).trim();
		return branch && branch !== "HEAD" ? branch : undefined;
	} catch {
		return undefined;
	}
}

let machineWord: string | undefined;

/** "laptop" on a Mac with a battery, else "machine" (C04 "on this laptop", T08 "on this machine"). */
export function machineKind(): string {
	if (machineWord) return machineWord;
	machineWord = "machine";
	if (process.platform === "darwin") {
		try {
			const out = execFileSync("pmset", ["-g", "batt"], {
				encoding: "utf8",
				stdio: ["ignore", "pipe", "ignore"],
				timeout: 2000,
			});
			if (/InternalBattery/u.test(out)) machineWord = "laptop";
		} catch {
			// No pmset: a machine.
		}
	}
	return machineWord;
}
