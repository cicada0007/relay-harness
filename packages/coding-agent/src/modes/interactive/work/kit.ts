/**
 * What the terminal's screens (D-86) are made of: a screen, the menu a person moves through with ↑ ↓ and Enter (its
 * choices, and the fields typed into in the prompt box), and what a screen may ask of the view that shows it.
 */

import { Input } from "@relay/tui";
import { homeAiAndLimit, homeName } from "../../../core/self/home-lines.js";
import type { FirstRunRoute } from "../../../core/window/first-run.js";
import type { SelfRecord, WindowState } from "../../../panel/api-types.js";
import { column, GLYPH, type KeyHint, look, promptBox, row } from "./look.js";
import type { WorkApi, WorkPorts } from "./ports.js";

/** Every screen, by the window's route names, and the ones only the terminal has so far. */
export type WorkRoute = FirstRunRoute | "about-you" | "board" | "needs" | "morning";

/** The keys every screen is given, already read through the keybindings. */
export type WorkKey = "up" | "down" | "enter" | "escape" | "source" | "board";

export interface WorkHeader {
	project?: string;
	branch?: string;
	/** A step ("Step 1 of 4"), or the AI and the spending limit on a project's screens. */
	right?: string;
	rightTone?: "muted" | "amber";
}

export interface WorkStatus {
	glyph?: string;
	counts?: string[];
}

export interface WorkBody {
	lines: string[];
	/** The line to keep in sight when the body is taller than the screen: the selected one. */
	focus?: number;
}

export interface WorkScreen {
	header(): WorkHeader;
	body(width: number): WorkBody;
	/** The keys that work now, the one that moves the person forward first; at most five are shown. */
	hints(): KeyHint[];
	status?(): WorkStatus;
	/** The field the selection is on, which then takes what is typed. */
	field?(): Field | undefined;
	/** A key; true when the screen did something with it. */
	key(key: WorkKey): boolean;
	/** Where Esc goes when the screen does not use it. */
	back?(): WorkRoute | undefined;
	/** This screen's own keys, for the `?` list. */
	help?(): KeyHint[];
	/** Whether something on it is running, so the spinner turns. */
	busy?(): boolean;
	open?(): void;
	close?(): void;
}

/** What a screen can ask of the view that shows it. */
export interface WorkContext {
	api: WorkApi;
	ports: WorkPorts;
	go(route: WorkRoute, params?: Record<string, string>): void;
	/** Draws the screen again. */
	update(): void;
	/** The spinner's frame now. */
	spinner(): string;
	/** Runs `fn` every `ms` while the screen is shown. */
	every(ms: number, fn: () => void): void;
	now(): number;
}

/** A text field in the prompt box: a label over it, the mark, the text, and the placeholder while it is empty. */
export class Field {
	readonly input = new Input();

	constructor(
		readonly placeholder: string,
		options: { label?: string; masked?: boolean; value?: string; spaced?: boolean } = {},
	) {
		this.label = options.label;
		this.spaced = options.spaced === true;
		this.input.masked = options.masked === true;
		if (options.value) this.value = options.value;
	}

	readonly label: string | undefined;
	/** A blank line above it, where it follows a list of choices. */
	readonly spaced: boolean;

	get value(): string {
		return this.input.getValue();
	}

	/** Replaces the text, with the cursor after it, as if it had been pasted. */
	set value(text: string) {
		this.input.setValue("");
		if (text !== "") this.input.handleInput(`\x1b[200~${text}\x1b[201~`);
	}

	render(width: number, active: boolean): string[] {
		const inner = Math.max(4, width - 6);
		this.input.focused = active;
		// The field's own line, less the "> " it draws in front, which the prompt box's mark replaces.
		const typed = active ? (this.input.render(inner + 2)[0] ?? "").slice(2).replace(/ +$/u, "") : "";
		let line: string;
		if (this.value === "") line = `${typed}${look.muted(this.placeholder)}`;
		else if (active) line = typed;
		else line = this.input.masked ? "*".repeat(this.value.length) : this.value;
		return [...(this.spaced ? [""] : []), ...(this.label ? [look.muted(this.label)] : []), ...promptBox(line, width)];
	}
}

/** One choice of a menu: its name, what it means, where it goes; a disabled one is passed over. */
export interface Choice {
	id: string;
	name: string;
	detail?: string;
	go?: string;
	glyph?: string;
	disabled?: boolean;
}

type MenuItem = { kind: "choice"; choice: Choice } | { kind: "field"; field: Field };

/**
 * The choices and fields a person moves through with ↑ ↓, in the order they are drawn, wrapping at the ends as the
 * window's lists do. Enter on a choice is the screen's to answer; on a field, what is typed is.
 */
