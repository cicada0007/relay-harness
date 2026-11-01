/**
 * THE / PALETTE (decision 20, 1 Nov 2026; first drawn as C11 and T18). `/` on an empty prompt lists the command set
 * (`SLASH_COMMAND_GROUPS` in core/slash-commands.ts), grouped, one plain line each, with the `relay <verb>` that does the
 * same from a shell where there is one. /help prints the same groups, so the palette, /help and the prompt's completion
 * never disagree. Every other command still works when typed: anything typed past the last match, or after a space,
 * goes to the prompt, whose own completion takes over.
 *
 * Drawn just above the prompt, over the chat, in both moments:
 *
 *       CHAT
 *       › /new                 Start a new chat
 *         /resume              Pick a past chat in this repo and continue it
 *       TASKS
 *         /status              Tasks, the background service and your sign-ins          relay status
 *       …
 *       type to filter   ↑↓ choose   ⇥ complete   ↵ run   esc close
 *
 * With a task in focus (the chat turned to it: a card about it, or a task verb run on it here; `ChatSurface.noteTask`)
 * the first group is ON THIS TASK · <name>: the task verbs that apply to it now, each run on it, with its shell form
 * (`relay why 231`). The other task verbs stay under TASKS.
 *
 * Keys: ↑↓ choose, ↵ run (a task verb on its task; a command that needs words is put in the prompt, where completion
 * offers the tasks, models or chats it takes), ⇥ completes into the prompt, Esc closes and keeps what was typed, ⌫ on
 * the bare `/` takes it back out.
 */

import { type Component, fuzzyFilter, matchesKey, truncateToWidth, visibleWidth } from "@relay/tui";
import type { TaskBoard } from "../../../cli/task-verbs.js";
import { boardOrder, taskRef } from "../../../cli/task-words.js";
import { APP_NAME } from "../../../config.js";
import { SLASH_COMMAND_GROUPS, type SlashCommandSurfaceRow } from "../../../core/slash-commands.js";
import type { TaskView } from "../../../core/tasks/view.js";
import { theme } from "../theme/theme.js";
import type { ChatSurface, ChatSurfaceHost } from "./chat-surface.js";
import { LineDraft } from "./overlay-frame.js";

/** One command the palette lists. */
export interface PaletteItem {
	name: string;
	/** What it does, as the canvas words it (with the board's data in C11). */
	text: string;
	/** C11's group, or T18's column. */
	group: string;
	/** What the same thing is in a shell (C11): "relay why 231". */
	shell?: string;
	/** The task it acts on, when it is a verb on one. */
	task?: TaskView;
	/** T18: drawn on the same row as the item before it ("/stop … /resume  start it again"). */
	inline?: boolean;
	/** Enter puts `/<name> ` in the prompt for its words rather than running it. */
	needsWords?: boolean;
}

/** How a task is named in a command: its pull request's number when it has one ("231"), else its name. */
export function commandRef(view: TaskView): string {
	return view.pullRequest ? String(view.pullRequest.number) : taskRef(view);
}

/** The task verbs that act on one task, in the order ON THIS TASK lists the ones that apply. */
const ON_TASK = ["watch", "diff", "merge", "answer", "why", "log", "stop", "retry"] as const;

function item(row: SlashCommandSurfaceRow, group: string): PaletteItem {
	return {
		name: row.name,
		text: row.description,
		group: group.toUpperCase(),
		...(row.shell ? { shell: row.args ? `${row.shell} ${row.args}` : row.shell } : {}),
		// A command whose words are not optional is put in the prompt for them, where completion offers them.
		...(row.args?.startsWith("<") ? { needsWords: true } : {}),
	};
}

/** The command set, grouped, with no task in focus (decision 20). */
export function commandSetItems(): PaletteItem[] {
	return SLASH_COMMAND_GROUPS.flatMap((group) => group.commands.map((row) => item(row, group.label)));
}

/** Kept for the canvas tests' name: the palette with no task in focus is the command set. */
export const t18Items = commandSetItems;

