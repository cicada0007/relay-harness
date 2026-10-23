/** 1 · Welcome (D-82): "Hi, I'm Relay." in Relay's own face, and Start. */

import { h } from "../../dom.js";
import { go, type Screen } from "../screen.js";
import { frame, step } from "../shell.js";
import { button, column, eyebrow, lead, readState } from "../ui.js";
import { afterWelcome } from "./flow.js";

export function welcomeScreen(): Screen {
	return {
		title: "Welcome",
		async render() {
			const state = await readState();
			const start = button("Start", () => go(afterWelcome(state)), "primary", { "data-autofocus": "" });
			return frame({
				right: step("First run"),
				body: [
					column([
						eyebrow("Welcome to Relay"),
						h(
							"h1",
							{ class: "rw-h1 rw-h1-xl" },
							h("span", { class: "rw-line rw-pixel" }, "Hi, I'm Relay."),
							h("span", { class: "rw-line" }, "Let's build your idea."),
						),
						lead("Tell me what you want to make. I build it, test it, and keep working while you're away."),
						h(
							"div",
							{ class: "rw-actions rw-start" },
							start,
							h("span", { class: "rw-mono-caption" }, "About a minute. Four questions."),
						),
					]),
				],
				hint: "Press Enter or click Start. Press ? for help at any time.",
			});
		},
	};
}
