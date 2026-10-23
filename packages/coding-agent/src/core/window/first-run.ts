/**
 * THE FIRST RUN (D-82, D-83), as the Relay window and the terminal (D-86) both walk it: its order, and the words of its
 * screens. Welcome, sign in to Relay, connect an AI, about you, the idea, Relay sets itself up, the first plan, then
 * Home. A step already done is passed over.
 *
 * The window's screens are in `panel-client/src/window/screens/`, the terminal's in `modes/interactive/work/screens/`.
 * The order is one set of functions here, which both call. The words are the window's, as drawn on the founders'
 * "Relay First Run" canvas; the terminal draws them from here, and a test holds the window's page to every one of them
 * (`test/work-view.test.ts`), so the two cannot drift apart. The few sentences where the window speaks of itself ("You
 * can close this window") have the terminal's own words beside them, in `TERMINAL_WORDS`.
 *
 * No imports but types, so the window's page uses it too.
 */

import type { PanelSetup, WindowState } from "../../panel/api-types.js";

/** The screens of the first run and after it, by the window's route names. */
export type FirstRunRoute =
	| "welcome"
	| "sign-in"
	| "connect"
	| "key"
	| "no-ai"
	| "about"
	| "idea"
	| "setup"
	| "plan"
	| "home";

/** Where Start goes from the welcome. */
export function afterWelcome(state: Pick<WindowState, "relay" | "ai">): FirstRunRoute {
	return state.relay.signedIn ? afterSignIn(state) : "sign-in";
}

/** Where the first run goes once the person is signed in to Relay. */
export function afterSignIn(state: Pick<WindowState, "ai">): FirstRunRoute {
	return state.ai.connected ? "about" : "connect";
}

/** The step before About you, for Esc: the AI step only when it was shown. */
export function beforeAbout(state: Pick<WindowState, "relay" | "ai">): FirstRunRoute {
	return state.ai.connected ? (state.relay.signedIn ? "welcome" : "sign-in") : "connect";
}

/**
 * Where Relay opens: Home once the first run has set a project up, the setup once the idea is told, else the first
 * run's welcome.
 */
export function entryRoute(state: Pick<WindowState, "aboutYou">): FirstRunRoute {
	if (state.aboutYou.project) return "home";
	if (state.aboutYou.idea && state.aboutYou.have) return "setup";
	return "welcome";
}

/** The panel's API, as the window's page and the terminal's screens both ask it. */
export interface FirstRunApi {
	get<T>(path: string): Promise<T>;
	post<T>(path: string, body?: Record<string, unknown>): Promise<T>;
}

/** Sets the default model to the one Relay recommends when none is set yet, so the next steps have one to use. */
export async function chooseModelIfNone(api: FirstRunApi): Promise<string | undefined> {
	const setup = await api.get<PanelSetup>("setup");
	if (setup.defaultModel) return setup.defaultModel;
	const first = setup.recommendedModels[0];
	if (!first) return undefined;
	const chosen = await api.post<PanelSetup>("setup/model", { model: `${first.provider}/${first.id}` });
	return chosen.defaultModel;
}

/** "Maya", for "You're in, Maya.": the account's GitHub name, or nothing. */
export function nameOf(state: Pick<WindowState, "relay">): string | undefined {
	return state.relay.name;
}

/** The step of four each question is, as the header says it. */
export const FIRST_RUN_STEPS = {
	welcome: "First run",
	signIn: "Step 1 of 4",
	connect: "Step 2 of 4",
	about: "Step 3 of 4",
	idea: "Step 4 of 4",
	setup: "Ready to set up",
	aboutYou: "About you",
} as const;

