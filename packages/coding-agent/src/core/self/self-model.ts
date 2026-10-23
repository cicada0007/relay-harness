/**
 * The self model (D-91): what Relay is, how well it does each kind of task here, and what it cannot see.
 *
 * - **What it is:** the relay.arch it was built with, by version and hash.
 * - **How well:** per kind of task, from this computer's queues: every finished task (verified or parked), what its
 *   attempts cost and how long they took. Each number says where it was read and how many tasks it stands on. Below
 *   relay.arch's `selfModel.minSamples` there is no number, only that there is not enough data yet.
 * - **What it cannot see:** relay.arch's `selfModel.blindSpots`.
 *
 * Only reads happen. The parts show in the self record (D-77) and in `relay queue plan` only while the switch is on
 * (`self-model-switch.ts`).
 */

import { join } from "node:path";
import type { QueueFile, Task } from "@relay/supervisor";
import { VERSION } from "../../config.js";
import type { SelfArchitecture, SelfBlindSpot, SelfCapability } from "../../panel/api-types.js";
import { PanelState, tildePath } from "../../panel/state.js";
import { RELAY_ARCH_FILE, relayArch } from "../arch/arch.js";
import type { RelayArch } from "../arch/schema.js";

/** The kinds a planner gives a task (D-46), in the order the self model lists them, then tasks no planner sized. */
export const CAPABILITY_KINDS = ["code", "tests", "research"] as const;
export const UNPROFILED_KIND = "unprofiled";

/** One queue's file, and where it was read. */
export interface QueueEvidence {
	file: QueueFile;
	source: string;
}

/** The relay.arch this Relay was built with. */
export function selfArchitecture(now: number, arch: RelayArch = relayArch()): SelfArchitecture {
	return {
		version: arch.version,
		hash: arch.hash,
		source: `${RELAY_ARCH_FILE}, compiled into Relay ${VERSION}`,
		at: now,
	};
}

/** What Relay cannot measure yet, as relay.arch lists it. */
export function selfBlindSpots(now: number, arch: RelayArch = relayArch()): SelfBlindSpot[] {
	return arch.selfModel.blindSpots.map((spot) => ({
		...spot,
		source: `${RELAY_ARCH_FILE} selfModel.blindSpots, version ${arch.version}`,
		at: now,
	}));
}

/** Every queue file under the queues' home on this computer. A file that cannot be read is left out. */
export async function readQueueEvidence(home: string): Promise<QueueEvidence[]> {
	const state = new PanelState(home);
	const evidence: QueueEvidence[] = [];
	for (const key of await state.queueKeys()) {
		const file = await state.readQueueFile(key);
		if (file) evidence.push({ file, source: tildePath(join(home, key, "queue.json")) });
	}
	return evidence;
}

/** How well Relay does each kind of task, from the queues' records. */
export function measureCapabilities(
	queues: readonly QueueEvidence[],
	options: { now: number; home: string; minSamples?: number },
): SelfCapability[] {
	const minSample = options.minSamples ?? relayArch().selfModel.minSamples;
	const source =
		queues.length === 0
			? `${tildePath(options.home)}: no queue on this computer yet`
			: `${queues.length === 1 ? "1 queue" : `${queues.length} queues`} under ${tildePath(options.home)} (${queues.map((queue) => queue.source).join(", ")})`;
	const byKind = new Map<string, Task[]>();
	for (const { file } of queues) {
		for (const task of file.tasks) {
			if (task.status !== "verified" && task.status !== "parked") continue;
			const kind = task.profile?.kind ?? UNPROFILED_KIND;
			byKind.set(kind, [...(byKind.get(kind) ?? []), task]);
		}
	}
	const kinds = [
		...CAPABILITY_KINDS,
		...[...byKind.keys()].filter((kind) => !(CAPABILITY_KINDS as readonly string[]).includes(kind)).sort(),
	];
	return kinds.map((kind) => {
		const tasks = byKind.get(kind) ?? [];
		const verified = tasks.filter((task) => task.status === "verified").length;
		const sample = tasks.length;
		const base = { kind, sample, verified, parked: sample - verified, minSample, source, at: options.now };
		if (sample < minSample) {
			return {
				...base,
				known: false,
				why:
					sample === 0
						? `No ${kindWords(kind)} has finished on this computer yet. Relay says how well it does a kind once ${minSample} have.`
						: `Only ${sample} ${sample === 1 ? kindWords(kind) : kindWords(kind, true)} ${sample === 1 ? "has" : "have"} finished on this computer. Relay says how well it does a kind once ${minSample} have.`,
			};
		}
		const costs = tasks.flatMap((task) => {
			const usd = taskCost(task);
			return usd === undefined ? [] : [usd];
		});
		const times = tasks.flatMap((task) => (task.history.length > 0 ? [taskMs(task)] : []));
		return {
			...base,
			known: true,
			passRate: verified / sample,
			...(costs.length > 0 ? { cost: { middleUsd: middle(costs), sample: costs.length } } : {}),
			...(times.length > 0 ? { minutes: { middle: Math.round(middle(times) / 60_000), sample: times.length } } : {}),
		};
	});
}

/** How well Relay does each kind of task, read from the queues under `home`. */
export async function readCapabilities(home: string, now: number): Promise<SelfCapability[]> {
	return measureCapabilities(await readQueueEvidence(home), { now, home });
}

/**
 * What a plan says about a task of `kind` (D-91, calibration): how often tasks like it passed here, or that Relay does
 * not know yet. Undefined for a kind the capabilities do not cover.
 */
export function passWords(capabilities: readonly SelfCapability[], kind: string | undefined): string | undefined {
	const capability = capabilities.find((each) => each.kind === (kind ?? UNPROFILED_KIND));
	if (!capability) return undefined;
	if (!capability.known) {
		return `how often tasks like this pass here: not known yet, ${capability.sample} of the ${capability.minSample} it takes have finished on this computer`;
	}
	return `tasks like this passed ${capability.verified} of ${capability.sample} times on this computer`;
}

function kindWords(kind: string, plural = false): string {
	const noun = plural ? "tasks" : "task";
	return kind === UNPROFILED_KIND ? `${noun} no planner sized` : `${kind} ${noun}`;
}

/** What a task's attempts cost, or undefined when one of them recorded no cost. */
function taskCost(task: Task): number | undefined {
	if (task.history.length === 0) return undefined;
	let usd = 0;
	for (const attempt of task.history) {
		if (typeof attempt.costUsd !== "number") return undefined;
		usd += attempt.costUsd;
	}
	return usd;
}

/** How long a task's attempts took, as the window's plan counts it (D-83). */
function taskMs(task: Task): number {
	return task.history.reduce((sum, attempt) => sum + Math.max(0, attempt.finishedAt - attempt.startedAt), 0);
}

/** The middle value, as the window's plan takes it: the upper of the two middles of an even count. */
function middle(values: readonly number[]): number {
	const sorted = [...values].sort((left, right) => left - right);
	return sorted[Math.floor(sorted.length / 2)] ?? 0;
}
