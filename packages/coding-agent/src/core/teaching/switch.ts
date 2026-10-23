/**
 * TEACHING (D-94): the switch.
 *
 * Teaching is how a lesson proven on many machines can become a base skill every Relay gets: a person may share the
 * lessons that passed here (`share.ts`), Central groups what many machines shared into skill candidates (relay-bench
 * `teaching/`), and any agent can load a skill pack (`skill-pack.ts`, `relay skills pack`).
 *
 * It is built switched off. With it off there is no "Share what Relay learned" line on the Learning page, its routes
 * answer 404, there is no `relay skills` command, and nothing of it reads, writes or sends anything.
 *
 * `RELAY_TEACHING=1` turns it on and `=0` off; unset takes `TEACHING_DEFAULT`, which is false. With it on, sharing is
 * still the person's choice, and that choice is off until they make it.
 */

/** What the switch is when RELAY_TEACHING does not say. Off until the founders turn it on. */
export const TEACHING_DEFAULT = false;

export const TEACHING_ENV = "RELAY_TEACHING";

/** Whether teaching exists in this process: RELAY_TEACHING, else TEACHING_DEFAULT. */
export function teachingEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const value = env[TEACHING_ENV]?.trim().toLowerCase();
	if (value === "1" || value === "true" || value === "yes" || value === "on") return true;
	if (value === "0" || value === "false" || value === "no" || value === "off") return false;
	return TEACHING_DEFAULT;
}
