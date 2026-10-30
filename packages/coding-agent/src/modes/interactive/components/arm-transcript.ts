/**
 * ONE AGENT'S TRANSCRIPT (C05, ctrl+o; wave 2 C-c, 30 Oct 2026). An overlay over the chat, closed with Esc, with what
 * one agent did on this attempt, from the task's own log (E1):
 *
 *     claude opus-5.5 · your Claude plan · sandbox b · 6m 40s · 7% of 5h (pauses at 25%)
 *
 *     ⠸ codex   ⠦ claude   ○ proof
 *
 *     ● Edit(src/lib/ratelimit.ts)
 *       └  +41 −0
 *     ● Bash(pnpm test tests/api/upload.test.ts)
 *       └  14 passed · its own run; Relay re-runs the proof itself at the end
 *     ◇ Said done · not verified yet · 2 files +63 −0
 *
 *     tab next   ↑↓ scroll   esc back to the chat
 *
 * - Tabs are the task's agents in start order, then "proof": Relay's own lines (its checks on a clean copy, its
 *   verdicts, the task's states). Only a check Relay ran may be green.
 * - It follows the end while it runs; scrolling up holds the place, `End` follows again.
 * - It never wraps: every line is cut at the width (T00 rule 7). It shows what the log holds; the agents' own words and
 *   diffs are C-g's attach.
 */

import type { TaskLogEntry } from "@relay/supervisor";
import {
	type Component,
	elapsedSlot,
	type Focusable,
	formatElapsed,
	formatSilence,
	matchesKey,
	runningGlyph,
	STALLED_GLYPH,
	truncateToWidth,
	visibleWidth,
} from "@relay/tui";
import { theme } from "../theme/theme.js";
import { type ArmActivity, armState, planWords, type WorkedTask } from "./arm-blocks.js";

export interface ArmTranscriptOptions {
	/** The task as last read; the overlay follows it as the board changes. */
	task: () => WorkedTask;
	/** The tab to open on: an index into the task's agents. */
	tab: number;
	rows: () => number;
	now: () => number;
	/** The shared clock's tick, for the tabs' moving cells. */
	tick: () => number;
	requestRender: () => void;
	close: () => void;
}

const DECISION_WINDOW_PCT = 25;

