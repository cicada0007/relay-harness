/**
 * The terminal's work screens over the chat (D-86): one full-screen view, shown when `relay` opens in the terminal with
 * the Relay window's switch on (SSH, no screen, or Enter to stay in the terminal), hidden by Tab, and shown again by
 * Tab on the chat's empty prompt.
 *
 * Its screens ask a panel server made in this process and never listened on: the window's routes with the chat's own
 * sign-ins, models and settings, so a sign-in on one is the other's at once. Closing it closes that server, which stops
 * a run it started on Free (D-64), as closing the window's `relay` does.
 */

import type { OverlayHandle, TUI } from "@relay/tui";
import { createLocalPanel } from "../../../cli/panel-command.js";
import type { AuthStorage } from "../../../core/auth-storage.js";
import type { ModelRegistry } from "../../../core/model-registry.js";
import type { SettingsManager } from "../../../core/settings-manager.js";
import { entryRoute } from "../../../core/window/first-run.js";
import type { WindowState } from "../../../panel/api-types.js";
import type { PanelServer } from "../../../panel/server.js";
import { describeNoBrowser, detectNoBrowser } from "../../../utils/headless.js";
import { openUrl } from "../../../utils/open-url.js";
import { showFullPaneOverlay } from "../components/centered-overlay.js";
import type { WorkRoute } from "./kit.js";
import { WORK_MAX_WIDTH } from "./look.js";
import { type ConnectResult, panelApi, type WorkPorts } from "./ports.js";
import { workScreens } from "./screens/index.js";
import { WorkView } from "./work-view.js";

export interface WorkHostOptions {
	ui: TUI;
	agentDir: string;
	/** Where `relay` was typed. */
	cwd: string;
	setup: { authStorage: AuthStorage; modelRegistry: ModelRegistry; settingsManager: SettingsManager };
	connect(providerId: string): Promise<ConnectResult>;
	/** The chat is shown again, with the draft typed here when there was one. */
	onChat(draft: string | undefined): void;
	exit(): void;
}

export class WorkHost {
	private readonly panel: PanelServer;
	private view: WorkView | undefined;
	private handle: OverlayHandle | undefined;
	private shown = false;
	private closed = false;

	constructor(private readonly options: WorkHostOptions) {
		this.panel = createLocalPanel({
			agentDir: options.agentDir,
			cwd: options.cwd,
			log: () => {},
			window: true,
			setup: options.setup,
		}).panel;
	}

	/** Opens on the screen the window would open on: Home once the first run set a project up, else the first run. */
	async open(): Promise<void> {
		const api = panelApi(this.panel);
		const state = await api.get<WindowState>("window").catch(() => undefined);
		const start: WorkRoute = state ? entryRoute(state) : "welcome";
		if (this.closed) return;
		const noBrowser = detectNoBrowser();
		const ports: WorkPorts = {
			api,
			connect: (id) => this.options.connect(id),
			openUrl,
			...(noBrowser ? { noBrowser: describeNoBrowser(noBrowser) } : {}),
			toChat: (draft) => {
				this.hide();
				this.options.onChat(draft);
			},
			exit: () => this.options.exit(),
			requestRender: () => {
				if (this.shown) this.options.ui.requestRender();
			},
			rows: () => this.options.ui.terminal.rows,
		};
		this.view = new WorkView(ports, workScreens, start);
		this.handle = showFullPaneOverlay(this.options.ui, this.view, { maxContentWidth: WORK_MAX_WIDTH });
		this.shown = true;
		this.options.ui.requestRender();
	}

	isShown(): boolean {
		return this.shown;
	}

	/** Back from the chat: the screen it was on, as it was. */
	show(): void {
		if (!this.handle || this.closed) return;
		this.shown = true;
		this.handle.setHidden(false);
		this.handle.focus();
		this.options.ui.requestRender();
	}

	hide(): void {
		if (!this.handle) return;
		this.shown = false;
		this.handle.setHidden(true);
		this.handle.unfocus();
		this.options.ui.requestRender();
	}

	/** Stops its screens and closes its panel server, which stops a run it started on Free. */
	async close(): Promise<void> {
		if (this.closed) return;
		this.closed = true;
		this.shown = false;
		this.view?.dispose();
		this.handle?.hide();
		await this.panel.close().catch(() => {});
	}
}
