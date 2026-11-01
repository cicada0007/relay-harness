/**
 * Generic selector component for extensions.
 * Displays a list of string options with keyboard navigation.
 */

import { Container, decodeKittyPrintable, getKeybindings, Spacer, Text, type TUI } from "@relay/tui";
import { readYesNo } from "../../../utils/yes-no.js";
import { theme } from "../theme/theme.js";
import { CountdownTimer } from "./countdown-timer.js";
import { keyHint, rawKeyHint } from "./keybinding-hints.js";
import { getMenuListLayout, MenuList, MenuPanel, MenuRow, type MenuViewportProvider } from "./menu-panel.js";

export interface ExtensionSelectorOptions {
	tui?: TUI;
	timeout?: number;
	getRows?: () => number;
}

const PREFERRED_VISIBLE_OPTIONS = 8;
const OPTION_LIST_RESERVED_BASE_ROWS = 5;
const OPTION_SCROLL_INDICATOR_ROWS = 1;

function splitTitleAndDescription(value: string): { title: string; description?: string; descriptionRows: number } {
	const lines = value
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => line.length > 0);
	const [title = "", ...descriptionLines] = lines;
	return {
		title,
		description: descriptionLines.length > 0 ? descriptionLines.join("\n") : undefined,
		descriptionRows: descriptionLines.length,
	};
}

