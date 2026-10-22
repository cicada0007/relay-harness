/**
 * The Overview's four indicators (D-56), as the brief defines them, each with its counter-indicator.
 *
 * - Cost per resolved task: model spend in the window divided by the tasks verified in it. Failed attempts and the
 *   Decider count toward the spend, because they are what resolving cost.
 * - Unattended share: merged pull requests the queue opened whose head is still the commit Relay pushed, over every pull
 *   request merged in the connected repositories. Its counter is the share of those reverted within 14 days.
 * - Task horizon (TEAM-14): the length of task, in a person's working time, finished at 50% and at 80% success, from the
 *   verified and parked tasks of the window, each sized by a versioned, calibrated size function (task-size.ts,
 *   task-horizon.ts). Below the minimum sample it is not measurable, and says how many more finished tasks it needs.
 * - Continual learning (TEAM-15): the standing three-arm ablation. With the split turned on in the organization's
 *   policy, each task runs with learning on, off or frozen, fixed by its id, and the tile shows how much more the
 *   learning-on arm resolves than the learning-off one, with the Wilson intervals behind it. Until every arm has enough
 *   finished tasks it says so and what it still needs, and shows no number at all.
 */

import type { MergedPullRequest, RevertCommit, Task } from "@relay/supervisor";
import type {
	IndicatorTile,
	PanelEvent,
	PanelHorizon,
	PanelIndicators,
	PanelParkedRate,
	PanelQueue,
} from "./api-types.js";
import { plural, workTime } from "./format.js";
import { resolveRef } from "./git-read.js";
import type { GitHubHistorySource } from "./github-reader.js";
import { type AblationInput, learningLift, liftSeparated, measureAblation } from "./learning-ablation.js";
import { eventCost, eventModel, type PanelState, startOfUtcDay } from "./state.js";
import {
	HORIZON_LEVEL,
	HORIZON_MAX_EXTRAPOLATION,
	HORIZON_MIN_EACH,
	HORIZON_MIN_TASKS,
	type HorizonResult,
	type HorizonSample,
	measureHorizon,
} from "./task-horizon.js";
import { estimateMinutes, SIZE_FUNCTION, taskSizeFeatures } from "./task-size.js";

export const INDICATOR_WINDOW_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
const ROLLING_DAYS = 7;
const REVERT_WINDOW_MS = 14 * DAY_MS;

interface QueueTasks {
	queue: PanelQueue;
	tasks: Task[];
	events: PanelEvent[];
}

export interface IndicatorInputs {
	state: PanelState;
	github: GitHubHistorySource;
	/** Refinements written in the window, for the learning tile's counter. */
	learningWrites?: number;
	/** Whether the organization's policy is splitting the task stream between the learning arms (TEAM-15). */
	learningAblation?: boolean;
	now?: number;
}

export async function computeIndicators(inputs: IndicatorInputs): Promise<PanelIndicators> {
	const now = inputs.now ?? Date.now();
	const windowMs = INDICATOR_WINDOW_DAYS * DAY_MS;
	const from = startOfUtcDay(now) - 2 * windowMs + DAY_MS;
	const perQueue: QueueTasks[] = [];
	for (const { queue, events } of await inputs.state.eventsSince(from)) {
		const file = await inputs.state.readQueueFile(queue.key);
		perQueue.push({ queue, tasks: file?.tasks ?? [], events });
	}
	return {
		windowDays: INDICATOR_WINDOW_DAYS,
		computedAt: now,
		tiles: [
			horizonTile(perQueue, now),
			await unattendedTile(perQueue, inputs.github, now),
			learningTile(perQueue, inputs.learningWrites, inputs.learningAblation === true, now),
			costTile(perQueue, now),
		],
	};
}

/** Days of the series, oldest first: the start of each UTC day in the window. */
function seriesDays(now: number): number[] {
	const today = startOfUtcDay(now);
	return Array.from(
		{ length: INDICATOR_WINDOW_DAYS },
		(_, index) => today - (INDICATOR_WINDOW_DAYS - 1 - index) * DAY_MS,
	);
}

function verifiedIn(tasks: readonly Task[], from: number, to: number): Task[] {
	return tasks.filter(
		(task) =>
			task.status === "verified" && task.finishedAt !== undefined && task.finishedAt >= from && task.finishedAt < to,
	);
}

