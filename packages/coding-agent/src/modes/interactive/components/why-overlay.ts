/**
 * T17 · WHY (`/why <task>`; match the canvas, 30 Oct 2026). The router's and the verifier's reasons for one task,
 * printed into the chat under the command, with the prompt and the status line where they were:
 *
 *     › /why 231
 *
 *     Why these agents  router · feature · TypeScript · scriptonia · from 14 finished tasks
 *     …
 *     Every line here comes from the task log and arm-outcomes.jsonl.   /why 231 --json for the raw records · relay log 231
 *
 * Every row is `relay why`'s own (`whyRows` in `cli/why-words.ts`), with the router's evidence from this repository's
 * outcomes (`cli/why-evidence.ts`), so the chat and the shell never disagree (T00 rule 5: every number has a source
 * reachable with /why). It is a block in the chat, not an overlay: it scrolls with the chat and stays where it was put.
 * Headings are bright, labels dim, proven ✓ green and a failed proof ✗ red; nothing wraps. `/why <task> --json` still
 * prints the raw records into the chat.
 *
 * Amended 30 Oct 2026 (match the canvas): it was an Esc overlay at the bottom of the terminal; the canvas draws it as
 * rows in the chat.
 */

import { type Component, truncateToWidth } from "@relay/tui";
import { queueTaskPorts } from "../../../cli/task-ports.js";
import { matchTask } from "../../../cli/task-verbs.js";
import type { WhyEvidence } from "../../../cli/why-evidence.js";
import { type WhyRole, type WhyRow, whyRef, whyRows } from "../../../cli/why-words.js";
import type { TaskView } from "../../../core/tasks/view.js";
import { theme } from "../theme/theme.js";
import type { ChatViewContext } from "./overlay-ports.js";

/** A run of `/why`'s text in the theme's colour for its role. */
export function paintWhy(text: string, role: WhyRole): string {
	switch (role) {
		case "white":
			return theme.bold(theme.fg("text", text));
		case "dim":
			return theme.fg("muted", text);
		case "green":
			return theme.fg("success", text);
		case "red":
			return theme.fg("error", text);
		default:
			return theme.fg("text", text);
	}
}

function paintRow(row: WhyRow): string {
	return row.map((each) => paintWhy(each.text, each.role)).join("");
}

/** The block `/why` puts in the chat: the command as typed, a blank row, then `relay why`'s rows. */
export class WhyBlock implements Component {
	private readonly lines: string[];

	constructor(view: TaskView, evidence?: WhyEvidence) {
		this.lines = [
			paintWhy(`› /why ${whyRef(view)}`, "white"),
			"",
			...whyRows(view, evidence, { chat: true }).map(paintRow),
		];
	}

	render(width: number): string[] {
		return this.lines.map((line) => truncateToWidth(line, width, "…"));
	}

	invalidate(): void {}
}

/**
 * Prints `/why <task>` into the chat (the overlays part and any other part that offers it). The router's evidence is
 * read first, from this repository's outcomes; a task no longer on the board says so in the status area.
 * `evidence` stands in for that read in tests.
 */
export function openWhy(
	context: ChatViewContext,
	taskId: string,
	_openLog?: (taskId: string) => void,
	evidence?: (view: TaskView) => Promise<WhyEvidence | undefined>,
): void {
	const { host, ports } = context;
	const board = ports.board();
	const view = board ? matchTask(board.views, taskId) : undefined;
	if (!view) {
		host.showStatus(`No task "${taskId}" here any more.`);
		return;
	}
	const read =
		evidence ??
		((each: TaskView) =>
			queueTaskPorts(host.cwd(), { chat: true, print: () => {} }).whyEvidence?.(each) ?? Promise.resolve(undefined));
	void read(view)
		.catch(() => undefined)
		.then((found) => {
			host.appendToChat(new WhyBlock(view, found));
			host.requestRender();
		});
}
