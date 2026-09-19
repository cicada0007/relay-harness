/**
 * The Overview's four indicators (D-56), as the brief defines them, each with its counter-indicator.
 *
 * - Cost per resolved task: model spend in the window divided by the tasks verified in it. Failed attempts and the
 *   Decider count toward the spend, because they are what resolving cost.
 * - Unattended share: merged pull requests the queue opened whose head is still the commit Relay pushed, over every pull
 *   request merged in the connected repositories. Its counter is the share of those reverted within 14 days.
 * - Task horizon and continual learning: not measurable yet. The horizon needs a calibrated estimate of human time, and
 *   learning needs tasks split between learning on, off and frozen. Neither exists, so neither shows a number.
 */

import type { Task } from "@relay/supervisor";
import type { IndicatorTile, PanelEvent, PanelIndicators, PanelParkedRate, PanelQueue } from "./api-types.js";
import { resolveRef } from "./git-read.js";
import type { GitHubHistorySource } from "./github-reader.js";
import { eventCost, eventModel, type PanelState, startOfUtcDay } from "./state.js";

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
			learningTile(inputs.learningWrites),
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
	const { parked, finished } = parkedRate(
		perQueue.flatMap((entry) => entry.tasks),
		now,
	);
	return {
		id: "horizon",
		title: "Task horizon",
		status: "not_measurable",
		unit: "share",
		series: [],
		note: "The horizon needs each task's size in human time, from a calibrated estimate of turns, files and lines, and no calibration exists yet.",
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
	};
}

function learningTile(writes: number | undefined): IndicatorTile {
	return {
		id: "learning",
		title: "Continual learning",
		status: "not_measurable",
		unit: "share",
		series: [],
		note: "Every task runs with learning on, so there is no learning-off or frozen arm to compare against.",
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
			const reverted =
				unattended &&
				history.reverts.some(
					(revert) =>
						(revert.reverts.includes(pull.mergeSha) || revert.reverts.includes(pull.headSha)) &&
						revert.date >= pull.mergedAt &&
						revert.date - pull.mergedAt <= REVERT_WINDOW_MS,
				);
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

function formatUsd(value: number): string {
	return `$${value.toFixed(value >= 100 ? 0 : 2)}`;
}