function parkedIn(tasks: readonly Task[], from: number, to: number): Task[] {
	return tasks.filter(
		(task) =>
			task.status === "parked" && task.finishedAt !== undefined && task.finishedAt >= from && task.finishedAt < to,
	);
}

/**
 * Of the tasks that finished in the trailing window (verified or parked, by when they finished), how many were parked:
 * the task horizon's counter here, and the counter-indicator beside each autonomy control (DASHBOARD §2 principle 5).
 */
export function parkedRate(tasks: readonly Task[], now: number): PanelParkedRate {
	const end = now + 1;
	const start = end - INDICATOR_WINDOW_DAYS * DAY_MS;
	const parked = parkedIn(tasks, start, end).length;
	return { parked, finished: verifiedIn(tasks, start, end).length + parked, windowDays: INDICATOR_WINDOW_DAYS };
}

function costTile(perQueue: readonly QueueTasks[], now: number): IndicatorTile {
	const end = now + 1;
	const windowStart = end - INDICATOR_WINDOW_DAYS * DAY_MS;
	const previousStart = windowStart - INDICATOR_WINDOW_DAYS * DAY_MS;
	const spends: Array<{ at: number; usd: number; model: string }> = [];
	const tasks: Task[] = [];
	// Task ids repeat across queues, so each task's worker model is kept beside the task itself.
	const taskModels = new Map<Task, string>();
	for (const { tasks: queueTasks, events } of perQueue) {
		tasks.push(...queueTasks);
		const workerModels = new Map<string, string>();
		let runModel: string | undefined;
		for (const event of events) {
			if (event.type === "run.started" && typeof event.model === "string") runModel = event.model;
			if (
				(event.type === "route.assigned" || event.type === "attempt.started") &&
				event.taskId &&
				typeof event.model === "string"
			) {
				workerModels.set(event.taskId, event.model);
			}
			const usd = eventCost(event);
			const at = Date.parse(event.ts);
			if (usd > 0 && Number.isFinite(at)) {
				spends.push({
					at,
					usd,
					model: eventModel(event, (event.taskId && workerModels.get(event.taskId)) || runModel),
				});
			}
		}
		for (const task of queueTasks) {
			// The same attribution the spend uses, so a model's resolved tasks and its spend line up.
			taskModels.set(task, workerModels.get(task.id) ?? task.route?.model ?? runModel ?? "unknown model");
		}
	}
	const spentBetween = (from: number, to: number) =>
		spends.filter((spend) => spend.at >= from && spend.at < to).reduce((sum, spend) => sum + spend.usd, 0);
	const resolved = verifiedIn(tasks, windowStart, end);
	const previous = verifiedIn(tasks, previousStart, windowStart);
	const spent = spentBetween(windowStart, end);
	const value = resolved.length > 0 ? spent / resolved.length : undefined;
	const previousValue = previous.length > 0 ? spentBetween(previousStart, windowStart) / previous.length : undefined;
	const series = seriesDays(now).map((day) => {
		const to = day + DAY_MS;
		const from = to - ROLLING_DAYS * DAY_MS;
		const count = verifiedIn(tasks, from, to).length;
		return count > 0 ? spentBetween(from, to) / count : null;
	});
	const byModel = new Map<string, number>();
	for (const spend of spends) {
		if (spend.at >= windowStart) byModel.set(spend.model, (byModel.get(spend.model) ?? 0) + spend.usd);
	}
	const resolvedByModel = new Map<string, number>();
	for (const task of resolved) {
		const model = taskModels.get(task) ?? "unknown model";
		resolvedByModel.set(model, (resolvedByModel.get(model) ?? 0) + 1);
	}
	const breakdown = [...resolvedByModel]
		.map(([label, count]) => ({ label, value: (byModel.get(label) ?? 0) / count, resolved: count }))
		.sort((left, right) => right.resolved - left.resolved);
	return {
		id: "cost",
		title: "Cost per resolved task",
		status: value === undefined ? "unavailable" : "measured",
		unit: "usd",
		...(value === undefined ? {} : { value }),
		...(value !== undefined && previousValue !== undefined ? { change: value - previousValue } : {}),
		series,
		note:
			value === undefined
				? "No task was verified in the last 30 days, so there is nothing to divide by."
				: `${formatUsd(spent)} of model spend, failed attempts and the Decider included, over ${resolved.length} verified ${resolved.length === 1 ? "task" : "tasks"}.`,
		improving: "Falls while the task horizon rises.",
		counter: {
			title: "Tasks resolved",
			unit: "count",
			value: resolved.length,
			note: "A cost that falls because fewer tasks were finished is not a gain.",
		},
		href: "#/runs",
		...(breakdown.length > 0 ? { breakdown } : {}),
	};
}