/** The lines one log entry makes in a transcript. */
export function transcriptLinesOf(entry: TaskLogEntry): string[] {
	const quiet = (text: string) => theme.fg("dim", text);
	const said = (text: string) => theme.fg("text", text);
	const result = (text: string) => `  ${quiet("└")}  ${theme.fg("muted", text)}`;
	switch (entry.kind) {
		case "start":
			return [
				`${quiet("●")} ${said(`Started on its own copy${entry.sandbox ? ` · sandbox ${entry.sandbox}` : ""}${entry.model && entry.model !== "default" ? ` · ${entry.model}` : ""}`)}`,
			];
		case "plan":
			return [`${quiet("●")} ${said(`Plan ${entry.index}/${entry.of}`)} ${theme.fg("muted", entry.text)}`];
		case "edit": {
			const verb = entry.deleted ? "Delete" : entry.write ? "Write" : "Edit";
			const size = [
				entry.added === undefined ? "" : `+${entry.added}`,
				entry.removed === undefined ? "" : `−${entry.removed}`,
			]
				.filter(Boolean)
				.join(" ");
			return [`${quiet("●")} ${said(`${verb}(${entry.path})`)}`, ...(size ? [result(size)] : [])];
		}
		case "run": {
			if (entry.clean) {
				const passed = entry.timedOut ? false : entry.exitCode === null ? null : entry.exitCode === 0;
				const glyph =
					passed === true ? theme.fg("success", "✓") : passed === false ? theme.fg("error", "✗") : quiet("○");
				const words = entry.timedOut
					? "timed out"
					: entry.exitCode === null
						? "no exit code"
						: `exit ${entry.exitCode}`;
				return [
					`${glyph} ${said(`Relay ran ${entry.command}`)} ${theme.fg("muted", `on a clean copy · ${words}${entry.summary ? ` · ${entry.summary}` : ""}`)}`,
				];
			}
			const words = entry.timedOut
				? "timed out"
				: entry.exitCode === null
					? "no exit code"
					: `exit ${entry.exitCode}${entry.summary ? ` · ${entry.summary}` : ""}`;
			return [
				`${quiet("●")} ${said(`Bash(${entry.command})`)}`,
				result(`${words}${entry.summary ? " · its own run; Relay re-runs the proof itself at the end" : ""}`),
			];
		}
		case "tokens":
			return [];
		case "stall":
			return [
				`${theme.fg("warning", STALLED_GLYPH)} ${theme.fg("warning", `No output for ${formatSilence(entry.quietMs)}`)}`,
			];
		case "active":
			return [`${quiet("●")} ${said(`Working again after ${formatSilence(entry.quietMs)} of silence`)}`];
		case "said": {
			const change = entry.change
				? ` · ${entry.change.files} files +${entry.change.added} −${entry.change.removed}`
				: "";
			return [`${quiet("◇")} ${said("Said done")} ${theme.fg("muted", `· not verified yet${change}`)}`];
		}
		case "ended":
			return [
				`${quiet("·")} ${said(`Ended: ${entry.ending}`)}${entry.durationMs === undefined ? "" : theme.fg("muted", ` · ${formatElapsed(entry.durationMs)}`)}`,
				...(entry.why ? [result(entry.why)] : []),
			];
		case "check": {
			const glyph =
				entry.passed === true
					? theme.fg("success", "✓")
					: entry.passed === false
						? theme.fg("error", "✗")
						: quiet("○");
			return [`${glyph} ${said(entry.name)}${entry.detail ? theme.fg("muted", ` · ${entry.detail}`) : ""}`];
		}
		case "verdict":
			if (entry.verdict === "proven") {
				return [
					`${theme.fg("success", "✓")} ${said(`Relay proved ${entry.about ?? "it"}${entry.level ? ` ${entry.level}` : ""}`)}${entry.requirements ? theme.fg("muted", ` · ${entry.requirements}`) : ""}`,
				];
			}
			return [
				`${theme.fg("error", "✗")} ${said(`Proof failed${entry.about ? ` for ${entry.about}` : ""}`)}${entry.failed?.length ? theme.fg("muted", ` · ${entry.failed.join(", ")}`) : ""}`,
			];
		case "question":
			return [`${theme.inverse("?")} ${said(`Asks: "${entry.text}"`)}`];
		case "answer":
			return [`${quiet("›")} ${said(`You answered: ${entry.text}`)}`];
		case "state":
			return [
				`${quiet("·")} ${theme.fg("muted", `Task ${entry.state}${entry.reason ? ` · ${entry.reason}` : ""}`)}`,
			];
	}
	return [];
}

export class ArmTranscript implements Component, Focusable {
	focused = false;
	private tab: number;
	/** Lines scrolled up from the end; 0 follows the end. */
	private fromEnd = 0;

	constructor(private readonly options: ArmTranscriptOptions) {
		this.tab = options.tab;
	}

	/** The open tab's agent, or undefined on the proof tab. */
	selected(): ArmActivity | undefined {
		return this.options.task().arms[this.tab];
	}

	handleInput(data: string): void {
		const tabs = this.options.task().arms.length + 1;
		if (matchesKey(data, "escape") || matchesKey(data, "ctrl+o") || data === "q") {
			this.options.close();
			return;
		}
		if (matchesKey(data, "tab") || matchesKey(data, "right")) {
			this.tab = (this.tab + 1) % tabs;
			this.fromEnd = 0;
		} else if (matchesKey(data, "shift+tab") || matchesKey(data, "left")) {
			this.tab = (this.tab - 1 + tabs) % tabs;
			this.fromEnd = 0;
		} else if (matchesKey(data, "up") || data === "k") {
			this.fromEnd += 1;
		} else if (matchesKey(data, "down") || data === "j") {
			this.fromEnd = Math.max(0, this.fromEnd - 1);
		} else if (matchesKey(data, "pageUp")) {
			this.fromEnd += this.bodyRows();
		} else if (matchesKey(data, "pageDown")) {
			this.fromEnd = Math.max(0, this.fromEnd - this.bodyRows());
		} else if (matchesKey(data, "end") || data === "G") {
			this.fromEnd = 0;
		} else if (/^[1-9]$/u.test(data) && Number(data) <= tabs) {
			this.tab = Number(data) - 1;
			this.fromEnd = 0;
		} else {
			return;
		}
		this.options.requestRender();
	}

