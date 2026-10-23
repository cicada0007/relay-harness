/**
 * PLAIN WORDS FOR WHAT A PERSON READS IN THE TERMINAL (the Relay Terminal design guide).
 *
 * The code keeps its names (`parked`, `attempt`, gates, the Decider); what is shown says set aside, first try, checks,
 * the planner. These are the shared pieces; each line says the rest in its own words.
 */

import { OUTCOME_LABELS } from "./report/format.js";
import type { AttemptOutcome, TaskStatus } from "./types.js";

const ORDINALS = ["first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth", "ninth", "tenth"];

/** An attempt as a person says it: "first try", "second try", and "try 11" past ten. */
export function tryWord(attempt: number): string {
	const ordinal = Number.isInteger(attempt) && attempt >= 1 ? ORDINALS[attempt - 1] : undefined;
	return ordinal ? `${ordinal} try` : `try ${attempt}`;
}

/** A task's status as shown: a parked task is "set aside"; the others read as they are. */
export function statusWord(status: TaskStatus): string {
	return status === "parked" ? "set aside" : status;
}

/** How an attempt ended, as a run line says it. */
export function outcomeWord(outcome: AttemptOutcome): string {
	switch (outcome) {
		case "gate_failed":
			return "a check failed";
		case "blocked":
			return "waiting on you";
		default:
			return OUTCOME_LABELS[outcome];
	}
}

/** Names joined as a person lists them: "t0001", "t0001 and t0002", "t0001, t0002 and t0003". */
export function andList(names: readonly string[]): string {
	if (names.length <= 1) return names[0] ?? "";
	return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}
