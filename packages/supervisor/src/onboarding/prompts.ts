import { getSelectListTheme, initTheme, theme } from "@relay/coding-agent";
import {
	type Component,
	getKeybindings,
	Input,
	ProcessTerminal,
	SelectList,
	Text,
	TUI,
	truncateToWidth,
} from "@relay/tui";
import { formatDuration } from "./publish.js";

const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const NAVIGATION_KEYS = ["tui.select.up", "tui.select.down", "tui.select.confirm", "tui.select.cancel"] as const;

export class PromptCancelled extends Error {
	constructor() {
		super("Cancelled");
	}
}

let themeReady = false;

function ensureTheme(): void {
	if (!themeReady) {
		initTheme();
		themeReady = true;
	}
}

export function isInteractive(): boolean {
	return process.stdin.isTTY === true && process.stdout.isTTY === true;
}

function write(line: string): void {
	process.stdout.write(`${line}\n`);
}

/** Static output between prompts. One glyph vocabulary: ⬢ step, ✓ done, ✗ failed, ! needs attention. */
export const out = {
	heading(text: string, right?: string): void {
		ensureTheme();
		write(`\n${theme.fg("accent", "⬢")} ${theme.bold(text)}${right ? `  ${theme.fg("dim", right)}` : ""}`);
	},
	info(text: string): void {
		ensureTheme();
		write(`  ${text}`);
	},
	dim(text: string): void {
		ensureTheme();
		write(`  ${theme.fg("dim", text)}`);
	},
	ok(text: string, detail?: string): void {
		ensureTheme();
		write(`  ${theme.fg("success", "✓")} ${text}${detail ? `  ${theme.fg("dim", detail)}` : ""}`);
	},
	fail(text: string, detail?: string): void {
		ensureTheme();
		write(`  ${theme.fg("error", "✗")} ${text}${detail ? `  ${theme.fg("dim", detail)}` : ""}`);
	},
	warn(text: string, detail?: string): void {
		ensureTheme();
		write(`  ${theme.fg("warning", "!")} ${text}${detail ? `  ${theme.fg("dim", detail)}` : ""}`);
	},
	code(text: string): string {
		ensureTheme();
		return theme.fg("accent", text);
	},
	muted(text: string): string {
		ensureTheme();
		return theme.fg("dim", text);
	},
};

export interface Choice<T extends string> {
	value: T;
	label: string;
	description?: string;
}

export interface SelectOptions<T extends string> {
	message: string;
	choices: Array<Choice<T>>;
	/** Show a query line; typing narrows the list by label and description. */
	filterable?: boolean;
	maxVisible?: number;
	hint?: string;
}

export function select<T extends string>(options: SelectOptions<T>): Promise<T> {
	return runPrompt<T>(
		options.message,
		(done, cancel, requestRender) => new Picker(options, done, cancel, requestRender),
	);
}

export async function confirm(message: string, defaultYes = true): Promise<boolean> {
	const yes: Choice<"yes" | "no"> = { value: "yes", label: "Yes" };
	const no: Choice<"yes" | "no"> = { value: "no", label: "No" };
	return (await select({ message, choices: defaultYes ? [yes, no] : [no, yes] })) === "yes";
}

export interface TextOptions {
	message: string;
	placeholder?: string;
	initial?: string;
	/** Masks the value on screen and in the answer summary. */
	secret?: boolean;
	/** Accept an empty answer instead of asking again. */
	allowEmpty?: boolean;
	validate?: (value: string) => string | undefined;
}

export function text(options: TextOptions): Promise<string> {
	return runPrompt<string>(
		options.message,
		(done, cancel, requestRender) => new TextField(options, done, cancel, requestRender),
	);
}

/**
 * Runs slow work behind a spinner and leaves one timed result line. The terminal stays in normal mode,
 * so Ctrl+C keeps its usual meaning while long commands run.
 */
export async function spin<T>(
	label: string,
	work: (update: (message: string) => void) => Promise<T>,
	describe?: (value: T) => string,
): Promise<T> {
	ensureTheme();
	const startedAt = Date.now();
	const tty = process.stdout.isTTY === true;
	let message = label;
	let frame = 0;
	const draw = () => {
		const glyph = theme.fg("accent", SPINNER_FRAMES[frame++ % SPINNER_FRAMES.length]);
		process.stdout.write(
			`\r\x1b[2K  ${glyph} ${theme.fg("muted", truncateToWidth(message, (process.stdout.columns ?? 80) - 6))}`,
		);
	};
	const timer = tty ? setInterval(draw, 80) : undefined;
	if (tty) draw();
	const clear = () => {
		if (timer) clearInterval(timer);
		if (tty) process.stdout.write("\r\x1b[2K");
	};
	try {
		const value = await work((next) => {
			message = next;
		});
		clear();
		out.ok(describe ? describe(value) : label, formatDuration(Date.now() - startedAt));
		return value;
	} catch (error) {
		clear();
		out.fail(label, error instanceof Error ? error.message.split("\n", 1)[0] : undefined);
		throw error;
	}
}

type Finish<T> = (value: T, answer: string) => void;

