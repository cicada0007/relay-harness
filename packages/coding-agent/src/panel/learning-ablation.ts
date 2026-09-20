/**
 * What the standing learning ablation has measured (TEAM-15, DASHBOARD §6 Learning (org)).
 *
 * The supervisor puts each task in one of three arms — off, on, frozen — from its id, and records the arm on the task
 * and on its `route.assigned` event. This reads them back and compares the arms: each arm's resolved rate with a 95%
 * Wilson interval, its turns and its spend.
 *
 * ONE STATISTICS PATH. The interval is `wilson` from experiments.ts, the same function the Experiments page uses on the
 * bench's arms, so an interval shown here and an interval shown there mean the same thing. Two arms count as separated
 * only when their intervals do not overlap, which is the rule experiments.ts already applies.
 *
 * NOT ENOUGH DATA IS AN ANSWER. On a handful of tasks a Wilson interval covers nearly the whole range, and a difference
 * between two such arms says nothing. Below MIN_PER_ARM finished tasks in an arm the result is not measured at all, and
 * says how many more finished tasks each short arm needs — rather than printing a rate to a decimal place that the next
 * task would move by ten points.
 *
 * TURNS AND SPEND HAVE NO INTERVAL. Wilson's interval is for a proportion. Turns and dollars per task are means and are
 * reported as means, with the tasks behind them, and never dressed up with a band that does not apply to them.
 *
 * Spend comes from the events the reports sum (D-54), never from the task records, so an arm's dollars and a run's
 * report agree to the cent.
 */

import type { LearningArm, Task } from "@relay/supervisor";
import { LEARNING_ARMS } from "@relay/supervisor";
import type { PanelEvent, PanelLearningAblation, PanelLearningArm } from "./api-types.js";
import { wilson } from "./experiments.js";
import { plural } from "./format.js";
import { eventCost } from "./run-log.js";

/**
 * Finished tasks an arm needs before its rate is shown. Twenty is where a Wilson interval on a rate near a half stops
 * covering more than half the range, so a difference between two arms can begin to mean something.
 */
export const ABLATION_MIN_PER_ARM = 20;

/** A queue's tasks with the events of the same queue, as the Overview's indicators read them. */
export interface AblationInput {
	tasks: readonly Task[];
	events: readonly PanelEvent[];
}

/**
 * The window the arms are counted over, and whether the split is running. Both callers pass the same 30 days the
 * Overview's indicators use, so the tile and the Learning page can never disagree about a number.
 */
export interface AblationWindow {
	enabled: boolean;
	/** Epoch ms, inclusive. */
	from: number;
	/** Epoch ms, exclusive. */
	to: number;
}

interface ArmTally {
	finished: number;
	resolved: number;
	turns: number;
	/** Finished tasks whose attempts recorded turns, which is what the mean is over. */
	turnsFrom: number;
	usd: number;
}

/**
 * The arms as they stand. `enabled` says whether the ablation is assigning tasks at all; when it is off every task runs
 * with learning on and there is nothing to compare, which is not the same as a split that has not gathered enough
 * tasks yet.
 */
export function measureAblation(inputs: readonly AblationInput[], window: AblationWindow): PanelLearningAblation {
	const tallies = new Map<LearningArm, ArmTally>();
	for (const arm of LEARNING_ARMS) {
		tallies.set(arm, { finished: 0, resolved: 0, turns: 0, turnsFrom: 0, usd: 0 });
	}
	let assigned = 0;
	for (const input of inputs) {
		const armOf = new Map<string, LearningArm>();
		for (const task of input.tasks) {
			if (task.learningArm) armOf.set(task.id, task.learningArm);
		}
		// The event log is the second record of the arm, so a task file pruned by retention does not take its arm with
		// it while its events are still in the window.
		for (const event of input.events) {
			const arm = armOfEvent(event);
			if (arm && typeof event.taskId === "string" && !armOf.has(event.taskId)) armOf.set(event.taskId, arm);
		}
		for (const task of input.tasks) {
			const arm = armOf.get(task.id);
			const tally = arm ? tallies.get(arm) : undefined;
			if (!arm || !tally) continue;
			assigned++;
			if (task.status !== "verified" && task.status !== "parked") continue;
			// Counted by when it finished, as every other indicator counts a finished task.
			if (task.finishedAt === undefined || task.finishedAt < window.from || task.finishedAt >= window.to) continue;
			tally.finished++;
			if (task.status === "verified") tally.resolved++;
			const turns = task.history.reduce((total, record) => total + (record.turns ?? 0), 0);
			if (turns > 0) {
				tally.turns += turns;
				tally.turnsFrom++;
			}
		}
		// D-54: an arm's dollars are the events' dollars, which is what the run report sums.
		for (const event of input.events) {
			const at = Date.parse(event.ts);
			if (!Number.isFinite(at) || at < window.from || at >= window.to) continue;
			const taskId = typeof event.taskId === "string" ? event.taskId : undefined;
			const arm = taskId ? armOf.get(taskId) : undefined;
			const tally = arm ? tallies.get(arm) : undefined;
			if (tally) tally.usd += eventCost(event);
		}
	}

	const arms: PanelLearningArm[] = LEARNING_ARMS.map((arm) => {
		const tally = tallies.get(arm) ?? { finished: 0, resolved: 0, turns: 0, turnsFrom: 0, usd: 0 };
		const interval = wilson(tally.resolved, tally.finished);
		return {
			arm,
			finished: tally.finished,
			resolved: tally.resolved,
			...(tally.finished > 0 ? { rate: tally.resolved / tally.finished } : {}),
			...(interval ? { low: interval.low, high: interval.high } : {}),
			...(tally.turnsFrom > 0 ? { turns: tally.turns / tally.turnsFrom, turnsFrom: tally.turnsFrom } : {}),
			usd: tally.usd,
			...(tally.finished > 0 ? { usdPerTask: tally.usd / tally.finished } : {}),
		};
	});

	const short = arms.filter((arm) => arm.finished < ABLATION_MIN_PER_ARM);
	if (!window.enabled || short.length > 0) {
		return {
			status: "not_measurable",
			enabled: window.enabled,
			arms,
			minPerArm: ABLATION_MIN_PER_ARM,
			needs: short.map((arm) => ({ arm: arm.arm, tasks: ABLATION_MIN_PER_ARM - arm.finished })),
			note: shortNote(window.enabled, arms, assigned),
		};
	}
	return {
		status: "measured",
		enabled: window.enabled,
		arms,
		minPerArm: ABLATION_MIN_PER_ARM,
		needs: [],
		separated: separatedPairs(arms),
		note: measuredNote(arms),
	};
}