/** The first run's words, screen by screen, as the window says them. */
export const FIRST_RUN_WORDS = {
	welcome: {
		eyebrow: "Welcome to Relay",
		hello: "Hi, I'm Relay.",
		promise: "Let's build your idea.",
		lead: "Tell me what you want to make. I build it, test it, and keep working while you're away.",
		start: "Start",
		length: "About a minute. Four questions.",
	},
	signIn: {
		eyebrow: "Sign in",
		heading: "First, who are you?",
		lead: "Pick how you'd like to sign in. Your browser opens, then you come straight back here.",
		ways: [
			{ name: "GitHub", detail: "if you have a GitHub account" },
			{ name: "Google", detail: "use your Google account" },
			{ name: "Agent ID", detail: "if an AI agent is setting this up" },
		],
		go: "Continue →",
		signingIn: "Signing in",
		code: "Code",
		asking: "Asking relayevals.com for a code…",
		didNotFinish: "The sign-in didn't finish.",
		tryAgain: "Try again",
		continue: "Continue",
	},
	connect: {
		eyebrow: "Your AI",
		heading: "Now pick the AI that does the thinking.",
		lead: "Relay uses it to plan, write and check your work.",
		subscriptions: [
			{ id: "claude-plan", name: "Claude", detail: "your Claude Pro or Max plan" },
			{ id: "openai-codex", name: "ChatGPT", detail: "your ChatGPT Plus or Pro plan" },
			{ id: "github-copilot", name: "GitHub Copilot", detail: "your Copilot plan" },
		],
		key: { name: "A key", detail: "from Anthropic, OpenAI, Google and others" },
		none: { name: "I don't have one", detail: "see the easiest way to get one" },
		connectGo: "Connect →",
		addGo: "Add →",
		showGo: "Show me →",
		useIt: "Use it",
		skips: "If one is already set up on this computer, Relay uses it and skips this step.",
	},
	key: {
		eyebrow: "A key",
		heading: "Add your key.",
		lead: "It bills your account with that company. Relay keeps it on this computer and never shows it again.",
		label: "The key",
		placeholder: "Paste the key",
		add: "Add the key",
		goOn: "Go on anyway",
	},
	noAi: {
		heading: "The easiest way to get one.",
		lead: "Relay works with an AI plan you may already pay for. If you have none, any of these works:",
		plans: [
			{ name: "ChatGPT Plus", url: "https://chatgpt.com", site: "chatgpt.com" },
			{ name: "Claude Pro", url: "https://claude.ai", site: "claude.ai" },
			{
				name: "GitHub Copilot",
				url: "https://github.com/features/copilot",
				site: "github.com/features/copilot",
			},
		],
		after: "Sign up on its site, then come back and pick it here. Relay never bills you for the AI.",
		back: "Back to the list",
	},
	about: {
		eyebrow: "About you",
		heading: "What would you like to do?",
		lead: "This helps Relay set itself up for you. You can change it any time.",
		yours: "✓ your answer",
	},
	idea: {
		eyebrow: "Your idea",
		heading: "Tell me your idea, in your own words.",
		lead: "Don't worry about how. That's my job.",
		placeholder: "A booking page for my yoga classes. Students pick a time, pay, and get a reminder.",
		heard: "What I heard",
		question: "Do you have any of it already?",
		fresh: "No, start fresh",
		github: "Yes, it's on GitHub",
		folder: "Yes, in a folder here",
		githubLabel: "Which repository on GitHub",
		githubPlaceholder: "owner/name, or its address on github.com",
		folderLabel: "Which folder on this computer",
		folderPlaceholder: "/Users/you/my-project",
	},
	setup: {
		eyebrow: "The expert setup, done for you",
		setItUp: "Set it up",
		details: "Show me the details",
		settingUp: "Setting it up…",
		didNotFinish: "Setup didn't finish.",
		/** What each line is under the plain words, for "Show me the details". */
		detailOf: {
			home: "a folder on this computer saved with git, or your repository copied with git",
			versions: "git: every task works on a branch of its own, and nothing is merged without you",
			memory:
				"a block in AGENTS.md (or CLAUDE.md), the file Relay reads at the start of every session and when it plans",
			checks:
				"Relay's setup works out how to install, test, lint and build the project and writes .relay/blueprint.yaml",
			limit: "the per-task and per-day ceilings in ~/.relay/agent/policies.json, which every run is held to",
		},
	},
	plan: {
		eyebrow: "Your first plan",
		making: "Making a plan for the first version…",
		planner: "Relay's planner reads your words and the project, then splits the work into steps.",
		heading: "Here's my plan for the first version.",
		noSteps: "The planner made no steps from these words. Change the plan, and say a little more.",
		/** A new project's first step is Relay's own (D-84). */
		setUpFirst:
			"Step 1 sets the project up so I can test every change: a simple way to build your idea, its first files, and a test that passes. If it needs anything from the internet, I'll say so.",
		checksAfter: "After that, I check every step with the project's own tests before it counts.",
		start: "Start",
		startIt: "Start it",
		change: "Change the plan",
		tellMe: "Or tell me anything",
		ownWords: "In your own words",
		couldNot: "The planner couldn't make a plan.",
		dailyEyebrow: "Your first plan · daily coding",
		nothing: "I found nothing to suggest yet.",
		yourWay:
			"I'll work the way your repository does: its own checks, a branch per task, and a pull request when GitHub lets me open one.",
	},
} as const;

