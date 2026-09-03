import type { ThinkingLevel } from "@relay/agent-core";
import { Container, type SelectItem, type SelectList } from "@relay/tui";
import { MenuPanelSelectComponent } from "./menu-panel-select.js";

const LEVEL_DESCRIPTIONS: Record<ThinkingLevel, string> = {
	off: "No reasoning",
	minimal: "Very brief reasoning",
	low: "Light reasoning",
	medium: "Moderate reasoning",
	high: "Deep reasoning",
	xhigh: "Very deep reasoning",
	max: "Maximum reasoning",
};

export class ThinkingSelectorComponent extends Container {
	private readonly panel: MenuPanelSelectComponent;

	constructor(
		currentLevel: ThinkingLevel,
		availableLevels: ThinkingLevel[],
		onSelect: (level: ThinkingLevel) => void,
		onCancel: () => void,
	) {
		super();
		const items: SelectItem[] = availableLevels.map((level) => ({
			value: level,
			label: level,
			description: LEVEL_DESCRIPTIONS[level],
		}));
		this.panel = new MenuPanelSelectComponent({
			title: "How hard should it think?",
			subtitle: "Deeper reasoning is slower and costs more.",
			items,
			selectedValue: currentLevel,
			layout: { minPrimaryColumnWidth: 12, maxPrimaryColumnWidth: 32 },
			onSelect: (item) => onSelect(item.value as ThinkingLevel),
			onCancel,
		});
		this.addChild(this.panel);
	}

	getSelectList(): SelectList {
		return this.panel.getSelectList();
	}
}
