/**
 * C05 · INSIDE ONE AGENT (ctrl+o; rebuilt full screen to match the canvas, decision 12, 30 Oct 2026). One agent's own
 * transcript for this attempt, from the task's log (E1), over the whole terminal:
 *
 *      claude  opus-5.5, no fallback · your Claude plan · sandbox b · 6m 40s · 7% of 5h · pauses at 25% of 5h   │⠸ codex ││ ⠦ claude│ │○ proof│
 *     ────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
 *     ● Edit(src/lib/ratelimit.ts)
 *       └  Updated src/lib/ratelimit.ts with 41 additions
 *         1 + import { redis } from './redis'
 *           … 33 more lines · Ctrl+O shows details
 *     ◇ Thinking
 *       The existing suite still passes. …
 *     ⠦ Write(tests/api/upload.limit.test.ts) Writing · 31 lines so far · 6m 40s · esc to interrupt
 *     ────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
 *      scriptonia ⎇ main · 2 need you · keys go to claude · ctrl+] then d detach · ctrl+] then b board      claude 5h 41% …
 *      claude: enter queues to the end of this turn (no mid-turn steer)  │  codex: enter steer at the next tool call · …
 *
 * - **Tabs**: the task's agents in start order, then "proof" (Relay's own lines: its checks on a clean copy, its
 *   verdicts). ← → or tab move between them. The newest line is at the bottom, as in the agent's own screen.
 * - **Keys go to the agent** (M06): typing writes to it; enter sends, as its harness allows (claude: queued to the end of
 *   its turn, no mid-turn steer; codex: a steer at its next tool call, tab to queue it after the turn). Esc interrupts
 *   it, only after asking (T10's question, y or N). `ctrl+o` unfolds every edit. `ctrl+]` then `d` goes back to the
 *   chat, `b` to the board, `n` to the next agent, `s` stops it, `l` the task's log (T09).
 * - Edits show their hunk (the log keeps up to `TASK_LOG_HUNK_LINES`), at most `FOLDED_HUNK_LINES` until unfolded.
 */

import type { TaskLogEntry, TaskLogHunk } from "@relay/supervisor";
import { formatElapsed, matchesKey, runningGlyph, truncateToWidth, visibleWidth } from "@relay/tui";
import { taskRef } from "../../../cli/task-words.js";
import { planTaskRuleShortWords, windowShareShortWords } from "../../../core/plan-usage/words.js";
import { shortModelName } from "../onboarding-agents.js";
import { theme } from "../theme/theme.js";
import type { ArmActivity, WorkedTask } from "./arm-blocks.js";
import type { ChatSurfaceHost } from "./chat-surface.js";
import { FullView, type LeaderAction, repoWords, statusRow } from "./full-view.js";
import { detailsHintText, formatKeyText } from "./keybinding-hints.js";
import { printableOf } from "./overlay-frame.js";
import { chatOverlayPorts } from "./overlay-ports.js";
import { type AgentItem, agentChip, agentColour, agentRows, liveWord, planPhrase } from "./race-rows.js";
import { taskCounts } from "./status-line.js";
import { hunkTotal } from "./watch-overlay.js";

/** An edit's hunk shows this many lines until ctrl+o unfolds it. */
export const FOLDED_HUNK_LINES = 8;
/** Decision 4: a task may use this much of a 5-hour window, then it pauses. */
const WINDOW_PCT = 25;
/** The tabs keep this many columns free at the right edge. */
const TAB_MARGIN = 5;

/** What each harness does with words sent while it works (M04: never interrupt to fake a steer). */
export function steerWords(name: string): string | undefined {
	if (name === "claude") return "enter queues to the end of this turn (no mid-turn steer)";
	if (name === "codex") return "enter steer at the next tool call · tab queue after this turn";
	if (name === "relay") return "enter steer at the next tool call";
	return undefined;
}

export interface ArmTranscriptOptions {
	host: ChatSurfaceHost;
	/** The task as last read; the view follows it as the board changes. */
	task: () => WorkedTask;
	/** The tab to open on: an index into the task's agents. */
	tab: number;
	/** The shared clock's tick, for the moving cells. */
	tick: () => number;
	onClose?: () => void;
	/** Sends a person's words to the agent (tests give their own). */
	send?: (text: string) => Promise<unknown>;
}

