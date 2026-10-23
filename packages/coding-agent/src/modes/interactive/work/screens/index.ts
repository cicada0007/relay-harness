/** The terminal's screens by route (D-86), the window's route names. */

import type { WorkScreens } from "../work-view.js";
import { boardScreen } from "./board.js";
import {
	aboutScreen,
	connectScreen,
	ideaScreen,
	keyScreen,
	noAiScreen,
	signInScreen,
	welcomeScreen,
} from "./first-run.js";
import { homeScreen } from "./home.js";
import { morningScreen } from "./morning.js";
import { needsYouScreen } from "./needs-you.js";
import { planScreen } from "./plan.js";
import { setupScreen } from "./setup.js";

export const workScreens: WorkScreens = (route, params, context) => {
	switch (route) {
		case "welcome":
			return welcomeScreen(context);
		case "sign-in":
			return signInScreen(context);
		case "connect":
			return connectScreen(context);
		case "key":
			return keyScreen(context);
		case "no-ai":
			return noAiScreen(context);
		case "about":
		case "about-you":
			return aboutScreen(context);
		case "idea":
			return ideaScreen(context, params);
		case "setup":
			return setupScreen(context);
		case "plan":
			return planScreen(context);
		case "home":
			return homeScreen(context);
		case "board":
			return boardScreen(context);
		case "needs":
			return needsYouScreen(context, params);
		case "morning":
			return morningScreen(context);
	}
};
