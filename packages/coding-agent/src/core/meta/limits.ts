/**
 * LIMITS ACROSS TASKS (D-98, amended in round 3 on 25 Oct 2026). Parallel tasks times arms must stay within what the
 * person's E2B plan runs at once and within each model provider's rate limits, whichever repository each task is in.
 *
 * - **One machine pool for this machine.** Every E2B machine the meta-harness starts in the person's account (an arm's
 *   sandbox, a check's, a template build's, Understand's clean machines) takes a slot from one pool that every Relay
 *   process here shares (`<agentDir>/meta/slots/e2b`), and gives it back when the machine is killed. The most is
 *   relay.arch's `limits.e2bMachines` (20, what E2B's Hobby plan runs at once, the plan D-89 assumes), or the
 *   `meta.machines` setting.
 * - **One pool for each model provider.** Every model call an arm in E2B makes through the model proxy
 *   (`arms/model-proxy.ts`) takes a slot from its provider's pool (`<agentDir>/meta/slots/anthropic`, `.../openai`) for
 *   as long as its answer streams. The most is relay.arch's `limits.providerCalls`, or the `meta.providerCalls` setting.
 *
 * One that finds no slot free waits, never fails, and the wait is in the run's log. Only while the meta-harness is on:
 * off, nothing here is made, and the queue starts its machines as it always has.
 */

import { join } from "node:path";
import { SlotPool } from "../../utils/slot-pool.js";
import { relayArch } from "../arch/arch.js";
import type { RelayArchLimits } from "../arch/schema.js";
import type { PricedProvider } from "./arms/pricing.js";

/** What holds when relay.arch has no `limits` (an older one): E2B's Hobby plan's 20 machines, and 8 calls each. */
export const LIMITS_FALLBACK: RelayArchLimits = { e2bMachines: 20, providerCalls: { anthropic: 8, openai: 8 } };

/** The pools' folder under Relay's agent folder. */
export const SLOTS_DIR = join("meta", "slots");

/** relay.arch's limits across tasks. */
export function metaLimits(): RelayArchLimits {
	return relayArch().limits ?? LIMITS_FALLBACK;
}

const PROVIDER_NAMES: Record<PricedProvider, string> = { anthropic: "Anthropic", openai: "OpenAI" };

/** The E2B machines this machine runs at once: `meta.machines` when set, else relay.arch's `limits.e2bMachines`. */
export function machinePool(input: {
	agentDir: string;
	/** The `meta.machines` setting, when set. */
	setting?: number;
	log?: (line: string) => void;
	pollMs?: number;
}): SlotPool {
	return new SlotPool({
		dir: join(input.agentDir, SLOTS_DIR, "e2b"),
		max: input.setting ?? metaLimits().e2bMachines,
		noun: "E2B machine",
		from:
			input.setting !== undefined
				? "the meta.machines setting"
				: "relay.arch's limits.e2bMachines, what E2B's Hobby plan runs at once; the meta.machines setting changes it",
		...(input.log ? { log: input.log } : {}),
		...(input.pollMs === undefined ? {} : { pollMs: input.pollMs }),
	});
}

/** Each provider's model calls at once from the arms in E2B: `meta.providerCalls` when set, else relay.arch's. */
export function providerPools(input: {
	agentDir: string;
	/** The `meta.providerCalls` setting, when set. */
	setting?: Partial<Record<PricedProvider, number>>;
	log?: (line: string) => void;
	pollMs?: number;
}): (provider: PricedProvider) => SlotPool {
	const pools = new Map<PricedProvider, SlotPool>();
	return (provider) => {
		const made = pools.get(provider);
		if (made) return made;
		const own = input.setting?.[provider];
		const pool = new SlotPool({
			dir: join(input.agentDir, SLOTS_DIR, provider),
			max: own ?? metaLimits().providerCalls[provider],
			noun: `model call to ${PROVIDER_NAMES[provider]}`,
			from:
				own !== undefined
					? `the meta.providerCalls.${provider} setting`
					: `relay.arch's limits.providerCalls.${provider}; the meta.providerCalls setting changes it`,
			...(input.log ? { log: input.log } : {}),
			...(input.pollMs === undefined ? {} : { pollMs: input.pollMs }),
		});
		pools.set(provider, pool);
		return pool;
	};
}
