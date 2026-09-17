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
 */

import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { HEARTBEAT_STALE_MS, QueueStore, type RepoIdentity, runningSupervisor } from "@relay/supervisor";
import { type PlanLimits, upgradeLine } from "../relay-account/plan.js";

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
		upgradeLine("Working several repositories at once"),
	].join(" ");
}

function describeWork(queue: BusyQueue): string {
	const parts: string[] = [];
	if (queue.running > 0) parts.push(`${queue.running} running`);
	if (queue.queued > 0) parts.push(`${queue.queued} queued`);
	return parts.join(", ");
}

/** The refusal for `--unattended`, or undefined when the plan includes it. */
export function unattendedRefusal(limits: PlanLimits): string | undefined {
	return limits.unattended
		? undefined
		: `Unattended runs keep working after the terminal closes, and ${lowerFirst(upgradeLine("that"))} A run in an open terminal works on every plan: drop --unattended.`;
}

function lowerFirst(line: string): string {
	return line.charAt(0).toLowerCase() + line.slice(1);
}
