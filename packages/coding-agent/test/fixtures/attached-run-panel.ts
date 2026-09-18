/**
 * A stand-in for `relay panel` in queue-attached-run.test.ts: the panel's own server, state and shutdown, in a process
 * of its own, so the test can end it the ways a panel ends — Ctrl+C, SIGTERM, the terminal closing, or SIGKILL.
 *
 * It starts one run from the panel on Free, as the Run button does once the person has confirmed, then waits for a
 * shutdown signal exactly as `relay panel` does (shutdownSignal) and closes. The run is attached-run-child.ts, started
 * by the real startUnattendedRun: this process's child, detached, with `--attached-to` this pid.
 *
 * Usage: RELAY_TEST_QUEUE_DIR=<queue dir> attached-run-panel.ts <agent dir> <queue key>
 * Prints the run's start as one JSON line, and "closed on <signal>" once the panel has shut down.
 */

import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { AuthStorage } from "../../src/core/auth-storage.js";
import { openQueueScope, runQueue } from "../../src/core/fleet/actions.js";
import { ModelRegistry } from "../../src/core/model-registry.js";
import { startUnattendedRun } from "../../src/core/queue/control.js";
import { SettingsManager } from "../../src/core/settings-manager.js";
import { createPanelAccess } from "../../src/panel/access.js";
import { FleetReader } from "../../src/panel/fleet.js";
import { createPanelServer, shutdownSignal } from "../../src/panel/server.js";
import { PanelState } from "../../src/panel/state.js";

const runEntrypoint = fileURLToPath(new URL("./attached-run-child.ts", import.meta.url));

async function main(): Promise<void> {
	const [agentDir, key] = process.argv.slice(2);
	if (!agentDir || !key) throw new Error("Usage: attached-run-panel.ts <agent dir> <queue key>");
	const state = new PanelState(join(agentDir, "supervisor"), agentDir);
	// The run is started as the panel starts `relay queue run`, with this file's loader, from the fixture instead.
	const start: typeof startUnattendedRun = (input) => startUnattendedRun({ ...input, entrypoint: runEntrypoint });
	const authStorage = AuthStorage.inMemory();
	const panel = createPanelServer({
		access: createPanelAccess("test-token"),
		state,
		setup: {
			authStorage,
			modelRegistry: ModelRegistry.inMemory(authStorage),
			settingsManager: SettingsManager.inMemory(),
			env: {},
		},
		agentDir,
		auditFile: join(agentDir, "audit.jsonl"),
		github: { history: async () => ({ ok: false, reason: "No GitHub in tests." }) },
		fleet: new FleetReader(state, agentDir, async () => []),
		remoteAgent: {
			start: async (dir) => ({ pid: 0, logFile: join(dir, "remote.log") }),
			stop: async () => undefined,
		},
		startRun: start,
		log: (line) => console.log(line),
	});
	// Listening is also what keeps `relay panel` alive while it waits: a signal listener alone does not.
	await panel.listen(0);
	const started = await runQueue(await openQueueScope(state, agentDir, key), { confirmedAttached: true }, "panel", {
		attached: state.attachedRuns,
		start,
	});
	console.log(JSON.stringify(started));
	const signal = await shutdownSignal();
	await panel.close();
	console.log(`closed on ${signal}`);
	process.exit(0);
}

main().catch((error: unknown) => {
	console.error(error instanceof Error ? (error.stack ?? error.message) : String(error));
	process.exit(1);
});
