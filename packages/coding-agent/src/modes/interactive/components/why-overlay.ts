/**
 * T17 · WHY (`/why <task>`; wave 2 of the redesign, C-f, 30 Oct 2026). An Esc overlay with the router's and the
 * verifier's reasons for one task: which agents ran and on what, why this pick (proven › complete › smallest › least
 * usage), what it used, and what was not verified.
 *
 * Every line is `relay why`'s own (`formatWhy` in `task-words.ts`), from the task's records, so the overlay and the
 * shell never disagree (T00 rule 5: every number has a source reachable with /why). Headings are drawn bright, ✓ only
 * on Relay's own checks, and nothing wraps. `/why <task> --json` still prints the raw records into the chat.
 */

import { matchesKey } from "@relay/tui";
import { matchTask } from "../../../cli/task-verbs.js";
import { formatWhy, taskRef } from "../../../cli/task-words.js";
import { theme } from "../theme/theme.js";
import type { ChatSurfaceHost } from "./chat-surface.js";
import { bodyRows, EscOverlay, frame, hints, keyChar, overlayHeight } from "./overlay-frame.js";
import type { ChatViewContext, OverlayPorts } from "./overlay-ports.js";

const HEADINGS = ["Why these agents", "Why this pick", "What it used", "Not verified"];

/** One of `formatWhy`'s lines, coloured: headings bright, Relay's ✓ and ✗ in their state colours. */
export function colourWhyLine(line: string): string {
	const heading = HEADINGS.find((each) => line.startsWith(each));
	if (heading) return `${theme.bold(theme.fg("text", heading))}${theme.fg("dim", line.slice(heading.length))}`;
	if (line.startsWith("Every line here")) return theme.fg("dim", line);
	return line
		.replace(/✓( L\d)?/gu, (match) => theme.fg("success", match))
		.replace(/✗/gu, (match) => theme.fg("error", match));
}

export class WhyOverlay extends EscOverlay {
	private top = 0;

	constructor(
		host: ChatSurfaceHost,
		private readonly ports: OverlayPorts,
		private readonly taskId: string,
		private readonly openLog?: (taskId: string) => void,
	) {
		super(host);
	}

	private lines(): string[] {
		const board = this.ports.board();
		const view = board ? matchTask(board.views, this.taskId) : undefined;
		return view ? formatWhy(view) : [`No task "${this.taskId}" here any more.`];
	}

	protected handleKey(data: string): boolean {
		const total = this.lines().length;
		const rows = bodyRows(overlayHeight(this.host, total + 4));
		const max = Math.max(0, total - rows);
		if (matchesKey(data, "up") || keyChar(data) === "k") {
			this.top = Math.max(0, this.top - 1);
			return true;
		}
		if (matchesKey(data, "down") || keyChar(data) === "j") {
			this.top = Math.min(max, this.top + 1);
			return true;
		}
		if (matchesKey(data, "pageUp")) {
			this.top = Math.max(0, this.top - rows);
			return true;
		}
		if (matchesKey(data, "pageDown")) {
			this.top = Math.min(max, this.top + rows);
			return true;
		}
		if (keyChar(data) === "l" && this.openLog) {
			this.close();
			this.openLog(this.taskId);
			return true;
		}
		return keyChar(data) !== undefined;
	}

	render(width: number): string[] {
		const lines = this.lines();
		const height = overlayHeight(this.host, lines.length + 4);
		const rows = bodyRows(height);
		this.top = Math.min(this.top, Math.max(0, lines.length - rows));
		const board = this.ports.board();
		const view = board ? matchTask(board.views, this.taskId) : undefined;
		const title = `${theme.bold("why")} ${theme.fg("text", view ? taskRef(view) : this.taskId)}${
			view?.pullRequest ? theme.fg("dim", ` · PR #${view.pullRequest.number}`) : ""
		}`;
		const keys: Array<readonly [string, string]> = [
			...(lines.length > rows ? ([["↑↓", "scroll"]] as const) : []),
			...(this.openLog ? ([["l", "log"]] as const) : []),
			["esc", "close"],
		];
		return frame({
			width,
			title,
			body: lines.slice(this.top, this.top + rows).map((line) => ` ${colourWhyLine(line)}`),
			keys: hints(keys),
		}).slice(0, height);
	}
}

/** Opens it in the chat (`/why`), for the overlays part and any other part that offers it. */
export function openWhy(context: ChatViewContext, taskId: string, openLog?: (taskId: string) => void): void {
	new WhyOverlay(context.host, context.ports, taskId, openLog).open(false);
}
