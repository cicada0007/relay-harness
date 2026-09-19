/**
 * `relay panel`: the local control panel (D-54). Starts the panel's server on 127.0.0.1, prints the link that signs a
 * browser in, and opens it. The panel is its own process; stopping it changes nothing about a run, except on Free,
 * where a run started from the panel lives as long as the panel (D-64).
 */

import { join } from "node:path";
import { parseArgs } from "node:util";
import { APP_NAME, getAgentDir } from "../config.js";
import { AuthStorage } from "../core/auth-storage.js";
import { ensureRemoteAgent } from "../core/fleet/remote.js";
import { ModelRegistry } from "../core/model-registry.js";
import { SettingsManager } from "../core/settings-manager.js";
import { createPanelAccess } from "../panel/access.js";
import { panelAuditFile } from "../panel/audit.js";
import { createPanelServer, shutdownSignal } from "../panel/server.js";
import { PanelState } from "../panel/state.js";
import { openUrl } from "../utils/open-url.js";
import { supervisorHome } from "./queue-command.js";

export const DEFAULT_PANEL_PORT = 4417;

export async function runPanelCommand(args: string[], cwd = process.cwd()): Promise<number> {
	const { values } = parseArgs({
		args,
		strict: true,
		allowPositionals: false,
		options: { port: { type: "string" }, "no-open": { type: "boolean" } },
	});
	const requested = values.port === undefined ? DEFAULT_PANEL_PORT : Number(values.port);
	if (!Number.isInteger(requested) || requested < 0 || requested > 65535) {
		throw new Error("--port must be a whole number from 0 to 65535.");
	}

	const agentDir = getAgentDir();
	const authStorage = AuthStorage.create(join(agentDir, "auth.json"));
	const state = new PanelState(supervisorHome(), agentDir);
	const panel = createPanelServer({
		access: createPanelAccess(),
		state,
		setup: {
			authStorage,
			modelRegistry: ModelRegistry.create(authStorage, join(agentDir, "models.json")),
			settingsManager: SettingsManager.create(cwd, agentDir),
		},
		agentDir,
		auditFile: panelAuditFile(agentDir),
		log: (line) => console.error(line),
	});
	const access = panel.access;

	let port: number;
	try {
		port = await panel.listen(requested);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE" || values.port !== undefined) {
			throw error;
		}
		port = await panel.listen(0);
		console.log(`Port ${requested} is in use, so the panel took ${port}.`);
	}
	// D-53: every run log is read once at start, and only new lines after that, so the first page opened does not wait
	// on a long history (DASH-03). A log that cannot be read now is read when a page asks.
	void state.allRuns().catch(() => {});

	// Sync with relayevals.com resumes with the panel when it is on (D-57). Never fatal.
	await ensureRemoteAgent({ agentDir });

	const link = `http://127.0.0.1:${port}/login?token=${access.token}`;
	console.log("Relay panel is running on this machine.");
	console.log("");
	console.log(`  ${link}`);
	console.log("");
	console.log("That link signs a browser in; keep it to yourself. The panel reads this machine's queues and runs,");
	console.log(
		`and closing it stops nothing, except on Free: a run started from the panel stops with it, and its task`,
	);
	console.log(`goes back in the queue. Press Ctrl+C to stop the panel. ${APP_NAME} queue works without it.`);
	if (!values["no-open"]) {
		openUrl(link);
	}

	await shutdownSignal();
	await panel.close();
	console.log("Panel stopped.");
	return 0;
}