/** The rows of a hunk: "  " then, on the line's own background, its number, its sign and its code. */
export function hunkRows(hunk: TaskLogHunk, width: number, limit: number): { rows: string[]; more: number } {
	let oldLine = hunk.start;
	let newLine = hunk.start;
	const rows: string[] = [];
	for (const line of hunk.lines.slice(0, limit)) {
		const sign = line[0] ?? " ";
		const code = line.slice(1);
		const number = sign === "-" ? oldLine++ : newLine++;
		if (sign === " ") oldLine++;
		if (sign === "+") {
			// an added line has no old number
		}
		const bg = sign === "+" ? "toolDiffAddedBg" : sign === "-" ? "toolDiffRemovedBg" : "toolPanelBg";
		const colour = sign === "+" ? "success" : sign === "-" ? "error" : "text";
		const inner = `${theme.fg("dim", String(number).padStart(3))} ${theme.fg(colour, sign)} ${theme.fg(colour, code)}`;
		rows.push(`  ${theme.bg(bg, padRow(inner, width - 2))}`);
	}
	return { rows, more: Math.max(0, hunk.lines.length - limit) };
}

function padRow(text: string, width: number): string {
	const cut = visibleWidth(text) > width ? truncateToWidth(text, width, "") : text;
	return cut + " ".repeat(Math.max(0, width - visibleWidth(cut)));
}

/** "PASS tests/api/upload.test.ts (14 tests) 2.1s", the word coloured by what it says. */
function outputText(output: string): string {
	const match = output.match(/^(PASS|FAIL|ok|✓|✗)(\s+)(\S+)(.*)$/u);
	if (!match) return theme.fg("muted", output);
	const [, word = "", space = "", path = "", rest = ""] = match;
	const good = word === "PASS" || word === "ok" || word === "✓";
	return `${theme.fg(good ? "success" : "error", word)}${space}${theme.fg("text", path)}${theme.fg("muted", rest)}`;
}

export class ArmTranscript extends FullView {
	private tab: number;
	private unfolded = false;
	private draft = "";
	private asking = false;
	private readonly options: ArmTranscriptOptions;

	constructor(options: ArmTranscriptOptions) {
		super(options.host);
		this.options = options;
		this.tab = options.tab;
	}

	/** The tab open now: an agent's index, or the agents' count for proof. */
	selected(): number {
		return this.tab;
	}

	protected closing(): void {
		this.options.onClose?.();
	}

	private activity(): ArmActivity | undefined {
		return this.options.task().arms[this.tab];
	}

	protected top(width: number): string[] {
		const task = this.options.task();
		const tick = this.options.tick();
		const tabs = task.arms.map((activity, index) => {
			const name = activity.arm.name;
			const glyph = activity.arm.ended
				? activity.arm.ended.proven
					? theme.fg("success", "✓")
					: theme.fg("dim", "·")
				: theme.fg(agentColour(name), runningGlyph(tick, { offset: index * 3 }));
			const on = index === this.tab;
			const inner = on ? ` ${glyph} ${theme.fg("text", name)}` : `${glyph} ${theme.fg("muted", name)} `;
			return { inner, size: visibleWidth(inner), colour: on ? agentColour(name) : ("borderMuted" as const) };
		});
		const proven = task.view.state === "proven";
		const proofInner = `${proven ? theme.fg("success", "✓") : theme.fg("muted", "○")} ${theme.fg(this.tab === task.arms.length ? "text" : "muted", "proof")}`;
		const proof = {
			inner: proofInner,
			size: visibleWidth(proofInner),
			colour: this.tab === task.arms.length ? ("text" as const) : ("borderMuted" as const),
		};
		const box = (tab: { inner: string; size: number; colour: Parameters<typeof theme.fg>[0] }) => ({
			top: theme.fg(tab.colour, `╭${"─".repeat(tab.size)}╮`),
			mid: `${theme.fg(tab.colour, "│")}${tab.inner}${theme.fg(tab.colour, "│")}`,
			bottom: theme.fg(tab.colour, `╰${"─".repeat(tab.size)}╯`),
		});
		const boxes = tabs.map(box);
		const last = box(proof);
		const strip = {
			top: `${boxes.map((each) => each.top).join("")} ${last.top}`,
			mid: `${boxes.map((each) => each.mid).join("")} ${last.mid}`,
			bottom: `${boxes.map((each) => each.bottom).join("")} ${last.bottom}`,
		};
		const stripWidth = visibleWidth(strip.top);
		const left = Math.max(0, width - TAB_MARGIN - stripWidth);
		const header = this.header(task, left - 2);
		return [
			`${" ".repeat(left)}${strip.top}`,
			`${padRow(header, left)}${strip.mid}`,
			`${" ".repeat(left)}${strip.bottom}`,
			theme.fg("dim", "─".repeat(width)),
		];
	}

