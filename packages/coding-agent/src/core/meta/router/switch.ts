/**
 * THE ROUTER THAT LEARNS (D-101): the switch.
 *
 * The meta-harness's router decides which arms work a task (one Relay attempt, or two at once, Relay and Claude Code
 * or two Relay attempts that go about it differently), records what every arm did, and once a week learns from those
 * records which arms win which tasks in this repository. It is built switched off, so nothing a person sees or pays for
 * changes until the founders turn it on.
 *
 * `RELAY_META_ROUTER=1` turns it on and `=0` off; unset takes `META_ROUTER_DEFAULT`, which is false. Off, the
 * meta-harness gets the plain stand-ins (one Relay arm, nothing recorded), nothing of it reads or writes a file, there
 * is no `relay router`, no weekly job in the background service and no note in the chat.
 */

/** What the switch is when RELAY_META_ROUTER does not say. Off until the founders turn it on. */
export const META_ROUTER_DEFAULT = false;

export const META_ROUTER_ENV = "RELAY_META_ROUTER";

/** Whether the router that learns is on: RELAY_META_ROUTER, else META_ROUTER_DEFAULT. */
export function metaRouterEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const value = env[META_ROUTER_ENV]?.trim().toLowerCase();
	if (value === "1" || value === "true" || value === "yes" || value === "on") return true;
	if (value === "0" || value === "false" || value === "no" || value === "off") return false;
	return META_ROUTER_DEFAULT;
}
