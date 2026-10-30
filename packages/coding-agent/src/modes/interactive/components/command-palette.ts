/**
 * T18 / C11 · THE COMMAND PALETTE (`/` on an empty prompt; wave 2 of the redesign, C-f, 30 Oct 2026). An Esc overlay
 * over every built-in slash command, grouped, fuzzy-filtered as you type, each row with its shell equivalent:
 *
 *     /  type to filter · fuzzy, so /ex finds /export · runs now, even while agents work
 *     ──────────────────────────────────────────────────────────────────────────────────────
 *     ON THIS TASK · upload-limits
 *     › /merge     merge a proven task's pull request                          relay merge 231
 *       /diff      review the change here, hunk by hunk                        relay diff 231
 *     TASKS
 *       /watch     a task's log as it happens, with a composer                  relay watch
 *     THIS REPO
 *       /lessons   accept or remove what Relay learned                          relay lessons
 *     EVERYTHING ELSE
 *       /new       Start a new chat
 *     ──────────────────────────────────────────────────────────────────────────────────────
 *     ↑↓ choose   ⇥ complete   enter run   esc close
 *
 * - **Nothing is removed** (decision 2): every built-in shown by `/help` is here; the groups only order them. A
 *   command the palette does not list (an extension's, a skill's, a prompt's) still works: typing past the last match
 *   hands what was typed to the prompt, whose own completion takes over.
 * - **Enter runs**: an overlay command (watch, diff, why, lessons, keys, config) opens on the task the group names;
 *   a task verb runs on it (`/why 231` is `relay why 231`); a command that needs words first is put in the prompt
 *   for them; anything else is sent as typed. **Tab** puts the command in the prompt to finish by hand.
 * - Esc closes and keeps what was typed, as `/` plus the filter, in the prompt.
 */

import { fuzzyFilter, matchesKey, visibleWidth } from "@relay/tui";
import { TASK_VERBS, type TaskBoard } from "../../../cli/task-verbs.js";
import { boardOrder, cut, taskRef } from "../../../cli/task-words.js";
import { APP_NAME } from "../../../config.js";
import { type DisplayedBuiltinSlashCommand, getDisplayedBuiltinSlashCommands } from "../../../core/slash-commands.js";
import type { TaskView } from "../../../core/tasks/view.js";
import { theme } from "../theme/theme.js";
import type { ChatSurfaceHost } from "./chat-surface.js";
import { bodyRows, EscOverlay, frame, hints, LineDraft, overlayHeight, scrollTop } from "./overlay-frame.js";

/** C11's groups, in its order. A command in none of them is under "everything else", in /help's order. */
const GROUPS: ReadonlyArray<{ id: "task" | "tasks" | "repo"; title: string; names: readonly string[] }> = [
	{ id: "task", title: "ON THIS TASK", names: ["merge", "diff", "why", "log", "copy", "rewind"] },
	{ id: "tasks", title: "TASKS", names: ["watch", "answer", "retry", "stop", "status"] },
	{ id: "repo", title: "THIS REPO", names: ["lessons", "usage", "motion", "config", "keys", "screen", "settings"] },
];

/** The verbs that act on one task, which the "on this task" group fills in with its ref. */
const TASK_ARG_VERBS = new Set(["merge", "diff", "why", "log", "retry", "stop", "watch", "answer"]);

/** One row of the palette. */
export interface PaletteRow {
	name: string;
	description: string;
	group: string;
	/** What the same thing is in a shell: "relay why 231". Unset for chat-only commands. */
	shell?: string;
	/** The task the row acts on, for task verbs while there is one. */
	task?: TaskView;
	command?: DisplayedBuiltinSlashCommand;
}

/** The task the palette's first group is about: the most urgent on the board (M02 order). */
export function paletteTask(board: TaskBoard | undefined): TaskView | undefined {
	return board ? boardOrder(board.views)[0] : undefined;
}

