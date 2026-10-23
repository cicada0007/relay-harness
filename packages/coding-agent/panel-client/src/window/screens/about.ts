/**
 * 4 · About you, 5 · Your idea, and the About you page (D-82). The answers go to the person's own About you record
 * (`PUT /api/window/about-you`), which Relay's self record shows as its `aboutYou` part. The About you page shows each
 * answer with where it came from and when, and every one can be changed there.
 */

import { whatIHeard } from "../../../../src/core/self/heard.js";
import type { SelfAboutYou, WindowState } from "../../../../src/panel/api-types.js";
import { api } from "../../api.js";
import { h, onEnter, replace } from "../../dom.js";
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
	problem,
	readState,
	row,
	sourced,
	tick,
} from "../ui.js";
import { beforeAbout } from "./flow.js";

/** The four goals, in the screen's order and words (core/self/about-you.ts keeps the same). */
const GOALS = [
	{ value: "build", name: "Build my idea", detail: "an app, a website or a tool" },
	{ value: "improve", name: "Improve what I have", detail: "something that already exists" },
	{ value: "daily", name: "Help with my daily code", detail: "I write code most days" },
	{ value: "learn", name: "Learn to build", detail: "show me how, one step at a time" },
] as const;

/** Where the first run goes after the idea: Relay sets itself up. */
export const AFTER_IDEA = "setup";

function saveAboutYou(change: Record<string, unknown>): Promise<SelfAboutYou> {
	return api.put<SelfAboutYou>("window/about-you", change);
}

function soFar(state: WindowState): HTMLElement | null {
	const parts = [
		state.relay.signedIn ? [tick(), ` ${state.relay.name ?? "Signed in"}`] : null,
		state.ai.connected ? [tick(), ` ${state.ai.names[0] ?? "Your AI"} connected`] : null,
	].filter((part) => part !== null);
	if (parts.length === 0) return null;
	return done(parts.flatMap((part, index) => (index === 0 ? part : ["   ", ...part])));
}

export function aboutScreen(params: URLSearchParams): Screen {
	const changing = params.get("from") === "about-you";
	let back = changing ? "about-you" : "connect";
	return {
		title: "About you",
		get back() {
			return back;
		},
		async render() {
			const state = await readState();
			if (!changing) back = beforeAbout(state);
			const status = h("div", { class: "rw-col", "aria-live": "polite" });
			const current = state.aboutYou.goal?.value;
			const choose = (value: string) => {
				void saveAboutYou({ goal: value, ...(changing ? { from: "about-you" } : {}) })
					.then(() => go(changing ? "about-you" : "idea"))
					.catch((error: Error) => replace(status, problem(error.message)));
			};
			const rows = GOALS.map((goal, index) =>
				row({
					name: goal.name,
					detail: goal.detail,
					go: current === goal.value ? "✓ your answer" : "→",
					label: `${goal.name}: ${goal.detail}${current === goal.value ? " (your answer)" : ""}`,
					autofocus: current ? current === goal.value : index === 0,
					wide: true,
					onClick: () => choose(goal.value),
				}),
			);
			return frame({
				right: step(changing ? "About you" : "Step 3 of 4"),
				tight: true,
				body: [
					column([
						changing ? null : soFar(state),
						eyebrow("About you"),
						heading("What would you like to do?"),
						lead("This helps Relay set itself up for you. You can change it any time."),
						h("div", { class: "rw-gap" }, list("What you'd like to do", rows)),
						status,
					]),
				],
				hint: "↑ ↓ to choose · Enter to continue · Esc to go back",
			});
		},
	};
}

export function ideaScreen(params: URLSearchParams): Screen {
	const changing = params.get("from") === "about-you";
	// From the plan, a changed idea goes straight back to be planned again.
	const replanning = params.get("from") === "plan";
	let firstChoice: HTMLButtonElement | undefined;
	return {
		title: "Your idea",
		back: changing ? "about-you" : replanning ? "plan" : "about",
		async render() {
			const state = await readState();
			const status = h("div", { class: "rw-col", "aria-live": "polite" });
			const words = h("textarea", {
				id: "idea",
				class: "rw-field",
				rows: "3",
				"data-autofocus": "",
				placeholder: "A booking page for my yoga classes. Students pick a time, pay, and get a reminder.",
				"aria-describedby": "rw-heard",
			}) as HTMLTextAreaElement;
			words.value = state.aboutYou.idea?.words ?? "";
			const heard = h("div", { class: "rw-col rw-heard", id: "rw-heard", "aria-live": "polite" });
			const drawHeard = () => replace(heard, ...heardLines(words.value));
			words.addEventListener("input", drawHeard);
			drawHeard();

			const where = h("div", { class: "rw-col" });
			const have = state.aboutYou.have;
			const send = (change: Record<string, unknown>) => {
				void saveAboutYou({ idea: words.value, ...change, ...(changing ? { from: "about-you" } : {}) })
					.then(() => go(changing ? "about-you" : replanning ? "plan" : AFTER_IDEA))
					.catch((error: Error) => replace(status, problem(error.message)));
			};
			const ask = (kind: "github" | "folder") => {
				const field = h("input", {
					type: "text",
					id: "rw-where",
					class: "rw-field rw-field-line",
					autocomplete: "off",
					spellcheck: "false",
					placeholder: kind === "github" ? "owner/name, or its address on github.com" : "/Users/you/my-project",
				}) as HTMLInputElement;
				field.value =
					kind === "github"
						? (have?.github ?? "")
						: (have?.folder ?? state.here.repository?.path ?? state.here.path ?? "");
				const go = () => send({ have: kind, [kind]: field.value });
				onEnter(field, go);
				replace(
					where,
					h(
						"label",
						{ class: "rw-label", for: "rw-where" },
						kind === "github" ? "Which repository on GitHub" : "Which folder on this computer",
					),
					field,
					actions(button("Continue", go, "primary")),
				);
				field.focus();
			};
			const fresh = button("No, start fresh", () => send({ have: "fresh" }), "primary", { "data-choice": "" });
			firstChoice = fresh;
			return frame({
				right: step(changing ? "About you" : "Step 4 of 4"),
				tight: true,
				body: [
					column([
						eyebrow("Your idea"),
						h("label", { for: "idea", class: "rw-h1" }, "Tell me your idea, in your own words."),
						lead("Don't worry about how. That's my job."),
						words,
						heard,
						h("p", { class: "rw-question" }, "Do you have any of it already?"),
						actions(
							fresh,
							button("Yes, it's on GitHub", () => ask("github"), "ghost", { "data-choice": "" }),
							button("Yes, in a folder here", () => ask("folder"), "ghost", { "data-choice": "" }),
						),
						where,
						status,
					]),
				],
				hint: "Enter to continue · Esc to go back",
			});
		},
		onKey(event) {
			// Enter in the idea's box goes on to the question under it (Shift+Enter is a new line), as the hint says.
			const target = event.target as HTMLElement | null;
			if (event.key === "Enter" && !event.shiftKey && target?.tagName === "TEXTAREA") {
				event.preventDefault();
				firstChoice?.focus();
				return true;
			}
			return false;
		},
	};
}

