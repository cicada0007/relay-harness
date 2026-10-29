/**
 * REQUIREMENT CHECKS (D-99), the request check (D-75) made into a list every attempt is held to. Before any attempt is
 * read, the verifier's model turns the request into a short list of checkable requirements, at most relay.arch's
 * `verify.maxRequirements`, in the request's own words. Each attempt is then judged on every one of them, as the request
 * check judges a task's details: met, not met, or unsure, each with the evidence in its change or its checks' output
 * that shows it. The diff it reads is the request check's: the code first, then docs, then tests, lock files left out.
 *
 * Amended 30 Oct 2026 (E4): **the task's one list.** When Understand wrote the task's requirements before any arm
 * started (`TaskProfile.requirements`, the list on the task's card, as the person left it), the verifier holds every
 * attempt to exactly that list and writes none of its own; each check carries its id, R1 to Rn, so the card and the
 * proof name the same requirements. Without one, it writes its own from the request, as before, numbered the same way.
 */

import type { Checked } from "@relay/supervisor";
import type { VerifierCheck } from "../types.js";
import { ask, cut, isRecord, text, type VerifyContext } from "./context.js";

export const REQUIREMENTS_SYSTEM_PROMPT = [
	"You turn a coding request into a short list of checkable requirements, before anyone reads the work done on it. Several attempts at the request will each be judged on every requirement you list.",
	"A requirement is one thing the finished change must do or hold that a reviewer can check by reading the change and the output of the project's checks: a name, a signature, an option or flag, the exact wording of a message or an output line, a format, a number, a default, an order, an error to raise, a file to write and what it must hold, the expected result of an example, or a behaviour the request asks for.",
	"Use the request's own words. Leave out what any change must do anyway, such as keeping the tests passing, and anything the request does not ask. List the most important first.",
	'Answer with one JSON object and nothing else: {"requirements": ["<requirement>", ...]}.',
].join("\n");

export const REQUIREMENT_CHECK_SYSTEM_PROMPT = [
	"You check one attempt at a coding request against a list of requirements written from the request before the attempt was read. You are shown the request, the numbered requirements, the attempt's change as a diff against where it started, and the results of the project's own checks on a clean copy of it. You are not told who or what made the change.",
	"For each requirement, find the code in the diff, or the line of the check output, that does it, and read it against the requirement's words as a reviewer who signs it off would: wording character by character, every case it names, every type it allows.",
	'Give each requirement a verdict: "met"; "not met", when the change does something else or leaves out a case the requirement names; or "unsure", when the change and the output do not show it either way.',
	'Answer with one JSON object and nothing else: {"verdicts": [{"n": <the requirement\'s number>, "verdict": "met" | "not met" | "unsure", "evidence": "<the file and the code, or the output line, that shows it, in one sentence>"}]}, one entry for every requirement.',
].join("\n");

const LIST_MAX_TOKENS = 4_000;
const CHECK_MAX_TOKENS = 8_000;
const MAX_REQUEST_CHARS = 200_000;
const MAX_REQUIREMENT_CHARS = 300;
const MAX_EVIDENCE_CHARS = 400;
const VERDICTS = ["met", "not met", "unsure"] as const;

/** The request's requirements, or why there are none. */
export type Requirements = { ok: true; value: string[] } | { ok: false; why: string };

/**
 * The task's requirements: the list Understand wrote and the person saw (E4), else written from the request alone.
 */
export async function listRequirements(ctx: VerifyContext): Promise<Requirements> {
	const settled = (ctx.profile.requirements ?? []).map((requirement) => requirement.text.trim()).filter(Boolean);
	if (settled.length > 0) return { ok: true, value: settled };
	const asked = await ask(
		ctx,
		REQUIREMENTS_SYSTEM_PROMPT,
		`The request:\n<request>\n${cut(ctx.task.request.trim(), MAX_REQUEST_CHARS)}\n</request>\n\nList at most ${ctx.rules.maxRequirements}.`,
		LIST_MAX_TOKENS,
		(value) => checkRequirementList(value, ctx.rules.maxRequirements),
	);
	if (!asked.ok) return { ok: false, why: asked.why };
	return asked.value.length > 0
		? { ok: true, value: asked.value }
		: { ok: false, why: "the request was found to state nothing checkable" };
}

