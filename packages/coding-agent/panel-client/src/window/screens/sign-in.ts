/**
 * 2 · Sign in (D-82): GitHub, Google or Agent ID, through Relay's own device sign-in (the panel's `relay/sign-in`
 * route, `RelaySignIn`). The browser opens relayevals.com/device with the code filled in, the window shows the same
 * code to compare, and once relayevals.com links the machine the first run goes on by itself.
 *
 * The three rows start the same sign-in: relayevals.com's page is where the person picks how to sign in.
 */

import type { RelaySignInView, WindowState } from "../../../../src/panel/api-types.js";
import { api } from "../../api.js";
import { h, replace } from "../../dom.js";
import { go, type Screen } from "../screen.js";
import { frame, step } from "../shell.js";
import {
	actions,
	button,
	caption,
	column,
	done,
	eyebrow,
	heading,
	lead,
	list,
	openTab,
	outLink,
	problem,
	readState,
	row,
	tick,
} from "../ui.js";
import { afterSignIn } from "./flow.js";

const WAYS = [
	{ name: "GitHub", detail: "if you have a GitHub account" },
	{ name: "Google", detail: "use your Google account" },
	{ name: "Agent ID", detail: "if an AI agent is setting this up" },
] as const;

const POLL_MS = 1000;

export function signInScreen(): Screen {
	let timer: number | undefined;
	let state: WindowState | undefined;
	const status = h("div", { class: "rw-col", "aria-live": "polite" });

	const stop = () => {
		if (timer !== undefined) window.clearInterval(timer);
		timer = undefined;
	};

	const show = (view: RelaySignInView, tab?: ReturnType<typeof openTab>) => {
		if (view.phase === "waiting" && view.userCode) {
			const url = view.verificationUriComplete ?? view.verificationUri;
			if (url && tab && !tab.blocked) tab.go(url);
			replace(
				status,
				h(
					"div",
					{ class: "rw-card" },
					state?.machine
						? h("div", { class: "rw-card-row" }, h("span", {}, "Signing in"), h("span", {}, state.machine))
						: null,
					h(
						"div",
						{ class: "rw-card-row" },
						h("span", {}, "Code"),
						h("span", { class: "rw-code" }, view.userCode),
					),
				),
				caption(
					`The browser shows the code ${view.userCode}. It should match this one. Relay never sees your password.`,
				),
				url ? actions(outLink(url, "Open the sign-in page again")) : null,
			);
			return;
		}
		if (view.phase === "starting") {
			replace(status, caption("Asking relayevals.com for a code…"));
			return;
		}
		if (view.phase === "linked") {
			stop();
			replace(status, done(tick(), ` You're in${view.account ? `, ${view.account}` : ""}.`));
			void readState().then((next) => go(afterSignIn(next)));
			return;
		}
		if (view.phase === "failed") {
			stop();
			tab?.close();
			replace(
				status,
				problem(view.message ?? "The sign-in didn't finish."),
				actions(button("Try again", () => start(), "primary")),
			);
		}
	};

	const follow = () => {
		stop();
		timer = window.setInterval(() => {
			void api
				.get<RelaySignInView>("relay/sign-in")
				.then((view) => show(view))
				.catch((error: Error) => {
					stop();
					replace(status, problem(error.message));
				});
		}, POLL_MS);
	};

	const start = () => {
		// The tab opens from the click itself, so the browser lets it; it goes to the sign-in page once there is a code.
		const tab = openTab();
		void api
			.post<RelaySignInView>("relay/sign-in")
			.then(async (view) => {
				show(view, tab);
				if (view.phase === "starting" || view.phase === "waiting") {
					// The first poll that has the code sends the opened tab there.
					const first = await waitForCode();
					show(first, tab);
					follow();
				}
			})
			.catch((error: Error) => {
				tab.close();
				replace(status, problem(error.message));
			});
	};

	const waitForCode = async (): Promise<RelaySignInView> => {
		for (let tries = 0; tries < 30; tries++) {
			const view = await api.get<RelaySignInView>("relay/sign-in");
			if (view.phase !== "starting") return view;
			await new Promise((resolve) => window.setTimeout(resolve, 300));
		}
		return api.get<RelaySignInView>("relay/sign-in");
	};

	return {
		title: "Sign in",
		back: "welcome",
		async render() {
			state = await readState();
			const current = await api.get<RelaySignInView>("relay/sign-in");
			const body = [
				column([
					eyebrow("Sign in"),
					heading("First, who are you?"),
					lead("Pick how you'd like to sign in. Your browser opens, then you come straight back here."),
					h(
						"div",
						{ class: "rw-gap" },
						list(
							"How to sign in",
							WAYS.map((way, index) =>
								row({
									name: way.name,
									detail: way.detail,
									go: "Continue →",
									autofocus: index === 0,
									onClick: start,
								}),
							),
						),
					),
					status,
				]),
			];
			const element = frame({
				right: step("Step 1 of 4"),
				body,
				hint: "↑ ↓ to choose · Enter to continue · Esc to go back",
			});
			if (state.relay.signedIn) {
				replace(status, done(tick(), ` You're signed in${state.relay.name ? ` as ${state.relay.name}` : ""}.`));
				status.appendChild(actions(button("Continue", () => go(afterSignIn(state as WindowState)), "primary")));
			} else if (current.phase === "waiting") {
				show(current);
				follow();
			}
			return element;
		},
		dispose: stop,
	};
}