/** Whether a task verb does something to this task now. */
function appliesTo(verb: (typeof ON_TASK)[number], task: TaskView): boolean {
	switch (verb) {
		case "merge":
			return task.state === "proven";
		case "answer":
			return task.state === "needs-answer";
		case "retry":
			return task.state === "stopped";
		case "stop":
			return (
				task.state === "running" ||
				task.state === "waiting" ||
				task.state === "needs-answer" ||
				task.state === "queued"
			);
		default:
			return true;
	}
}

/** With a task in focus: ON THIS TASK · <name> first, the verbs that apply to it now, then the rest of the set. */
export function c11Items(input: { task: TaskView; board?: TaskBoard; proposedLessons?: number }): PaletteItem[] {
	const { task } = input;
	const ref = commandRef(task);
	const onTask = `ON THIS TASK · ${task.name}`;
	const rows = new Map(SLASH_COMMAND_GROUPS.flatMap((group) => group.commands.map((row) => [row.name, row] as const)));
	const level = task.proof?.level;
	const words: Partial<Record<(typeof ON_TASK)[number], string>> = {
		merge: task.pullRequest
			? `Merge PR #${task.pullRequest.number}${level ? ` · proven ✓ ${level}` : ""}`
			: `Merge it${level ? ` · proven ✓ ${level}` : ""}`,
		answer: task.question ? `Answer "${task.question.text}"` : undefined,
	};
	const first: PaletteItem[] = ON_TASK.filter((verb) => appliesTo(verb, task)).map((verb) => {
		const row = rows.get(verb)!;
		return {
			name: verb,
			text: words[verb] ?? row.description,
			group: onTask,
			shell: `${APP_NAME} ${verb} ${verb === "log" ? task.name : ref}`,
			task,
			...(verb === "answer" ? { needsWords: true } : {}),
		};
	});
	const taken = new Set<string>(first.map((each) => each.name));
	return [...first, ...commandSetItems().filter((each) => !taken.has(each.name))];
}

/** What Enter on an item does: run it (on its task), or put it in the prompt for its words. */
export type PaletteChoice = { kind: "run"; text: string } | { kind: "edit"; text: string };

export function chooseItem(item: PaletteItem): PaletteChoice {
	if (item.needsWords) return { kind: "edit", text: `/${item.name} ${item.task ? `${commandRef(item.task)} ` : ""}` };
	if (item.task) return { kind: "run", text: `/${item.name} ${commandRef(item.task)}` };
	return { kind: "run", text: `/${item.name}` };
}

/** The task in focus, when the chat has one and it is still on the board. */
export function focusedTask(surface: ChatSurface | undefined, board: TaskBoard | undefined): TaskView | undefined {
	const id = surface?.notedTask();
	if (!id || !board) return undefined;
	return board.views.find((view) => view.id === id);
}

/** The example the T18 hint gives: the most urgent task on the board, else the canvas's own. */
function exampleRef(board: TaskBoard | undefined): string {
	const first = board ? boardOrder(board.views)[0] : undefined;
	return first ? commandRef(first) : "231";
}

const pad = (text: string, width: number) => text + " ".repeat(Math.max(0, width - visibleWidth(text)));
const cut = (text: string, width: number) => truncateToWidth(text, Math.max(0, width), "…");

/** C11's: the name column, and how far from the right edge the shell column starts. */
const C11 = { name: 21, shellFromRight: 29, description: 60 };

/** The palette's state and drawing, shared by both layouts. Keys arrive through the chat's key handlers. */
export class PaletteView {
	readonly draft = new LineDraft();
	selected = 0;
	private top = 0;
	private proposedLessons: number | undefined;

	constructor(
		private readonly items: () => PaletteItem[],
		readonly layout: "t18" | "c11",
		private readonly board: () => TaskBoard | undefined,
	) {}

	setProposedLessons(count: number | undefined): void {
		this.proposedLessons = count;
	}

	get lessonsProposed(): number | undefined {
		return this.proposedLessons;
	}

	/** The items the filter keeps, in the order ↑↓ walks them. */
	matches(): PaletteItem[] {
		const query = this.draft.text.trim();
		const all = this.items();
		return query ? fuzzyFilter(all, query, (item) => item.name) : all;
	}

