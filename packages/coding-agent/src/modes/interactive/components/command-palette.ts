/**
 * C11 · T18 · THE / PALETTE (match the canvas, 30 Oct 2026). `/` on an empty prompt lists exactly the commands the
 * canvas draws, in its groups and words (decision 12). Every other command still works when typed: anything typed past
 * the last match, or after a space, goes to the prompt, whose own completion takes over.
 *
 * Two drawings, one per moment:
 *
 * - **T18, no task in focus.** Two columns just above the prompt, over the chat, so the Needs-you block and the rest of
 *   Home stay where they are; the prompt shows `› /` and the status line stays:
 *
 *       ON TASKS                                                    ON THIS REPO
 *       › /watch      tail a task's log                               /snapshot    build or check the snapshot
 *         /why        the router's and verifier's reasons            /lessons     accept or remove lessons
 *         …
 *       Each one is also a shell command: /why 231 is relay why 231.   type to fuzzy-filter   ↑↓ choose   ⇥ complete   esc close
 *
 * - **C11, a task in focus** (the chat turned to it: a card about it, or a task verb run on it here;
 *   `ChatSurface.noteTask`). One column under the prompt, grouped ON THIS TASK · <name>, TASKS, THIS REPO, each row
 *   with what it does now and its shell form; the status line says `↑↓ choose · tab complete · enter run · each works
 *   from your shell`.
 *
 * Data words are the board's: the task's name and pull request, its proof level, a stopped task to retry, how many
 * lessons wait. Layout, labels, order and colours are the canvas's.
 *
 * Keys: ↑↓ choose, ↵ run (a task verb on its task; a command that needs words is put in the prompt), ⇥ completes into
 * the prompt, Esc closes and keeps what was typed, ⌫ on the bare `/` takes it back out.
 */

import { type Component, fuzzyFilter, matchesKey, truncateToWidth, visibleWidth } from "@relay/tui";
import type { TaskBoard } from "../../../cli/task-verbs.js";
import { boardOrder, taskRef } from "../../../cli/task-words.js";
import { APP_NAME } from "../../../config.js";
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

const LEFT = "ON TASKS";
const RIGHT = "ON THIS REPO";

/** T18's two columns, word for word. */
export function t18Items(): PaletteItem[] {
	const left: Array<[string, string, Partial<PaletteItem>?]> = [
		["watch", "tail a task's log"],
		["why", "the router's and verifier's reasons"],
		["open", "open a pull request"],
		["stop", "stop an agent"],
		["resume", "start it again", { inline: true }],
		["retry", "run a stopped task again"],
		["queue", "hand a task to the daemon", { needsWords: true }],
		["log", "every command a task ran"],
		["undo", "turn · files · effects you can't undo"],
		["theme", "auto · light · dark"],
	];
	const right: Array<[string, string, Partial<PaletteItem>?]> = [
		["snapshot", "build or check the snapshot"],
		["lessons", "accept or remove lessons"],
		["config", "agents, budgets, scope"],
		["chat", "talk about the code, change nothing", { needsWords: true }],
		["status", "what's running, waiting, needs your answer"],
		["usage", "5-hour and weekly limits, per agent"],
		["copy", "last answer or a code block, as markdown"],
		["export", "md | html | json"],
		["motion", "full | reduced | off"],
	];
	return [
		...left.map(([name, text, extra]) => ({ name, text, group: LEFT, ...extra })),
		...right.map(([name, text, extra]) => ({ name, text, group: RIGHT, ...extra })),
	];
}

