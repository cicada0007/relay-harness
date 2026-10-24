/**
 * THE SWITCH for the meta-harness verifier (D-99): `RELAY_META_VERIFY=1` turns it on and `=0` off; unset takes
 * META_VERIFY_DEFAULT, which is false. Off, the arm runner's stand-in verify picks (D-98), no verifier model call or
 * check is made, and no pull request carries the verifier's proof.
 */

import { relayArch } from "../../arch/arch.js";
import type { RelayArch, RelayArchVerify } from "../../arch/schema.js";

/** What the switch is when RELAY_META_VERIFY does not say. Off until the founders turn it on. */
export const META_VERIFY_DEFAULT = false;

export const META_VERIFY_ENV = "RELAY_META_VERIFY";

/** Whether the meta-harness verifies and picks with D-99's checks: RELAY_META_VERIFY, else META_VERIFY_DEFAULT. */
export function metaVerifyEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const value = env[META_VERIFY_ENV]?.trim().toLowerCase();
	if (value === "1" || value === "true" || value === "yes" || value === "on") return true;
	if (value === "0" || value === "false" || value === "no" || value === "off") return false;
	return META_VERIFY_DEFAULT;
}

/** The verifier's rules, from relay.arch. Every relay.arch this Relay is built with has them. */
export function verifyRules(arch: RelayArch = relayArch()): RelayArchVerify {
	if (!arch.verify) throw new Error(`relay.arch version ${arch.version} has no verify rules`);
	return arch.verify;
}

/** `provider/id` of the verifier's model: the run's model for the tier relay.arch names (strong, unless it says otherwise). */
export function verifierModel(
	tiers: Readonly<Record<RelayArchVerify["tier"], string>>,
	rules: RelayArchVerify = verifyRules(),
): string {
	return tiers[rules.tier];
}
