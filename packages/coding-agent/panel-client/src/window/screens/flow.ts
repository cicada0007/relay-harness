/** The first run's order (D-82): sign in, connect an AI, about you, the idea. A step already done is passed over. */

import type { WindowState } from "../../../../src/panel/api-types.js";

/** Where Start goes from the welcome. */
export function afterWelcome(state: WindowState): string {
	return state.relay.signedIn ? afterSignIn(state) : "sign-in";
}

/** Where the first run goes once the person is signed in to Relay. */
export function afterSignIn(state: WindowState): string {
	return state.ai.connected ? "about" : "connect";
}

/** The step before About you, for Esc: the AI step only when it was shown. */
export function beforeAbout(state: WindowState): string {
	return state.ai.connected ? (state.relay.signedIn ? "welcome" : "sign-in") : "connect";
}

/** "Maya", for "You're in, Maya.": the account's GitHub name, or nothing. */
export function nameOf(state: WindowState): string | undefined {
	return state.relay.name;
}
