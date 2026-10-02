/**
 * The Fleet page (D-56): this machine, the daemons it runs, the queue runs working its repositories, what their
 * history takes on disk, and runs that stopped on a provider's usage limit. The panel is local, so the fleet is one
 * machine; a hosted view of several is a later phase (D-53).
 */

import { readdir, stat } from "node:fs/promises";
import { cpus, hostname, platform } from "node:os";
import { join } from "node:path";
import { createShutdownScope, type DaemonInfo, discoverDaemons, discoverOwnDaemons } from "../cli/daemon-ps.js";
import { APP_NAME, VERSION } from "../config.js";
import { DaemonClient } from "../modes/daemon/daemon-client.js";
import type { PanelDaemon, PanelFleet, PanelSessionRow } from "./api-types.js";
import type { PanelState } from "./state.js";

const DISCOVERY_CACHE_MS = 10_000;
const DISK_CACHE_MS = 60_000;
const DAEMON_TIMEOUT_MS = 3_000;
const HEARTBEAT_STALE_MS = 5 * 60 * 1000;

/**
 * A list read in the background. The first read waits for it; after that a read gets the last list at once and, once
 * it is older than `maxAgeMs`, starts one refresh for the reads after it. So a page load waits for discovery once, not
 * every time the cache runs out. A refresh that fails drops the list, so the next read waits and reports the failure.
 */
class RefreshedList<T> {
	private value: { at: number; value: T[] } | undefined;
	private pending: Promise<T[]> | undefined;
	private generation = 0;

	constructor(
		private readonly load: () => Promise<T[]>,
		private readonly maxAgeMs: number,
	) {}

	read(): Promise<T[]> {
		if (!this.value) return this.refresh();
		if (Date.now() - this.value.at > this.maxAgeMs) {
			this.refresh().catch(() => undefined);
		}
		return Promise.resolve(this.value.value);
	}

	/** The last list read, without reading. */
	get last(): T[] | undefined {
		return this.value?.value;
	}

	/** Forgets the list (a daemon was just restarted or stopped): the next read waits for a fresh one. */
	invalidate(): void {
		this.generation++;
		this.value = undefined;
		this.pending = undefined;
	}

	private refresh(): Promise<T[]> {
		if (this.pending) return this.pending;
		const generation = this.generation;
		const pending = this.load().then(
			(value) => {
				if (generation === this.generation) this.value = { at: Date.now(), value };
				return value;
			},
			(error: unknown) => {
				if (generation === this.generation) this.value = undefined;
				throw error;
			},
		);
		this.pending = pending;
		const clear = () => {
			if (this.pending === pending) this.pending = undefined;
		};
		pending.then(clear, clear);
		return pending;
	}
}

export class FleetReader {
	/** Every daemon on the machine, for the Fleet page: found with a machine-wide scan that takes seconds on macOS. */
	private readonly allDaemons: RefreshedList<DaemonInfo>;
	/** This Relay's own daemons, for the Runs page: found from the records this setup keeps, in milliseconds. */
	private readonly ownDaemons: RefreshedList<DaemonInfo>;
	private disk: { at: number; value: Promise<PanelFleet["disk"]> } | undefined;

	constructor(
		private readonly state: PanelState,
		private readonly agentDir: string,
		discover: () => Promise<DaemonInfo[]> = discoverDaemons,
		/**
		 * Whether a daemon belongs to this Relay: the scope a plain `relay shutdown` uses (this agent folder's daemon,
		 * anything under its temp folder, daemons it tracks workers for). Discovery sees every daemon on the machine,
		 * including another Relay setup's, such as the person's real daemon while a scratch setup runs; the panel lists
		 * them on Fleet but never reads their sessions or restarts or stops them.
		 */
		private readonly ownsDaemon: (socketPath: string) => boolean = (socketPath) =>
			createShutdownScope(false).includes(socketPath),
		/**
		 * This Relay's own daemons, without the machine-wide scan. Defaults to `discoverOwnDaemons`, or, when discovery is
		 * stood in for, to what it finds that this Relay owns.
		 */
		discoverOwn: () => Promise<DaemonInfo[]> = discover === discoverDaemons
			? discoverOwnDaemons
			: async () => (await discover()).filter((daemon) => ownsDaemon(daemon.socketPath)),
	) {
		this.allDaemons = new RefreshedList(discover, DISCOVERY_CACHE_MS);
		this.ownDaemons = new RefreshedList(discoverOwn, DISCOVERY_CACHE_MS);
	}

