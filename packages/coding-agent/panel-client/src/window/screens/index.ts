/** The window's routes: which screen each `#/<name>` draws (D-82). */

import { entryRoute } from "../../../../src/core/window/first-run.js";
import type { Screen } from "../screen.js";
import { readState } from "../ui.js";
import { aboutScreen, aboutYouScreen, ideaScreen } from "./about.js";
import { connectScreen, keyScreen, noAiScreen } from "./connect.js";
import { homeScreen } from "./home.js";
import { planScreen } from "./plan.js";
import { setupScreen } from "./setup.js";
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
		case "setup":
			return setupScreen();
		case "plan":
			return planScreen();
		case "home":
			return homeScreen();
		default:
			return entryScreen();
	}
}

/**
 * Where the window opens: Home once the first run has set a project up, the setup once the idea is told, else the first
 * run (`entryRoute`, which the terminal's first run uses too).
 */
async function entryScreen(): Promise<Screen> {
	const state = await readState().catch(() => undefined);
	const route = state ? entryRoute(state) : "welcome";
	if (route === "home") return homeScreen();
	if (route === "setup") return setupScreen();
	return welcomeScreen();
}
