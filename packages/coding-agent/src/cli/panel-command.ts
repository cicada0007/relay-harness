/**
 * `relay panel`, also `relay dashboard` (D-64): the local control panel (D-54). Starts the panel's server on 127.0.0.1,
 * prints the link that signs a browser in, and opens it. The panel is its own process; stopping it changes nothing
 * about a run, except on Free, where a run started from the panel lives as long as the panel (D-64).
 *
 * One panel per machine (DASH-14): when a panel is already running, a second start opens that one with a one-time link
 * of its own and exits, rather than starting a second server.
 */

import { join } from "node:path";
import { parseArgs } from "node:util";
import { APP_NAME, getAgentDir } from "../config.js";
import { AuthStorage } from "../core/auth-storage.js";
import { ensureRemoteAgent } from "../core/fleet/remote.js";
import { getModelCatalogCachePath } from "../core/model-catalog-cache.js";
import { ModelRegistry } from "../core/model-registry.js";
import { SettingsManager } from "../core/settings-manager.js";
import { windowEnabled } from "../core/window/switch.js";
import { createPanelAccess, ONE_TIME_LINK_MS } from "../panel/access.js";
import { panelAuditFile } from "../panel/audit.js";
import {
	announceRunningPanel,
	findRunningPanel,
	panelLink,
	type RunningPanel,
	requestOneTimeLink,
} from "../panel/running.js";
import { createPanelServer, type PanelServer, shutdownSignal } from "../panel/server.js";
import { PanelState } from "../panel/state.js";
import { openUrl } from "../utils/open-url.js";
import { supervisorHome } from "./queue-command.js";

export const DEFAULT_PANEL_PORT = 4417;

export interface PanelOptions {
	/** The port asked for; absent means DEFAULT_PANEL_PORT, or another when that one is busy. */
	port?: number;
	open: boolean;
}

/** `panel` and `dashboard` are one command, so they share this parser and take the same flags. */
export function parsePanelArgs(args: string[]): PanelOptions {
	const { values } = parseArgs({
		args,
		strict: true,
		allowPositionals: false,
		options: { port: { type: "string" }, "no-open": { type: "boolean" } },
	});
	const open = !values["no-open"];
	if (values.port === undefined) return { open };
	const port = Number(values.port);
	if (!Number.isInteger(port) || port < 0 || port > 65535) {
		throw new Error("--port must be a whole number from 0 to 65535.");
	}
	return { port, open };
}

/**
 * The panel's server over this machine's files: its sign-ins, models, settings and queues. `relay panel` and the Relay
 * window (D-82) both start one; the window's pages are served only while the window's switch is on.
 */
export function createLocalPanel(options: {
	agentDir: string;
	cwd: string;
	log: (line: string) => void;
	/** The launcher's own server is the window's, so it is on whatever the environment says; `relay panel` asks it. */
	window?: boolean;
	/**
	 * The sign-ins, models and settings to serve, when the caller already has them: the terminal's screens (D-86) share
	 * the chat's, so a sign-in made on one is the other's at once. Absent, the panel reads its own from the agent folder.
	 */
	setup?: { authStorage: AuthStorage; modelRegistry: ModelRegistry; settingsManager: SettingsManager };
}): {
	panel: PanelServer;
	state: PanelState;
} {
	const { agentDir, cwd } = options;
	const authStorage = options.setup?.authStorage ?? AuthStorage.create(join(agentDir, "auth.json"));
	const state = new PanelState(supervisorHome(), agentDir);
	const panel = createPanelServer({
		access: createPanelAccess(),
		state,
		setup: options.setup ?? {
			authStorage,
			modelRegistry: ModelRegistry.create(
				authStorage,
				join(agentDir, "models.json"),
				getModelCatalogCachePath(agentDir),
			),
			settingsManager: SettingsManager.create(cwd, agentDir),
		},
		agentDir,
		auditFile: panelAuditFile(agentDir),
		window: { enabled: options.window ?? windowEnabled(), cwd },
		log: options.log,
	});
	return { panel, state };
}