	async fleet(): Promise<PanelFleet> {
		const now = Date.now();
		let daemons: PanelDaemon[] = [];
		let daemonsNote: string | undefined;
		try {
			daemons = (await this.allDaemons.read()).map(toPanelDaemon);
		} catch (error) {
			daemonsNote = `Daemons could not be listed: ${error instanceof Error ? error.message : String(error)}`;
		}
		const queueRuns = await this.queueRuns(now);
		const providerWaits: PanelFleet["providerWaits"] = [];
		for (const queue of await this.state.queues()) {
			const runs = await this.state.runs(queue.key);
			for (const run of runs.slice(0, 20)) {
				if (run.stopReason !== "provider_limit") continue;
				const finished = [...(await this.state.runEvents(queue.key, run.id))]
					.reverse()
					.find((event) => event.type === "run.finished");
				const limit = finished?.providerLimit as { message?: unknown; retryAt?: unknown } | undefined;
				providerWaits.push({
					queueKey: queue.key,
					queueName: queue.name,
					runId: run.id,
					at: run.finishedAt ?? run.startedAt,
					message: typeof limit?.message === "string" ? limit.message : "the model provider's usage limit",
					...(typeof limit?.retryAt === "number" ? { retryAt: limit.retryAt } : {}),
				});
			}
		}
		providerWaits.sort((left, right) => right.at - left.at);
		return {
			machine: {
				hostname: hostname(),
				platform: platform(),
				cpus: cpus().length,
				relayVersion: VERSION,
				nodeVersion: process.versions.node,
			},
			daemons,
			...(daemonsNote ? { daemonsNote } : {}),
			queueRuns,
			disk: await this.diskUse(),
			providerWaits: providerWaits.slice(0, 20),
			capacity: { concurrentTasksPerRun: 1 },
		};
	}

	/** The queue runs working this machine's repositories, with their heartbeats and when each stops starting tasks. */
	async queueRuns(now = Date.now()): Promise<PanelFleet["queueRuns"]> {
		const queueRuns: PanelFleet["queueRuns"] = [];
		for (const queue of await this.state.queues()) {
			if (!queue.run) continue;
			const latest = (await this.state.runs(queue.key)).find((run) => run.finishedAt === undefined);
			const events = latest ? await this.state.runEvents(queue.key, latest.id) : [];
			const until = events.find((event) => event.type === "run.started")?.until;
			queueRuns.push({
				queueKey: queue.key,
				queueName: queue.name,
				pid: queue.run.pid,
				heartbeatAt: queue.run.heartbeatAt,
				responding: now - queue.run.heartbeatAt < HEARTBEAT_STALE_MS,
				...(latest ? { runId: latest.id, startedAt: latest.startedAt } : {}),
				...(typeof until === "string" && Number.isFinite(Date.parse(until)) ? { until: Date.parse(until) } : {}),
			});
		}
		return queueRuns;
	}

	/** Daemons that answer with this version's protocol. None when they cannot be listed. */
	async runningDaemons(): Promise<number> {
		try {
			return (await this.allDaemons.read()).filter((daemon) => daemon.status === "current").length;
		} catch {
			return 0;
		}
	}