/** "You're in, maya." once the sign-in links the machine. */
export function youreIn(name: string | undefined): string {
	return `You're in${name ? `, ${name}` : ""}.`;
}

/** "You're signed in as maya." when the sign-in step finds the machine signed in already. */
export function signedInAs(name: string | undefined): string {
	return `You're signed in${name ? ` as ${name}` : ""}.`;
}

/** Under the code: what the person compares it with. */
export function codeCaption(code: string): string {
	return `The browser shows the code ${code}. It should match this one. Relay never sees your password.`;
}

/** The link to the sign-in page, once more. */
export const OPEN_SIGN_IN_AGAIN = "Open the sign-in page again";

/** "Claude connected. Choosing the model Relay uses…" */
export function connectedChoosing(name: string): string {
	return `${name} connected. Choosing the model Relay uses…`;
}

/** "Claude is already set up on this computer." */
export function alreadySetUp(names: readonly string[]): string {
	return `${names.join(", ") || "An AI"} is already set up on this computer.`;
}

/** "Testing the Anthropic key…" */
export function testingKey(name: string): string {
	return `Testing the ${name} key…`;
}

/** "The Anthropic key works." */
export function keyWorks(name: string): string {
	return `The ${name} key works.`;
}

/** What a saved key whose test did not answer says. */
export function keyNoAnswer(summary: string): string {
	return `The key is saved, but its test didn't answer: ${summary}`;
}

/** "Added to the plan: Send a reminder the day before" */
export function addedToPlan(title: string): string {
	return `Added to the plan: ${title}`;
}

/** "Here's what I'll set up for a booking page for my yoga classes." */
export function setupHeading(name: string): string {
	return `Here's what I'll set up for ${name.charAt(0).toLowerCase()}${name.slice(1)}.`;
}

/** "I'll check every step with `npm run test` before it counts." */
export function planChecksLine(checks: readonly string[]): string {
	return `I'll check every step with ${checks.join(", then ")} before it counts.`;
}

/** "Here's what I'd do first in notes." */
export function dailyHeading(name: string): string {
	return `Here's what I'd do first in ${name}.`;
}

/** "Do it", or "Do all 3". */
export function doAll(count: number): string {
	return `Do ${count === 1 ? "it" : `all ${count}`}`;
}

/** "✓ Set up: a home for it, every version saved, a memory and checks", from setup's own lines that were done. */
export function setUpWords(titles: readonly string[]): string | undefined {
	const made = titles.map((title) => title.toLowerCase());
	if (made.length === 0) return undefined;
	return made.length === 1 ? made[0] : `${made.slice(0, -1).join(", ")} and ${made.at(-1)}`;
}

/**
 * The terminal's own words where the window speaks of itself: a run on Free lives as long as the `relay` that started
 * it (D-64), and in the terminal that is this one.
 */
export const TERMINAL_WORDS = {
	freeRun:
		"On Free, Relay works on this while it's open in this terminal. Leaving Relay stops the work and puts it back in line.",
	keepGoing: "I keep going while you chat or look around, and Home shows each step as it's done.",
	pickOne: "Or pick one to do just that one.",
	openPage: "Open this page to sign in, on any computer or phone:",
	noBrowser: "There's no browser here, so open the page on any computer or phone.",
	/** The sign-in's lead where no browser opens here: the window's says "Your browser opens". */
	signInLead:
		"Pick how you'd like to sign in. Relay shows a page and a code: open the page on any computer or phone, then come straight back here.",
} as const;
