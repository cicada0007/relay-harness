/**
 * What a Relay models gateway error means for a queue task (D-117). The ones no wait lifts (credits gone, models off,
 * a plan's tier, the task's spend limit, a sign-in gone) stop the run and put the task back in the queue with its work
 * kept, saying what stopped it and what to do; nobody gets a surprise bill and nothing is retried against them.
 *
 * D-118: `task_limit` and `out_of_credits` are not held here. The queue's runner stops the task at them itself, with
 * the work committed on its branch and checked, and a stop that says what was spent and how to go on
 * (`relay-credits/task-limit.ts`).
 * A busy or unreachable model is not here: the provider has already tried the rest of its tier, and the session waits
 * and asks again as it does for any provider.
 *
 * D-120 (20 Nov 2026): Relay's models paused (`models_off`: the founder's switch, or the day's cap; `models_busy`: the day is
 * over twice its plan) are not the task's fault and no retry lifts them. The task WAITS, kept in the queue with its work
 * and its attempt unspent, and says so on the task and in the chat: paused (for today, when the gateway says when they
 * are back), and the way on now, the person's own Claude or ChatGPT plan or key. It is routed again when it next runs,
 * so a plan connected in the meantime takes it.
 */

import { type RelayModelsErrorCode, relayModelLabel, relayModelsErrorOf } from "@relay/ai";
import type { ProviderLimit } from "@relay/supervisor";
import { APP_NAME } from "../../config.js";

const HOLDS: Partial<Record<RelayModelsErrorCode, { what: string; nextStep: string }>> = {
	// Every plan has every model since 23 Nov 2026: only a site not yet updated still refuses a tier.
	tier: {
		what: "Relay's site does not open the task's Relay model to this account yet",
		nextStep: `See \`${APP_NAME} plans\`, or set another model with /model`,
	},
	signed_out: {
		what: "Relay models need this machine signed in to Relay",
		nextStep: `Run \`${APP_NAME} login\`, then \`${APP_NAME} queue run\` again`,
	},
};

/** The provider whose wait a Relay models pause is, on `Task.waiting` (rows name plans "claude", "codex"). */
export const RELAY_MODELS_WAIT_PROVIDER = "relay";

/** The next UTC midnight after `now`: when the gateway's day, its cap and its plan, starts again. */
function nextUtcDay(now: number): number {
	const date = new Date(now);
	return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1);
}

/**
 * The words of a wait for Relay's models: what stopped the task, and the way on now. `forToday` when the gateway said
 * when they are back, or the pause is the day's (`models_busy`).
 */
export function relayModelsPauseWords(forToday: boolean): { what: string; nextStep: string } {
	return {
		what: forToday ? "Relay's models are paused for today" : "Relay's models are paused right now",
		nextStep: `Run it now on your own Claude or ChatGPT plan or key: \`${APP_NAME} agents\` connects one, then \`${APP_NAME} queue run\`. Or leave it: it goes on from where it stopped on the first run once they are back`,
	};
}

/** The provider limit a Relay models failure puts on the task, from its reply's diagnostic details; or undefined. */
export function relayModelsLimit(
	details: unknown,
	message: string,
	now: number = Date.now(),
): ProviderLimit | undefined {
	const typed = relayModelsErrorOf(details);
	if (!typed) return undefined;
	if (typed.code === "models_off" || typed.code === "models_busy") {
		const said = typed.details.resumesAt ? Date.parse(typed.details.resumesAt) : Number.NaN;
		const retryAt = Number.isFinite(said) ? said : typed.code === "models_busy" ? nextUtcDay(now) : undefined;
		return {
			message,
			...relayModelsPauseWords(retryAt !== undefined),
			...(retryAt === undefined ? {} : { retryAt }),
			provider: RELAY_MODELS_WAIT_PROVIDER,
			waits: true,
			reroute: true,
		};
	}
	// A model the person picked by hand is never swapped for another: when it cannot answer, the task stops.
	if (typed.details.handPicked && (typed.code === "model_unavailable" || typed.code === "rate_limited")) {
		const model = typed.details.model ? relayModelLabel(typed.details.model) : "the Relay model you picked";
		return {
			message,
			what: `${model}, the model you picked, ${typed.code === "rate_limited" ? "is busy" : "cannot be reached"} right now`,
			nextStep: `Pick another with /model, then run \`${APP_NAME} queue run\` again`,
		};
	}
	const hold = HOLDS[typed.code];
	return hold ? { message, what: hold.what, nextStep: hold.nextStep } : undefined;
}