	move(by: number): void {
		const count = this.matches().length;
		this.selected = Math.min(Math.max(0, count - 1), Math.max(0, this.selected + by));
	}

	current(): PaletteItem | undefined {
		return this.matches()[this.selected];
	}

	/** The palette's rows: each group's heading and its commands, a blank row and the key hint. At most `room` rows. */
	render(width: number, room: number): string[] {
		return [...this.renderC11(width, Math.max(1, room - 2)), "", this.hint(width)];
	}

	/** The older name of `render`, kept for callers drawn against T18. */
	renderT18(width: number, room: number): string[] {
		return this.render(width, room);
	}

	private hint(width: number): string {
		const keys = "type to filter   ↑↓ choose   ⇥ complete   ↵ run   esc close";
		const ref = exampleRef(this.board());
		const shell = `   · each relay … runs from your shell too: /why ${ref} is ${APP_NAME} why ${ref}`;
		if (visibleWidth(`  ${keys}${shell}`) <= width) return theme.fg("muted", `  ${keys}${shell}`);
		return cut(theme.fg("muted", `  ${keys}`), width);
	}

	/** C11's rows: each group's heading, then its commands, as the canvas draws them under the prompt. */
	renderC11(width: number, room: number): string[] {
		const items = this.matches();
		this.selected = Math.min(this.selected, Math.max(0, items.length - 1));
		const filtered = this.draft.text.trim() !== "";
		// Under 100 columns the shell forms go, so what each command does keeps its room.
		// On a wide terminal the shell forms sit just past the longest description, not at the far edge.
		const shellAt =
			width < 100
				? width + 1
				: Math.min(2 + C11.name + C11.description, Math.max(C11.name + 2 + 20, width - C11.shellFromRight));
		const rows: Array<{ text: string; index?: number }> = [];
		let group = "";
		items.forEach((item, index) => {
			if (!filtered && item.group !== group) {
				group = item.group;
				rows.push({ text: `  ${theme.fg("muted", group)}` });
			}
			rows.push({ text: this.c11Row(item, index === this.selected, width, shellAt), index });
		});
		if (items.length === 0)
			rows.push({ text: `  ${theme.fg("muted", "no command matches · enter hands it to the prompt")}` });
		const body = Math.max(1, room);
		const at = Math.max(
			0,
			rows.findIndex((row) => row.index === this.selected),
		);
		this.top = Math.min(Math.max(0, rows.length - body), Math.max(at - body + 1, Math.min(this.top, at)));
		return rows.slice(this.top, this.top + body).map((row) => row.text);
	}

	private c11Row(item: PaletteItem, selected: boolean, width: number, shellAt: number): string {
		const name = pad(`/${item.name}`, C11.name);
		const descWidth = Math.max(4, shellAt - 2 - C11.name - 1);
		const text = pad(cut(item.text, descWidth), shellAt - 2 - C11.name);
		const shell = item.shell ? cut(item.shell, Math.max(0, width - shellAt)) : "";
		if (!selected) {
			return `  ${theme.bold(theme.fg("text", name))}${theme.fg("muted", `${text}${shell}`.replace(/\s+$/u, ""))}`;
		}
		const fill = Math.max(0, width - 2 - C11.name - visibleWidth(text) - visibleWidth(shell));
		const green = (words: string) => words.replace(/\S+/gu, (word) => theme.fg("success", word));
		const grey = (words: string) => words.replace(/\S+/gu, (word) => theme.fg("muted", word));
		return theme.bg(
			"selectedBg",
			`  ${theme.bold(theme.fg("success", `/${item.name}`))}${" ".repeat(C11.name - item.name.length - 1)}${green(text)}${grey(shell)}${" ".repeat(fill)}`,
		);
	}
}

/** Draws T18's rows just above the prompt (a menu block in the live region). */
class AbovePrompt implements Component {
	constructor(
		private readonly view: PaletteView,
		private readonly host: ChatSurfaceHost,
	) {}
	render(width: number): string[] {
		return this.view.renderT18(width, Math.max(4, this.host.rows() - 6));
	}
	invalidate(): void {}
}

