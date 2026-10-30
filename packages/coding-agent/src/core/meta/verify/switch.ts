/**
 * THE SWITCH for the meta-harness verifier (D-99): `RELAY_META_VERIFY=1` turns it on and `=0` off; unset, it is on
 * while the meta-harness is (on unless `RELAY_META=0`, the one switch, D-103), else META_VERIFY_DEFAULT, which is false. Off, the
 * arm runner's stand-in verify picks (D-98), no verifier model call or check is made, and no pull request carries the
 * verifier's proof.
 */

import { relayArch } from "../../arch/arch.js";
import type { RelayArch, RelayArchVerify } from "../../arch/schema.js";
import { metaPartEnabled } from "../switch.js";

/** What the switch is when RELAY_META_VERIFY does not say. On with the meta-harness; this is only for `RELAY_META=0`. */
export const META_VERIFY_DEFAULT = false;

export const META_VERIFY_ENV = "RELAY_META_VERIFY";

/**
 * Whether the meta-harness verifies and picks with D-99's checks: RELAY_META_VERIFY, else RELAY_META, else
 * META_VERIFY_DEFAULT (D-103).
 */
export function metaVerifyEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return metaPartEnabled(META_VERIFY_ENV, META_VERIFY_DEFAULT, env);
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