	/** " claude  opus-5.5, no fallback · your Claude plan · sandbox b · 6m 40s · 7% of 5h · pauses at 25% of 5h". */
	private header(task: WorkedTask, room: number): string {
		const activity = this.activity();
		if (!activity) {
			return `${theme.bold(theme.fg("text", " proof "))} ${theme.fg("muted", `Relay's own checks of ${task.view.name}, on a clean copy`)}`;
		}
		const { arm } = activity;
		const elapsed =
			arm.ended?.durationMs ?? (activity.startedAt === undefined ? undefined : this.host.now() - activity.startedAt);
		const words = [
			arm.model && arm.model !== "default" ? `${shortModelName(arm.model)}, no fallback` : "",
			planPhrase(arm) ?? "",
			`sandbox ${arm.sandbox}`,
			elapsed === undefined ? "" : formatElapsed(elapsed),
			arm.usage5hPct === undefined
				? ""
				: `${windowShareShortWords(arm.usage5hPct)}${arm.plan ? ` · ${planTaskRuleShortWords(WINDOW_PCT)}` : ""}`,
		].filter(Boolean);
		return truncateToWidth(`${agentChip(arm.name)} ${theme.fg("muted", words.join(" · "))}`, Math.max(10, room), "…");
	}

	protected body(width: number, height: number): string[] {
		const task = this.options.task();
		const activity = this.activity();
		const rows: string[] = [];
		if (!activity) {
			for (const entry of task.relay) rows.push(...proofRows(entry));
		} else {
			const { items, live } = agentRows(activity.entries, activity.arm.name);
			for (const item of items) {
				const drawn = this.itemRows(item, width, activity.arm.name);
				if (drawn.length > 0) rows.push(...drawn, "");
			}
			if (this.asking) rows.push(this.question(activity.arm.name));
			else if (this.draft)
				rows.push(`${theme.fg("text", "›")} ${theme.fg("text", this.draft)}${theme.inverse(" ")}`);
			else if (live && !activity.arm.ended) rows.push(this.liveRow(activity, live));
			else if (rows.at(-1) === "") rows.pop();
		}
		// The newest at the bottom, as the agent's own screen has it.
		const shown = rows.slice(-height);
		return [...Array.from({ length: Math.max(0, height - shown.length) }, () => ""), ...shown];
	}