export interface CommandPaletteOptions {
	host: ChatSurfaceHost;
	surface: ChatSurface;
	/** Runs a chosen command line ("/why 231"): a view of ours opens, a chat command runs, the rest is sent. */
	run: (text: string) => void;
	/** How many lessons wait for the person (C11's "· 1 proposed"), read when the palette opens. */
	proposedLessons?: () => Promise<number | undefined>;
}

/** The palette while it is open: its rows on the chat, its keys first. Closed by Esc, ↵, ⇥ or typing past it. */
export class CommandPalette {
	readonly view: PaletteView;
	private readonly disposers: Array<() => void> = [];
	private closed = false;

	constructor(private readonly options: CommandPaletteOptions) {
		const { host, surface } = options;
		const task = focusedTask(surface, host.board());
		this.view = task
			? new PaletteView(
					() =>
						c11Items({
							task: focusedTask(surface, host.board()) ?? task,
							board: host.board(),
							proposedLessons: this.view.lessonsProposed,
						}),
					"c11",
					() => host.board(),
				)
			: new PaletteView(t18Items, "t18", () => host.board());
	}

	get isClosed(): boolean {
		return this.closed;
	}

	open(): this {
		const { host, surface } = this.options;
		host.setEditorText("/");
		// Both moments draw just above the prompt, over the chat, so Home and the status line stay where they are.
		this.disposers.push(
			surface.addLiveBlock({
				id: "palette",
				order: 1000,
				menu: true,
				component: new AbovePrompt(this.view, host),
			}),
		);
		this.disposers.push(surface.addKeyHandler({ id: "palette", handle: (data) => this.handleKey(data) }));
		void this.options.proposedLessons?.().then(
			(count) => {
				this.view.setProposedLessons(count);
				host.requestRender();
			},
			() => {},
		);
		host.requestRender();
		return this;
	}

	close(prompt: string): void {
		if (this.closed) return;
		this.closed = true;
		for (const dispose of this.disposers.splice(0).reverse()) dispose();
		// A command handed over for its words ("/why ") gets its last space typed, so the prompt's completion opens on
		// what it takes right away: the tasks, models or chats (decision 20).
		if (/^\/\S+ $/u.test(prompt)) {
			this.options.host.setEditorText(prompt.slice(0, -1));
			this.options.host.typeIntoEditor(" ");
		} else this.options.host.setEditorText(prompt);
		this.options.host.requestRender();
	}

	/** Every key goes here first while it is open. */
	handleKey(data: string): boolean {
		if (this.closed) return false;
		const { host } = this.options;
		const typed = this.view.draft.text;
		if (matchesKey(data, "escape")) {
			// Esc keeps what was typed, so nothing is lost; a bare "/" goes.
			this.close(typed ? `/${typed}` : "");
			return true;
		}
		if (matchesKey(data, "up")) {
			this.view.move(-1);
		} else if (matchesKey(data, "down")) {
			this.view.move(1);
		} else if (matchesKey(data, "tab")) {
			const item = this.view.current();
			this.close(item ? `/${item.name} ` : `/${typed}`);
		} else if (matchesKey(data, "enter")) {
			const item = this.view.current();
			if (!item) {
				this.close(typed ? `/${typed}` : "");
				return true;
			}
			const choice = chooseItem(item);
			if (choice.kind === "edit") {
				this.close(choice.text);
			} else {
				if (item.task) this.options.surface.noteTask(item.task.id);
				this.close("");
				this.options.run(choice.text);
			}
		} else if (matchesKey(data, "backspace") && typed === "") {
			this.close("");
		} else if (this.view.draft.handle(data)) {
			this.view.selected = 0;
			const text = this.view.draft.text;
			// A space ends the command's name: its words are the prompt's. Past the last match, the prompt's own
			// completion (extensions, skills, prompts, every other command) takes over.
			if (text.includes(" ") || this.view.matches().length === 0) this.close(`/${text}`);
			else host.setEditorText(`/${text}`);
		} else {
			// Any other key (ctrl+c, ctrl+d, …) closes the palette, keeps what was typed, and goes on to the prompt.
			this.close(`/${typed}`);
			return false;
		}
		host.requestRender();
		return true;
	}
}
