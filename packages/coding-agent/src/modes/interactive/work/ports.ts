/**
 * What the terminal's screens (D-86) need from the world, so they can be drawn and driven in a test without a
 * terminal, a browser, a model or a network.
 *
 * Everything they read or change goes through the panel's own API, asked in this process (`PanelServer.call`): the
 * same routes, and so the same functions, the Relay window's pages ask (`panel/window-routes.ts`, `panel/routes.ts`).
 * Signing in to a model provider is the one step done the terminal's way, through the chat's own sign-in (the steps
 * `/login` takes), since its codes and pages are shown in the terminal rather than in a browser tab.
 */

import type { PanelServer } from "../../../panel/server.js";

/** The panel's API, by the path the window's pages use: `get("window")` is `GET /api/window`. */
export interface WorkApi {
	get<T>(path: string): Promise<T>;
	post<T>(path: string, body?: Record<string, unknown>): Promise<T>;
	put<T>(path: string, body?: Record<string, unknown>): Promise<T>;
	delete<T>(path: string): Promise<T>;
}

/** The API of a panel server in this process. */
export function panelApi(panel: Pick<PanelServer, "call">): WorkApi {
	const call = <T>(method: string, path: string, body?: Record<string, unknown>) =>
		panel.call<T>(method, `/api/${path}`, body ?? {});
	return {
		get: (path) => call("GET", path),
		post: (path, body) => call("POST", path, body),
		put: (path, body) => call("PUT", path, body),
		delete: (path) => call("DELETE", path),
	};
}

/** How a sign-in to a model provider ended. */
export interface ConnectResult {
	connected: boolean;
	/** What the sign-in said, when it said something worth repeating. */
	message?: string;
}

export interface WorkPorts {
	api: WorkApi;
	/** Signs in to a model provider (`claude-plan`, `openai-codex`, `github-copilot`) the way `/login` does. */
	connect(providerId: string): Promise<ConnectResult>;
	/** Opens a page in the browser, where there is one. */
	openUrl(url: string): void;
	/** Why no browser opens here ("This is an SSH session, so no browser opens here."), or nothing when one does. */
	noBrowser?: string;
	/** Goes to the chat, with what was being typed, so Tab keeps the draft. */
	toChat(draft?: string): void;
	/** Leaves Relay, as Ctrl+D in the chat does. */
	exit(): void;
	requestRender(): void;
	/** The terminal's height, so the key hints sit at the bottom. */
	rows(): number;
	now?(): number;
}
