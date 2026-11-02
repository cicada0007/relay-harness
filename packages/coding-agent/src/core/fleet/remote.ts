/**
 * `relay remote` (D-57): the opt-in background sync between this machine and relayevals.com's control room.
 *
 * A detached agent (`relay remote run`) sends a snapshot of titles and numbers every half minute, and applies the
 * commands the reply carries when the person turned control on. Each command goes through the same functions as
 * `relay panel`, is written to the local audit log, and its result goes back with the next snapshot. The results are
 * kept on disk until they are sent, so a crash loses none.
 *
 * Like the usage report, a failed sync costs nothing: it is retried later, backing off to five minutes, and never
 * throws. A revoked sign-in stops the agent and turns sync off, since every later try would be refused the same way.
 */

import { spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync, renameSync, statSync } from "node:fs";
import { link, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type DaemonInfo, discoverDaemons } from "../../cli/daemon-ps.js";
import { createCliSubprocessLaunchSpec } from "../../cli/subprocess-launch.js";
import { APP_NAME, ENV_AGENT_DIR, getAgentDir, isBunBinary } from "../../config.js";
import { AuditLog, panelAuditFile } from "../../panel/audit.js";
import { GitHubReader } from "../../panel/github-reader.js";
import { PanelState } from "../../panel/state.js";
import { AuthStorage } from "../auth-storage.js";
import { machineName } from "../connections/actions.js";
import { ConnectionsRuntime, type ConnectionsRuntimeDeps } from "../connections/runtime.js";
import { githubTasksEnabled } from "../meta/github/switch.js";
import { advanceGitHubTasks, defaultGitHubWork, type GitHubWork } from "../meta/github/worker.js";
import { getModelCatalogCachePath } from "../model-catalog-cache.js";
import { ModelRegistry } from "../model-registry.js";
import type { startUnattendedRun } from "../queue/control.js";
import {
	loadRelayAccount,
	markRelaySignInExpired,
	type RelayAccount,
	relayAccountPath,
} from "../relay-account/store.js";
import { refreshTeamPolicyInBackground, shouldRefetch } from "../relay-account/team-policy.js";
import { SettingsManager } from "../settings-manager.js";
import { applyFleetCommand, readFleetCommand } from "./actions.js";
import { EXTENSION_RETRY_MS, refusedExtensions, refusedFields, withoutExtensions } from "./extensions.js";
import { nudgeRemoteSync, type RemoteNudges, watchRemoteNudges } from "./nudge.js";
import {
	isProcessAlive,
	type RemoteSettings,
	readRemoteSettings,
	readRemoteState,
	remoteAgentPid,
	remoteLogPath,
	remotePidPath,
	writeRemoteSettings,
	writeRemoteState,
} from "./remote-files.js";
import { daemonScheduleControl, type FleetScheduleControl } from "./schedule-commands.js";
import {
	buildFleetSnapshot,
	type FleetAck,
	type FleetSnapshot,
	type FleetSnapshotServices,
	fleetAcks,
} from "./snapshot.js";

const SYNC_PATH = "/api/fleet/sync";
const MACHINES_PATH = "/api/fleet/machines";
const DEFAULT_SYNC_SECONDS = 30;
/** How long to wait after each failure in a row, in seconds. */
const BACKOFF_SECONDS = [30, 60, 120, 300] as const;
const MAX_SYNC_SECONDS = 3600;
/**
 * The shortest gap between two syncs, however many events arrive (PRO-06). relayevals.com takes 20 per 5 minutes per
 * machine (`LIMITS.fleet`), so 20 seconds caps this loop at 15 of them and leaves the rest of the budget for the extra
 * request PRO-05's extension retry can make.
 */
export const MIN_SYNC_GAP_MS = 20_000;

