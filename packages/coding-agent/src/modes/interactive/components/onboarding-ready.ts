/**
 * The last onboarding step: what was set up, and a way out of the flow.
 *
 * Shaped after ExtensionSelectorComponent, the smallest complete dialog in this
 * codebase. It is a separate component rather than a reuse of that one because it
 * needs a header (the step bar) and renders styled non-option lines above its
 * choices, and because adding either to ExtensionSelectorComponent would move the
 * row indices its tests assert on.
 */

import { type Component, Container, type Focusable, getKeybindings, Spacer, Text } from "@relay/tui";
import { theme } from "../theme/theme.js";
import { keyHint, rawKeyHint } from "./keybinding-hints.js";
import { getMenuListLayout, MenuList, MenuPanel, MenuRow, type MenuViewportProvider } from "./menu-panel.js";

export interface OnboardingReadySummaryRow {
	label: string;
	value: string;
}

export interface OnboardingReadySummary {
	rows: ReadonlyArray<OnboardingReadySummaryRow>;
	/** Shown beneath the summary — currently the Anthropic paid-extra-usage notice. */
	warning?: string;
}

export interface OnboardingReadyOptions {
	header?: Component;
	getHeaderRows?: () => number;
	getRows?: () => number;
}

const READY_OPTIONS = ["Start coding", "Change model"] as const;
export type OnboardingReadyChoice = (typeof READY_OPTIONS)[number];

const RESERVED_BASE_ROWS = 6;

export class OnboardingReadyComponent extends Container implements Focusable {
	/** Set by the container when this step becomes active. */
	focused = false;
	private selectedIndex = 0;
	private summary: OnboardingReadySummary;
	private readonly panel: MenuPanel;
	private readonly summaryContainer: Container;
	private readonly listContainer: Container;
	private readonly viewport: MenuViewportProvider;
	private readonly getHeaderRows: () => number;
	private listLayout = getMenuListLayout({
		preferredVisibleItems: READY_OPTIONS.length,
		reservedRows: RESERVED_BASE_ROWS,
		comfortableItemRows: 1,
		compactItemRows: 1,
	});

	constructor(
		summary: OnboardingReadySummary,
		private readonly onSelect: (choice: OnboardingReadyChoice) => void,
		private readonly onCancel: () => void,
		options: OnboardingReadyOptions = {},
	) {
		super();
		this.summary = summary;
		this.viewport = { getRows: options.getRows };
		this.getHeaderRows = options.header ? (options.getHeaderRows ?? (() => 0)) : () => 0;

		this.panel = new MenuPanel({
			title: "Relay is ready",
			subtitle: "You can change any of this later with /login, /model and /account.",
		});
		this.addChild(this.panel);
		if (options.header) {
			this.panel.addChild(options.header);
		}

		this.summaryContainer = new Container();
		this.panel.addChild(this.summaryContainer);
		this.panel.addChild(new Spacer(1));

		this.listContainer = new MenuList({ compact: true });
		this.panel.addChild(this.listContainer);
		this.panel.addChild(new Spacer(1));
		this.panel.addChild(
			new Text(
				// Esc only, and named as the step bar names it: the interrupt key leaves first run part-way instead.
				`${rawKeyHint("↑↓", "navigate")}  ${keyHint("tui.select.confirm", "select")}  ${keyHint("tui.select.cancel", "not now", { primaryOnly: true })}`,
				1,
				0,
			),
		);

		this.updateSummary(summary);
	}

	updateSummary(summary: OnboardingReadySummary): void {
		this.summary = summary;
		this.summaryContainer.clear();
		const width = this.summary.rows.reduce((max, row) => Math.max(max, row.label.length), 0);
		for (const row of this.summary.rows) {
			this.summaryContainer.addChild(
				new Text(`${theme.fg("muted", row.label.padEnd(width))}  ${theme.fg("text", row.value)}`, 1, 0),
			);
		}
		if (this.summary.warning) {
			this.summaryContainer.addChild(new Spacer(1));
			this.summaryContainer.addChild(new Text(theme.fg("warning", this.summary.warning), 1, 0));
		}
		this.updateList();
	}

	override render(width: number): string[] {
		const previous = this.listLayout;
		this.updateLayout();
		if (this.listLayout.compact !== previous.compact || this.listLayout.visibleItems !== previous.visibleItems) {
			this.updateList();
		}
		return super.render(width);
	}

	private updateLayout(): void {
		this.listLayout = getMenuListLayout({
			getRows: this.viewport.getRows,
			preferredVisibleItems: READY_OPTIONS.length,
			totalItems: READY_OPTIONS.length,
			reservedRows: RESERVED_BASE_ROWS + this.summaryRows() + this.getHeaderRows(),
			comfortableItemRows: 1,
			compactItemRows: 1,
		});
	}

	private summaryRows(): number {
		return this.summary.rows.length + (this.summary.warning ? 2 : 0);
	}

	private updateList(): void {
		this.listContainer.clear();
		for (const [index, option] of READY_OPTIONS.entries()) {
			this.listContainer.addChild(new MenuRow({ primary: option, selected: index === this.selectedIndex }));
		}
	}

	getSelectedChoice(): OnboardingReadyChoice {
		return READY_OPTIONS[this.selectedIndex] ?? READY_OPTIONS[0];
	}

	handleInput(keyData: string): void {
		const kb = getKeybindings();
		if (kb.matches(keyData, "tui.select.up")) {
			this.selectedIndex = Math.max(0, this.selectedIndex - 1);
			this.updateList();
			return;
		}
		if (kb.matches(keyData, "tui.select.down")) {
			this.selectedIndex = Math.min(READY_OPTIONS.length - 1, this.selectedIndex + 1);
			this.updateList();
			return;
		}
		if (kb.matches(keyData, "tui.select.confirm")) {
			this.onSelect(this.getSelectedChoice());
			return;
		}
		if (kb.matches(keyData, "tui.select.cancel")) {
			this.onCancel();
		}
	}
}