/** Every row, grouped. `extra` adds rows for commands this chat has that are not built-ins (/config). */
export function paletteRows(
	board: TaskBoard | undefined,
	commands: readonly DisplayedBuiltinSlashCommand[] = getDisplayedBuiltinSlashCommands(),
): PaletteRow[] {
	const task = paletteTask(board);
	const byName = new Map(commands.map((command) => [command.name, command] as const));
	const used = new Set<string>();
	const rows: PaletteRow[] = [];
	for (const group of GROUPS) {
		const title = group.id === "task" ? (task ? `ON THIS TASK · ${task.name}` : "ON A TASK") : group.title;
		for (const name of group.names) {
			const command = byName.get(name);
			if (!command) continue;
			used.add(name);
			const forTask = TASK_ARG_VERBS.has(name) && task !== undefined;
			rows.push({
				name,
				description: command.description,
				group: title,
				...(isShellVerb(name) ? { shell: `${APP_NAME} ${name}${forTask && task ? ` ${taskRef(task)}` : ""}` } : {}),
				...(forTask && task ? { task } : {}),
				command,
			});
		}
	}
	for (const command of commands) {
		if (used.has(command.name)) continue;
		rows.push({ name: command.name, description: command.description, group: "EVERYTHING ELSE", command });
	}
	return rows;
}

function isShellVerb(name: string): boolean {
	return (TASK_VERBS as readonly string[]).includes(name);
}

/** What choosing a row does. */
export type PaletteChoice =
	| { kind: "run"; text: string; row: PaletteRow }
	| { kind: "edit"; text: string; row: PaletteRow };

/** Enter on a row: run it on its task, or ask for its words first, or run it as it is. */
export function chooseRow(row: PaletteRow): PaletteChoice {
	const ref = row.task ? taskRef(row.task) : undefined;
	if (row.name === "answer") return { kind: "edit", text: `/answer ${ref ? `${ref} ` : ""}`, row };
	if (ref && TASK_ARG_VERBS.has(row.name)) return { kind: "run", text: `/${row.name} ${ref}`, row };
	const hintText = row.command?.argumentHint ?? "";
	const needsWords = row.command?.takesArgument === true && hintText.startsWith("<");
	return needsWords ? { kind: "edit", text: `/${row.name} `, row } : { kind: "run", text: `/${row.name}`, row };
}

export interface CommandPaletteOptions {
	host: ChatSurfaceHost;
	/** Runs a chosen command line ("/why 231"): the overlays part opens its own, and sends the rest. */
	run: (text: string) => void;
	commands?: readonly DisplayedBuiltinSlashCommand[];
}

export class CommandPalette extends EscOverlay {
	private readonly draft = new LineDraft();
	private selected = 0;
	private top = 0;
	private readonly all: PaletteRow[];
	private readonly run: (text: string) => void;

	constructor(options: CommandPaletteOptions) {
		super(options.host);
		this.all = paletteRows(options.host.board(), options.commands);
		this.run = options.run;
	}

	/** The rows the filter keeps. Unfiltered they stay grouped; filtered they are in match order. */
	matches(): PaletteRow[] {
		const query = this.draft.text.trim();
		if (!query) return this.all;
		return fuzzyFilter(this.all, query, (row) => `${row.name} ${(row.command?.aliases ?? []).join(" ")}`);
	}

	get query(): string {
		return this.draft.text;
	}

