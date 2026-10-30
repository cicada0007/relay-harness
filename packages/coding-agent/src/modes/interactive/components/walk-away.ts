/**
 * P2 · WALK AWAY (the canvas match, 30 Oct 2026). The first ^D while agents work does not close the chat: it puts this
 * card in it, so the person sees exactly what keeps going without them, and the next ^D leaves (T11).
 *
 *     4 tasks                                                           done by ~21:30, with one wait for a limit
 *
 *       ⠹ running   upload-limits           Working · 2 agents · 6m 04s · esc to interrupt
 *                     ⠼ claude  Editing src/middleware/rateLimit.ts · 18.4k tok · Claude 4% of 5h
 *       ◷ waiting   #224 CSV unicode        for your Claude limit to reset at 21:00 · your rule: don't move it to codex
 *       ○ queued    #219 dark mode flicker  next
 *
 *       You can close this window, lock the laptop and go home. Leave it plugged in; Relay keeps it awake.
 *       One ping, here, only when a task is proven, stops, has a question or hits a limit:
 *         relay · upload-limits proven (claude) · PR ready for review
 *
 * - The board is this repository's running, waiting and queued tasks, read live from the chat surface (the same
 *   `TaskView`s `relay status` prints); a running task lists its agents with their status word, tokens and share.
 * - The plan projections ("claude 5h 34% → ~78% by 21:00") and the finish time are drawn only when a projection is
 *   given (`WalkAwayOptions.projection`); nothing here guesses one.
 * - Decision 11: the ping is the bell (and the desktop notice) until phone push exists, so the card says "here".
 */

import { type Component, formatCount, formatElapsed, runningGlyph, truncateToWidth, visibleWidth } from "@relay/tui";
import type { TaskView } from "../../../core/tasks/view.js";
import { theme } from "../theme/theme.js";
import { type ArmActivity, workedTaskOf } from "./arm-blocks.js";
import type { ChatSurfaceHost } from "./chat-surface.js";
import { clockAt } from "./race-block.js";
import { agentRows, liveWord, providerWord } from "./race-rows.js";

/** What Relay expects by when, when it can say (a plan's share at its reset, the time the board is done). */
export interface WalkAwayProjection {
	/** "done by ~21:30, with one wait for a limit". */
	doneBy?: string;
	/** One row per plan: "claude", "5h 34% → ~78% by 21:00 · weekly stays above the 20% you kept". */
	plans?: Array<{ provider: string; words: string }>;
}

export interface WalkAwayOptions {
	host: Pick<ChatSurfaceHost, "board" | "now">;
	tick?: () => number;
	projection?: () => WalkAwayProjection | undefined;
}

const STATE_COLUMN = 10;
const NAME_COLUMN = 24;
const AGENT_COLUMN = 8;

/** How a task is named in the card: "upload-limits", "#224 CSV unicode". */
function nameOf(view: TaskView): string {
	return view.name.startsWith("#") ? `${view.name} ${view.title}` : view.name;
}

function padTo(text: string, width: number): string {
	return text + " ".repeat(Math.max(0, width - visibleWidth(text)));
}

export class WalkAwayCard implements Component {
	constructor(private readonly options: WalkAwayOptions) {}

