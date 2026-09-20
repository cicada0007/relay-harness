/**
 * Adding, naming and cancelling a schedule for a command from relayevals.com (PRO-02, DASHBOARD §5).
 *
 * ── THE SAME PATH AS `relay schedule` ──
 *
 * `relay schedule add|edit|cancel` is `relay daemon cron add|edit|cancel`, which asks the agent daemons `cron_add`,
 * `cron_edit` and `cron_cancel` over their socket. So does this. The CLI's own function (`runCron` in
 * `cli/daemon-command.ts`) prints as it goes and parses argv, which a command from the web has neither of; what it does
 * to the machine is these three requests, and they are what a remote command makes. Nothing here writes a schedule by
 * hand: the daemon's store is the only writer, as it is for a person at the terminal.
 *
 * ── A SCHEDULE IS STORED, NEVER RUN ──
 *
 * `cron_add` registers a job and computes when it next fires. The prompt is sent to its agent at that time, by the
 * daemon's scheduler, exactly as a schedule added at the terminal is. Arriving is not firing, and no path here prompts
 * an agent.
 *
 * ── WHICH DAEMON ──
 *
 * A machine can run several agent daemons, as `relay schedule list --all` allows for. An add names its agent and goes
 * to the daemon that has it; a name or a cancel names a job id, which only one daemon has, so each is asked in turn
 * until one answers. A machine with no daemon answering refuses in Relay's own words rather than losing the command.
 */

import { type DaemonInfo, discoverDaemons } from "../../cli/daemon-ps.js";
import { APP_NAME } from "../../config.js";
import { DaemonClient } from "../../modes/daemon/daemon-client.js";
import type { DaemonCommand, DaemonResponse } from "../../modes/daemon/daemon-protocol.js";
import { matchesSessionIdSuffix } from "../../modes/daemon/daemon-session-id.js";
import type { SessionSummary } from "../../modes/daemon/daemon-session-list.js";

const DAEMON_TIMEOUT_MS = 5_000;

/** What a schedule command answers with: enough for the ack, never the prompt. */
export interface FleetScheduleOutcome {
	id: string;
	label?: string;
	/** When it next fires, as the daemon reports it. */
	nextRunAt?: string;
}

export interface FleetScheduleAdd {
	/** The agent to prompt: a session's name, or the end of its id, as `relay schedule add <agent>` takes it. */
	agent: string;
	/** When it fires, in one of the forms `parseAgentCronSchedule` reads. */
	when: string;
	prompt: string;
	label?: string;
}

/** The three schedule changes a command can ask for. Each rejects with the sentence the ack carries. */
export interface FleetScheduleControl {
	add(input: FleetScheduleAdd): Promise<FleetScheduleOutcome>;
	edit(input: { id: string; label: string }): Promise<FleetScheduleOutcome>;
	cancel(input: { id: string }): Promise<FleetScheduleOutcome>;
}

export const NO_DAEMON_MESSAGE = `No agent daemon is running on this machine, so it has nowhere to keep a schedule. Start ${APP_NAME} there and send this again.`;

/** Every daemon that may answer, as the Schedules page asks them (`panel/schedules-view.ts`). */
async function answering(discover: () => Promise<DaemonInfo[]>): Promise<DaemonInfo[]> {
	let daemons: DaemonInfo[];
	try {
		daemons = await discover();
	} catch {
		return [];
	}
	return daemons.filter((daemon) => daemon.status === "current" || daemon.status === "stale");
}

/**
 * All this module does to a daemon: ask it something. Narrower than `DaemonClient` on purpose — a test stands in for
 * one and then every request this module makes is visible, which is how "a schedule is stored, never run" is checked.
 */
export interface DaemonAsk {
	request(command: DaemonCommand, timeoutMs?: number): Promise<DaemonResponse>;
}

/** How one daemon is reached: opened, asked, and closed whatever happens. */
export type OpenDaemon = <T>(socketPath: string, use: (daemon: DaemonAsk) => Promise<T>) => Promise<T>;

const openDaemonSocket: OpenDaemon = async (socketPath, use) => {
	const client = new DaemonClient(socketPath);
	try {
		await client.connect(DAEMON_TIMEOUT_MS);
		await client.waitForHello(DAEMON_TIMEOUT_MS);
		return await use(client);
	} finally {
		client.close();
	}
};

function answerOf(response: DaemonResponse): unknown {
	if (!response.success) throw new Error(response.error);
	return "data" in response ? response.data : undefined;
}

/** The `{ job }` a cron request answers with, as far as an ack needs it. */
function jobOf(data: unknown): FleetScheduleOutcome | undefined {
	const job = (data as { job?: unknown } | undefined)?.job;
	if (!job || typeof job !== "object") return undefined;
	const row = job as { id?: unknown; label?: unknown; nextRunAt?: unknown };
	if (typeof row.id !== "string") return undefined;
	return {
		id: row.id,
		...(typeof row.label === "string" && row.label.length > 0 ? { label: row.label } : {}),
		...(typeof row.nextRunAt === "string" ? { nextRunAt: row.nextRunAt } : {}),
	};
}

