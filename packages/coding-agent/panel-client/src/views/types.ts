import type { PanelSetup } from "../../../src/panel/api-types.js";
import type { LiveStream } from "../api.js";

export interface View {
	element: HTMLElement;
	/** Fills the view; the shell shows it once this resolves. */
	load(): Promise<void>;
	/** A queue or a run log changed on disk. */
	onChange(): void;
	/**
	 * The page's own stream, opened once it has loaded, which pushes what it shows rather than saying it changed
	 * (DASH-03). A page without one follows `change` and reads again.
	 */
	stream?(): LiveStream;
	dispose(): void;
	/** The crumb shown in the top bar, read once the view has loaded. */
	readonly title?: string;
}

export interface ViewContext {
	setSetupState(setup: PanelSetup): void;
	/** Re-reads the navigation counts. */
	refreshShell(): void;
}