	protected handleKey(data: string): boolean {
		const rows = this.matches();
		if (matchesKey(data, "escape")) {
			// Esc keeps what was typed, so nothing is lost.
			const typed = this.draft.text;
			this.close();
			if (typed) this.host.setEditorText(`/${typed}`);
			return true;
		}
		if (matchesKey(data, "up")) {
			this.selected = Math.max(0, this.selected - 1);
			return true;
		}
		if (matchesKey(data, "down")) {
			this.selected = Math.min(Math.max(0, rows.length - 1), this.selected + 1);
			return true;
		}
		const row = rows[this.selected];
		if (matchesKey(data, "tab")) {
			if (!row) return true;
			this.close();
			this.host.setEditorText(`/${row.name} `);
			return true;
		}
		if (matchesKey(data, "enter")) {
			this.close();
			if (!row) {
				if (this.draft.text) this.host.setEditorText(`/${this.draft.text}`);
				return true;
			}
			const choice = chooseRow(row);
			if (choice.kind === "edit") this.host.setEditorText(choice.text);
			else this.run(choice.text);
			return true;
		}
		if (matchesKey(data, "backspace") && this.draft.text === "") {
			// ⌫ on the bare "/" takes the slash back out, as it would in the prompt.
			this.close();
			return true;
		}
		if (this.draft.handle(data)) {
			this.selected = 0;
			this.top = 0;
			// A space ends the command's name: what follows is its words, which the prompt takes.
			// Past the last match, the prompt's own completion (extensions, skills, prompts) takes over.
			if (this.draft.text.includes(" ") || this.matches().length === 0) {
				const typed = this.draft.text;
				this.close();
				this.host.setEditorText(`/${typed}`);
			}
			return true;
		}
		return false;
	}

	render(width: number): string[] {
		const rows = this.matches();
		const height = overlayHeight(this.host, rows.length + countGroups(rows) + 5);
		const room = bodyRows(height);
		this.selected = Math.min(this.selected, Math.max(0, rows.length - 1));
		const lines: Array<{ text: string; row?: number }> = [];
		let group = "";
		const filtered = this.draft.text.trim() !== "";
		const nameWidth = Math.max(10, ...rows.map((row) => row.name.length + 2));
		const shellWidth = width >= 100 ? Math.min(30, Math.max(0, ...rows.map((row) => row.shell?.length ?? 0))) : 0;
		rows.forEach((row, index) => {
			if (!filtered && row.group !== group) {
				group = row.group;
				lines.push({ text: theme.fg("muted", group) });
			}
			const selected = index === this.selected;
			const mark = selected ? theme.fg("accent", "›") : " ";
			const name = `/${row.name}`.padEnd(nameWidth);
			const descWidth = Math.max(10, width - nameWidth - shellWidth - 6);
			const description = cut(row.description, descWidth).padEnd(shellWidth > 0 ? descWidth : 0);
			const shell = shellWidth > 0 && row.shell ? `  ${theme.fg("dim", cut(row.shell, shellWidth))}` : "";
			lines.push({
				text: `${mark} ${selected ? theme.bold(theme.fg("text", name)) : theme.fg("text", name)} ${theme.fg("muted", description)}${shell}`,
				row: index,
			});
		});
		if (rows.length === 0)
			lines.push({ text: theme.fg("dim", "  No command matches; enter hands it to the prompt.") });
		const at = Math.max(
			0,
			lines.findIndex((line) => line.row === this.selected),
		);
		this.top = scrollTop(this.top, at, room, lines.length);
		const body = lines.slice(this.top, this.top + room).map((line) => line.text);
		const prompt = `${theme.fg("accent", "/")}`;
		const title =
			this.draft.text === ""
				? `${prompt}${theme.inverse(" ")}  ${theme.fg("dim", "type to filter · fuzzy, so /ex finds /export · runs now, even while agents work")}`
				: `${prompt}${theme.fg("text", this.draft.text)}${theme.inverse(" ")}  ${theme.fg("dim", `${rows.length} match${rows.length === 1 ? "" : "es"}`)}`;
		const keys = hints([
			["↑↓", "choose"],
			["⇥", "complete"],
			["enter", "run"],
			["esc", "close"],
		]);
		const tail =
			width >= 100 ? `   ${theme.fg("dim", `each is also a shell command: /why 231 is ${APP_NAME} why 231`)}` : "";
		return frame({
			width,
			title,
			body,
			keys: visibleWidth(keys + tail) <= width ? keys + tail : keys,
		}).slice(0, height);
	}
}

function countGroups(rows: readonly PaletteRow[]): number {
	return new Set(rows.map((row) => row.group)).size;
}
