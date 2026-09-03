import { CancellableLoader, Container, Loader, Spacer, Text, type TUI } from "@relay/tui";
import type { Theme } from "../theme/theme.js";
import { WORKING_ICON_FRAMES, WORKING_ICON_INTERVAL_MS } from "../theme/working-icon.js";
import { keyHint } from "./keybinding-hints.js";

export class BorderedLoader extends Container {
	private loader: CancellableLoader | Loader;
	private cancellable: boolean;
	private signalController?: AbortController;

	constructor(tui: TUI, theme: Theme, message: string, options?: { cancellable?: boolean }) {
		super();
		this.cancellable = options?.cancellable ?? true;
		/* No rules. Two full-width lines around a one-line "working…" message was
		   more chrome than content; the pulse and the cancel hint say everything
		   the frame was saying. The class keeps its name because callers mount it
		   by that name. */
		if (this.cancellable) {
			this.loader = new CancellableLoader(
				tui,
				(s) => theme.fg("working", s),
				(s) => theme.fg("muted", s),
				message,
				{ frames: [...WORKING_ICON_FRAMES], intervalMs: WORKING_ICON_INTERVAL_MS },
			);
		} else {
			this.signalController = new AbortController();
			this.loader = new Loader(
				tui,
				(s) => theme.fg("working", s),
				(s) => theme.fg("muted", s),
				message,
				{ frames: [...WORKING_ICON_FRAMES], intervalMs: WORKING_ICON_INTERVAL_MS },
			);
		}
		this.addChild(this.loader);
		if (this.cancellable) {
			this.addChild(new Spacer(1));
			this.addChild(new Text(keyHint("tui.select.cancel", "cancel"), 1, 0));
		}
		this.addChild(new Spacer(1));
	}

	get signal(): AbortSignal {
		if (this.cancellable) {
			return (this.loader as CancellableLoader).signal;
		}
		return this.signalController?.signal ?? new AbortController().signal;
	}

	set onAbort(fn: (() => void) | undefined) {
		if (this.cancellable) {
			(this.loader as CancellableLoader).onAbort = fn;
		}
	}

	handleInput(data: string): void {
		if (this.cancellable) {
			(this.loader as CancellableLoader).handleInput(data);
		}
	}

	dispose(): void {
		if ("dispose" in this.loader && typeof this.loader.dispose === "function") {
			this.loader.dispose();
		} else if ("stop" in this.loader && typeof this.loader.stop === "function") {
			this.loader.stop();
		}
	}
}
