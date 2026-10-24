/**
 * WHETHER RELAY'S OWN SANDBOXES MAY BE USED HERE (D-50, D-63): the one answer the queue's sandbox checks and
 * Understand's runnable snapshot (D-100) both ask, so the two never disagree about a machine.
 *
 * Relay's sandboxes are E2B sandboxes in Relay's account, handed out one at a time by the sandbox service on
 * relayevals.com (the broker), which holds Relay's key; this machine only ever gets one sandbox's own token. They may
 * be used when `sandboxChecks` is on in settings, the machine is signed in to Relay, and the account's plan includes
 * them (Pro and up; a Free machine never sends a repository's files to a service that would refuse to run them).
 */

import type { PlanFreshness, PlanState } from "../relay-account/plan.js";
import { loadRelayAccount, relayAccountPath } from "../relay-account/store.js";
import { BrokerClient } from "./broker.js";
import type { FetchLike } from "./envd.js";

/** Relay's sandboxes for this machine, or the one reason they cannot be used. */
export type RelaySandboxAccess =
	| { state: "ok"; broker: BrokerClient; server: string }
	| { state: "off" }
	| { state: "signed-out" }
	| { state: "plan"; freshness: PlanFreshness };

export interface RelaySandboxInput {
	/** Relay's agent folder, whose `account.json` holds the sign-in. */
	agentDir: string;
	/** The `sandboxChecks` setting. */
	setting: boolean;
	/** The plan this machine is on (D-63). Unknown asks nothing of it, as the queue's checks have always done. */
	plan?: PlanState;
	/** For the broker's requests; tests replace it. */
	fetch?: FetchLike;
}

/** Whether Relay's sandboxes may be used here, and the broker to reach them when they may. Sends nothing. */
export function relaySandboxAccess(input: RelaySandboxInput): RelaySandboxAccess {
	if (!input.setting) return { state: "off" };
	const account = loadRelayAccount(relayAccountPath(input.agentDir));
	if (!account?.server) return { state: "signed-out" };
	if (input.plan !== undefined && !input.plan.plan.limits.sandboxChecks) {
		return { state: "plan", freshness: input.plan.freshness };
	}
	return {
		state: "ok",
		broker: new BrokerClient({
			server: account.server,
			token: account.token,
			...(input.fetch ? { fetch: input.fetch } : {}),
		}),
		server: account.server,
	};
}
