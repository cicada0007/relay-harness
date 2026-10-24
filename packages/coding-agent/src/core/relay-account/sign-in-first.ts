/**
 * SIGN IN FIRST (D-81): the switch.
 *
 * The founder's decision of 23 Oct 2026: a new person signs in to Relay before anything else. Built switched off, and
 * on by default since 24 Oct 2026 (D-81's amendment): a Relay account is required right after install, before the first
 * task, through GitHub, Google, Agent ID or an email link, and it replaces D-71's "sign in after $20 of work".
 *
 * `RELAY_SIGN_IN_FIRST=0` turns it off and `=1` on; unset takes `SIGN_IN_FIRST_DEFAULT`, which is true. Off, D-71
 * ("sign in after $20 of work") is the only rule, exactly as before. What it changes when on is in spend.ts
 * (`noteSignInFirst`, `spendGateState`, where D-71's $20 is retired) and in first run (onboarding-steps.ts).
 */

/** What the switch is when RELAY_SIGN_IN_FIRST does not say: on, since 24 Oct 2026 (D-81's amendment). */
export const SIGN_IN_FIRST_DEFAULT = true;

export const SIGN_IN_FIRST_ENV = "RELAY_SIGN_IN_FIRST";

/** Whether a new person signs in before anything else: RELAY_SIGN_IN_FIRST, else SIGN_IN_FIRST_DEFAULT. */
export function signInFirstEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const value = env[SIGN_IN_FIRST_ENV]?.trim().toLowerCase();
	if (value === "1" || value === "true" || value === "yes" || value === "on") return true;
	if (value === "0" || value === "false" || value === "no" || value === "off") return false;
	return SIGN_IN_FIRST_DEFAULT;
}