/** The sessions a daemon is running, by the selector a person would name them with. */
function matches(sessions: readonly SessionSummary[], selector: string): SessionSummary[] {
	const live = sessions.filter(
		(session): session is SessionSummary & { activeSessionId: string } => typeof session.activeSessionId === "string",
	);
	const exact = live.filter(
		(session) =>
			session.activeSessionId === selector || session.sessionId === selector || session.sessionName === selector,
	);
	if (exact.length > 0) return exact;
	return live.filter(
		(session) =>
			matchesSessionIdSuffix(session.activeSessionId, selector) ||
			matchesSessionIdSuffix(session.sessionId, selector),
	);
}

function sessionsOf(data: unknown): SessionSummary[] {
	const sessions = (data as { sessions?: unknown } | undefined)?.sessions;
	return Array.isArray(sessions) ? (sessions as SessionSummary[]) : [];
}

/**
 * The real control: the machine's own agent daemons.
 *
 * `discover` is the daemon list the snapshot already caches, so a command does not scan processes again.
 */
export function daemonScheduleControl(
	discover: () => Promise<DaemonInfo[]> = discoverDaemons,
	open: OpenDaemon = openDaemonSocket,
): FleetScheduleControl {
	/** Asks each daemon in turn until one answers, for a command that names a job rather than an agent. */
	async function onWhicheverHasIt(id: string, body: (jobId: string) => DaemonCommand): Promise<FleetScheduleOutcome> {
		const daemons = await answering(discover);
		if (daemons.length === 0) throw new Error(NO_DAEMON_MESSAGE);
		let reached = 0;
		let lastProblem: string | undefined;
		for (const daemon of daemons) {
			try {
				const outcome = await open(daemon.socketPath, async (client) => {
					reached++;
					return jobOf(answerOf(await client.request(body(id), DAEMON_TIMEOUT_MS)));
				});
				if (outcome) return outcome;
			} catch (error) {
				// "No cron job found" is this daemon saying it is not the one; anything else is worth reporting once
				// every daemon has been asked.
				if (!/No cron job found/u.test(error instanceof Error ? error.message : String(error))) {
					lastProblem = error instanceof Error ? error.message : String(error);
				}
			}
		}
		if (reached === 0) throw new Error(NO_DAEMON_MESSAGE);
		throw new Error(
			lastProblem === undefined
				? `No schedule ${id} on this machine. It may have been cancelled since this page last saw it.`
				: `No schedule ${id} answered on this machine: ${lastProblem}`,
		);
	}

	return {
		async add(input: FleetScheduleAdd): Promise<FleetScheduleOutcome> {
			const daemons = await answering(discover);
			if (daemons.length === 0) throw new Error(NO_DAEMON_MESSAGE);
			const found: Array<{ socketPath: string; activeSessionId: string }> = [];
			let reached = 0;
			for (const daemon of daemons) {
				try {
					await open(daemon.socketPath, async (client) => {
						reached++;
						const sessions = sessionsOf(answerOf(await client.request({ type: "list" }, DAEMON_TIMEOUT_MS)));
						for (const session of matches(sessions, input.agent)) {
							if (session.activeSessionId) {
								found.push({ socketPath: daemon.socketPath, activeSessionId: session.activeSessionId });
							}
						}
					});
				} catch {
					// A daemon that did not answer cannot have the agent; if none does, the message below says so.
				}
			}
			if (reached === 0) throw new Error(NO_DAEMON_MESSAGE);
			if (found.length === 0) {
				throw new Error(
					`No agent called ${input.agent} is running on this machine. ${APP_NAME} agents there lists the ones that are.`,
				);
			}
			if (found.length > 1) {
				throw new Error(`More than one agent here answers to ${input.agent}. Name one of them exactly.`);
			}
			const target = found[0]!;
			const outcome = await open(target.socketPath, async (client) =>
				jobOf(
					answerOf(
						await client.request(
							{
								type: "cron_add",
								activeSessionId: target.activeSessionId,
								schedule: input.when,
								prompt: input.prompt,
								...(input.label === undefined ? {} : { label: input.label }),
							},
							DAEMON_TIMEOUT_MS,
						),
					),
				),
			);
			if (!outcome) throw new Error("The agent daemon did not say which schedule it made.");
			return outcome;
		},

		edit(input: { id: string; label: string }): Promise<FleetScheduleOutcome> {
			return onWhicheverHasIt(input.id, (jobId) => ({ type: "cron_edit", jobId, label: input.label }));
		},

		cancel(input: { id: string }): Promise<FleetScheduleOutcome> {
			return onWhicheverHasIt(input.id, (jobId) => ({ type: "cron_cancel", jobId }));
		},
	};
}
