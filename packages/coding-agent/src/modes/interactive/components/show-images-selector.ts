import { Container, type SelectItem, type SelectList } from "@relay/tui";
import { MenuPanelSelectComponent } from "./menu-panel-select.js";

export class ShowImagesSelectorComponent extends Container {
	private readonly panel: MenuPanelSelectComponent;

	constructor(currentValue: boolean, onSelect: (show: boolean) => void, onCancel: () => void) {
		super();
		const items: SelectItem[] = [
			{ value: "yes", label: "Yes", description: "Show image type and dimensions" },
			{ value: "no", label: "No", description: "Show text placeholder instead" },
		];
		this.panel = new MenuPanelSelectComponent({
			title: "Show images in the transcript?",
			items,
			selectedValue: currentValue ? "yes" : "no",
			maxVisibleItems: 5,
			layout: { minPrimaryColumnWidth: 12, maxPrimaryColumnWidth: 32 },
			onSelect: (item) => onSelect(item.value === "yes"),
			onCancel,
		});
		this.addChild(this.panel);
	}

	getSelectList(): SelectList {
		return this.panel.getSelectList();
	}
}
