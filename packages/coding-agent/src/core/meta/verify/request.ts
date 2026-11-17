/**
 * THE REQUEST CHECK ON EVERY ATTEMPT, AND WHAT A TASK PROVED (D-115, 17 Nov 2026).
 *
 * The request check (D-75) reads a task's part of the request detail by detail against its change, and names each
 * detail the change does not meet with what the code does instead. Until now it ran inside Relay's own worker only: in
 * the 12-task benchmark, on 15 of 171 attempts, never on one Codex made. Here the verifier runs it once on every attempt
 * it checks, whichever agent made it, with the verifier's model: one call an attempt, and one more each time an attempt
 * comes back from a repair try. Its result is one check of kind `request`: passed when no stated detail is unmet,
 * failed with each unmet detail and its reason, or not run with why (the budget, a refused or unusable answer).
 *
 * A failed request check may send the attempt back (`repairTriggers`, D-114), as a requirement marked "not met" does.
 *
 * `requirementsProofOf` turns the picked attempt's checks into what the task proved: its requirements (R1 to Rn) met,
 * and each one not met or not judged, with the request check's unmet details beside them. One marked "not met" makes
 * the task partly proven, never plain verified (`RequirementsProof`, the supervisor's `isPartlyProven`).
 */

import type { RequirementsProof, UnprovenRequirement } from "@relay/supervisor";
import { checkUnmet, REQUEST_CHECK_SYSTEM_PROMPT, requestCheckText } from "../../queue/request-check.js";
import type { VerifierCheck } from "../types.js";
import { ask, cut, type VerifyContext } from "./context.js";

/** The check's name, as the proof shows it. */
export const REQUEST_CHECK_NAME = "Request check";

/** One answer is a short list: at most the request check's own limit of unmet details, a sentence each. */
const REQUEST_CHECK_MAX_TOKENS = 8_000;
const MAX_REASON_CHARS = 400;

/** The request check of one attempt, from its change as the verifier's model reads it. */
export async function requestCheck(ctx: VerifyContext, diff: string): Promise<VerifierCheck> {
	if (!diff.trim()) {
		return { name: REQUEST_CHECK_NAME, kind: "request", passed: null, detail: "not run: there is no change to read" };
	}
	const { task } = ctx;
	const piece = task.piece;
	const asked = await ask(
		ctx,
		REQUEST_CHECK_SYSTEM_PROMPT,
		requestCheckText({
			request: piece ? piece.whole : task.request,
			id: task.id,
			title: piece?.title ?? "",
			text: piece ? piece.text : task.request,
			...(piece && piece.others.length > 0 ? { plannedWith: piece.others } : {}),
			diff,
		}),
		REQUEST_CHECK_MAX_TOKENS,
		checkUnmet,
	);
	if (!asked.ok) return { name: REQUEST_CHECK_NAME, kind: "request", passed: null, detail: `not run: ${asked.why}` };
	const unmet = asked.value.map((entry) => ({
		requirement: cut(entry.requirement.replace(/\s+/gu, " ").trim(), MAX_REASON_CHARS),
		problem: cut(entry.problem.replace(/\s+/gu, " ").trim(), MAX_REASON_CHARS),
	}));
	if (unmet.length === 0) {
		return {
			name: REQUEST_CHECK_NAME,
			kind: "request",
			passed: true,
			detail: "every detail this task's part of the request states is met, or could not be told from the change",
		};
	}
	return {
		name: REQUEST_CHECK_NAME,
		kind: "request",
		passed: false,
		detail: `not met: ${unmet.map((entry) => `"${entry.requirement}": ${entry.problem}`).join("; ")}`,
		unmet,
	};
}

/**
 * What a task proved, from the checks on the attempt it kept: each requirement met, and each one not met or not judged
 * with why; then each detail the request check found unmet. Undefined when the attempt was held to no requirement and
 * the request check did not run: there is nothing to say either way.
 */
export function requirementsProofOf(checks: readonly VerifierCheck[]): RequirementsProof | undefined {
	const requirements = checks.filter((check) => check.kind === "requirement");
	const request = checks.find((check) => check.kind === "request");
	if (requirements.length === 0 && (request === undefined || request.passed === null)) return undefined;
	const unproven: UnprovenRequirement[] = [];
	let proven = 0;
	for (const check of requirements) {
		if (check.passed === true) {
			proven++;
			continue;
		}
		unproven.push({
			...(check.requirement ? { id: check.requirement } : {}),
			text: check.name,
			verdict: check.passed === false ? "not met" : "not checked",
			reason: cut(
				check.detail.replace(/^(not met|not judged|unsure):?\s*/iu, "").replace(/\s+/gu, " "),
				MAX_REASON_CHARS,
			),
		});
	}
	for (const entry of request?.unmet ?? []) {
		unproven.push({ text: entry.requirement, verdict: "not met", reason: `the request check: ${entry.problem}` });
	}
	// A request check that could not be used proves nothing: it is said, so the run is not called done on its silence.
	if (request && request.passed === null) {
		unproven.push({
			text: "every detail this task's part of the request states",
			verdict: "not checked",
			reason: `the request check did not run: ${cut(request.detail.replace(/^not run:?\s*/iu, "").replace(/\s+/gu, " "), MAX_REASON_CHARS)}`,
		});
	}
	return { proven, total: proven + unproven.length, unproven };
}

/** "4 of 6 requirements proven", for a sentence. */
export function provenWords(proof: RequirementsProof): string {
	return `${proof.proven} of ${proof.total} ${proof.total === 1 ? "requirement" : "requirements"} proven`;
}
