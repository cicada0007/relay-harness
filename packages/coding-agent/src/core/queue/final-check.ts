/**
 * THE FINAL CHECK (D-115, 17 Nov 2026): one look at the combined result of a planned request against the whole request,
 * before the run's final summary.
 *
 * In the 12-task benchmark Relay ended 8 runs with every task verified, and 7 of them had missed a requirement. Each
 * task had been checked against its own part; nothing read the finished whole against the request. All 13 misses of
 * that kind were exact strings, formats or positions the request states (`, 4 not run`; `24h`; the prefix
 * `cannot migrate issue #1:`). So once every task of a request has ended, the supervisor (`finalCheckRun`) asks this
 * check once: the request, each task with its own change, and which tasks handed nothing over. It answers detail by
 * detail, as the request check (D-75) does for one task, and the run's summary says how many details were met and
 * names each one that was not.
 *
 * It reads the changes; it does not run them. It never stops a run and never changes a task: a check that cannot be
 * used is said so in the summary, and the run is then not called done.
 */

import type { Checked, FinalCheckDetail, FinalChecker, FinalCheckInput, FinalCheckOutcome } from "@relay/supervisor";
import { askForJson, type DeciderCall } from "./decider.js";
import { taskText } from "./task-text.js";

export const FINAL_CHECK_SYSTEM_PROMPT = [
	"You check the finished work of an unattended coding queue against the request it came from, before the run says how it ended. The request was split into tasks. Each task was worked in its own git branch, a later one on top of an earlier one, and passed the repository's tests and lint. You are shown the whole request, and each task with its own changes as a diff against where its branch started. A task marked set aside handed nothing over: its changes are not in the result.",
	"Check the whole request against the combined changes, detail by detail:",
	"1. Take every detail the request states exactly: a name, a signature, a command, an option or flag, the exact wording of a message or an output line, a format or byte layout, a number, a default, an order, an error to raise, a file to write and what it must hold, and the expected result of each example.",
	"2. For each detail, find the code in the diffs that does it, in whichever task, and read it against the request's words as a reviewer who signs the whole request off would: wording character by character, every case the request names. A later task may have changed what an earlier one wrote: the later diff is what the result holds.",
	'3. Give each detail a verdict: "met"; "not met", when the code in the diffs does something else or leaves out a case the request names, or when the detail belongs to a task that was set aside; or "unsure", when the code that would show it is not in the diffs, or the request can be read more than one way.',
	'Answer with one JSON object and nothing else: {"details": [{"requirement": "<the request\'s own words>", "verdict": "met" | "not met" | "unsure", "problem": "<for not met: what the result does instead, naming the code or the task set aside, in one sentence>"}]}.',
	'Give "not met" only when the diffs show the difference or the task was set aside.',
].join("\n");

const FINAL_CHECK_MAX_TOKENS = 16_000;
const MAX_REQUEST_CHARS = 200_000;
const MAX_BRIEF_CHARS = 4_000;
const MAX_DETAILS = 60;
const MAX_FIELD_CHARS = 400;
const VERDICTS = ["met", "not met", "unsure"] as const;

/** What the final check is asked: the request, then each task with what it handed over. */
export function buildFinalCheckRequest(input: Pick<FinalCheckInput, "request" | "tasks">): string {
	return [
		`The request:\n<request>\n${cut(input.request.trim(), MAX_REQUEST_CHARS)}\n</request>`,
		...input.tasks.map(({ task, diff }) => {
			const head = `Task ${task.id} "${task.title}"`;
			if (task.status !== "verified") {
				return `${head} was SET ASIDE: nothing it did is in the result.\n<task>\n${cut(taskText(task), MAX_BRIEF_CHARS)}\n</task>`;
			}
			return `${head}, its changes:\n<diff>\n${diff.trim() || "(no changes could be read)"}\n</diff>`;
		}),
	].join("\n\n");
}

/** Reads `{"details": [{"requirement", "verdict", "problem"}]}`, every detail kept with its verdict. */
export function checkFinalDetails(value: unknown): Checked<FinalCheckDetail[]> {
	if (typeof value !== "object" || value === null || !Array.isArray((value as { details?: unknown }).details)) {
		return { ok: false, problems: ['The answer must be one JSON object with a "details" list.'] };
	}
	const details: FinalCheckDetail[] = [];
	const problems: string[] = [];
	(value as { details: unknown[] }).details.forEach((entry, index) => {
		const field = (name: string) => {
			const found =
				typeof entry === "object" && entry !== null ? (entry as Record<string, unknown>)[name] : undefined;
			return typeof found === "string" ? found.replace(/\s+/gu, " ").trim() : "";
		};
		const verdict = field("verdict").toLowerCase();
		if (!field("requirement") || !(VERDICTS as readonly string[]).includes(verdict)) {
			problems.push(
				`details[${index}] must have a non-empty "requirement" and a "verdict" of ${VERDICTS.join(", ")}.`,
			);
			return;
		}
		if (verdict === "not met" && !field("problem")) {
			problems.push(`details[${index}] is not met, so it must say what the result does instead in "problem".`);
			return;
		}
		details.push({
			requirement: cut(field("requirement"), MAX_FIELD_CHARS),
			verdict: verdict as FinalCheckDetail["verdict"],
			...(verdict === "not met" ? { problem: cut(field("problem"), MAX_FIELD_CHARS) } : {}),
		});
	});
	if (problems.length > 0) return { ok: false, problems };
	return details.length > 0
		? { ok: true, value: details.slice(0, MAX_DETAILS) }
		: { ok: false, problems: ["The request states at least one detail: list each with its verdict."] };
}

export interface QueueFinalCheckOptions {
	/** The model that is asked: the verifier's (relay.arch's `verify.tier`). Resolved only when a check is made. */
	call: () => DeciderCall;
	log?: (line: string) => void;
}

/** The final check, asked of the verifier's model. Never throws for a failed call. */
export class QueueFinalCheck implements FinalChecker {
	constructor(private readonly options: QueueFinalCheckOptions) {}

	async check(input: FinalCheckInput): Promise<FinalCheckOutcome> {
		let call: DeciderCall;
		try {
			call = this.options.call();
		} catch (error) {
			return {
				costUsd: 0,
				note: `its model cannot be used here: ${error instanceof Error ? error.message : String(error)}`,
			};
		}
		try {
			const answer = await askForJson(
				{ ...call, ...(input.signal ? { signal: input.signal } : {}) },
				FINAL_CHECK_SYSTEM_PROMPT,
				buildFinalCheckRequest(input),
				FINAL_CHECK_MAX_TOKENS,
				checkFinalDetails,
			);
			return {
				...(answer.value ? { details: answer.value } : { note: answer.error ?? "no usable answer" }),
				checker: answer.model,
				costUsd: answer.costUsd,
				...(answer.tokens ? { tokens: answer.tokens } : {}),
			};
		} catch (error) {
			input.signal?.throwIfAborted();
			return { costUsd: 0, note: error instanceof Error ? error.message : String(error) };
		}
	}
}

function cut(text: string, max: number): string {
	return text.length > max ? `${text.slice(0, max - 3)}...` : text;
}
