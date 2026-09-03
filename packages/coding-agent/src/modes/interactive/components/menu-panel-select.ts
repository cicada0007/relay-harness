import { Container, type SelectItem, SelectList, type SelectListLayoutOptions, Spacer, Text } from "@relay/tui";
import { getSelectListTheme } from "../theme/theme.js";
import { keyHint, rawKeyHint } from "./keybinding-hints.js";
import { MenuPanel } from "./menu-panel.js";

/**
 * A titled panel around a list of choices.
 *
 * Three selectors — thinking level, theme, image display — were each a
 * SelectList fenced between two full-width rules, with no title and no key
 * hints: a bare list of words appearing out of nowhere, in a product whose
 * onboarding had already settled what a menu looks like. They are one component
 * now, configured three ways, wearing the same MenuPanel as the screens the
 * founder approved.
 *
 * Callers reach the inner SelectList through getSelectList(), as they did
 * before, so input routing is unchanged.
 */
export interface MenuPanelSelectOptions {
	title: string;
	subtitle?: string;
	items: SelectItem[];
	selectedValue?: string;
	maxVisibleItems?: number;
	layout?: SelectListLayoutOptions;
	onSelect: (item: SelectItem) => void;
	onCancel: () => void;
}

export class MenuPanelSelectComponent extends Container {
	private readonly selectList: SelectList;

	constructor(options: MenuPanelSelectOptions) {
		super();
		const panel = new MenuPanel({ title: options.title, subtitle: options.subtitle });
		this.addChild(panel);

		this.selectList = new SelectList(
			options.items,
			options.maxVisibleItems ?? options.items.length,
			getSelectListTheme(),
			options.layout,
		);
		const current = options.items.findIndex((item) => item.value === options.selectedValue);
		if (current !== -1) {
			this.selectList.setSelectedIndex(current);
		}
		this.selectList.onSelect = (item) => options.onSelect(item);
		this.selectList.onCancel = () => options.onCancel();
		panel.addChild(this.selectList);

		// Same hint line the onboarding screens use.
		panel.addChild(new Spacer(1));
		panel.addChild(
			new Text(
				`${rawKeyHint("↑↓", "navigate")}  ${keyHint("tui.select.confirm", "select")}  ${keyHint("tui.select.cancel", "cancel")}`,
				1,
				0,
			),
		);
	}

	getSelectList(): SelectList {
		return this.selectList;
	}
}
