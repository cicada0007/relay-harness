/**
 * What interactive startup does when a background service from another Relay
 * version is running busy work (typically right after an update).
 *
 * It used to ask "Stop it and continue? [y/N]", where the default (Enter)
 * exited and "yes" threw the busy work away. The default now restarts the
 * service with this version through the same checkpoint-and-restore path
 * `update` uses, so busy sessions pause and resume instead of being lost.
 * Stopping without restoring is only offered when that restart fails.
 */

import { isSessionBusy, type RunningDaemonProbe } from "./daemon-launch.js";
import type { DaemonUpdateRestartStatus } from "./daemon-update-restart.js";

export type StaleDaemonTakeoverOutcome = { kind: "replaced" } | { kind: "exit"; code: number };

export interface StaleDaemonTakeoverDeps {
	appName: string;
	clientVersion: string;
	isTTY: boolean;
	probe(socketPath: string): Promise<RunningDaemonProbe>;
	/** Ask at the terminal; Enter picks `defaultYes`. */
	confirm(question: string, defaultYes: boolean): Promise<boolean>;
	/** Checkpoint the running service's sessions, restart it with this version, and restore them. */
	restartWithSessions(socketPath: string): Promise<DaemonUpdateRestartStatus>;
	/** Stop the running service without restoring its sessions; false when it would not stop. */
	stop(socketPath: string): Promise<boolean>;
	print(line: string): void;
	printError(line: string): void;
	/** Positive when `left` is a newer release than `right`, undefined when either is unparsable. */
	compareVersions(left: string, right: string): number | undefined;
}

function sessions(count: number): string {
	return count === 1 ? "1 busy session" : `${count} busy sessions`;
}

export async function takeOverStaleDaemon(
	socketPath: string,
	daemonVersion: string | undefined,
	deps: StaleDaemonTakeoverDeps,
): Promise<StaleDaemonTakeoverOutcome> {
	const { appName, clientVersion } = deps;
	const probe = await deps.probe(socketPath);
	if (!probe.reachable) {
		return { kind: "replaced" };
	}
	// Replacing a newer service with an older client would downgrade it and cut off its windows, busy or not (two
	// installs used to take turns doing this, 1 Nov 2026); the older client is what needs to change.
	if (daemonVersion && (deps.compareVersions(daemonVersion, clientVersion) ?? 0) > 0) {
		deps.printError(
			`${appName} v${daemonVersion} is running in the background, and this ${appName} is older (v${clientVersion}). Run "${appName} doctor --fix" to keep one copy of ${appName}, then start it again.`,
		);
		return { kind: "exit", code: 1 };
	}
	const busyCount =
		probe.activeSessions === undefined
			? undefined
			: probe.activeSessions.filter(isSessionBusy).length + (probe.busyClientOwnedSessionCount ?? 0);
	if (busyCount === 0) {
		return (await deps.stop(socketPath)) ? { kind: "replaced" } : { kind: "exit", code: 1 };
	}

	const service = `The background service from ${daemonVersion ? `${appName} v${daemonVersion}` : "another version"}`;
	const detail =
		busyCount === undefined
			? `${service} is running, and its sessions could not be listed.`
			: `${service} is running ${sessions(busyCount)}.`;
	if (!deps.isTTY) {
		deps.printError(`${detail} Run "${appName} shutdown" to stop it, then retry.`);
		return { kind: "exit", code: 1 };
	}

	const restart = await deps.confirm(
		`${detail} Restart it with v${clientVersion}? Busy work pauses and picks up again after the restart.`,
		true,
	);
	if (!restart) {
		deps.printError(`Left it running. Start ${appName} again when that work is done.`);
		return { kind: "exit", code: 1 };
	}

	deps.print("Restarting the background service...");
	let failure: string;
	try {
		const status = await deps.restartWithSessions(socketPath);
		if (status.phase === "complete" || status.phase === "skipped") {
			if (status.counts.restored > 0) {
				deps.print(`Restored ${status.counts.restored} session${status.counts.restored === 1 ? "" : "s"}.`);
			}
			if (status.counts.resumed > 0) {
				deps.print(
					`Resumed ${status.counts.resumed} interrupted session${status.counts.resumed === 1 ? "" : "s"}.`,
				);
			}
			for (const restoreFailure of status.failures ?? []) {
				deps.printError(`Could not restore ${restoreFailure.sessionFile}: ${restoreFailure.message}`);
			}
			return { kind: "replaced" };
		}
		failure = status.message ?? "unknown error";
	} catch (error) {
		failure = error instanceof Error ? error.message : String(error);
	}

	deps.printError(`Could not restart it with your sessions (${failure}).`);
	const stopAnyway = await deps.confirm("Stop it anyway? Its busy work is interrupted and not resumed.", false);
	if (!stopAnyway) {
		deps.printError("Left it running.");
		return { kind: "exit", code: 1 };
	}
	if (await deps.stop(socketPath)) {
		return { kind: "replaced" };
	}
	deps.printError(`Could not stop the background service on ${socketPath}. Run "${appName} shutdown" and retry.`);
	return { kind: "exit", code: 1 };
}