	private itemRows(item: AgentItem, width: number, name: string): string[] {
		const dot = theme.fg("success", "●");
		const call = (verb: string, target: string) =>
			`${dot} ${theme.bold(theme.fg("text", verb))}${theme.fg("text", `(${target})`)}`;
		const result = (text: string) => `  ${theme.fg("muted", "└  ")}${text}`;
		switch (item.kind) {
			case "edit": {
				const added = item.added ?? 0;
				const removed = item.removed ?? 0;
				const said =
					item.verb === "Write"
						? `Wrote ${added} lines to ${item.path}`
						: item.verb === "Delete"
							? `Deleted ${item.path}`
							: `Updated ${item.path} with ${[
									added > 0 || removed === 0 ? `${added} addition${added === 1 ? "" : "s"}` : "",
									removed > 0 ? `${removed} removal${removed === 1 ? "" : "s"}` : "",
								]
									.filter(Boolean)
									.join(" and ")}`;
				const rows = [call(item.verb, item.path), result(theme.fg("muted", said))];
				if (item.hunk) {
					const limit = this.unfolded ? item.hunk.lines.length : FOLDED_HUNK_LINES;
					const hunk = hunkRows(item.hunk, width, limit);
					rows.push(...hunk.rows);
					const total = hunkTotal(item.hunk, added + removed);
					const more = total - Math.min(limit, item.hunk.lines.length);
					if (more > 0 && !this.unfolded) {
						const words = `    ${theme.fg("dim", `… ${more} more lines · ${detailsHintText(formatKeyText("ctrl+o"), false)}`)}`;
						rows.push(`  ${theme.bg("toolPanelBg", padRow(words, width - 2))}`);
					}
				}
				return rows;
			}
			case "run":
				return [
					call("Bash", item.command),
					result(
						item.output
							? outputText(item.output)
							: theme.fg(
									"muted",
									item.timedOut
										? "timed out"
										: item.exitCode === null
											? "no exit code"
											: `exit ${item.exitCode}`,
								),
					),
				];
			case "read":
				return [
					call("Read", item.paths.join(", ")),
					...(item.lines === undefined ? [] : [result(theme.fg("muted", `Read ${item.lines} lines`))]),
				];
			case "search":
				return [
					call("Grep", `"${item.pattern}"${item.paths.length ? ` in ${item.paths.join(", ")}` : ""}`),
					...(item.matches === undefined ? [] : [result(theme.fg("muted", `${item.matches} matches`))]),
				];
			case "think":
				return [
					`${theme.fg(agentColour(name), "◇")} ${theme.fg("muted", "Thinking")}`,
					...item.text.split("\n").map((line) => `  ${theme.fg("muted", line)}`),
				];
			default:
				return [];
		}
	}

	/** "⠦ Write(tests/api/upload.limit.test.ts) Writing · 31 lines so far · 6m 40s · esc to interrupt". */
	private liveRow(activity: ArmActivity, live: NonNullable<ReturnType<typeof agentRows>["live"]>): string {
		const glyph = theme.fg(
			agentColour(activity.arm.name),
			runningGlyph(this.options.tick(), { offset: this.tab * 3 }),
		);
		const elapsed = activity.startedAt === undefined ? undefined : this.host.now() - activity.startedAt;
		if (live.kind === "think") {
			return `${glyph} ${theme.fg("muted", `Thinking ${formatElapsed(this.host.now() - live.at)} · esc to interrupt`)}`;
		}
		const words = [
			liveWord(live),
			live.lines === undefined ? "" : `${live.lines} lines so far`,
			elapsed === undefined ? "" : formatElapsed(elapsed),
			"esc to interrupt",
		].filter(Boolean);
		return `${glyph} ${theme.bold(theme.fg("text", live.verb))}${theme.fg("text", `(${live.target})`)} ${theme.fg("muted", words.join(" · "))}`;
	}

	private question(name: string): string {
		const key = (label: string, verb: string) => `${theme.bold(theme.fg("text", label))} ${theme.fg("muted", verb)}`;
		return `${theme.bold(theme.fg("text", `? Stop ${name}?`))}   ${key("y", "stop")}   ${key("N", "keep running")}`;
	}

	protected bottom(width: number): string[] {
		const task = this.options.task();
		const activity = this.activity();
		const { repo, branch } = repoWords(this.host);
		const board = this.host.board();
		const needYou = board ? taskCounts(board.views).needYou : 0;
		const name = activity?.arm.name;
		const left = [
			` ${theme.fg("text", repo)}${branch ? theme.fg("muted", ` ⎇ ${branch}`) : ""}`,
			// K17: the count is hidden at 0.
			needYou > 0 ? theme.fg("warning", `${needYou} ${needYou === 1 ? "needs" : "need"} you`) : "",
			name ? theme.fg("text", `keys go to ${name}`) : "",
			theme.fg("muted", "ctrl+] then d detach"),
			theme.fg("muted", "ctrl+] then b board"),
		]
			.filter(Boolean)
			.join(theme.fg("muted", " · "));
		// The agent the keys go to first, then the others.
		const steers = [...task.arms]
			.sort((left, right) => Number(right.arm.name === name) - Number(left.arm.name === name))
			.map((each) => {
				const words = steerWords(each.arm.name);
				return words
					? `${theme.bold(theme.fg(agentColour(each.arm.name), `${each.arm.name}:`))} ${theme.fg("muted", words)}`
					: "";
			})
			.filter(Boolean)
			.join(theme.fg("muted", "  │  "));
		return [theme.fg("dim", "─".repeat(width)), statusRow(this.host, left, width), steers ? ` ${steers}` : ""];
	}