	render(width: number): string[] {
		const task = this.options.task();
		const rows = Math.max(6, this.options.rows());
		const now = this.options.now();
		if (this.tab > task.arms.length) this.tab = task.arms.length;
		const activity = task.arms[this.tab];
		const head = activity
			? this.header(activity, now)
			: `${theme.bold(theme.fg("text", "proof"))} ${theme.fg("muted", `· what Relay itself ran and decided on ${task.view.name}`)}`;
		const body = (activity ? activity.entries : task.relay).flatMap((entry) => transcriptLinesOf(entry));
		if (body.length === 0) {
			body.push(
				theme.fg(
					"dim",
					activity
						? "Nothing on the log for this agent yet."
						: "Relay has not checked anything yet: it does once an agent says done.",
				),
			);
		}
		const bodyRows = rows - 6;
		const maxFromEnd = Math.max(0, body.length - bodyRows);
		this.fromEnd = Math.min(this.fromEnd, maxFromEnd);
		const end = body.length - this.fromEnd;
		const shown = body.slice(Math.max(0, end - bodyRows), end);
		const above = Math.max(0, end - bodyRows);
		const lines = [
			head,
			"",
			this.tabsLine(task, now),
			"",
			...shown,
			...Array.from({ length: Math.max(0, bodyRows - shown.length) }, () => ""),
			theme.fg("dim", "─".repeat(Math.max(0, width))),
			this.keysLine(above, this.fromEnd, width),
		];
		return lines.slice(0, rows).map((line) => cut(line, width));
	}

	invalidate(): void {}

	private bodyRows(): number {
		return Math.max(1, Math.max(6, this.options.rows()) - 6);
	}

	private header(activity: ArmActivity, now: number): string {
		const { arm } = activity;
		const elapsed =
			arm.ended?.durationMs ?? (activity.startedAt === undefined ? undefined : now - activity.startedAt);
		const parts = [
			`${theme.bold(theme.fg("text", arm.name))}${arm.model && arm.model !== "default" ? ` ${theme.fg("text", arm.model)}` : ""}`,
			planWords(arm) ?? (arm.name === "relay" ? "Relay's own agent" : ""),
			`sandbox ${arm.sandbox}`,
			elapsed === undefined ? "" : elapsedSlot(elapsed).trimStart(),
			arm.usage5hPct === undefined
				? ""
				: `${Math.round(arm.usage5hPct)}% of 5h${arm.plan ? ` (pauses at ${DECISION_WINDOW_PCT}%)` : ""}`,
			arm.tokens === undefined ? "" : `${(arm.tokens / 1000).toFixed(1)}k tok`,
		].filter(Boolean);
		return parts.map((part, index) => (index === 0 ? part : theme.fg("muted", part))).join(theme.fg("muted", " · "));
	}

	private tabsLine(task: WorkedTask, now: number): string {
		const tick = this.options.tick();
		const tabs = task.arms.map((activity, index) => {
			const state = armState(activity, now);
			const glyph =
				state.glyph === "spinner"
					? runningGlyph(tick, { offset: index + 1 })
					: state.glyph === "stalled"
						? STALLED_GLYPH
						: state.glyph === "said"
							? "◇"
							: state.glyph === "proven"
								? "✓"
								: "·";
			return this.tabWord(`${glyph} ${activity.arm.name}`, index === this.tab);
		});
		const checked = task.relay.some(
			(entry) => entry.kind === "check" || entry.kind === "verdict" || (entry.kind === "run" && entry.clean),
		);
		tabs.push(this.tabWord(`${checked ? "⠼" : "○"} proof`, this.tab === task.arms.length));
		return tabs.join("   ");
	}

	private tabWord(text: string, selected: boolean): string {
		return selected ? theme.bold(theme.fg("accent", text)) : theme.fg("muted", text);
	}

	private keysLine(above: number, fromEnd: number, width: number): string {
		const key = (label: string, verb: string) => `${theme.fg("muted", label)} ${theme.fg("dim", verb)}`;
		const where =
			fromEnd > 0
				? theme.fg("dim", `${above} above · ${fromEnd} below · End follows`)
				: above > 0
					? theme.fg("dim", `${above} above`)
					: "";
		const line = (esc: string) =>
			[key("tab", "next"), key("↑↓", "scroll"), key("esc", esc), where].filter(Boolean).join("   ");
		const full = line("back to the chat");
		return visibleWidth(full) <= width ? full : line("back");
	}
}

function cut(line: string, width: number): string {
	return visibleWidth(line) <= width ? line : truncateToWidth(line, width, "");
}