/** C11's three groups, word for word, with the board's data where the canvas shows some. */
export function c11Items(input: { task: TaskView; board?: TaskBoard; proposedLessons?: number }): PaletteItem[] {
	const { task } = input;
	const ref = commandRef(task);
	const onTask = `ON THIS TASK · ${task.name}`;
	const proof = task.proof;
	const level = proof?.level;
	const mergeWords = [
		task.pullRequest ? `merge PR #${task.pullRequest.number}` : "merge it",
		task.state === "proven"
			? `proven ✓${level ? ` ${level}` : ""}${level === "L2" || level === "L3" ? ", CI passed" : ""}`
			: "",
	]
		.filter(Boolean)
		.join(" · ");
	const picked = task.arms.find((arm) => arm.ended?.picked)?.name ?? proof?.by;
	const stopped = input.board ? boardOrder(input.board.views).find((view) => view.state === "stopped") : undefined;
	const stoppedName = stopped
		? stopped.name.startsWith("#")
			? stopped.name
			: stopped.pullRequest
				? `#${stopped.pullRequest.number}`
				: stopped.name
		: undefined;
	const proposed = input.proposedLessons ?? 0;
	const shell = (words: string) => `${APP_NAME} ${words}`;
	return [
		{ name: "merge", text: mergeWords, group: onTask, shell: shell(`merge ${ref}`), task },
		{ name: "diff", text: "review the diff here, hunk by hunk", group: onTask, shell: shell(`diff ${ref}`), task },
		{
			name: "why",
			text: `why ${picked ?? "this agent"} was picked, and Relay's checks, with numbers`,
			group: onTask,
			shell: shell(`why ${ref}`),
			task,
		},
		{
			name: "log",
			text: "every command each agent and Relay ran",
			group: onTask,
			shell: shell(`log ${task.name}`),
			task,
		},
		{
			name: "undo",
			text: "turn: retract last message · files: restore snapshot · effects: what can't be undone",
			group: onTask,
			shell: shell("undo <scope>"),
		},
		{
			name: "copy",
			text: "last answer or a picked code block, as raw markdown",
			group: onTask,
			shell: shell("copy"),
		},
		{
			name: "queue",
			text: "hand a task to Relay and keep going",
			group: "TASKS",
			shell: shell('queue "…"'),
			needsWords: true,
		},
		{
			name: "watch",
			text: "attach to claude or codex, unmodified · ctrl+] then d detaches",
			group: "TASKS",
			shell: shell("watch"),
		},
		{
			name: "answer",
			text: "answer a parked question · the task picks up",
			group: "TASKS",
			shell: shell("answer"),
			needsWords: true,
		},
		{
			name: "retry",
			text: `run a stopped task again${stoppedName ? ` · ${stoppedName} ✗ stopped` : ""}`,
			group: "TASKS",
			shell: shell(`retry${stopped ? ` ${taskRef(stopped)}` : ""}`),
			...(stopped ? { task: stopped } : {}),
		},
		{ name: "stop", text: "stop one agent, or a whole task", group: "TASKS", shell: shell("stop") },
		{
			name: "status",
			text: "queued ○ · running ⠹ · waiting ◷ · needs your answer ? · stopped ✗ · proven ✓",
			group: "TASKS",
			shell: shell("status"),
		},
		{
			name: "lessons",
			text: `accept or remove what Relay learned${proposed > 0 ? ` · ${proposed} proposed` : ""}`,
			group: "THIS REPO",
			shell: shell("lessons"),
		},
		{
			name: "usage",
			text: "your Claude and ChatGPT plan limits, per task",
			group: "THIS REPO",
			shell: shell("usage"),
		},
		{
			name: "export",
			text: "save a task's transcript as md, html or json",
			group: "THIS REPO",
			shell: shell("export md|html|json"),
		},
		{
			name: "motion",
			text: "full · reduced · off · reduced freezes the spinner, never timers",
			group: "THIS REPO",
			shell: shell("config motion"),
		},
		{
			name: "theme",
			text: "auto, follows your terminal background · colour-blind safe diffs",
			group: "THIS REPO",
			shell: shell("config theme"),
		},
		{
			name: "config",
			text: "agents, proof commands, allowed / never, budget, sandbox, notifications",
			group: "THIS REPO",
			shell: shell("config"),
		},
	];
}

/** What Enter on an item does: run it (on its task), or put it in the prompt for its words. */
export type PaletteChoice = { kind: "run"; text: string } | { kind: "edit"; text: string };

