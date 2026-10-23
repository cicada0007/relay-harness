/**
 * WHAT THE QUEUE REFUSES ON FREE (D-63), and the sentence it refuses with.
 *
 * Two limits live here: one repository's queue at a time, and no unattended
 * runs. Both are Pro, and both are checked before anything is written or
 * started, so a refusal never leaves half a queue behind.
 *
 * ── THE LIMIT IS ON WORK IN FLIGHT, NOT ON REPOSITORIES ──
 *
 * Free may have a queue in every repository on the machine. What it may not
 * have is two repositories with work QUEUED OR RUNNING at once — so a queue
 * that has been worked to the end, or parked on a question, never blocks the
 * next repository, and nobody has to delete anything to move on. Verified,
 * parked and removed tasks are finished business and do not count.
 *
 * ── A REFUSAL IS A SENTENCE, NOT A STATUS ──
 *
 * Each of these returns the line to print rather than throwing, because the
 * caller knows whether it is answering `queue add`, `queue plan` or
 * `queue run`, and because a limit somebody is meeting for the first time
 * deserves to name the queue that is in the way, the plan that includes it,
 * and the command that starts that plan.
 *
 * ── ONE GATE, EVERY DOOR ──
 *
 * Work reaches a queue through `relay queue`, through the panel and through a
 * command sent from relayevals.com. All three ask `checkQueuePlan`, so a limit
 * cannot be walked around by using a different door, and a limit added later
 * is added once.
 *
 * ── A MACHINE THAT COULD NOT ASK IS NOT TOLD TO PAY ──
 *
 * A signed-in machine with no answer from Relay in three days runs as Free
 * (plan freshness "offline"). The limit holds until it can ask, but its
 * refusal says Relay could not be reached and that `relay plan --refresh` asks
 * again, rather than naming a plan the account may already be paying for.
 */

import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { HEARTBEAT_STALE_MS, QueueStore, type RepoIdentity, runningSupervisor } from "@relay/supervisor";
import { countBlocked } from "../counts/sender.js";
import {
	type PlanFreshness,
	type PlanLimits,
	type PlanState,
	refusalLine,
	relayPlan,
	UNREACHABLE_LINE,
	upgradeLine,
} from "../relay-account/plan.js";
import { spendGateHolds, spendGateQueueRefusal, spendGateState } from "../relay-account/spend.js";
import { refreshTeamPolicyInBackground } from "../relay-account/team-policy.js";

/**
 * A plan limit said no. The message is the sentence to show.
 *
 * Its own class so the panel and `relay remote` can answer it as a plan limit
 * rather than as a bad request, while the CLI prints it like any other error.
 */
export class PlanRefusal extends Error {}

/** D-72: every door into a queue asks `checkQueuePlan`, so a refusal is counted once, where it is made. */
function refuse(message: string): never {
	countBlocked("QUEUE_REFUSED");
	throw new PlanRefusal(message);
}

/** Where work reaches a queue from: `relay queue`, `relay panel`, or a command sent from relayevals.com. */
export type QueueDoor = "terminal" | "panel" | "remote";

/** What somebody is about to do with one repository's queue. */
export interface QueueWork {
	/** The agent directory, whose `plan.json` says which plan this machine is on. */
	readonly agentDir: string;
	/** Where every repository's queue lives: the other queues the limit counts. */
	readonly home: string;
	/** The repository asked about, as its queue folder is named. */
	readonly repo: Pick<RepoIdentity, "owner" | "name">;
	/** `add` puts new work in; `run` works what is already there. */
	readonly what: "add" | "run";
	/** The run keeps working after whoever started it has gone. Only a run asks this. */
	readonly unattended?: boolean;
	/**
	 * Which door asked. It changes only what an unattended refusal offers instead: `--unattended` can be dropped in a
	 * terminal, but a command from relayevals.com has no flag to drop (D-64).
	 */
	readonly door?: QueueDoor;
}

/**
 * THE PLAN, AND THE ROOM IT LEAVES (D-63).
 *
 * Asked once, before anything is written or started, by everything that puts
 * work into a queue or starts one working. The scan of the other queues happens
 * only when there is a limit to apply, so a paid machine pays nothing for the
 * check.
 *
 * It answers with the plan as well, so the caller does not ask twice: a run
 * needs the same answer for the router and for sandbox checks.
 */
export async function checkQueuePlan(work: QueueWork): Promise<PlanState> {
	/* SIGN IN AFTER $20 OF WORK (D-71). A new run waits for a sign-in once this machine has done $20 of work without
	   one, whichever door it comes through; a run already working finishes. Adding work is never refused: the queue
	   waits where it was left. Offline, the run goes ahead, and the rule waits until relayevals.com answers. */
	if (work.what === "run") {
		// With sign in first on (D-81), a machine that is not signed in waits the same way, before its first run.
		const gate = spendGateState({ agentDir: work.agentDir });
		if (spendGateHolds(gate)) refuse(spendGateQueueRefusal(gate.rule));
	}
	/* AND THE TEAM'S CEILINGS, ASKED FOR AT THE SAME MOMENT (D-64, C13).
	   LOGIN_BUILD §7.5 asks for a pull "at start and hourly", and this is the
	   one function every add and every run already passes through — so it is
	   where a machine starts. Nothing waits for it: the answer lands in
	   `team-policy.json` for the ceilings read a moment later, and a machine
	   that has never pulled is held to its own file, which is where it began.
	   The hour is the cache's, so a second task costs no request. */
	refreshTeamPolicyInBackground({ agentDir: work.agentDir });
	const state = await relayPlan({ agentDir: work.agentDir });
	const { limits } = state.plan;
	if (limits.queueRepositories !== null) {
		const refusal = secondRepositoryRefusal(
			limits,
			await busyQueues(work.home, work.repo),
			work.what,
			state.freshness,
		);
		if (refusal !== undefined) refuse(refusal);
	}
	if (work.unattended === true) {
		const refusal = unattendedRefusal(limits, state.freshness, work.door);
		if (refusal !== undefined) refuse(refusal);
	}
	return state;
}