/** The difference the tile shows: the learning-on arm's resolved rate less the learning-off arm's. */
export function learningLift(result: PanelLearningAblation): number | undefined {
	if (result.status !== "measured") return undefined;
	const on = result.arms.find((arm) => arm.arm === "on")?.rate;
	const off = result.arms.find((arm) => arm.arm === "off")?.rate;
	return on === undefined || off === undefined ? undefined : on - off;
}

/** Whether the on and off arms' intervals are clear of each other, which is what makes the difference worth believing. */
export function liftSeparated(result: PanelLearningAblation): boolean {
	return (result.separated ?? []).some(
		([left, right]) => (left === "on" && right === "off") || (left === "off" && right === "on"),
	);
}

function armOfEvent(event: PanelEvent): LearningArm | undefined {
	if (event.type !== "route.assigned") return undefined;
	return LEARNING_ARMS.find((arm) => arm === event.learningArm);
}

/** Pairs of arms whose 95% intervals do not overlap, by the rule experiments.ts uses on the bench's arms. */
function separatedPairs(arms: readonly PanelLearningArm[]): Array<[LearningArm, LearningArm]> {
	const pairs: Array<[LearningArm, LearningArm]> = [];
	for (let left = 0; left < arms.length; left++) {
		for (let right = left + 1; right < arms.length; right++) {
			const one = arms[left];
			const other = arms[right];
			if (
				one?.low !== undefined &&
				one.high !== undefined &&
				other?.low !== undefined &&
				other.high !== undefined &&
				(one.high < other.low || other.high < one.low)
			) {
				pairs.push([one.arm, other.arm]);
			}
		}
	}
	return pairs;
}

function shortNote(enabled: boolean, arms: readonly PanelLearningArm[], assigned: number): string {
	if (!enabled) {
		return assigned > 0
			? `The learning ablation is off, so every new task runs with learning on. ${plural(assigned, "task")} carries an arm from when it was last on; measuring again needs the split turned back on in the organization's policy.`
			: "The learning ablation is off, so every task runs with learning on and there is no learning-off or frozen arm to compare against. Turn it on in the organization's policy to split the task stream three ways.";
	}
	const wanted = arms
		.filter((arm) => arm.finished < ABLATION_MIN_PER_ARM)
		.map((arm) => `${ABLATION_MIN_PER_ARM - arm.finished} more in ${arm.arm}`);
	const have = arms.map((arm) => `${arm.arm} ${arm.finished}`).join(", ");
	return `Not enough data yet. Each arm needs ${ABLATION_MIN_PER_ARM} finished tasks before a rate means anything; so far ${have}. It needs ${wanted.join(", ")}.`;
}

function measuredNote(arms: readonly PanelLearningArm[]): string {
	const counted = arms.map((arm) => `${arm.arm} ${arm.resolved}/${arm.finished}`).join(", ");
	const pairs = separatedPairs(arms);
	const separation =
		pairs.length > 0
			? `${pairs.map(([left, right]) => `${left} and ${right}`).join("; ")} are clear of each other at 95%.`
			: "No two arms' 95% intervals are clear of each other, so no arm is yet shown to beat another.";
	return `From finished tasks split by task id: ${counted} resolved. ${separation}`;
}
