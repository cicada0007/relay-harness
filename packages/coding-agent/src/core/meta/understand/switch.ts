/**
 * UNDERSTAND (D-100): the switch.
 *
 * Understand is the meta-harness's first part: what kind of task it is, how hard, and whether the repository's own
 * checks run in a clean machine. It is built switched off. With it off, no task is sized, no clean machine is started,
 * nothing is written beside the queue, and there is no `relay queue runnable`.
 *
 * `RELAY_META_UNDERSTAND=1` turns it on and `=0` off; unset takes `UNDERSTAND_DEFAULT`, which is false.
 */

/** What the switch is when RELAY_META_UNDERSTAND does not say. Off until the founders turn it on. */
export const UNDERSTAND_DEFAULT = false;

export const UNDERSTAND_ENV = "RELAY_META_UNDERSTAND";

/** Whether Understand runs: RELAY_META_UNDERSTAND, else UNDERSTAND_DEFAULT. */
export function understandEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const value = env[UNDERSTAND_ENV]?.trim().toLowerCase();
	if (value === "1" || value === "true" || value === "yes" || value === "on") return true;
	if (value === "0" || value === "false" || value === "no" || value === "off") return false;
	return UNDERSTAND_DEFAULT;
}