export function chooseItem(item: PaletteItem): PaletteChoice {
	if (item.needsWords) return { kind: "edit", text: `/${item.name} ` };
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

/** T18's column layout: where each column starts, and each column's name width. */
const T18 = { right: 60, leftName: 12, rightName: 13, twoColumns: 120 };
/** C11's: the name column, and how far from the right edge the shell column starts. */
const C11 = { name: 21, shellFromRight: 29 };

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

	/** T18's rows: headings, two columns (one under 120 columns), a blank row and the hint. At most `room` rows. */
	renderT18(width: number, room: number): string[] {
		const items = this.matches();
		this.selected = Math.min(this.selected, Math.max(0, items.length - 1));
		const filtered = this.draft.text.trim() !== "";
		const hintLine = this.t18Hint(width);
		if (width < T18.twoColumns || filtered) {
			const rows: Array<{ text: string; index?: number }> = [];
			let group = "";
			items.forEach((item, index) => {
				if (!filtered && item.group !== group) {
					group = item.group;
					rows.push({ text: theme.fg("muted", group) });
				}
				rows.push({ text: this.t18Cell(item, index === this.selected, width, T18.leftName), index });
			});
			if (items.length === 0)
				rows.push({ text: theme.fg("muted", "  no command matches · enter hands it to the prompt") });
			const body = Math.max(1, room - 2);
			const at = Math.max(
				0,
				rows.findIndex((row) => row.index === this.selected),
			);
			this.top = Math.min(Math.max(0, rows.length - body), Math.max(at - body + 1, Math.min(this.top, at)));
			return [...rows.slice(this.top, this.top + body).map((row) => row.text), "", hintLine];
		}
		const left = items.filter((item) => item.group === LEFT);
		const right = items.filter((item) => item.group === RIGHT);
		const leftRows: Array<Array<{ item: PaletteItem; index: number }>> = [];
		for (const item of left) {
			const index = items.indexOf(item);
			if (item.inline && leftRows.length > 0) leftRows.at(-1)!.push({ item, index });
			else leftRows.push([{ item, index }]);
		}
		const rows = Math.max(leftRows.length, right.length);
		const lines = [`${theme.fg("muted", pad(LEFT, T18.right))}${theme.fg("muted", RIGHT)}`];
		for (let row = 0; row < rows; row++) {
			const cells = leftRows[row] ?? [];
			const leftSelected = cells.some((cell) => cell.index === this.selected);
			let leftText = "";
			cells.forEach((cell, at) => {
				const marker = cell.index === this.selected ? "› " : "  ";
				if (at === 0) leftText += `${marker}${pad(`/${cell.item.name}`, T18.leftName)}${cell.item.text}`;
				else leftText += `  ${marker}${pad(`/${cell.item.name}`, 9)}${cell.item.text}`;
			});
			const leftCell = pad(cut(leftText, T18.right - 1), T18.right);
			const rightItem = right[row];
			const rightIndex = rightItem ? items.indexOf(rightItem) : -1;
			const rightSelected = rightIndex === this.selected;
			const rightName = rightItem ? `${pad(`/${rightItem.name}`, T18.rightName)}${rightItem.text}` : "";
			// The canvas draws the right column one cell in on a plain row, and two in beside a selected one.
			const rightCell = cut(
				rightItem ? `${rightSelected ? "› " : leftSelected ? "  " : " "}${rightName}` : "",
				width - T18.right,
			);
			if (leftSelected) {
				lines.push(
					`${theme.bg("selectedBg", theme.fg("text", `${leftCell}  `))}${theme.fg("text", rightCell.slice(2))}`,
				);
			} else if (rightSelected) {
				lines.push(
					`${theme.fg("text", leftCell)}${theme.bg("selectedBg", theme.fg("text", pad(rightCell, width - T18.right)))}`,
				);
			} else {
				lines.push(theme.fg("text", `${leftCell}${rightCell}`.replace(/\s+$/u, "")));
			}
		}
		const out = [...lines, "", hintLine];
		return out.length > room ? out.slice(out.length - room) : out;
	}

	private t18Cell(item: PaletteItem, selected: boolean, width: number, nameWidth: number): string {
		const text = cut(`${selected ? "› " : "  "}${pad(`/${item.name}`, nameWidth)}${item.text}`, width);
		return selected ? theme.bg("selectedBg", theme.fg("text", pad(text, width))) : theme.fg("text", text);
	}

	private t18Hint(width: number): string {
		const ref = exampleRef(this.board());
		const keys = "   type to fuzzy-filter   ↑↓ choose   ⇥ complete   esc close";
		const full = `${theme.fg("muted", `Each one is also a shell command: /why ${ref} is`)} ${theme.fg("text", `${APP_NAME} why ${ref}`)}${theme.fg("muted", `.${keys}`)}`;
		if (visibleWidth(full) <= width) return full;
		return cut(theme.fg("muted", keys.trimStart()), width);
	}

	/** C11's rows: each group's heading, then its commands, as the canvas draws them under the prompt. */
	renderC11(width: number, room: number): string[] {
		const items = this.matches();
		this.selected = Math.min(this.selected, Math.max(0, items.length - 1));
		const filtered = this.draft.text.trim() !== "";
		// Under 100 columns the shell forms go, so what each command does keeps its room.
		const shellAt = width < 100 ? width + 1 : Math.max(C11.name + 2 + 20, width - C11.shellFromRight);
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

/** Draws C11's rows under the prompt (a live block below it). */
class BelowPrompt implements Component {
	constructor(
		private readonly view: PaletteView,
		private readonly host: ChatSurfaceHost,
	) {}
	render(width: number): string[] {
		return this.view.renderC11(width, Math.max(4, this.host.rows() - 8));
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
		if (this.view.layout === "c11") {
			this.disposers.push(
				surface.addLiveBlock({
					id: "palette",
					order: 1000,
					place: "below",
					component: new BelowPrompt(this.view, host),
				}),
				surface.addStatusSegment({
					id: "palette-keys",
					side: "keys",
					order: 90,
					render: () => theme.fg("muted", "↑↓ choose · tab complete · enter run · each works from your shell"),
				}),
			);
		} else {
			this.disposers.push(
				surface.addLiveBlock({
					id: "palette",
					order: 1000,
					menu: true,
					component: new AbovePrompt(this.view, host),
				}),
			);
		}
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
		this.options.host.setEditorText(prompt);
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
