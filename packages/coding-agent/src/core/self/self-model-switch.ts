/**
 * THE SELF MODEL (D-91): the switch.
 *
 * Relay knows what it is (relay.arch), how well it does each kind of task here, measured from this computer's queues,
 * and what it cannot measure yet. It is built switched off, so nothing a person sees changes until the founders turn it
 * on: with it off, the self record (D-77) is as it was, `relay queue plan` prints what it printed, and there is no
 * `relay arch` command.
 *
 * `RELAY_SELF_MODEL=1` turns it on and `=0` off; unset takes `SELF_MODEL_DEFAULT`, which is false. relay.arch itself,
 * its generator and its checker do not depend on the switch: the code reads relay.arch either way.
 */

/** What the switch is when RELAY_SELF_MODEL does not say. Off until the founders turn it on. */
export const SELF_MODEL_DEFAULT = false;

export const SELF_MODEL_ENV = "RELAY_SELF_MODEL";

/** Whether the self model shows: RELAY_SELF_MODEL, else SELF_MODEL_DEFAULT. */
export function selfModelEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const value = env[SELF_MODEL_ENV]?.trim().toLowerCase();
	if (value === "1" || value === "true" || value === "yes" || value === "on") return true;
	if (value === "0" || value === "false" || value === "no" || value === "off") return false;
	return SELF_MODEL_DEFAULT;
}