function horizonTile(perQueue: readonly QueueTasks[], now: number): IndicatorTile {
	const tasks = perQueue.flatMap((entry) => entry.tasks);
	const { parked, finished } = parkedRate(tasks, now);
	const { result, view, finishedInWindow } = taskHorizon(tasks, now);
	const measured = result?.status === "measured" ? result : undefined;
	return {
		id: "horizon",
		title: "Task horizon",
		status: measured ? "measured" : "not_measurable",
		unit: "minutes",
		...(measured ? { value: measured.p50.minutes } : {}),
		series: [],
		note: horizonNote(result, view, finishedInWindow),
		improving: "The 80% horizon rises month over month.",
		counter: {
			title: "Parked-task rate",
			unit: "share",
			...(finished > 0 ? { value: parked / finished } : {}),
			note:
				finished > 0
					? `${parked} of ${finished} tasks that finished in 30 days were parked.`
					: "No task finished in the last 30 days.",
		},
		href: "#/queue?status=parked",
		horizon: view,
	};
}

/**
 * The window's verified and parked tasks, each sized by the size function, and the horizon fitted on them. A task whose
 * records cannot size it (task-size.ts says which) is counted apart and left out of the fit.
 */
function taskHorizon(
	tasks: readonly Task[],
	now: number,
): { result?: HorizonResult; view: PanelHorizon; finishedInWindow: number } {
	const end = now + 1;
	const start = end - INDICATOR_WINDOW_DAYS * DAY_MS;
	const finishedTasks = [...verifiedIn(tasks, start, end), ...parkedIn(tasks, start, end)];
	const samples: HorizonSample[] = [];
	for (const task of finishedTasks) {
		const features = taskSizeFeatures(task);
		if (features) samples.push({ minutes: estimateMinutes(features), verified: task.status === "verified" });
	}
	const result = samples.length > 0 ? measuredOnce(samples) : undefined;
	const view: PanelHorizon = {
		sizeFunction: {
			version: SIZE_FUNCTION.version,
			humanTimes: SIZE_FUNCTION.humanTimes,
			calibrationTasks: SIZE_FUNCTION.tasks,
		},
		tasks: samples.length,
		verified: samples.filter((sample) => sample.verified).length,
		parked: samples.filter((sample) => !sample.verified).length,
		unsized: finishedTasks.length - samples.length,
		minimum: { tasks: HORIZON_MIN_TASKS, each: HORIZON_MIN_EACH },
		level: HORIZON_LEVEL,
		...(result?.status === "too_few" ? { needs: result.needs } : {}),
		...(result && result.status !== "too_few" ? { sizes: result.sizes } : {}),
		...(result?.status === "measured" ? { p50: result.p50, p80: result.p80 } : {}),
	};
	return { ...(result ? { result } : {}), view, finishedInWindow: finishedTasks.length };
}

/**
 * WHY CACHED. The fit's bootstrap refits a thousand times: a quarter of a second on 600 tasks, on the panel's one thread,
 * and the Overview and the sync agent (every 30 seconds) both ask. The answer depends only on the sized tasks, which
 * change when a task finishes or leaves the window, so the last one is kept against exactly those.
 */
let lastHorizon: { key: string; result: HorizonResult } | undefined;

function measuredOnce(samples: readonly HorizonSample[]): HorizonResult {
	const key = samples.map((sample) => `${sample.minutes}:${sample.verified ? 1 : 0}`).join(",");
	if (lastHorizon?.key !== key) lastHorizon = { key, result: measureHorizon(samples) };
	return lastHorizon.result;
}