	/**
	 * Interactive sessions this Relay's daemons hold, for the Runs page. Its daemons are found from this setup's records,
	 * not the machine-wide scan, so the page never waits seconds for discovery; one the Fleet page's scan already found
	 * (a custom socket elsewhere) is asked too.
	 */
	async sessions(): Promise<{ sessions: PanelSessionRow[]; note?: string }> {
		const { sessions, note } = await this.liveSessions();
		return {
			sessions: sessions.map((session) => ({
				id: session.sessionId,
				...(session.sessionName !== undefined ? { title: session.sessionName } : {}),
				...(session.cwd !== undefined ? { cwd: session.cwd } : {}),
				...(session.model ? { model: session.model } : {}),
				state: session.isStreaming ? "working" : (session.lifecycle ?? "idle"),
				...(session.lastActivityAt !== undefined ? { updatedAt: session.lastActivityAt } : {}),
				...(session.daemonPid ? { daemonPid: session.daemonPid } : {}),
			})),
			...(note ? { note } : {}),
		};
	}

	/**
	 * What this Relay's daemons say about each session they hold, as their `list` answers: the Runs page's rows, and the
	 * status of each chat `relay remote` lists (`core/fleet/sessions.ts`). Found as `sessions` finds them.
	 */
	async liveSessions(): Promise<{ sessions: LiveSession[]; note?: string }> {
		let daemons: DaemonInfo[];
		try {
			const own = await this.ownDaemons.read();
			const known = new Set(own.map((daemon) => daemon.socketPath));
			daemons = [...own, ...(this.allDaemons.last ?? []).filter((daemon) => !known.has(daemon.socketPath))];
		} catch (error) {
			return {
				sessions: [],
				note: `Daemons could not be listed: ${error instanceof Error ? error.message : String(error)}`,
			};
		}
		const sessions: LiveSession[] = [];
		for (const daemon of daemons.filter(
			(candidate) => candidate.status === "current" && this.ownsDaemon(candidate.socketPath),
		)) {
			const client = new DaemonClient(daemon.socketPath);
			try {
				await client.connect(DAEMON_TIMEOUT_MS);
				await client.waitForHello(DAEMON_TIMEOUT_MS);
				const response = await client.request({ type: "list" }, DAEMON_TIMEOUT_MS);
				const listed =
					response.success && response.data && typeof response.data === "object"
						? (response.data as { sessions?: unknown }).sessions
						: undefined;
				for (const entry of Array.isArray(listed) ? listed : []) {
					const session = liveSessionOf(entry, daemon.pid);
					if (session) sessions.push(session);
				}
			} catch {
				// A daemon that does not answer is shown on the Fleet page; its sessions are skipped here.
			} finally {
				client.close();
			}
		}
		return { sessions };
	}

	/** Sends `restart` or `shutdown` to one daemon, found by its socket. */
	async command(socketPath: string, action: "restart" | "shutdown"): Promise<void> {
		const known =
			(await this.ownDaemons.read()).find((daemon) => daemon.socketPath === socketPath) ??
			(await this.allDaemons.read()).find((daemon) => daemon.socketPath === socketPath);
		if (!known) throw new Error("No daemon listens on that socket.");
		if (!this.ownsDaemon(socketPath)) {
			throw new Error(
				`That background service belongs to another Relay setup on this machine. Stop it from that setup, or with \`${APP_NAME} shutdown --all\`.`,
			);
		}
		const client = new DaemonClient(socketPath);
		try {
			await client.connect(DAEMON_TIMEOUT_MS);
			await client.waitForHello(DAEMON_TIMEOUT_MS);
			const response = await client.request({ type: action }, 10_000);
			if (!response.success) throw new Error(response.error);
		} finally {
			client.close();
			this.allDaemons.invalidate();
			this.ownDaemons.invalidate();
		}
	}

	private diskUse(): Promise<PanelFleet["disk"]> {
		const now = Date.now();
		if (!this.disk || now - this.disk.at > DISK_CACHE_MS) {
			const places: Array<[string, string]> = [
				["Queues: runs, sessions, worktrees", join(this.agentDir, "supervisor")],
				["Interactive sessions", join(this.agentDir, "sessions")],
				["Learning", join(this.agentDir, "harness")],
			];
			this.disk = {
				at: now,
				value: Promise.all(places.map(async ([label, path]) => ({ label, path, bytes: await folderBytes(path) }))),
			};
		}
		return this.disk.value;
	}
}

