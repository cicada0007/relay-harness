/**
 * What the Decider says when a task's session consults it (D-48), and when it reviews a verified task or a finished run
 * (D-49), with the checks on its JSON. Nothing here calls a model; the runner and the reviewer do (D-03).
 */

import type { Checked, TaskSize } from "./route.js";

/**
 * Why a session consults the Decider, at exactly the points docs/plan.md names: a design choice the brief left open, a
 * stuck signal, a check failing twice on the same command, a diff over twice the expected size, and a claim of done.
 */
export type ConsultReason = "design_choice" | "stuck" | "check_failed_twice" | "diff_size" | "claimed_done";

export const CONSULT_REASONS: readonly ConsultReason[] = [
	"design_choice",
	"stuck",
	"check_failed_twice",
	"diff_size",
	"claimed_done",
];

/**
 * continue: carry on as the worker is. change_approach: carry on with the instructions. split: the task should be several
 * tasks, as the instructions say. escalate: a person must decide, as the instructions ask.
 */
export type Direction = "continue" | "change_approach" | "split" | "escalate";

export const DIRECTIONS: readonly Direction[] = ["continue", "change_approach", "split", "escalate"];

export interface ConsultAnswer {
	direction: Direction;
	/** What the worker is to do, or what a person must decide. Empty only for continue. */
	instructions: string;
}

/** Changed lines a task of each size is expected to need. A diff over twice as many sets off a consult (D-48). */
export const EXPECTED_CHANGED_LINES: Record<TaskSize, number> = { S: 150, M: 500, L: 1500 };

/** Design-choice consults one attempt may make. */
export const MAX_DESIGN_CONSULTS = 3;

/** Times a claim of done may be sent back by the Decider in one attempt, before the attempt goes to verification. */
export const MAX_DONE_RETURNS = 2;

/** One changed file as the Decider classifies it. */
export interface ReviewedChange {
	path: string;
	major: boolean;
	/** Why, in one line. */
	reason: string;
}

/** The Decider's review of a verified task (D-49). */
export interface TaskReview {
	summary: string;
	changes: ReviewedChange[];
	/** What a person should do or check before merging. */
	needsYou: string[];
}

/** The Decider's review of a finished run (D-49). */
export interface RunReview {
	summary: string;
	needsYou: string[];
}

const MAX_SUMMARY_CHARS = 1_500;
const MAX_REASON_CHARS = 200;
const MAX_INSTRUCTION_CHARS = 2_000;
export const MAX_REVIEW_NEEDS = 8;

/** Checks a consult answer: `{"direction": ..., "instructions": ...}`. */
export function checkDirection(value: unknown): Checked<ConsultAnswer> {
	if (!isRecord(value)) {
		return { ok: false, problems: ["The answer must be one JSON object."] };
	}
	const problems: string[] = [];
	const direction = value.direction;
	if (!DIRECTIONS.includes(direction as Direction)) {
		problems.push(`"direction" must be one of ${DIRECTIONS.join(", ")}.`);
	}
	const instructions = typeof value.instructions === "string" ? value.instructions.trim() : "";
	if (value.instructions !== undefined && value.instructions !== null && typeof value.instructions !== "string") {
		problems.push('"instructions" must be a string.');
	} else if (!instructions && direction !== "continue") {
		problems.push(`"instructions" must say what to do when the direction is ${String(direction)}.`);
	} else if (instructions.length > MAX_INSTRUCTION_CHARS) {
		problems.push(`"instructions" must be at most ${MAX_INSTRUCTION_CHARS} characters.`);
	}
	return problems.length > 0
		? { ok: false, problems }
		: { ok: true, value: { direction: direction as Direction, instructions } };
}

/**
 * Checks a task review: `{"summary": ..., "changes": [{"path", "major", "reason"}], "needs_you": [...]}`, where the changes
 * name every changed path once.
 */
export function checkTaskReview(value: unknown, paths: readonly string[]): Checked<TaskReview> {
	if (!isRecord(value)) {
		return { ok: false, problems: ["The answer must be one JSON object."] };
	}
	const problems: string[] = [];
	const summary = readSummary(value, problems);
	const needsYou = readNeeds(value, problems);
	const changes: ReviewedChange[] = [];
	if (!Array.isArray(value.changes)) {
		problems.push('"changes" must be a list with one entry per changed file.');
	} else {
		const expected = new Set(paths);
		const seen = new Set<string>();
		value.changes.forEach((raw, index) => {
			const at = `changes[${index}]`;
			if (!isRecord(raw) || typeof raw.path !== "string") {
				problems.push(`${at} must be an object with a "path".`);
				return;
			}
			const path = raw.path;
			if (!expected.has(path)) {
				problems.push(`${at}.path "${path}" is not one of the changed files.`);
			} else if (seen.has(path)) {
				problems.push(`${at}.path "${path}" is listed twice.`);
			}
			seen.add(path);
			if (typeof raw.major !== "boolean") {
				problems.push(`${at}.major must be true or false.`);
			}
			const reason = typeof raw.reason === "string" ? raw.reason.trim() : "";
			if (!reason || reason.includes("\n") || reason.length > MAX_REASON_CHARS) {
				problems.push(`${at}.reason must be one line of 1 to ${MAX_REASON_CHARS} characters.`);
			}
			changes.push({ path, major: raw.major === true, reason });
		});
		const missing = paths.filter((path) => !seen.has(path));
		if (missing.length > 0) {
			problems.push(`"changes" leaves out ${missing.join(", ")}.`);
		}
	}
	return problems.length > 0 ? { ok: false, problems } : { ok: true, value: { summary, changes, needsYou } };
}

/** Checks a run review: `{"summary": ..., "needs_you": [...]}`. */
export function checkRunReview(value: unknown): Checked<RunReview> {
	if (!isRecord(value)) {
		return { ok: false, problems: ["The answer must be one JSON object."] };
	}
	const problems: string[] = [];
	const summary = readSummary(value, problems);
	const needsYou = readNeeds(value, problems);
	return problems.length > 0 ? { ok: false, problems } : { ok: true, value: { summary, needsYou } };
}

function readSummary(value: Record<string, unknown>, problems: string[]): string {
	const summary = typeof value.summary === "string" ? value.summary.trim() : "";
	if (!summary || summary.length > MAX_SUMMARY_CHARS) {
		problems.push(`"summary" must be 1 to ${MAX_SUMMARY_CHARS} characters.`);
	}
	return summary;
}

function readNeeds(value: Record<string, unknown>, problems: string[]): string[] {
	const raw = value.needs_you ?? [];
	const needs = Array.isArray(raw)
		? raw.filter((item): item is string => typeof item === "string").map((item) => item.trim())
		: [];
	if (
		!Array.isArray(raw) ||
		needs.length !== raw.length ||
		needs.some((item) => !item) ||
		needs.length > MAX_REVIEW_NEEDS
	) {
		problems.push(`"needs_you" must be a list of at most ${MAX_REVIEW_NEEDS} non-empty strings.`);
	}
	return needs;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
