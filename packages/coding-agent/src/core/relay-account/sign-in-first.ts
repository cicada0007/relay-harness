/**
 * SIGN IN FIRST (D-81): the switch.
 *
 * The founder's decision of 23 Oct 2026: a new person signs in to Relay before anything else. It is built switched
 * off, so nothing changes for anyone until the founders turn it on.
 *
 * `RELAY_SIGN_IN_FIRST=1` turns it on and `=0` off; unset takes `SIGN_IN_FIRST_DEFAULT`, which is false. Off, D-71
 * ("sign in after $20 of work") is the only rule, exactly as before. What it changes when on is in spend.ts
 * (`noteSignInFirst`, `spendGateState`) and in first run (onboarding-steps.ts).
 */

/** What the switch is when RELAY_SIGN_IN_FIRST does not say. Off until the founders turn it on. */
export const SIGN_IN_FIRST_DEFAULT = false;

export const SIGN_IN_FIRST_ENV = "RELAY_SIGN_IN_FIRST";

/** Whether a new person signs in before anything else: RELAY_SIGN_IN_FIRST, else SIGN_IN_FIRST_DEFAULT. */
export function signInFirstEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const value = env[SIGN_IN_FIRST_ENV]?.trim().toLowerCase();
	if (value === "1" || value === "true" || value === "yes" || value === "on") return true;
	if (value === "0" || value === "false" || value === "no" || value === "off") return false;
	return SIGN_IN_FIRST_DEFAULT;
}