/**
 * One session a daemon holds, from its `list` answer (`SessionSummary`, `modes/daemon/daemon-session-list.ts`). Only
 * what the Runs page and the chat list read; a field of the wrong type is left out.
 */
export interface LiveSession {
	sessionId: string;
	sessionName?: string;
	cwd?: string;
	/** `provider/id`. */
	model?: string;
	/** A subagent's session, inside a session a person had. */
	subagent: boolean;
	lifecycle?: string;
	/** Set while a worker holds the session, which `list` only answers with. */
	activeSessionId?: string;
	isStreaming: boolean;
	isSessionActive: boolean;
	isCompacting: boolean;
	isBashRunning?: boolean;
	hasRunningRlmChildren?: boolean;
	/** The summarizer's verdict on an idle session, when it is current. */
	taskState?: "needs_input" | "completed";
	/** Real activity: the newest message's time. */
	lastActivityAt?: number;
	daemonPid?: number;
}

function liveSessionOf(entry: unknown, daemonPid: number | undefined): LiveSession | undefined {
	if (!entry || typeof entry !== "object") return undefined;
	const summary = entry as Record<string, unknown>;
	if (typeof summary.sessionId !== "string") return undefined;
	const model = summary.model as { provider?: unknown; id?: unknown } | undefined;
	const lastActivity = typeof summary.lastActivityAt === "string" ? Date.parse(summary.lastActivityAt) : Number.NaN;
	const rlmDepth = typeof summary.rlmDepth === "number" ? summary.rlmDepth : 0;
	return {
		sessionId: summary.sessionId,
		...(typeof summary.sessionName === "string" ? { sessionName: summary.sessionName } : {}),
		...(typeof summary.cwd === "string" ? { cwd: summary.cwd } : {}),
		...(typeof model?.provider === "string" && typeof model.id === "string"
			? { model: `${model.provider}/${model.id}` }
			: {}),
		subagent: summary.runtimeKind === "subagent" || rlmDepth > 0,
		...(typeof summary.lifecycle === "string" ? { lifecycle: summary.lifecycle } : {}),
		...(typeof summary.activeSessionId === "string" ? { activeSessionId: summary.activeSessionId } : {}),
		isStreaming: summary.isStreaming === true,
		isSessionActive: summary.isSessionActive === true,
		isCompacting: summary.isCompacting === true,
		...(summary.isBashRunning === true ? { isBashRunning: true } : {}),
		...(summary.hasRunningRlmChildren === true ? { hasRunningRlmChildren: true } : {}),
		...(summary.taskState === "needs_input" || summary.taskState === "completed"
			? { taskState: summary.taskState }
			: {}),
		...(Number.isFinite(lastActivity) ? { lastActivityAt: lastActivity } : {}),
		...(daemonPid ? { daemonPid } : {}),
	};
}

function toPanelDaemon(info: DaemonInfo): PanelDaemon {
	return {
		socketPath: info.socketPath,
		...(info.pid === undefined ? {} : { pid: info.pid }),
		...(info.version === undefined ? {} : { version: info.version }),
		...(info.uptimeSeconds === undefined ? {} : { uptimeSeconds: info.uptimeSeconds }),
		...(info.sessionCount === undefined ? {} : { sessionCount: info.sessionCount }),
		status: info.status,
		isDefault: info.isDefault,
	};
}

/** Bytes under a folder, not following links. Git objects inside worktrees are counted where they sit. */
export async function folderBytes(path: string): Promise<number> {
	let total = 0;
	const pending = [path];
	while (pending.length > 0) {
		const current = pending.pop() as string;
		const entries = await readdir(current, { withFileTypes: true }).catch(() => []);
		for (const entry of entries) {
			const child = join(current, entry.name);
			if (entry.isDirectory()) {
				pending.push(child);
			} else if (entry.isFile()) {
				total += (await stat(child).catch(() => undefined))?.size ?? 0;
			}
		}
	}
	return total;
}
