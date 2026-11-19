/**
 * RELAY'S MODELS, AS THE CREDITS SCREENS SEE THEM (pricing v5, 17 Nov 2026; D-118 beside D-117).
 *
 * One error type: the gateway's refusals are `RelayModelsError` (`@relay/ai`, D-117), which the Relay provider throws
 * and records in a failed reply's diagnostics (`providerErrorType: "relay:<code>"`, its fields under `relay`). This file
 * only finds that error behind a failed reply, also when all a session kept is the gateway's JSON in the error's words,
 * and names the provider and the header the way the credits code reads them.
 *
 * The header itself is sent by the model registry for every call made for a task (`relayTaskHeaders`, D-117), capped at
 * the plan's spend limit (D-118, `planTaskLimitUsd`).
 */

import { RELAY_MODELS_PROVIDER, RelayModelsError, relayModelsErrorFrom, relayModelsErrorOf } from "@relay/ai";

export { RelayModelsError };

/** The provider id of Relay's models in the model registry. */
export const RELAY_MODELS_PROVIDER_ID = RELAY_MODELS_PROVIDER;

/** The header a task's calls to Relay's models carry: its spend limit in dollars, "0.50". */
export const RELAY_TASK_LIMIT_HEADER = "x-relay-task-limit-usd";

/** Whether a model of this provider is one of Relay's models, paid for with credits. */
export function isRelayModelProvider(provider: string | undefined): boolean {
	return provider === RELAY_MODELS_PROVIDER;
}

/**
 * The gateway's refusal behind a failed reply, whichever way it reached the session: the provider's own error, its
 * diagnostics (D-117's form), or the gateway's JSON inside the error's words ("402 {"code":"out_of_credits",…}").
 * Undefined when the failure was not one of the gateway's.
 */
export function gatewayRefusalOf(failure: {
	error?: unknown;
	errorMessage?: string;
	diagnostics?: readonly { type: string; details?: Record<string, unknown> }[];
}): RelayModelsError | undefined {
	if (failure.error instanceof RelayModelsError) return failure.error;
	const typed = relayModelsErrorOf(failure);
	if (typed) return typed;
	const message = failure.errorMessage ?? (failure.error instanceof Error ? failure.error.message : undefined);
	if (!message) return undefined;
	const status = Number(/^\s*(\d{3})\b/u.exec(message)?.[1]) || undefined;
	for (const match of message.matchAll(/\{[^{}]*(?:\{[^{}]*\}[^{}]*)*\}/gu)) {
		try {
			const found = relayModelsErrorFrom(status, JSON.parse(match[0]));
			if (found.code !== "unknown" && found.code !== "signed_out") return found;
		} catch {
			/* not JSON */
		}
	}
	return undefined;
}

/** "$0.50": dollars as the screens say them, always with cents. */
export function usd(amount: number): string {
	return `$${Math.max(0, amount).toFixed(2)}`;
}
