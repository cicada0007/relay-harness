import type { PanelSetup } from "../../../src/panel/api-types.js";

export interface View {
	element: HTMLElement;
	/** Fills the view; the shell shows it once this resolves. */
	load(): Promise<void>;
	/** A queue or a run log changed on disk. */
	onChange(): void;
	dispose(): void;
	/** The crumb shown in the top bar, read once the view has loaded. */
	readonly title?: string;
}

export interface ViewContext {
	setSetupState(setup: PanelSetup): void;
	/** Re-reads the navigation counts. */
	refreshShell(): void;
}