export async function runPanelCommand(args: string[], cwd = process.cwd()): Promise<number> {
	const options = parsePanelArgs(args);
	const agentDir = getAgentDir();

	const running = await findRunningPanel(agentDir);
	if (running) {
		try {
			const link = await requestOneTimeLink(agentDir, running);
			reportRunningPanel(running, link, options);
			return 0;
		} catch (error) {
			// The person still gets a panel, only a second one; its note replaces the first's, which then leaves it be.
			const reason = (error instanceof Error ? error.message : String(error)).replace(/\.$/u, "");
			console.log(`The running panel (pid ${running.pid}) did not give a link: ${reason}. Starting another.`);
		}
	}

	const { panel, state } = createLocalPanel({ agentDir, cwd, log: (line) => console.error(line) });
	const access = panel.access;

	const requested = options.port ?? DEFAULT_PANEL_PORT;
	let port: number;
	try {
		port = await panel.listen(requested);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE" || options.port !== undefined) {
			throw error;
		}
		port = await panel.listen(0);
		console.log(`Port ${requested} is in use, so the panel took ${port}.`);
	}
	// D-53: every run log is read once at start, and only new lines after that, so the first page opened does not wait
	// on a long history (DASH-03). A log that cannot be read now is read when a page asks.
	void state.allRuns().catch(() => {});
	// Listening before the note is written, and the signals caught before either, so a Ctrl+C at any point from here
	// still reaches the shutdown that removes the note.
	const stopped = shutdownSignal();
	const withdraw = await announceRunningPanel(
		agentDir,
		{ pid: process.pid, port, startedAt: new Date().toISOString() },
		access.localKey,
	).catch((error: unknown) => {
		// Never fatal: the panel works, and a second start just cannot find it.
		console.error(`A second ${APP_NAME} panel will not find this one: ${String(error)}`);
		return async () => {};
	});

	try {
		// Sync with relayevals.com resumes with the panel when it is on (D-57). Never fatal.
		await ensureRemoteAgent({ agentDir });

		const link = panelLink(port, access.token);
		console.log("Relay panel is running on this machine.");
		console.log("");
		console.log(`  ${link}`);
		console.log("");
		console.log("That link signs a browser in; keep it to yourself. The panel reads this machine's queues and runs,");
		console.log(
			`and closing it stops nothing, except on Free: a run started from the panel stops with it, and its task`,
		);
		console.log(`goes back in the queue. Press Ctrl+C to stop the panel. ${APP_NAME} queue works without it.`);
		if (options.open) {
			openUrl(link);
		}

		await stopped;
		// The note goes first: closing can take a while (a Free run stops with the panel), and a second start in that
		// time should start a panel of its own rather than ask one that is closing. A second Ctrl+C during the close
		// ends the process with the default handler, which would otherwise leave the note behind.
		await withdraw();
		await panel.close();
	} finally {
		await withdraw();
	}
	console.log("Panel stopped.");
	return 0;
}

/** What a second start says when it opens the running panel instead of starting one. */
function reportRunningPanel(running: RunningPanel, link: string, options: PanelOptions): void {
	const who = `pid ${running.pid}, ${startedAgo(running.startedAt, Date.now())}`;
	console.log(options.open ? `Opened the running panel (${who}).` : `The panel is already running (${who}).`);
	if (options.port !== undefined && options.port !== running.port) {
		console.log(`It listens on port ${running.port}, so --port ${options.port} was not used.`);
	}
	console.log("");
	console.log(`  ${link}`);
	console.log("");
	console.log(
		`That link signs one browser in, once, within ${ONE_TIME_LINK_MS / 60_000} minutes. The panel keeps running where it`,
	);
	console.log("was started; press Ctrl+C there to stop it. Run this again for another link.");
	if (options.open) {
		openUrl(link);
	}
}

/** "started 12 minutes ago", for a panel started at this ISO time. */
export function startedAgo(startedAt: string, now: number): string {
	const minutes = Math.max(0, Math.floor((now - Date.parse(startedAt)) / 60_000));
	if (minutes < 1) return "started just now";
	if (minutes < 60) return `started ${plural(minutes, "minute")} ago`;
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return `started ${plural(hours, "hour")} ago`;
	return `started ${plural(Math.floor(hours / 24), "day")} ago`;
}

function plural(count: number, unit: string): string {
	return `${count} ${unit}${count === 1 ? "" : "s"}`;
}
