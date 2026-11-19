/**
 * What a Relay models gateway error means for a queue task (D-117). The ones no wait lifts (credits gone, models off,
 * a plan's tier, the task's spend limit, a sign-in gone) stop the run and put the task back in the queue with its work
 * kept, saying what stopped it and what to do; nobody gets a surprise bill and nothing is retried against them.
 * A busy or unreachable model is not here: the provider has already tried the rest of its tier, and the session waits
 * and asks again as it does for any provider.
 */

import { type RelayModelsErrorCode, relayModelLabel, relayModelsErrorOf } from "@relay/ai";
import type { ProviderLimit } from "@relay/supervisor";
import { APP_NAME } from "../../config.js";

const HOLDS: Partial<Record<RelayModelsErrorCode, { what: string; nextStep: string }>> = {
	out_of_credits: {
		what: "Relay credits ran out",
		nextStep: `Add credits with \`${APP_NAME} topup\`, then run \`${APP_NAME} queue run\` again. Your own plans and keys still work`,
	},
	models_off: {
		what: "Relay models are switched off right now",
		nextStep: `Try again later, or connect your own plan or key with \`${APP_NAME} login\``,
	},
	tier: {
		what: "the task's Relay model needs a paid plan",
		nextStep: `See \`${APP_NAME} plans\`, or set a small or standard model with /model`,
	},
	task_limit: {
		what: "the task reached its spend limit on Relay models",
		nextStep: `Raise the task's spend limit, then run \`${APP_NAME} queue run\` again`,
	},
	signed_out: {
		what: "Relay models need this machine signed in to Relay",
		nextStep: `Run \`${APP_NAME} login\`, then \`${APP_NAME} queue run\` again`,
	},
};

/** The provider limit a Relay models failure puts on the task, from its reply's diagnostic details; or undefined. */
export function relayModelsLimit(details: unknown, message: string): ProviderLimit | undefined {
	const typed = relayModelsErrorOf(details);
	if (!typed) return undefined;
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