/**
 * THE ACK SYNC. A command from relayevals.com is applied within a second of the sync that brought it, but its result
 * only travels with the next snapshot; on the regular timer that left the person watching the page for 40 seconds or
 * more. So a sync whose reply carried commands is followed AT ONCE by one that carries their results, skipping the
 * floor, once per `ACK_SKIP_WINDOW_MS` (100 s). A second batch inside that window gets its ack sync at the floor instead.
 *
 * THE BUDGET STILL HOLDS, WITH ROOM. relayevals.com takes 20 syncs per 5 minutes per machine. The floor alone allows
 * at most 15 (one per 20 s); one skip per 100 s adds at most 3 (300 / 100), so 18 at worst, which leaves 2 for the
 * extension retry (PRO-05, a second request at most once an hour) and for clock jitter. Not 60 s: that would be
 * 15 + 5 = 20, the budget exactly, and one retry in a busy 5 minutes would be refused.
 */
export const ACK_SKIP_WINDOW_MS = 100_000;
const REQUEST_TIMEOUT_MS = 20_000;
const MAX_COMMANDS = 50;
const MAX_LOG_BYTES = 1024 * 1024;
const DAEMON_CACHE_MS = 2 * 60 * 1000;
const STOP_WAIT_MS = 5_000;

export const SIGN_IN_FIRST = `This machine is not signed in to Relay, so there is nothing to sync with. Sign in first with ${APP_NAME} login, or use Sign in to Relay on the Get started page of ${APP_NAME} panel. Then turn remote sync on again.`;
export const REVOKED_MESSAGE = `The Relay sign-in was revoked; run ${APP_NAME} remote on after signing in again.`;
export const SIGNED_OUT_MESSAGE = `This machine is signed out of Relay, so sync stopped. Sign in again and it starts with the next ${APP_NAME} panel or ${APP_NAME} queue run.`;

/** Starts and stops the background agent. The CLI and the panel use the real one; tests replace it. */
export interface RemoteAgentControl {
	start(agentDir: string): Promise<RemoteAgentStart>;
	stop(agentDir: string): Promise<number | undefined>;
}

export interface RemoteAgentStart {
	/** An agent was already running, so none was started. */
	alreadyRunning?: number;
	pid?: number;
	logFile: string;
}

export const remoteAgent: RemoteAgentControl = {
	start: (agentDir) => startRemoteAgent({ agentDir }),
	stop: (agentDir) => stopRemoteAgent(agentDir),
};

/**
 * Starts `relay remote run` detached, logging to `remote.log`. The child claims the pid file itself, so two starts at
 * the same moment leave one agent.
 */
export async function startRemoteAgent(
	input: { agentDir?: string; entrypoint?: string; execArgv?: readonly string[]; env?: NodeJS.ProcessEnv } = {},
): Promise<RemoteAgentStart> {
	const agentDir = input.agentDir ?? getAgentDir();
	const logFile = remoteLogPath(agentDir);
	const running = await remoteAgentPid(agentDir);
	if (running) return { alreadyRunning: running, logFile };
	const entrypoint = input.entrypoint ?? process.argv[1];
	if (!entrypoint && !isBunBinary)
		throw new Error(`Cannot find the ${APP_NAME} entry point to start the remote agent.`);
	mkdirSync(agentDir, { recursive: true });
	rotateLog(logFile);
	const output = openSync(logFile, "a", 0o600);
	try {
		// The environment is passed on whole: a queue run this agent starts needs the same provider keys as one started
		// from a terminal.
		// Through the one launch helper: a native build is started without its virtual entry path (3 Nov 2026).
		const launch = createCliSubprocessLaunchSpec(
			["remote", "run"],
			process.execPath,
			input.execArgv ?? process.execArgv,
			entrypoint,
		);
		const child = spawn(launch.command, launch.args, {
			cwd: agentDir,
			detached: true,
			stdio: ["ignore", output, output],
			env: { ...(input.env ?? process.env), [ENV_AGENT_DIR]: agentDir },
		});
		child.unref();
		return { ...(child.pid === undefined ? {} : { pid: child.pid }), logFile };
	} finally {
		closeSync(output);
	}
}