export class Menu {
	private items: MenuItem[] = [];
	index = 0;

	constructor(private readonly nameWidth = 18) {}

	set(items: Array<Choice | Field>): this {
		const previous = this.selectedId();
		this.items = items.map((item) =>
			item instanceof Field ? { kind: "field", field: item } : { kind: "choice", choice: item },
		);
		const again = previous === undefined ? -1 : this.items.findIndex((item) => idOf(item) === previous);
		this.index = again >= 0 ? again : this.firstEnabled();
		return this;
	}

	/** Puts the selection on the item with this id, or on this field. */
	select(target: string | Field): void {
		const at = this.items.findIndex((item) =>
			typeof target === "string" ? idOf(item) === target : item.kind === "field" && item.field === target,
		);
		if (at >= 0) this.index = at;
	}

	selected(): Choice | undefined {
		const item = this.items[this.index];
		return item?.kind === "choice" && !item.choice.disabled ? item.choice : undefined;
	}

	field(): Field | undefined {
		const item = this.items[this.index];
		return item?.kind === "field" ? item.field : undefined;
	}

	move(delta: 1 | -1): boolean {
		if (this.items.length === 0) return false;
		for (let step = 1; step <= this.items.length; step++) {
			const at = (this.index + delta * step + this.items.length * step) % this.items.length;
			const item = this.items[at];
			if (item && !(item.kind === "choice" && item.choice.disabled)) {
				this.index = at;
				return true;
			}
		}
		return false;
	}

	/** The menu's lines, and which of them is the selected one. */
	render(width: number): { lines: string[]; focus: number } {
		const lines: string[] = [];
		let focus = 0;
		this.items.forEach((item, at) => {
			const selected = at === this.index;
			if (selected) focus = lines.length;
			if (item.kind === "field") {
				lines.push(...item.field.render(width, selected));
				return;
			}
			lines.push(choiceRow(item.choice, selected, width, this.nameWidth));
		});
		return { lines, focus };
	}

	private selectedId(): string | undefined {
		const item = this.items[this.index];
		return item ? idOf(item) : undefined;
	}

	private firstEnabled(): number {
		const at = this.items.findIndex((item) => !(item.kind === "choice" && item.choice.disabled));
		return at < 0 ? 0 : at;
	}
}

function idOf(item: MenuItem): string {
	return item.kind === "choice" ? item.choice.id : `field:${item.field.label ?? item.field.placeholder}`;
}

/** A choice as a row: the name padded to a column, the detail in muted, where it goes at the right. */
export function choiceRow(choice: Choice, selected: boolean, width: number, nameWidth: number): string {
	const name = column(choice.name, nameWidth);
	const shown = choice.disabled ? look.muted(name) : look.fg(name);
	return row(
		{
			...(choice.glyph ? { glyph: choice.glyph } : {}),
			text: `${shown}${choice.detail ? look.muted(choice.detail) : ""}`,
			...(choice.go ? { right: look.muted(choice.go) } : {}),
			selected,
			plain: { text: `${name}${choice.detail ?? ""}`, ...(choice.go ? { right: choice.go } : {}) },
		},
		width,
	);
}

/** "✓ You're in, maya." */
export function doneLine(text: string): string {
	return `${look.green(GLYPH.done)} ${look.fg(text)}`;
}

/** What went wrong, in red behind ✗, wrapped. */
export function problemLines(text: string, width: number): string[] {
	const [first = "", ...rest] = wrapWords(text, width - 2);
	return [`${look.red(GLYPH.failed)} ${look.fg(first)}`, ...rest.map((line) => `  ${look.fg(line)}`)];
}

/** Plain words wrapped at spaces to the width. */
export function wrapWords(text: string, width: number): string[] {
	const words = text.split(/\s+/u).filter((word) => word !== "");
	const lines: string[] = [];
	let line = "";
	for (const word of words) {
		if (line === "") line = word;
		else if (line.length + 1 + word.length <= width) line = `${line} ${word}`;
		else {
			lines.push(line);
			line = word;
		}
	}
	if (line !== "") lines.push(line);
	return lines.length > 0 ? lines : [""];
}

/** The message of whatever was thrown. */
export function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** A project's header: its name in the person's words, its branch, and the AI and the spending limit on the right. */
export function projectHeader(record: SelfRecord | undefined, state: WindowState | undefined): WorkHeader {
	if (!record || !state) return {};
	const right = homeAiAndLimit(record, state);
	return {
		project: homeName(record, state),
		...(record.branch ? { branch: record.branch.name } : {}),
		...(right ? { right } : {}),
	};
}
