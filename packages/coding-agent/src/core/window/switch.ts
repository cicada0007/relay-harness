/**
 * THE RELAY WINDOW (D-82): the switch.
 *
 * The founders' decision of 23 Oct 2026: typing `relay` opens a Relay window when there is a screen, and stays in the
 * terminal over SSH or on a machine without one. It is built switched off, so nothing changes for anyone until the
 * founders turn it on.
 *
 * `RELAY_WINDOW=1` turns it on and `=0` off; unset takes `WINDOW_DEFAULT`, which is false. Off, typing `relay` opens the
 * terminal exactly as before, and the panel serves none of the window's pages or routes. What it changes when on is the
 * launcher (`cli/window-launch.ts`) and the window's pages and routes in the panel (`panel/window-*.ts`).
 */

/** What the switch is when RELAY_WINDOW does not say. Off until the founders turn it on. */
export const WINDOW_DEFAULT = false;

export const WINDOW_ENV = "RELAY_WINDOW";

/** Whether typing `relay` may open the Relay window: RELAY_WINDOW, else WINDOW_DEFAULT. */
export function windowEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const value = env[WINDOW_ENV]?.trim().toLowerCase();
	if (value === "1" || value === "true" || value === "yes" || value === "on") return true;
	if (value === "0" || value === "false" || value === "no" || value === "off") return false;
	return WINDOW_DEFAULT;
}