/** Each requirement judged on one attempt: a check each, with its evidence. */
export async function checkRequirements(
	ctx: VerifyContext,
	requirements: Requirements,
	diff: string,
	projectChecks: readonly VerifierCheck[],
): Promise<VerifierCheck[]> {
	if (!requirements.ok) {
		return [{ name: "the request's requirements", kind: "requirement", passed: null, detail: requirements.why }];
	}
	const list = requirements.value;
	const ran = projectChecks.filter((check) => check.passed !== null);
	const asked = await ask(
		ctx,
		REQUIREMENT_CHECK_SYSTEM_PROMPT,
		[
			`The request:\n<request>\n${cut(ctx.task.request.trim(), MAX_REQUEST_CHARS)}\n</request>`,
			`The requirements:\n${list.map((requirement, index) => `${index + 1}. ${requirement}`).join("\n")}`,
			`The project's checks on a clean copy of the attempt:\n${
				ran.map((check) => `- ${check.name}: ${check.passed ? "passed" : "failed"}`).join("\n") || "- none ran"
			}`,
			`The attempt's change:\n<diff>\n${diff}\n</diff>`,
		].join("\n\n"),
		CHECK_MAX_TOKENS,
		(value) => checkVerdicts(value, list.length),
	);
	return list.map((requirement, index) => {
		const id = `R${index + 1}`;
		if (!asked.ok)
			return {
				name: requirement,
				kind: "requirement",
				passed: null,
				detail: `not judged: ${asked.why}`,
				requirement: id,
			};
		const verdict = asked.value[index];
		if (!verdict) {
			return {
				name: requirement,
				kind: "requirement",
				passed: null,
				detail: "unsure: the check gave no verdict",
				requirement: id,
			};
		}
		return {
			name: requirement,
			kind: "requirement",
			requirement: id,
			passed: verdict.verdict === "met" ? true : verdict.verdict === "not met" ? false : null,
			detail: `${verdict.verdict}: ${verdict.evidence || "no evidence given"}`,
		};
	});
}

/** Reads `{"requirements": [...]}`, keeping the first `max` and dropping repeats. */
export function checkRequirementList(value: unknown, max: number): Checked<string[]> {
	if (!isRecord(value) || !Array.isArray(value.requirements)) {
		return { ok: false, problems: ['The answer must be one JSON object with a "requirements" list.'] };
	}
	const list = value.requirements
		.filter((entry): entry is string => typeof entry === "string")
		.map((entry) => cut(entry.replace(/\s+/gu, " ").trim(), MAX_REQUIREMENT_CHARS))
		.filter(Boolean);
	return { ok: true, value: [...new Set(list)].slice(0, max) };
}

interface Verdict {
	verdict: (typeof VERDICTS)[number];
	evidence: string;
}

/** Reads `{"verdicts": [{"n", "verdict", "evidence"}]}` for `count` requirements, by number. */
export function checkVerdicts(value: unknown, count: number): Checked<Array<Verdict | undefined>> {
	if (!isRecord(value) || !Array.isArray(value.verdicts)) {
		return { ok: false, problems: ['The answer must be one JSON object with a "verdicts" list.'] };
	}
	const verdicts: Array<Verdict | undefined> = Array.from({ length: count }, () => undefined);
	const problems: string[] = [];
	value.verdicts.forEach((entry, index) => {
		const n = isRecord(entry) ? Number(entry.n) : Number.NaN;
		const verdict = isRecord(entry) ? text(entry, "verdict").toLowerCase() : "";
		if (!Number.isInteger(n) || n < 1 || n > count || !(VERDICTS as readonly string[]).includes(verdict)) {
			problems.push(
				`verdicts[${index}] must have "n" from 1 to ${count} and a "verdict" of ${VERDICTS.join(", ")}.`,
			);
			return;
		}
		verdicts[n - 1] = {
			verdict: verdict as Verdict["verdict"],
			evidence: cut(isRecord(entry) ? text(entry, "evidence") : "", MAX_EVIDENCE_CHARS),
		};
	});
	if (problems.length > 0) return { ok: false, problems };
	const missing = verdicts.flatMap((verdict, index) => (verdict ? [] : [index + 1]));
	return missing.length > 0
		? { ok: false, problems: [`Every requirement needs a verdict; these have none: ${missing.join(", ")}.`] }
		: { ok: true, value: verdicts };
}
