/** The window's routes: which screen each `#/<name>` draws (D-82). */

import type { Screen } from "../screen.js";
import { readState } from "../ui.js";
import { aboutScreen, aboutYouScreen, ideaScreen } from "./about.js";
import { connectScreen, keyScreen, noAiScreen } from "./connect.js";
import { signInScreen } from "./sign-in.js";
import { welcomeScreen } from "./welcome.js";

export async function routes(name: string, params: URLSearchParams): Promise<Screen> {
	switch (name) {
		case "welcome":
			return welcomeScreen();
		case "sign-in":
			return signInScreen();
		case "connect":
			return connectScreen();
		case "key":
			return keyScreen();
		case "no-ai":
			return noAiScreen();
		case "about":
			return aboutScreen(params);
		case "idea":
			return ideaScreen(params);
		case "about-you":
			return aboutYouScreen();
		default:
			return entryScreen();
	}
}

/** Where the window opens: the first run, or what the person told Relay once they have told it their idea. */
async function entryScreen(): Promise<Screen> {
	const state = await readState().catch(() => undefined);
	if (state?.aboutYou.idea) return aboutYouScreen();
	return welcomeScreen();
}
