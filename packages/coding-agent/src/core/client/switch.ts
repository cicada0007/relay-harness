/**
 * THE CLIENT MODEL (D-96): the switch.
 *
 * Relay keeps a model of the person it works for and of each of their projects: what they prefer, what they are after,
 * the rules they set and what they reject, each fact with where it came from. It gives the strongest of them to its
 * plans and chats, and shows all of them with `relay me`, `/me` and the panel's Learning page. It is built switched
 * off, so nothing a person sees changes until the founders turn it on.
 *
 * `RELAY_CLIENT_MODEL=1` turns it on and `=0` off; unset takes `CLIENT_MODEL_DEFAULT`, which is false. Off, nothing of
 * it reads or writes a file, no prompt changes, and there is no `relay me` or `/me`.
 */

/** What the switch is when RELAY_CLIENT_MODEL does not say. Off until the founders turn it on. */
export const CLIENT_MODEL_DEFAULT = false;

export const CLIENT_MODEL_ENV = "RELAY_CLIENT_MODEL";

/** Whether Relay keeps and uses its model of the person: RELAY_CLIENT_MODEL, else CLIENT_MODEL_DEFAULT. */
export function clientModelEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const value = env[CLIENT_MODEL_ENV]?.trim().toLowerCase();
	if (value === "1" || value === "true" || value === "yes" || value === "on") return true;
	if (value === "0" || value === "false" || value === "no" || value === "off") return false;
	return CLIENT_MODEL_DEFAULT;
}