	protected key(data: string): boolean {
		const task = this.options.task();
		const activity = this.activity();
		if (this.asking) {
			this.asking = false;
			if ((data === "y" || data === "Y") && activity) {
				void this.host.runTaskVerb("stop", `${taskRef(task.view)} ${activity.arm.name}`);
			}
			return true;
		}
		if (matchesKey(data, "ctrl+o")) {
			this.unfolded = !this.unfolded;
			return true;
		}
		if (matchesKey(data, "left") || matchesKey(data, "right") || (matchesKey(data, "tab") && !this.draft)) {
			const count = task.arms.length + 1;
			this.tab = (this.tab + (matchesKey(data, "left") ? count - 1 : 1)) % count;
			return true;
		}
		if (!activity) return false;
		if (matchesKey(data, "escape")) {
			if (this.draft) {
				this.draft = "";
				return true;
			}
			if (activity.arm.ended) return false;
			this.asking = true;
			return true;
		}
		if (matchesKey(data, "enter") || matchesKey(data, "tab")) {
			const text = this.draft.trim();
			if (!text) return true;
			this.draft = "";
			// Both reach the agent the one way its harness allows: at its next tool call, or once its turn ends.
			const send = this.options.send ?? ((words: string) => chatOverlayPorts(this.host).send(task.view, words));
			void send(text).catch((error: unknown) =>
				this.host.showStatus(error instanceof Error ? error.message : String(error)),
			);
			this.host.showStatus(
				`Sent to ${activity.arm.name}: ${steerWords(activity.arm.name) ?? "at the end of its turn"}`,
			);
			return true;
		}
		if (matchesKey(data, "backspace")) {
			this.draft = [...this.draft].slice(0, -1).join("");
			return true;
		}
		const typed = printableOf(data);
		if (typed !== undefined) {
			this.draft += typed;
			return true;
		}
		return false;
	}

	protected leader(action: LeaderAction): void {
		const task = this.options.task();
		if (action === "next") {
			this.tab = (this.tab + 1) % Math.max(1, task.arms.length);
			return;
		}
		if (action === "stop") {
			if (this.activity()) this.asking = true;
			return;
		}
		if (action === "log") {
			this.close();
			void this.host.runTaskVerb("watch", taskRef(task.view));
			return;
		}
		super.leader(action);
	}
}

/** Relay's own lines, on the proof tab: its checks on a clean copy (the only green there is), verdicts and states. */
function proofRows(entry: TaskLogEntry): string[] {
	const about = entry.about ? `${entry.about} · ` : "";
	switch (entry.kind) {
		case "check": {
			const mark =
				entry.passed === true
					? theme.fg("success", "✓")
					: entry.passed === false
						? theme.fg("error", "✗")
						: theme.fg("muted", "○");
			return [
				`${mark} ${theme.fg("text", `${about}${entry.name}`)}${entry.detail ? theme.fg("muted", ` · ${entry.detail}`) : ""}`,
			];
		}
		case "verdict":
			return [
				entry.verdict === "proven"
					? `${theme.fg("success", "✓")} ${theme.fg("text", `${about}proven${entry.level ? ` ${entry.level}` : ""}${entry.requirements ? ` · ${entry.requirements}` : ""}`)}`
					: `${theme.fg("error", "✗")} ${theme.fg("text", `${about}proof failed${entry.failed?.length ? ` · ${entry.failed.join(", ")}` : ""}`)}`,
			];
		case "run":
			return entry.clean
				? [
						`${theme.fg("muted", "●")} ${theme.fg("text", `Check ${entry.command}`)}${theme.fg("muted", ` · exit ${entry.exitCode ?? "?"}${entry.summary ? ` · ${entry.summary}` : ""}`)}`,
					]
				: [];
		case "said":
			return [
				`${theme.fg("muted", "◇")} ${theme.fg("text", `${entry.actor} said done`)}${theme.fg("muted", " · not verified yet · Relay checks it on a clean copy")}`,
			];
		case "state":
			return [
				theme.fg(
					"muted",
					`${entry.state}${entry.phase ? ` · ${entry.phase}` : ""}${entry.reason ? ` · ${entry.reason}` : ""}`,
				),
			];
		default:
			return [];
	}
}