/** A repository's queue with work still in it. */
export interface BusyQueue {
	/** `owner/name` as the supervisor's directories spell it. */
	readonly name: string;
	readonly dir: string;
	readonly queued: number;
	readonly running: number;
	/** A run is working this queue right now: a task is running, or its lock is being kept alive. */
	readonly working: boolean;
}

/**
 * Every queue under `home` that holds queued or running tasks, except `self`.
 *
 * Reads the stores directly rather than through the running-run lock: a queue
 * with tasks waiting counts whether or not a run is working it right now, which
 * is what "one repository at a time" has to mean for the limit to be about work
 * rather than about timing.
 */
export async function busyQueues(home: string, self: Pick<RepoIdentity, "owner" | "name">): Promise<BusyQueue[]> {
	const busy: BusyQueue[] = [];
	for (const owner of await directories(home)) {
		for (const name of await directories(join(home, owner))) {
			if (owner === self.owner && name === self.name) continue;
			const dir = join(home, owner, name);
			const store = new QueueStore(dir);
			if (!(await store.exists().catch(() => false))) continue;
			const queue = await store.read().catch(() => undefined);
			if (queue === undefined) continue;
			const queued = queue.tasks.filter((task) => task.status === "queued").length;
			const running = queue.tasks.filter((task) => task.status === "running").length;
			if (queued + running === 0) continue;
			const run = await runningSupervisor(dir).catch(() => undefined);
			const live = run !== undefined && Date.now() - run.heartbeatAt < HEARTBEAT_STALE_MS;
			busy.push({ name: `${owner}/${name}`, dir, queued, running, working: running > 0 || live });
		}
	}
	return busy.sort((left, right) => left.name.localeCompare(right.name));
}

async function directories(dir: string): Promise<string[]> {
	const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
	return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
}

/**
 * The refusal for a second repository, or undefined when the plan allows it.
 *
 * `limits.queueRepositories` is a count rather than a flag because the server
 * sends a number: a plan that allowed two would need no change here.
 */
export function secondRepositoryRefusal(
	limits: PlanLimits,
	busy: readonly BusyQueue[],
	/** `add` is putting new work in; `run` is working what is already there. */
	what: "add" | "run" = "add",
	/** Where the plan came from. "offline" is a signed-in machine that could not ask, and says so. */
	freshness?: PlanFreshness,
): string | undefined {
	const allowed = limits.queueRepositories;
	if (allowed === null) return undefined;
	const blocking = what === "run" ? busy.filter((queue) => queue.working) : busy;
	// The repository being asked about is the one not in `busy`, so it is the
	// (allowed)th queue as soon as the blocking ones number that many.
	if (blocking.length < allowed) return undefined;
	const others = blocking.map((queue) => `${queue.name} (${describeWork(queue)})`).join(", ");
	const one = blocking.length === 1;
	return [
		what === "run"
			? `This plan works ${allowed === 1 ? "one repository's queue" : `${allowed} repositories' queues`} at a time, and ${others} ${one ? "is" : "are"} being worked now.`
			: `This plan works ${allowed === 1 ? "one repository's queue" : `${allowed} repositories' queues`} at a time, and ${others} ${one ? "has" : "have"} work in ${one ? "it" : "them"}.`,
		what === "run"
			? "Stop it with `relay queue stop` there, or wait for it to finish."
			: `Finish or remove ${one ? "those tasks" : "that work"} to use the queue here.`,
		refusalLine("Working several repositories at once", freshness),
	].join(" ");
}

function describeWork(queue: BusyQueue): string {
	const parts: string[] = [];
	if (queue.running > 0) parts.push(`${queue.running} running`);
	if (queue.queued > 0) parts.push(`${queue.queued} queued`);
	return parts.join(", ");
}

/**
 * The refusal for an unattended run, or undefined when the plan includes it.
 *
 * A run started from relayevals.com is unattended by nature — nobody is at the machine — so it is refused with the
 * same rule and the same offline wording, and ends on what does work there instead of on a flag (D-64).
 */
export function unattendedRefusal(
	limits: PlanLimits,
	freshness?: PlanFreshness,
	door: QueueDoor = "terminal",
): string | undefined {
	if (limits.unattended) return undefined;
	const why =
		freshness === "offline" ? `Free does not include them. ${UNREACHABLE_LINE}` : lowerFirst(upgradeLine("that"));
	return door === "remote"
		? `Runs started from relayevals.com are unattended: they keep working with nobody at the machine, and ${why} A run started on that machine, in a terminal or in its panel, works on every plan while it stays open.`
		: `Unattended runs keep working after the terminal closes, and ${why} A run in an open terminal works on every plan: drop --unattended.`;
}

function lowerFirst(line: string): string {
	return line.charAt(0).toLowerCase() + line.slice(1);
}