/** "Yes", "Yes, start both", "Continue", "Keep it": the option a typed yes picks. */
const YES_OPTION = /^(?:yes|go|start|keep|retry|ok|okay|sure|continue)\b/iu;
/** "No", "Not now", "Cancel", "Leave it": the option a typed no picks. */
const NO_OPTION = /^(?:no|not now|leave|later|cancel|skip|don'?t)\b/iu;
/** Leading marks a row starts with ("● ", "✓ ", "  ") are not part of its name. */
const ROW_MARKS = /^[\s●○✓✗›>*-]+/u;

/**
 * What words typed at a menu choose (developer-grade round, integration, 1 Nov 2026): the founder typed "no" at
 * /login's list and Enter opened its first row. A number picks that row; yes picks the row that says yes (Yes,
 * Continue, Keep…); no picks the row that says no, or backs out of a menu that has none, changing nothing; words that
 * begin exactly one row's name pick it ("codex"). Undefined: none of these, so Enter does nothing with them.
 */
export function typedMenuChoice(typed: string, options: readonly string[]): number | "cancel" | undefined {
	const text = typed.trim().toLowerCase();
	if (text === "") return undefined;
	if (/^\d+$/u.test(text)) {
		const index = Number(text) - 1;
		return index >= 0 && index < options.length ? index : undefined;
	}
	const names = options.map((option) => (option.split("\n")[0] ?? "").replace(ROW_MARKS, "").trim());
	const said = readYesNo(text);
	if (said === "yes") {
		const index = names.findIndex((name) => YES_OPTION.test(name));
		return index >= 0 ? index : undefined;
	}
	if (said === "no") {
		const index = names.findIndex((name) => NO_OPTION.test(name));
		return index >= 0 ? index : "cancel";
	}
	const matches = names.flatMap((name, index) => (name.toLowerCase().startsWith(text) ? [index] : []));
	return matches.length === 1 ? matches[0] : undefined;
}

function printable(data: string): string | undefined {
	const kitty = decodeKittyPrintable(data);
	if (kitty) return kitty;
	return data.length === 1 && data >= " " && data !== "\x7f" ? data : undefined;
}

export class ExtensionSelectorComponent extends Container {
	/** Words typed at the menu, answered by Enter (`typedMenuChoice`). */
	private typed = "";
	private keysHint!: Text;
	private options: string[];
	private selectedIndex = 0;
	private listContainer: Container;
	private onSelectCallback: (option: string) => void;
	private onCancelCallback: () => void;
	private baseTitle: string;
	private countdown: CountdownTimer | undefined;
	private panel: MenuPanel;
	private readonly reservedRows: number;
	private listLayout = getMenuListLayout({
		preferredVisibleItems: PREFERRED_VISIBLE_OPTIONS,
		reservedRows: OPTION_LIST_RESERVED_BASE_ROWS,
		comfortableItemRows: 1,
		compactItemRows: 1,
	});
	private readonly viewport: MenuViewportProvider;

	constructor(
		title: string,
		options: string[],
		onSelect: (option: string) => void,
		onCancel: () => void,
		opts?: ExtensionSelectorOptions,
	) {
		super();

		this.options = options;
		this.onSelectCallback = onSelect;
		this.onCancelCallback = onCancel;
		const header = splitTitleAndDescription(title);
		this.baseTitle = header.title;
		this.reservedRows = OPTION_LIST_RESERVED_BASE_ROWS + header.descriptionRows;
		const tui = opts?.tui;
		this.viewport = { getRows: opts?.getRows ?? (tui ? () => tui.terminal.rows : undefined) };

		this.panel = new MenuPanel({
			title: header.title,
			subtitle: header.description,
		});
		this.addChild(this.panel);

		if (opts?.timeout && opts.timeout > 0 && opts.tui) {
			this.countdown = new CountdownTimer(
				opts.timeout,
				opts.tui,
				(s) => this.panel.setTitle(`${this.baseTitle} (${s}s)`),
				() => this.onCancelCallback(),
			);
		}

		this.listContainer = new MenuList({ compact: true });
		this.panel.addChild(this.listContainer);
		this.panel.addChild(new Spacer(1));
		this.keysHint = new Text(this.keysLine(), 1, 0);
		this.panel.addChild(this.keysHint);

		this.updateList();
	}

	override render(width: number): string[] {
		const previousLayout = this.listLayout;
		this.updateLayout();
		if (
			this.listLayout.compact !== previousLayout.compact ||
			this.listLayout.visibleItems !== previousLayout.visibleItems
		) {
			this.updateList();
		}
		return super.render(width);
	}

	private updateList(): void {
		this.updateLayout();
		this.listContainer.clear();
		const maxVisible = this.listLayout.visibleItems;
		const startIndex = Math.max(
			0,
			Math.min(this.selectedIndex - Math.floor(maxVisible / 2), this.options.length - maxVisible),
		);
		const endIndex = Math.min(startIndex + maxVisible, this.options.length);
		for (let i = startIndex; i < endIndex; i++) {
			const isSelected = i === this.selectedIndex;
			this.listContainer.addChild(
				new MenuRow({
					primary: this.options[i] ?? "",
					selected: isSelected,
				}),
			);
		}
		if (startIndex > 0 || endIndex < this.options.length) {
			this.listContainer.addChild(
				new Text(theme.fg("muted", `  (${this.selectedIndex + 1}/${this.options.length})`), 0, 0),
			);
		}
	}

	private keysLine(note?: string): string {
		if (note) return theme.fg("warning", note);
		if (this.typed) return `${theme.fg("text", `› ${this.typed}`)}  ${theme.fg("dim", "enter answers · esc cancel")}`;
		return (
			rawKeyHint("↑↓", "navigate") +
			"  " +
			keyHint("tui.select.confirm", "select") +
			"  " +
			keyHint("tui.select.cancel", "cancel")
		);
	}

	private setTyped(text: string, note?: string): void {
		this.typed = text;
		this.keysHint.setText(this.keysLine(note));
	}

	handleInput(keyData: string): void {
		const kb = getKeybindings();
		if (this.typed && (keyData === "\x7f" || keyData === "\b")) {
			this.setTyped(this.typed.slice(0, -1));
			return;
		}
		if (this.typed && (kb.matches(keyData, "tui.select.confirm") || keyData === "\n")) {
			const typed = this.typed;
			const choice = typedMenuChoice(typed, this.options);
			if (choice === "cancel") {
				this.setTyped("");
				this.onCancelCallback();
			} else if (choice !== undefined) {
				this.setTyped("");
				const selected = this.options[choice];
				if (selected) this.onSelectCallback(selected);
			} else {
				this.setTyped(
					"",
					`"${typed}" is not one of these. ↑↓ and enter choose one, a number picks it, esc cancels.`,
				);
			}
			return;
		}
		const letter = printable(keyData);
		// j and k move while nothing is typed; once a word is started they are letters of it ("ok", "okay").
		if (letter && (this.typed || (letter !== "j" && letter !== "k"))) {
			this.setTyped(this.typed + letter);
			return;
		}
		if (kb.matches(keyData, "tui.select.up") || keyData === "k") {
			this.selectedIndex = Math.max(0, this.selectedIndex - 1);
			this.updateList();
		} else if (kb.matches(keyData, "tui.select.down") || keyData === "j") {
			this.selectedIndex = Math.min(this.options.length - 1, this.selectedIndex + 1);
			this.updateList();
		} else if (kb.matches(keyData, "tui.select.confirm") || keyData === "\n") {
			const selected = this.options[this.selectedIndex];
			if (selected) this.onSelectCallback(selected);
		} else if (kb.matches(keyData, "tui.select.cancel")) {
			if (this.typed) this.setTyped("");
			else this.onCancelCallback();
		}
	}

	dispose(): void {
		this.countdown?.dispose();
	}

	private updateLayout(): void {
		this.listLayout = getMenuListLayout({
			getRows: this.viewport.getRows,
			preferredVisibleItems: PREFERRED_VISIBLE_OPTIONS,
			totalItems: this.options.length,
			reservedRows: this.reservedRows,
			comfortableItemRows: 1,
			compactItemRows: 1,
			scrollIndicatorRows: OPTION_SCROLL_INDICATOR_ROWS,
		});
	}
}