/** Where the number comes from, or why there is none, with the tasks behind it every time. */
function horizonNote(result: HorizonResult | undefined, view: PanelHorizon, finishedInWindow: number): string {
	const left =
		view.unsized > 0
			? ` ${plural(view.unsized, "other finished task")} could not be sized and ${view.unsized === 1 ? "is" : "are"} left out.`
			: "";
	if (finishedInWindow === 0) return "No task finished in the last 30 days, so there is nothing to size.";
	if (!result) {
		return `None of the ${plural(finishedInWindow, "task")} that finished in 30 days can be sized: each finished before Relay recorded what an attempt changed, changed nothing, or stopped before its work was committed.`;
	}
	const counted = `${plural(result.tasks, "sized task")} (${result.verified} verified, ${result.parked} parked)`;
	switch (result.status) {
		case "too_few": {
			const among = [
				result.needs.parked > 0 ? `${result.needs.parked} parked` : undefined,
				result.needs.verified > 0 ? `${result.needs.verified} verified` : undefined,
			].filter((part) => part !== undefined);
			return `${counted} finished in 30 days. The horizon is where success falls as tasks grow, so it needs at least ${HORIZON_MIN_TASKS}, with ${HORIZON_MIN_EACH} verified and ${HORIZON_MIN_EACH} parked: ${plural(result.needs.tasks, "more finished task")}${among.length > 0 ? `, at least ${among.join(" and ")} among them` : ""}.${left}`;
		}
		case "no_spread":
			return `The ${counted} were all about the same size (${workTime(result.sizes.minMinutes)} to ${workTime(result.sizes.maxMinutes)}, estimated), so success cannot be seen to fall as tasks grow.${left}`;
		case "no_decline":
			return result.declining > 0
				? `Across ${counted}, success is not clearly seen to fall as tasks grow: it fell in ${Math.round(result.declining * 100)}% of resamples, and a horizon needs ${Math.round((1 - (1 - HORIZON_LEVEL) / 2) * 1000) / 10}%.${left}`
				: `Across ${counted}, success does not fall as tasks grow, so there is no length at which it drops to 50%.${left}`;
		case "out_of_range":
			return result.direction === "above"
				? `Across ${counted}, success falls so slowly that the 50% point lies more than ${HORIZON_MAX_EXTRAPOLATION} times beyond the longest task (${workTime(result.sizes.maxMinutes)}), so it is not shown.${left}`
				: `Across ${counted}, success is so low that the 50% point lies more than ${HORIZON_MAX_EXTRAPOLATION} times below the shortest task (${workTime(result.sizes.minMinutes)}), so it is not shown.${left}`;
		case "measured":
			return `From ${counted} that finished in 30 days, each sized by size function v${view.sizeFunction.version}. Its calibration's human times are ${view.sizeFunction.humanTimes === "estimated" ? "estimates, not measurements" : "measured"}. Each band is ${Math.round(HORIZON_LEVEL * 100)}%, over which tasks happened to run, and leaves out the size function's own error.${left}`;
	}
}

/**
 * What the standing ablation says learning is worth: the learning-on arm's resolved rate less the learning-off arm's,
 * over the same 30 days as every other tile. The number is shown only once every arm has enough finished tasks; short
 * of that the tile says how many more each arm needs and shows nothing, because a difference between two arms of five
 * tasks is noise with a decimal point on it.
 *
 * There is no series: an arm's rate is a rate over the whole window, not a value per day, and a seven-day rolling
 * version of it would be built on two or three tasks an arm.
 */
function learningTile(
	perQueue: readonly QueueTasks[],
	writes: number | undefined,
	ablationEnabled: boolean,
	now: number,
): IndicatorTile {
	const end = now + 1;
	const inputs: AblationInput[] = perQueue.map(({ tasks, events }) => ({ tasks, events }));
	const ablation = measureAblation(inputs, {
		enabled: ablationEnabled,
		from: end - INDICATOR_WINDOW_DAYS * DAY_MS,
		to: end,
	});
	const lift = learningLift(ablation);
	const separated = liftSeparated(ablation);
	return {
		id: "learning",
		title: "Continual learning",
		status: lift === undefined ? "not_measurable" : "measured",
		unit: "share",
		...(lift === undefined ? {} : { value: lift }),
		series: [],
		note:
			lift === undefined
				? ablation.note
				: `${ablation.note} Learning on resolves ${Math.round(Math.abs(lift) * 100)} points ${lift >= 0 ? "more" : "less"} than learning off${separated ? ", and their intervals are clear of each other" : ", but their 95% intervals overlap, so the difference may be nothing"}.`,
		improving:
			"The learning-on arm resolves more than learning off, outside the 95% interval, at the same cost or less.",
		counter: {
			title: "Refinements written",
			unit: "count",
			...(writes === undefined ? {} : { value: writes }),
			note: "Activity, not improvement.",
		},
		href: "#/learning",
	};
}

