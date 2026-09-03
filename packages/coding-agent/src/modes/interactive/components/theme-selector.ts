import { Container, type SelectItem, type SelectList } from "@relay/tui";
import { getAvailableThemes } from "../theme/theme.js";
import { MenuPanelSelectComponent } from "./menu-panel-select.js";

export class ThemeSelectorComponent extends Container {
	private readonly panel: MenuPanelSelectComponent;

	constructor(
		currentTheme: string,
		onSelect: (themeName: string) => void,
		onCancel: () => void,
		onPreview: (themeName: string) => void,
	) {
		super();
		const items: SelectItem[] = getAvailableThemes().map((name) => ({
			value: name,
			label: name,
			description: name === currentTheme ? "(current)" : undefined,
		}));
		this.panel = new MenuPanelSelectComponent({
			title: "Theme",
			subtitle: "Moving the selection previews the theme.",
			items,
			selectedValue: currentTheme,
			maxVisibleItems: 10,
			layout: { minPrimaryColumnWidth: 12, maxPrimaryColumnWidth: 32 },
			onSelect: (item) => onSelect(item.value),
			onCancel,
		});
		// Live preview as the selection moves — the reason this selector exists.
		this.panel.getSelectList().onSelectionChange = (item) => onPreview(item.value);
		this.addChild(this.panel);
	}

	getSelectList(): SelectList {
		return this.panel.getSelectList();
	}
}