	render(width: number): string[] {
		const board = this.options.host.board();
		if (!board) return [];
		const now = this.options.host.now();
		const tick = this.options.tick?.() ?? 0;
		const tasks = board.views.filter(
			(view) => view.state === "running" || view.state === "waiting" || view.state === "queued",
		);
		const order = (view: TaskView) => (view.state === "running" ? 0 : view.state === "waiting" ? 1 : 2);
		tasks.sort((left, right) => order(left) - order(right) || left.times.createdAt - right.times.createdAt);
		const projection = this.options.projection?.();
		const title = theme.bold(theme.fg("text", `${tasks.length} task${tasks.length === 1 ? "" : "s"}`));
		const lines: string[] = [
			projection?.doneBy ? `${padTo(title, 66)}${theme.fg("muted", projection.doneBy)}` : title,
			"",
		];
		const queued = tasks.filter((view) => view.state === "queued");
		tasks.forEach((view, index) => {
			const name = padTo(nameOf(view), NAME_COLUMN);
			if (view.state === "running") {
				const worked = workedTaskOf(view, board.logs?.[view.id]);
				const count = worked.arms.length;
				const elapsed = view.times.startedAt === undefined ? "" : ` · ${formatElapsed(now - view.times.startedAt)}`;
				lines.push(
					`  ${theme.fg("working", runningGlyph(tick, { offset: index }))} ${theme.fg("text", `${padTo("running", STATE_COLUMN)}${name}Working · ${count} agent${count === 1 ? "" : "s"}`)}${theme.fg("muted", `${elapsed} · esc to interrupt`)}`,
				);
				worked.arms.forEach((activity, armIndex) => {
					lines.push(this.agentRow(activity, tick, index + armIndex + 2));
				});
				return;
			}
			if (view.state === "waiting") {
				const provider = view.waitingFor ? providerWord(view.waitingFor) : undefined;
				const words = [
					provider && view.resumesAt !== undefined
						? `for your ${provider} limit to reset at ${clockAt(view.resumesAt)}`
						: view.resumesAt !== undefined
							? `resumes ${clockAt(view.resumesAt)}`
							: "for a plan limit to reset",
				];
				lines.push(
					`  ${theme.fg("muted", "◷")} ${theme.fg("text", `${padTo("waiting", STATE_COLUMN)}${name}`)}${theme.fg("muted", words.join(" · "))}`,
				);
				return;
			}
			const place = queued.indexOf(view);
			const before = queued[place - 1];
			const when = place === 0 ? "next" : before ? `after ${before.name}` : "";
			lines.push(
				`  ${theme.fg("muted", "○")} ${theme.fg("text", `${padTo("queued", STATE_COLUMN)}${name}`)}${theme.fg("muted", when)}`,
			);
		});
		if (projection?.plans?.length) {
			lines.push("");
			for (const plan of projection.plans)
				lines.push(theme.fg("muted", `  ${padTo(plan.provider, 8)}${plan.words}`));
		}
		const running = tasks.find((view) => view.state === "running");
		const agent = running?.arms[0]?.name;
		lines.push(
			"",
			`  ${theme.fg("text", "You can close this window, lock the laptop and go home.")} ${theme.fg("muted", "Leave it plugged in; Relay keeps it awake.")}`,
			// Decision 11: the bell (and the desktop notice) until phone push exists.
			theme.fg("muted", "  One ping, here, only when a task is proven, stops, has a question or hits a limit:"),
		);
		if (running) {
			lines.push(
				theme.fg("muted", `    relay · ${running.name} proven${agent ? ` (${agent})` : ""} · PR ready for review`),
			);
		}
		return lines.map((line) => truncateToWidth(line, width, ""));
	}

	invalidate(): void {}

	/** "⠼ claude  Editing src/middleware/rateLimit.ts · 18.4k tok · Claude 4% of 5h". */
	private agentRow(activity: ArmActivity, tick: number, offset: number): string {
		const { arm } = activity;
		const { live } = agentRows(activity.entries, arm.name);
		const doing = live?.kind === "tool" && live.verb !== "Bash" ? `${liveWord(live)} ${live.target}` : liveWord(live);
		const words = [
			doing,
			arm.tokens === undefined ? "" : `${formatCount(arm.tokens)} tok`,
			arm.usage5hPct === undefined ? "" : `${providerWord(arm.name)} ${Math.round(arm.usage5hPct)}% of 5h`,
		].filter(Boolean);
		return `${" ".repeat(16)}${theme.fg("working", runningGlyph(tick, { offset }))} ${theme.fg("text", padTo(arm.name, AGENT_COLUMN))}${theme.fg("muted", words.join(" · "))}`;
	}
}