async function unattendedTile(
	perQueue: readonly QueueTasks[],
	github: GitHubHistorySource,
	now: number,
): Promise<IndicatorTile> {
	const base = {
		id: "unattended" as const,
		title: "Unattended share",
		unit: "share" as const,
		improving: "Rises without the revert rate rising.",
		href: "#/repos",
	};
	const connected = perQueue.filter((entry) => entry.queue.github);
	if (connected.length === 0) {
		return {
			...base,
			status: "unavailable",
			series: [],
			note: "No repository on this machine has a GitHub origin, so there are no merges to count.",
			counter: { title: "Revert rate", unit: "share", note: "Needs the same GitHub read." },
		};
	}
	const windowMs = INDICATOR_WINDOW_DAYS * DAY_MS;
	const since = startOfUtcDay(now) - 2 * windowMs + DAY_MS;
	const merges: Array<{ mergedAt: number; unattended: boolean; reverted: boolean }> = [];
	const problems: string[] = [];
	for (const { queue, tasks } of connected) {
		const history = await github.history(queue.github ?? "", since);
		if (!history.ok) {
			problems.push(`${queue.name}: ${history.reason}`);
			continue;
		}
		const byNumber = new Map(
			tasks.filter((task) => task.pullRequest).map((task) => [task.pullRequest?.number, task]),
		);
		for (const pull of history.merged) {
			const task = byNumber.get(pull.number);
			let unattended = false;
			if (task) {
				const tip = await resolveRef(queue.path, task.branch);
				unattended = tip !== undefined && tip === pull.headSha;
			}
			const reverted = unattended && revertOf(pull, history.reverts) !== undefined;
			merges.push({ mergedAt: pull.mergedAt, unattended, reverted });
		}
	}
	if (problems.length === connected.length) {
		return {
			...base,
			status: "unavailable",
			series: [],
			note: problems.join(" "),
			counter: { title: "Revert rate", unit: "share", note: "Needs the same GitHub read." },
		};
	}
	const end = now + 1;
	const share = (from: number, to: number) => {
		const inWindow = merges.filter((merge) => merge.mergedAt >= from && merge.mergedAt < to);
		return inWindow.length > 0
			? {
					share: inWindow.filter((merge) => merge.unattended).length / inWindow.length,
					reverts: inWindow.filter((merge) => merge.reverted).length / inWindow.length,
					merged: inWindow.length,
					unattended: inWindow.filter((merge) => merge.unattended).length,
				}
			: undefined;
	};
	const current = share(end - windowMs, end);
	const previous = share(end - 2 * windowMs, end - windowMs);
	const series = seriesDays(now).map(
		(day) => share(day + DAY_MS - ROLLING_DAYS * DAY_MS, day + DAY_MS)?.share ?? null,
	);
	const partial = problems.length > 0 ? ` Not read: ${problems.join(" ")}` : "";
	return {
		...base,
		status: current ? "measured" : "unavailable",
		...(current ? { value: current.share } : {}),
		...(current && previous ? { change: current.share - previous.share } : {}),
		series,
		note: current
			? `${current.unattended} of ${current.merged} merged pull requests were opened by the queue and merged with the commit Relay pushed.${partial}`
			: `No pull request was merged in the last 30 days.${partial}`,
		counter: {
			title: "Revert rate",
			unit: "share",
			...(current ? { value: current.reverts } : {}),
			note: "Relay's merged pull requests reverted within 14 days, over all merges.",
		},
	};
}

/**
 * The commit that reverted a merged pull request within 14 days of its merge, as the revert rate counts one: it names
 * the merge commit or the pull request's head. Relay's self record counts reverts by the same rule (D-77).
 */
export function revertOf(pull: MergedPullRequest, reverts: readonly RevertCommit[]): RevertCommit | undefined {
	return reverts.find(
		(revert) =>
			(revert.reverts.includes(pull.mergeSha) || revert.reverts.includes(pull.headSha)) &&
			revert.date >= pull.mergedAt &&
			revert.date - pull.mergedAt <= REVERT_WINDOW_MS,
	);
}

function formatUsd(value: number): string {
	return `$${value.toFixed(value >= 100 ? 0 : 2)}`;
}