/** "What I heard": the person's sentences, said back to them, with the record's own reading (core/self/heard.ts). */
export function heardLines(text: string): HTMLElement[] {
	const parts = whatIHeard(text);
	if (parts.length === 0) return [];
	return [eyebrow("What I heard"), ...parts.map((part) => h("p", { class: "rw-heard-line" }, tick(), "  ", part))];
}

/** The About you page: every answer, where it came from and when, and a way to change each. */
export function aboutYouScreen(): Screen {
	return {
		title: "About you",
		back: "",
		async render() {
			const state = await readState();
			const about = state.aboutYou;
			const status = h("div", { class: "rw-col", "aria-live": "polite" });
			const nameField = h("input", {
				type: "text",
				id: "rw-name",
				class: "rw-field rw-field-line",
				autocomplete: "off",
			}) as HTMLInputElement;
			nameField.value = about.name?.value ?? "";
			const saveName = () => {
				void api
					.put<SelfAboutYou>("window/about-you", { name: nameField.value, from: "about-you" })
					.then(() => replace(status, done(tick(), " Saved.")))
					.catch((error: Error) => replace(status, problem(error.message)));
			};
			onEnter(nameField, saveName);
			const answer = (label: string, value: string | undefined, from: string | undefined, change: () => void) =>
				h(
					"div",
					{ class: "rw-answer" },
					h(
						"div",
						{ class: "rw-answer-head" },
						h("span", { class: "rw-label" }, label),
						button("Change", change, "ghost", {
							class: "rw-btn rw-btn-ghost rw-btn-small",
							"data-choice": "",
							"aria-label": `Change ${label.toLowerCase()}`,
						}),
					),
					h("p", { class: value ? "rw-answer-value" : "rw-answer-value rw-open" }, value ?? "Not answered yet."),
					from ? caption(from) : null,
				);
			const haveWords = about.have
				? about.have.value === "fresh"
					? "Nothing yet: start fresh"
					: about.have.value === "github"
						? `On GitHub: ${about.have.github ?? ""}`
						: `In a folder here: ${about.have.folder ?? ""}`
				: undefined;
			return frame({
				right: step("About you"),
				tight: true,
				body: [
					column(
						[
							eyebrow("About you"),
							heading("What Relay knows about you."),
							lead("Everything you told Relay is here, with where it came from. Change anything."),
							h(
								"div",
								{ class: "rw-answers" },
								answer(
									"What you'd like to do",
									about.goal?.words,
									about.goal ? sourced(about.goal) : undefined,
									() => go("about?from=about-you"),
								),
								answer("Your idea", about.idea?.words, about.idea ? sourced(about.idea) : undefined, () =>
									go("idea?from=about-you"),
								),
								about.idea && about.idea.heard.length > 0
									? h("div", { class: "rw-col rw-heard" }, ...heardLines(about.idea.words))
									: null,
								answer("What you have of it", haveWords, about.have ? sourced(about.have) : undefined, () =>
									go("idea?from=about-you"),
								),
								h(
									"div",
									{ class: "rw-answer" },
									h("label", { class: "rw-label", for: "rw-name" }, "What you call it"),
									nameField,
									about.name ? caption(sourced(about.name)) : null,
									actions(button("Save the name", saveName)),
								),
								about.project
									? h(
											"div",
											{ class: "rw-answer" },
											h("span", { class: "rw-label" }, "Its project"),
											h("p", { class: "rw-answer-value rw-code" }, about.project.path),
											caption(sourced(about.project)),
										)
									: null,
							),
							status,
							caption(`Relay keeps this on this computer only, in ${about.source}.`),
							about.project ? actions(button("Back to Home", () => go("home"), "primary")) : null,
						],
						true,
					),
				],
				hint: "Tab to move · Enter to change · Esc to go back",
			});
		},
	};
}
