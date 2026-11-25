/**
 * A QUEUED TASK WHOSE MODEL CALLS KEEP FAILING (25 Nov 2026, seen in a live `relay queue run`). Every call failed for
 * 18 minutes while the task still said "● Working", and its log said nothing. Now:
 *
 * - The task's log says it once per streak, not per call: "Relay's models aren't answering (unreadable answers) ·
 *   trying again", and "answering again after 1m20s" when a call answers.
 * - The quiet run line and `relay status` say the task waits, not works: "○ Waiting: Relay's models aren't answering ·
 *   trying again", and "● Working: …" again once a call answers.
 * - It is bounded: after `MODELS_FAILING_STOP_MS` of the same streak the try stops, in rewrite 8's form: what failed,
 *   what is kept, one next step. The session's own retry would go on for two hours unattended.
 *
 * A usage limit that lifts at a known time is not this: the session waits it out, as it always did. Nothing here
 * changes how a provider or Relay's gateway is called, only what the queue says and when it stops.
 */

import type { AssistantMessage } from "@relay/ai";
import { notAnswering, type TaskStop } from "@relay/supervisor";
import { APP_NAME } from "../../config.js";
import { providerDisplayName } from "../auth-guidance.js";
import { providerTroubleReason } from "../friendly-errors.js";
import { isRelayModelProvider } from "../relay-credits/gateway.js";

/**
 * How long one streak of failing calls may last before the try stops: about what the chat's ten retries take with
 * their calls, and short enough that a person who walks away does not come back to an hour of nothing.
 */
export const MODELS_FAILING_STOP_MS = 10 * 60_000;

/** Whose model calls fail, and why, in plain words. */
export interface ModelsTrouble {
	/** "Relay's models", or the provider as people name it: "Anthropic". */
	who: string;
	/** "unreadable answers", "busy", "no connection". */
	reason: string;
}

/** "Relay's models" on Relay's own, else the provider's name. */
export function modelsWho(provider: string | undefined): string {
	if (isRelayModelProvider(provider)) return "Relay's models";
	return provider ? providerDisplayName(provider) : "The models";
}

/** Who and why, from the failed call. */
export function modelsTroubleOf(message: AssistantMessage): ModelsTrouble {
	return { who: modelsWho(message.provider), reason: providerTroubleReason(message) };
}

/**
 * Whether a failed call is one the queue reports as models not answering: an error the session retries, and not a
 * usage limit, which it waits out to a time it knows (a task waits for that, and says so elsewhere).
 */
export function countsAsNotAnswering(message: AssistantMessage): boolean {
	if (message.stopReason !== "error") return false;
	const failure = message.diagnostics?.find((diagnostic) => diagnostic.type === "provider_stream_failure")?.details;
	return failure?.kind !== "quota";
}

/** "Relay's models aren't answering · trying again": the quiet run's and the board's words while it waits. */
export function modelsWaitingWords(trouble: Pick<ModelsTrouble, "who">): string {
	return `${trouble.who} ${notAnswering(trouble.who)} · trying again`;
}

/** "Relay's models aren't answering (unreadable answers) · trying again": the task log's line, once per streak. */
export function modelsFailingLogWords(trouble: ModelsTrouble): string {
	return `${trouble.who} ${notAnswering(trouble.who)} (${trouble.reason}) · trying again`;
}

/** "10 minutes", "1 minute". */
function minutesWords(ms: number): string {
	const minutes = Math.max(1, Math.round(ms / 60_000));
	return `${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
}

/**
 * The stop a streak ends in (rewrite 8): what failed and for how long, and that the failed calls cost nothing when that
 * is so. What is kept is the branch, when the try changed anything; the one next step tries again.
 */
export function modelsDownStop(input: {
	/** What `relay retry` takes for the task: its slug. */
	taskRef: string;
	/** The task's branch, when the try changed something on it. */
	branch?: string;
	trouble: ModelsTrouble;
	failedMs: number;
	/** Whether the failed calls cost nothing, as the attempt counts its spend. */
	nothingCharged: boolean;
	relayModels: boolean;
}): TaskStop {
	const { trouble } = input;
	const cause = `${trouble.who} kept failing (${trouble.reason}) for ${minutesWords(input.failedMs)}.${input.nothingCharged ? " Nothing was charged for the failed calls." : ""}`;
	return {
		cause,
		whose: input.relayModels ? "relay" : "provider",
		kind: "provider",
		next: `${APP_NAME} retry ${input.taskRef}`,
		...(input.branch ? { branch: input.branch } : {}),
	};
}
