/**
 * THE ROUTER THAT LEARNS (D-101): the switch.
 *
 * The meta-harness's router decides which arms work a task (one Relay attempt, or two at once, Relay and Claude Code
 * or two Relay attempts that go about it differently), records what every arm did, and once a week learns from those
 * records which arms win which tasks in this repository. It was built switched off; since 30 Oct 2026 it is on with
 * the meta-harness, which is on unless `RELAY_META=0` (decision 10, D-103's amendment).
 *
 * `RELAY_META_ROUTER=1` turns it on and `=0` off; unset, it is on while the meta-harness is (on unless `RELAY_META=0`, the one
 * switch, D-103), else `META_ROUTER_DEFAULT`, which is false. Off, the
 * meta-harness gets the plain stand-ins (one Relay arm, nothing recorded), nothing of it reads or writes a file, there
 * is no `relay router`, no weekly job in the background service and no note in the chat, the Relay window or the panel.
 */

import { metaPartEnabled } from "../switch.js";

/** What the switch is when RELAY_META_ROUTER does not say. On with the meta-harness; this is only for `RELAY_META=0`. */
export const META_ROUTER_DEFAULT = false;

export const META_ROUTER_ENV = "RELAY_META_ROUTER";

/** Whether the router that learns is on: RELAY_META_ROUTER, else RELAY_META, else META_ROUTER_DEFAULT (D-103). */
export function metaRouterEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return metaPartEnabled(META_ROUTER_ENV, META_ROUTER_DEFAULT, env);
}