function runPrompt<T>(
	message: string,
	create: (done: Finish<T>, cancel: () => void, requestRender: () => void) => Component,
): Promise<T> {
	ensureTheme();
	if (!isInteractive()) {
		return Promise.reject(
			new Error(`"${message}" needs an interactive terminal; pass the answer as a flag instead.`),
		);
	}
	return new Promise((resolve, reject) => {
		const tui = new TUI(new ProcessTerminal());
		let settled = false;
		const close = (summary: string, after: () => void) => {
			if (settled) return;
			settled = true;
			tui.clear();
			tui.addChild(new Text(summary, 0, 0));
			tui.requestRender(true);
			setImmediate(() => {
				tui.stop();
				after();
			});
		};
		const component = create(
			(value, answer) =>
				close(`${theme.fg("success", "✓")} ${message}  ${theme.fg("muted", answer)}`, () => resolve(value)),
			() =>
				close(`${theme.fg("dim", "–")} ${message}  ${theme.fg("dim", "stopped")}`, () =>
					reject(new PromptCancelled()),
				),
			() => tui.requestRender(),
		);
		tui.addChild(component);
		tui.setFocus(component);
		tui.start();
	});
}

class Picker<T extends string> implements Component {
	private readonly query = new Input();
	private list: SelectList | undefined;
	private visible: Array<Choice<T>> = [];

	constructor(
		private readonly options: SelectOptions<T>,
		private readonly done: Finish<T>,
		private readonly cancel: () => void,
		private readonly requestRender: () => void,
	) {
		this.rebuild();
	}

	render(width: number): string[] {
		const lines = [`${theme.fg("accent", "?")} ${theme.bold(this.options.message)}`];
		if (this.options.filterable) {
			const typed = this.query.getValue();
			lines.push(`  ${theme.fg("dim", "›")} ${typed || theme.fg("dim", "type to filter")}`);
		}
		lines.push(...(this.list ? this.list.render(width) : [`  ${theme.fg("warning", "No matches")}`]));
		if (this.options.hint) {
			lines.push(`  ${theme.fg("dim", this.options.hint)}`);
		}
		return lines.map((line) => truncateToWidth(line, width));
	}

	handleInput(data: string): void {
		const keys = getKeybindings();
		if (NAVIGATION_KEYS.some((id) => keys.matches(data, id))) {
			if (this.list) {
				this.list.handleInput(data);
			} else if (keys.matches(data, "tui.select.cancel")) {
				this.cancel();
			}
		} else if (this.options.filterable) {
			const before = this.query.getValue();
			this.query.handleInput(data);
			if (this.query.getValue() !== before) {
				this.rebuild();
			}
		}
		this.requestRender();
	}

	invalidate(): void {}

	private rebuild(): void {
		const needle = this.query.getValue().trim().toLowerCase();
		this.visible = needle
			? this.options.choices.filter((choice) =>
					`${choice.label} ${choice.description ?? ""}`.toLowerCase().includes(needle),
				)
			: this.options.choices;
		if (this.visible.length === 0) {
			this.list = undefined;
			return;
		}
		const list = new SelectList(
			this.visible.map((choice) => ({ value: choice.value, label: choice.label, description: choice.description })),
			this.options.maxVisible ?? 8,
			getSelectListTheme(),
		);
		list.onSelect = (item) => {
			const choice = this.visible.find((candidate) => candidate.value === item.value);
			if (choice) this.done(choice.value, choice.label);
		};
		list.onCancel = () => this.cancel();
		this.list = list;
	}
}

class TextField implements Component {
	private readonly input = new Input();
	private error: string | undefined;

	constructor(
		private readonly options: TextOptions,
		done: Finish<string>,
		cancel: () => void,
		private readonly requestRender: () => void,
	) {
		if (options.initial) this.input.setValue(options.initial);
		this.input.onSubmit = (value) => {
			const trimmed = value.trim();
			if (!trimmed && options.allowEmpty) {
				done("", "(empty)");
				return;
			}
			const problem = trimmed ? options.validate?.(trimmed) : "Enter a value, or press Esc to stop.";
			if (problem) {
				this.error = problem;
				this.requestRender();
				return;
			}
			done(trimmed, options.secret ? mask(trimmed) : trimmed);
		};
		this.input.onEscape = cancel;
	}

	render(width: number): string[] {
		const value = this.input.getValue();
		const shown = this.options.secret ? mask(value) : value;
		const lines = [
			`${theme.fg("accent", "?")} ${theme.bold(this.options.message)}`,
			`  ${theme.fg("accent", "›")} ${shown || theme.fg("dim", this.options.placeholder ?? "")}`,
		];
		if (this.error) {
			lines.push(`  ${theme.fg("error", this.error)}`);
		}
		return lines.map((line) => truncateToWidth(line, width));
	}

	handleInput(data: string): void {
		this.error = undefined;
		this.input.handleInput(data);
		this.requestRender();
	}

	invalidate(): void {}
}

function mask(value: string): string {
	return value ? `${"•".repeat(Math.min(value.length, 16))} (${value.length} chars)` : "";
}
