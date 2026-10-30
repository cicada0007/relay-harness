/**
 * M04 · WHAT THE LADDER'S LAST RUNG SAYS (match the canvas, 30 Oct 2026). The chat's screen closes; agents working on
 * this repository's tasks keep running, and the shell is told so, once, under the prompt Relay leaves:
 *
 *     relay closed · 2 agents running
 *       relay to return to the board
 *
 * Nothing is said when no agent is running. Every word is the canvas's; the count is the board's.
 */

import { APP_NAME } from "../../../config.js";
import type { TaskView } from "../../../core/tasks/view.js";

/** Agents still working: every arm that has not ended, on a task that is running or waiting. */
export function runningAgents(views: readonly TaskView[] | undefined): number {
	let count = 0;
	for (const view of views ?? []) {
		if (view.state !== "running" && view.state !== "waiting" && view.state !== "needs-answer") continue;
		count += view.arms.filter((arm) => !arm.ended).length;
	}
	return count;
}

export interface ExitStyle {
	dim(text: string): string;
	bright(text: string): string;
}

/** The two lines, or none when nothing keeps running. */
export function exitLines(agents: number, style: ExitStyle): string[] {
	if (agents <= 0) return [];
	return [
		`${APP_NAME} closed ${style.dim(`· ${agents} ${agents === 1 ? "agent" : "agents"} running`)}`,
		`  ${style.bright(APP_NAME)} ${style.dim("to return to the board")}`,
	];
}
