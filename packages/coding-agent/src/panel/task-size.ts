/**
 * THE SIZE FUNCTION (TEAM-14, DASHBOARD §12.6): from a finished task's turns, files and lines to an estimate of how long
 * a person would take to do it, in minutes. The task horizon places each task the queues finished on that scale.
 *
 * Version 1 is a least-squares line in logs, fitted once on the calibration set beside this file
 * (`task-size-calibration-v1.json`):
 *
 *     ln(minutes) = intercept + a·ln(1 + turns) + b·ln(1 + files) + c·ln(1 + lines)
 *
 * Logs, because task sizes spread over orders of magnitude and a person's time grows more slowly than a diff does;
 * `1 +`, so a task that changed nothing still has a size. The set's features are MEASURED (the queue's records and git)
 * and its human times are ESTIMATES: nobody was timed. Everything built on this function says so, with its version.
 *
 * A new calibration is a new version with its own file and coefficients. The old ones stay, so a result always names the
 * function that sized it, and a test refits each version from its file and must get its coefficients back.
 */

import type { AttemptRecord, Task } from "@relay/supervisor";

export interface TaskSizeFeatures {
	/** Assistant turns of the attempt that finished the task. */
	turns: number;
	/** Files its branch changes against its base. */
	files: number;
	/** Lines added plus lines deleted. */
	lines: number;
}

/** One reference task of a calibration set. */
export interface CalibrationTask extends TaskSizeFeatures {
	id: string;
	humanMinutes: number;
}

export interface SizeFit {
	coefficients: { intercept: number; turns: number; files: number; lines: number };
	/** The residuals' standard deviation in ln(minutes): a typical estimate is off by a factor of e to this. */
	residualSd: number;
	/** The share of the variance in ln(minutes) the fit explains, on the set it was fitted on. */
	rSquared: number;
	tasks: number;
	/** The shortest and longest human time in the set, in minutes. A size outside it is an extrapolation. */
	range: { minMinutes: number; maxMinutes: number };
}

export interface SizeFunction extends SizeFit {
	version: number;
	/** The calibration file it was fitted on, beside this one. */
	calibration: string;
	/** How the set's human times were obtained. Version 1's were estimated; none was measured. */
	humanTimes: "estimated" | "measured";
}

/**
 * VERSION 1. Fitted on 31 tasks Relay's queue verified on two small JavaScript fixtures, 14 to 17 Sep 2026, whose human
 * times an AI agent estimated. Out of sample (leaving each task out in turn), 28 of the 31 estimates came within a factor
 * of two of the set's own estimate.
 */
export const SIZE_FUNCTION_V1: SizeFunction = {
	version: 1,
	calibration: "task-size-calibration-v1.json",
	humanTimes: "estimated",
	coefficients: { intercept: -1.136877, turns: 0.336269, files: 0.242015, lines: 0.691916 },
	residualSd: 0.385541,
	rSquared: 0.882966,
	tasks: 31,
	range: { minMinutes: 5, maxMinutes: 180 },
};

/** The function the panel sizes tasks with now. */
export const SIZE_FUNCTION = SIZE_FUNCTION_V1;

/** A task's estimated human time in minutes. */
export function estimateMinutes(features: TaskSizeFeatures, fn: SizeFunction = SIZE_FUNCTION): number {
	return Math.exp(logMinutes(features, fn.coefficients));
}

function logMinutes(features: TaskSizeFeatures, coefficients: SizeFit["coefficients"]): number {
	return (
		coefficients.intercept +
		coefficients.turns * Math.log1p(features.turns) +
		coefficients.files * Math.log1p(features.files) +
		coefficients.lines * Math.log1p(features.lines)
	);
}

/**
 * A finished task's features, or undefined when its records cannot say.
 *
 * - Turns are the LAST attempt's, summed over its records: a retry is the same task tried again, so it does not make the
 *   task bigger. A record a stopped run left without turns counts none, because the record that resumed it carries them
 *   (D-42); the last record itself must have them.
 * - Files and lines are the last record's `diff`: the whole branch against its base when that attempt was checked, so a
 *   retry's diff includes the work the first attempt left. Records written before `diff` existed have none, and a task
 *   whose last attempt failed before its work was committed has none either: neither can be sized.
 * - A branch that changed nothing says nothing about how big the task was, and no calibration task changed nothing, so
 *   that task is not sized either.
 */
export function taskSizeFeatures(task: Pick<Task, "history">): TaskSizeFeatures | undefined {
	const last: AttemptRecord | undefined = task.history.at(-1);
	if (!last?.diff || last.diff.files === 0 || last.turns === undefined) return undefined;
	const turns = task.history
		.filter((record) => record.attempt === last.attempt)
		.reduce((sum, record) => sum + (record.turns ?? 0), 0);
	return { turns, files: last.diff.files, lines: last.diff.added + last.diff.deleted };
}

/**
 * Ordinary least squares of ln(humanMinutes) on the three logged features: how each version was fitted, kept so a test
 * can refit it from its file, and so the next version is fitted the same way.
 */
export function fitSizeFunction(tasks: readonly CalibrationTask[]): SizeFit {
	const rows = tasks.map((task) => [1, Math.log1p(task.turns), Math.log1p(task.files), Math.log1p(task.lines)]);
	const targets = tasks.map((task) => Math.log(task.humanMinutes));
	const width = 4;
	if (tasks.length <= width) throw new Error(`A size function needs more than ${width} calibration tasks.`);
	const normal = Array.from({ length: width }, (_, i) =>
		Array.from({ length: width }, (_, j) => rows.reduce((sum, row) => sum + row[i] * row[j], 0)),
	);
	const moments = Array.from({ length: width }, (_, i) => rows.reduce((sum, row, k) => sum + row[i] * targets[k], 0));
	const [intercept = 0, turns = 0, files = 0, lines = 0] = solveLinear(normal, moments);
	const coefficients = { intercept, turns, files, lines };
	const residuals = tasks.map((task, k) => targets[k] - logMinutes(task, coefficients));
	const squared = residuals.reduce((sum, residual) => sum + residual * residual, 0);
	const mean = targets.reduce((sum, value) => sum + value, 0) / targets.length;
	const total = targets.reduce((sum, value) => sum + (value - mean) ** 2, 0);
	const minutes = tasks.map((task) => task.humanMinutes);
	return {
		coefficients,
		residualSd: Math.sqrt(squared / (tasks.length - width)),
		rSquared: total > 0 ? 1 - squared / total : 0,
		tasks: tasks.length,
		range: { minMinutes: Math.min(...minutes), maxMinutes: Math.max(...minutes) },
	};
}

/** Gaussian elimination with partial pivoting, for the small symmetric systems the fits here solve. */
export function solveLinear(matrix: readonly (readonly number[])[], vector: readonly number[]): number[] {
	const size = vector.length;
	const rows = matrix.map((row, i) => [...row, vector[i]]);
	for (let column = 0; column < size; column++) {
		let pivot = column;
		for (let row = column + 1; row < size; row++) {
			if (Math.abs(rows[row][column]) > Math.abs(rows[pivot][column])) pivot = row;
		}
		if (Math.abs(rows[pivot][column]) < 1e-12) throw new Error("The system has no single solution.");
		[rows[column], rows[pivot]] = [rows[pivot], rows[column]];
		const lead = rows[column];
		for (let row = 0; row < size; row++) {
			if (row === column) continue;
			const target = rows[row];
			const factor = target[column] / lead[column];
			for (let k = column; k <= size; k++) target[k] -= factor * lead[k];
		}
	}
	return rows.map((row, i) => row[size] / row[i]);
}