/** Asks the agent to stop and waits a moment for it. Returns the pid signalled, or undefined when none was running. */
export async function stopRemoteAgent(agentDir: string = getAgentDir()): Promise<number | undefined> {
	const pid = await remoteAgentPid(agentDir);
	if (pid === undefined) return undefined;
	try {
		process.kill(pid, "SIGTERM");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ESRCH") return undefined;
		throw error;
	}
	const deadline = Date.now() + STOP_WAIT_MS;
	while (isProcessAlive(pid) && Date.now() < deadline) {
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	if (!isProcessAlive(pid)) await releasePid(agentDir, pid);
	return pid;
}

/**
 * Starts the agent when sync is on, this machine is signed in, and no agent is alive. Called when `relay panel` and
 * `relay queue run` start, so sync resumes after a restart. Never throws.
 */
export async function ensureRemoteAgent(
	options: { agentDir?: string; agent?: RemoteAgentControl } = {},
): Promise<void> {
	try {
		const agentDir = options.agentDir ?? getAgentDir();
		const settings = await readRemoteSettings(agentDir);
		if (!settings.enabled || !loadRelayAccount(relayAccountPath(agentDir))) return;
		if (await remoteAgentPid(agentDir)) return;
		await (options.agent ?? remoteAgent).start(agentDir);
	} catch {
		// Sync is optional: nothing about starting a panel or a run may wait on it or fail because of it.
	}
}

export interface RemoteChange {
	enabled?: boolean;
	control?: boolean;
	/** Whether the snapshot lists this machine's chats. Absent keeps the choice there is. */
	shareChats?: boolean;
	/** A new label; an empty one clears it. Absent keeps the one there is. */
	label?: string;
}

/**
 * Turns sync, control or the chat list on or off, as `relay remote on|off` and the panel's Settings page do, and starts
 * or stops the agent to match. Turning sync on needs the Relay account.
 */
export async function changeRemote(input: {
	agentDir: string;
	change: RemoteChange;
	agent: RemoteAgentControl;
	accountPath?: string;
}): Promise<{ before: RemoteSettings; after: RemoteSettings; started?: RemoteAgentStart; stopped?: number }> {
	const { agentDir, change } = input;
	const before = await readRemoteSettings(agentDir);
	const enabled = change.enabled ?? before.enabled;
	const signedIn = loadRelayAccount(input.accountPath ?? relayAccountPath(agentDir)) !== undefined;
	if (change.enabled && !signedIn) throw new Error(SIGN_IN_FIRST);
	const label = change.label === undefined ? before.label : change.label.trim();
	const after = await writeRemoteSettings(agentDir, {
		enabled,
		control: change.control ?? before.control,
		shareChats: change.shareChats ?? before.shareChats,
		...(label ? { label } : {}),
	});
	// The list goes, or stops going, with the next sync rather than the next timer: a person who just turned it off
	// should not wait half a minute for the site to drop it.
	if (after.shareChats !== before.shareChats) nudgeRemoteSync("share-chats", agentDir);
	if (after.enabled) {
		// Signed out since sync was turned on: the choice is kept, and the agent starts once the machine signs in again.
		if (!signedIn) return { before, after };
		if (change.enabled) {
			// A fresh start clears the error a stopped agent left, so status does not show it as current.
			const state = await readRemoteState(agentDir);
			if (state.lastError) await writeRemoteState(agentDir, { ...state, lastError: undefined });
		}
		return { before, after, started: await input.agent.start(agentDir) };
	}
	const stopped = await input.agent.stop(agentDir);
	return { before, after, ...(stopped === undefined ? {} : { stopped }) };
}

export type ForgetOutcome = { kind: "forgotten" } | { kind: "not-signed-in" } | { kind: "failed"; reason: string };

/** Asks relayevals.com to delete this machine's snapshot and commands. */
export async function forgetRemoteMachine(
	account: RelayAccount,
	fetchImpl: typeof globalThis.fetch = globalThis.fetch.bind(globalThis),
): Promise<ForgetOutcome> {
	try {
		const response = await fetchImpl(
			`${serverOf(account)}${MACHINES_PATH}/${encodeURIComponent(account.producerId)}`,
			{
				method: "DELETE",
				headers: { authorization: `Bearer ${account.token}` },
				signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
			},
		);
		if (response.ok || response.status === 404) return { kind: "forgotten" };
		return { kind: "failed", reason: `relayevals.com answered ${response.status}` };
	} catch (error) {
		return { kind: "failed", reason: `relayevals.com could not be reached: ${errorText(error)}` };
	}
}

export interface RemoteLoopOptions {
	signal: AbortSignal;
	agentDir?: string;
	/** The supervisor home; the agent folder's `supervisor` by default. */
	home?: string;
	fetch?: typeof globalThis.fetch;
	/** What the snapshot is read with; the machine's own sign-ins, models and settings by default. */
	services?: FleetSnapshotServices;
	sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
	now?: () => number;
	log?: (line: string) => void;
	/** Starts queue runs for `queue.run`; tests replace it. */
	startRun?: typeof startUnattendedRun;
	/** What `schedule.*` commands go through (PRO-02); the machine's agent daemons by default, replaced by tests. */
	schedules?: FleetScheduleControl;
	/**
	 * What says an event happened between timer ticks (PRO-06); the agent folder's nudge file by default. `false`
	 * leaves the loop on its timer alone, which is what a machine whose file system has neither watch nor stat wants.
	 */
	nudges?: RemoteNudges | false;
	/**
	 * For tests: how connection checks reach a provider or an MCP server, and how a sign-in opens its page. Real checks
	 * use the network as a session would.
	 */
	connections?: Pick<ConnectionsRuntimeDeps, "fetch" | "env" | "signIn">;
	/**
	 * D-102, for tests: how GitHub tasks are worked (GitHub, relayevals.com's token and the queue played by fakes), and
	 * whether each sync waits for their steps. The real work is `defaultGitHubWork`, in the background.
	 */
	github?: { work?: GitHubWork; wait?: boolean };
}

export type RemoteLoopEnd = "aborted" | "disabled" | "signed-out" | "revoked";

/**
 * The agent's loop: build the snapshot, send it, apply the commands the reply carries, keep their results for the next
 * sync, and wait as long as the server asks. Resolves when aborted, when sync is turned off, or when the sign-in is gone.
 */
export async function runRemoteLoop(options: RemoteLoopOptions): Promise<RemoteLoopEnd> {
	const agentDir = options.agentDir ?? getAgentDir();
	const now = options.now ?? Date.now;
	const log = options.log ?? (() => {});
	const sleep = options.sleep ?? sleepFor;
	const fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
	const home = options.home ?? join(agentDir, "supervisor");
	const services = options.services ?? defaultServices(agentDir, home);
	const audit = new AuditLog(panelAuditFile(agentDir));
	const nudges = options.nudges === false ? undefined : (options.nudges ?? watchRemoteNudges(agentDir));
	// One per agent: a sign-in opened by one sync is still open, and still finishes, after the next.
	const connections = new ConnectionsRuntime({
		agentDir,
		authStorage: services.authStorage,
		modelRegistry: services.modelRegistry,
		settingsManager: services.settingsManager,
		...(options.connections ?? {}),
	});
	let failures = 0;
	let lastError: string | undefined;
	let held: HeldExtensions | undefined;
	/** When the last attempt started, which is what the floor between syncs is measured from. */
	let lastAttemptAt = 0;
	/** When an ack sync last skipped the floor (`ACK_SKIP_WINDOW_MS`). */
	let lastAckSkipAt = Number.NEGATIVE_INFINITY;
	try {
		while (!options.signal.aborted) {
			const settings = await readRemoteSettings(agentDir);
			if (!settings.enabled) {
				log("remote sync is off; stopping");
				return "disabled";
			}
			const account = loadRelayAccount(relayAccountPath(agentDir));
			if (!account) {
				await recordFailure(agentDir, now(), SIGNED_OUT_MESSAGE);
				log(SIGNED_OUT_MESSAGE);
				return "signed-out";
			}
			// Taken BEFORE the snapshot is read: an event that happens while this sync runs is not in it, and wakes the next.
			nudges?.take();
			lastAttemptAt = now();
			const tick = await syncOnce({
				agentDir,
				home,
				settings,
				account,
				services,
				fetchImpl,
				now,
				audit,
				options,
				held,
				connections,
			});
			if (tick.kind === "revoked") {
				markRelaySignInExpired(account.token, relayAccountPath(agentDir));
				await writeRemoteSettings(agentDir, { ...settings, enabled: false });
				log(REVOKED_MESSAGE);
				return "revoked";
			}
			let waitSeconds: number;
			if (tick.kind === "synced") {
				failures = 0;
				if (lastError) log("synced again");
				lastError = undefined;
				held = tick.held;
				if (tick.withheld) {
					log(
						`relayevals.com does not take ${tick.withheld.join(", ")} yet; synced without ${tick.withheld.length === 1 ? "it" : "them"}, and offers ${tick.withheld.length === 1 ? "it" : "them"} again in an hour`,
					);
				}
				if (tick.applied > 0)
					log(`applied or refused ${tick.applied} ${tick.applied === 1 ? "command" : "commands"}`);
				// The site's interval, down to the floor and never below it, whatever it asks.
				waitSeconds = Math.max(tick.nextSyncSeconds, MIN_SYNC_GAP_MS / 1000);
				if (tick.applied > 0) {
					// Results to send: the ack sync (`ACK_SKIP_WINDOW_MS`). At once, the first time in the window.
					const at = now();
					if (at - lastAckSkipAt >= ACK_SKIP_WINDOW_MS) {
						lastAckSkipAt = at;
						continue;
					}
					// Again inside the window: at the floor, not on the timer.
					await sleep(Math.max(0, MIN_SYNC_GAP_MS - (at - lastAttemptAt)), options.signal);
					continue;
				}
			} else {
				failures++;
				if (tick.message !== lastError) log(`sync failed: ${tick.message}`);
				lastError = tick.message;
				const backoff = BACKOFF_SECONDS[Math.min(failures, BACKOFF_SECONDS.length) - 1] ?? DEFAULT_SYNC_SECONDS;
				waitSeconds = Math.max(backoff, tick.retryAfterSeconds ?? 0);
			}
			await waitForNextSync({
				ms: Math.min(waitSeconds, MAX_SYNC_SECONDS) * 1000,
				signal: options.signal,
				sleep,
				now,
				lastAttemptAt,
				// A FAILED SYNC LEAVES THE TIMER ALONE. Backing off is what a site that is down asks for, and a burst of
				// events while it is down must not turn that into a tight retry loop; the nudge waits for the backoff and
				// the next sync carries everything anyway.
				...(tick.kind === "synced" && nudges ? { nudges } : {}),
			});
		}
		return "aborted";
	} finally {
		nudges?.close();
		connections.dispose();
	}
}

/**
 * How long until the next sync: the server's interval, or the moment an event says there is something new (PRO-06).
 *
 * THE FLOOR IS WHAT KEEPS A BURST INSIDE THE SITE'S BUDGET. relayevals.com takes 20 syncs per 5 minutes from one
 * machine; `MIN_SYNC_GAP_MS` is 20 seconds, so 15 is the most this loop can attempt in any 5 minutes however many
 * events arrive — leaving room for the extra request an extension retry makes (PRO-05) and for clock jitter. Events
 * that arrive under the floor are not lost: the file still says something happened, and the sync that follows the
 * floor carries all of them, because a snapshot is the whole machine and not a list of changes.
 */
async function waitForNextSync(input: {
	ms: number;
	signal: AbortSignal;
	sleep: (ms: number, signal: AbortSignal) => Promise<void>;
	now: () => number;
	lastAttemptAt: number;
	nudges?: RemoteNudges;
}): Promise<void> {
	const { nudges } = input;
	if (!nudges) {
		await input.sleep(input.ms, input.signal);
		return;
	}
	const stop = new AbortController();
	const signal = AbortSignal.any([input.signal, stop.signal]);
	let woke: "timer" | "event";
	try {
		woke = await Promise.race([
			input.sleep(input.ms, signal).then((): "timer" => "timer"),
			nudges.wait(signal).then((): "event" => "event"),
		]);
	} finally {
		stop.abort();
	}
	if (woke === "timer" || input.signal.aborted) return;
	const floor = MIN_SYNC_GAP_MS - (input.now() - input.lastAttemptAt);
	if (floor > 0) await input.sleep(floor, input.signal);
}

/** Extensions the site refused, left out of each snapshot until `until` (extensions.ts). */
interface HeldExtensions {
	names: string[];
	until: number;
}

type TickResult =
	| {
			kind: "synced";
			nextSyncSeconds: number;
			applied: number;
			/** What to leave out of the next snapshots. */
			held?: HeldExtensions;
			/** Extensions this sync found the site refuses, and left out. */
			withheld?: string[];
	  }
	| { kind: "failed"; message: string; retryAfterSeconds?: number }
	| { kind: "revoked" };

async function syncOnce(input: {
	agentDir: string;
	home: string;
	settings: RemoteSettings;
	account: RelayAccount;
	services: FleetSnapshotServices;
	fetchImpl: typeof globalThis.fetch;
	now: () => number;
	audit: AuditLog;
	options: RemoteLoopOptions;
	/** Extensions the site refused within the hour, still left out. */
	held: HeldExtensions | undefined;
	connections: ConnectionsRuntime;
}): Promise<TickResult> {
	const { agentDir, settings, account, services, now } = input;
	const attemptAt = now();
	const state = await readRemoteState(agentDir);
	// The acks this sync carries, as they will be sent. The snapshot is handed the kept ones as they were written,
	// since cleaning a message twice would lose the words the first cleaning was told to keep (`FleetAck.keep`).
	const acks = fleetAcks(state.acks);
	/* D-102: the GitHub tasks this machine took move on by one step each, in the background, before the snapshot says
	   where they stand. Nothing at all with the switch off. */
	if (githubTasksEnabled(services.env ?? process.env)) {
		await advanceGitHubTasks({
			agentDir,
			work:
				input.options.github?.work ??
				defaultGitHubWork({
					agentDir,
					home: input.home,
					account,
					fetch: input.fetchImpl,
					...(input.options.startRun ? { startRun: input.options.startRun } : {}),
				}),
			now,
			log: input.options.log ?? (() => {}),
			nudge: () => nudgeRemoteSync("github", agentDir),
			...(input.options.github?.wait ? { wait: true } : {}),
		});
	}
	let snapshot: FleetSnapshot;
	try {
		await services.settingsManager.reload();
		services.modelRegistry.refresh();
		input.connections.refresh();
		// MCP servers due a check are asked in the background; one that changes what the site shows wakes the next sync.
		void input.connections.checkDueServers(() => nudgeRemoteSync("connections", agentDir));
		snapshot = await buildFleetSnapshot({
			agentDir,
			home: input.home,
			services,
			acks: state.acks.filter((ack) => acks.some((sent) => sent.id === ack.id)),
			machine: { ...(settings.label ? { label: settings.label } : {}), controlEnabled: settings.control },
			shareChats: settings.shareChats,
			now: attemptAt,
		});
	} catch (error) {
		return failed(agentDir, attemptAt, `The snapshot could not be read: ${errorText(error)}`);
	}
	const post = (body: string) =>
		input.fetchImpl(`${serverOf(account)}${SYNC_PATH}`, {
			method: "POST",
			headers: { "content-type": "application/json", authorization: `Bearer ${account.token}` },
			body,
			signal: AbortSignal.any([input.options.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
		});
	// Extensions a site refused within the hour stay out (extensions.ts).
	let held = input.held && input.held.until > attemptAt ? input.held : undefined;
	let withheld: string[] | undefined;
	const body = JSON.stringify(held ? withoutExtensions(snapshot, held.names) : snapshot);
	let response: Response;
	try {
		response = await post(body);
		if (response.status === 400) {
			// A refusal may be a field this relay knows and the site does not yet: the snapshot goes again at once
			// without the extensions it names, so a site that is behind never stops the rest syncing.
			const names = refusedExtensions(refusedFields(await response.json().catch(() => undefined))).filter(
				(name) => !held?.names.includes(name),
			);
			const without = [...(held?.names ?? []), ...names];
			const retry = names.length > 0 ? JSON.stringify(withoutExtensions(snapshot, without)) : body;
			if (retry !== body) {
				response = await post(retry);
				if (response.ok) {
					held = { names: without, until: attemptAt + EXTENSION_RETRY_MS };
					withheld = names;
				}
			}
		}
	} catch (error) {
		return failed(agentDir, attemptAt, `relayevals.com could not be reached: ${errorText(error)}`);
	}
	if (response.status === 401) {
		await recordFailure(agentDir, attemptAt, REVOKED_MESSAGE);
		return { kind: "revoked" };
	}
	if (!response.ok) {
		const retryAfter = Number.parseInt(response.headers.get("retry-after") ?? "", 10);
		const message =
			response.status === 429
				? "relayevals.com asked this machine to sync less often."
				: response.status === 400 || response.status === 413
					? `relayevals.com refused the snapshot (${response.status}). Update ${APP_NAME}; this version may send something the site no longer takes.`
					: `relayevals.com answered ${response.status}.`;
		const result = await failed(agentDir, attemptAt, message);
		return Number.isFinite(retryAfter) && retryAfter > 0 ? { ...result, retryAfterSeconds: retryAfter } : result;
	}
	const reply: unknown = await response.json().catch(() => undefined);
	if (!reply || typeof reply !== "object") {
		return failed(agentDir, attemptAt, "relayevals.com answered with something that is not a sync reply.");
	}
	// Clock differences between this machine and the server must not expire commands: the reply's own date is used.
	const served = Date.parse(response.headers.get("date") ?? "");
	const receivedAt = Number.isFinite(served) ? served : now();
	const {
		commands: rawCommands,
		nextSyncSeconds,
		teamPolicyVersion,
	} = reply as { commands?: unknown; nextSyncSeconds?: unknown; teamPolicyVersion?: unknown };
	/* THE TEAM POLICY'S VERSION (D-64, C13). A number the machine compares with
	   the copy it holds, so a change an admin published reaches it within one
	   sync instead of within the hour; null means nothing from a team applies
	   and drops the copy. A site that does not send the field (undefined) says
	   nothing either way, and the hourly pull is left to do its work. */
	if (typeof teamPolicyVersion === "number" || teamPolicyVersion === null) {
		const version =
			typeof teamPolicyVersion === "number" && Number.isInteger(teamPolicyVersion) && teamPolicyVersion >= 1
				? teamPolicyVersion
				: null;
		if (shouldRefetch(version, agentDir)) {
			// Not awaited: a sync tick must never wait on another request.
			refreshTeamPolicyInBackground({ agentDir, refresh: true });
		}
	}
	const sent = new Set(acks.map((ack) => ack.id));
	let pending: FleetAck[] = state.acks.filter((ack) => !sent.has(ack.id));
	const saveState = (acksNow: FleetAck[]) =>
		writeRemoteState(agentDir, { version: 1, lastSyncAt: attemptAt, lastAttemptAt: attemptAt, acks: acksNow });
	await saveState(pending);
	const commands = (Array.isArray(rawCommands) ? rawCommands : [])
		.slice(0, MAX_COMMANDS)
		.flatMap((value) => readFleetCommand(value) ?? []);
	for (const command of commands) {
		const result = await applyFleetCommand(command, {
			agentDir,
			state: services.state ?? new PanelState(input.home),
			settingsManager: services.settingsManager,
			audit: input.audit,
			controlEnabled: settings.control,
			receivedAt,
			// PRO-02: schedules through the daemons `relay schedule` asks, tiers through the panel's Models page. The
			// daemon list is the snapshot's own cache, so a command does not scan this machine's processes again.
			schedules: input.options.schedules ?? daemonScheduleControl(services.discoverDaemons ?? discoverDaemons),
			models: services,
			connections: {
				agentDir,
				authStorage: services.authStorage,
				modelRegistry: services.modelRegistry,
				settingsManager: services.settingsManager,
				signIns: input.connections.signIns,
				machine: machineName(settings.label),
				nudge: () => nudgeRemoteSync("connections", agentDir),
				...(input.options.connections?.fetch ? { fetch: input.options.connections.fetch } : {}),
				...(input.options.connections?.env ? { env: input.options.connections.env } : {}),
			},
			github: {
				agentDir,
				home: input.home,
				...(services.env ? { env: services.env } : {}),
				now,
				nudge: () => nudgeRemoteSync("github", agentDir),
			},
			...(input.options.startRun ? { startRun: input.options.startRun } : {}),
		});
		pending = [
			...pending,
			{
				id: command.id,
				status: result.status,
				message: result.message,
				at: now(),
				...(result.keep && result.keep.length > 0 ? { keep: result.keep } : {}),
			},
		];
		// Kept after each command: one applied and not recorded would be reported as expired, though it happened.
		await saveState(pending);
	}
	const seconds =
		typeof nextSyncSeconds === "number" && Number.isFinite(nextSyncSeconds) && nextSyncSeconds > 0
			? nextSyncSeconds
			: DEFAULT_SYNC_SECONDS;
	return {
		kind: "synced",
		nextSyncSeconds: seconds,
		applied: commands.length,
		...(held ? { held } : {}),
		...(withheld ? { withheld } : {}),
	};
}

async function failed(agentDir: string, at: number, message: string): Promise<{ kind: "failed"; message: string }> {
	await recordFailure(agentDir, at, message);
	return { kind: "failed", message };
}

async function recordFailure(agentDir: string, at: number, message: string): Promise<void> {
	const state = await readRemoteState(agentDir);
	await writeRemoteState(agentDir, { ...state, lastAttemptAt: at, lastError: message });
}

/**
 * Claims `remote.pid` for this process. Returns the pid of a live agent that already holds it instead. The pid is
 * written to a private file and linked into place, so the file never exists without its pid.
 */
export async function claimRemotePid(agentDir: string): Promise<{ claimed: true } | { claimed: false; pid: number }> {
	const file = remotePidPath(agentDir);
	const claim = `${file}.${process.pid}.tmp`;
	mkdirSync(agentDir, { recursive: true });
	await writeFile(claim, `${process.pid}\n`, { mode: 0o600 });
	try {
		for (let tries = 0; tries < 2; tries++) {
			try {
				await link(claim, file);
				return { claimed: true };
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
				const pid = Number.parseInt(await readFile(file, "utf8").catch(() => ""), 10);
				if (pid === process.pid) return { claimed: true };
				if (Number.isInteger(pid) && pid > 0 && isProcessAlive(pid)) return { claimed: false, pid };
				await rm(file, { force: true });
			}
		}
		throw new Error(`Could not claim ${file}.`);
	} finally {
		await rm(claim, { force: true });
	}
}

/** Removes the pid file when it still names `pid`. */
export async function releasePid(agentDir: string, pid: number = process.pid): Promise<void> {
	const file = remotePidPath(agentDir);
	const held = Number.parseInt(await readFile(file, "utf8").catch(() => ""), 10);
	if (held === pid) await rm(file, { force: true });
}

function defaultServices(agentDir: string, home: string): FleetSnapshotServices {
	const authStorage = AuthStorage.create(join(agentDir, "auth.json"));
	return {
		authStorage,
		modelRegistry: ModelRegistry.create(
			authStorage,
			join(agentDir, "models.json"),
			getModelCatalogCachePath(agentDir),
		),
		settingsManager: SettingsManager.create(agentDir, agentDir),
		accountPath: relayAccountPath(agentDir),
		github: new GitHubReader(),
		state: new PanelState(home),
		discoverDaemons: cachedDaemons(),
	};
}

/** Listing daemons scans processes, so the agent does it every few minutes rather than on every sync. */
function cachedDaemons(): () => Promise<DaemonInfo[]> {
	let cached: { at: number; value: Promise<DaemonInfo[]> } | undefined;
	return () => {
		if (!cached || Date.now() - cached.at > DAEMON_CACHE_MS) {
			const value = discoverDaemons();
			value.catch(() => {
				cached = undefined;
			});
			cached = { at: Date.now(), value };
		}
		return cached.value;
	};
}

function serverOf(account: RelayAccount): string {
	return (account.server || "https://relayevals.com").replace(/\/+$/u, "");
}

function rotateLog(file: string): void {
	try {
		if (statSync(file).size > MAX_LOG_BYTES) renameSync(file, `${file}.1`);
	} catch {
		// No log yet.
	}
}

function sleepFor(ms: number, signal: AbortSignal): Promise<void> {
	return new Promise((resolve) => {
		if (signal.aborted) return resolve();
		const timer = setTimeout(done, ms);
		function done() {
			clearTimeout(timer);
			signal.removeEventListener("abort", done);
			resolve();
		}
		signal.addEventListener("abort", done, { once: true });
	});
}

function errorText(error: unknown): string {
	if (error instanceof Error) {
		const cause = (error as Error & { cause?: unknown }).cause;
		return cause instanceof Error ? `${error.message} (${cause.message})` : error.message;
	}
	return String(error);
}
