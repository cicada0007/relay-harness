/** The window's routes: which screen each `#/<name>` draws. */

import { h } from "../../dom.js";
import type { Screen } from "../screen.js";
import { frame, step } from "../shell.js";

export async function routes(_name: string, _params: URLSearchParams): Promise<Screen> {
	return openScreen();
}

/** The window's frame, before its screens: says Relay is open here. */
function openScreen(): Screen {
	return {
		title: "",
		render: () =>
			frame({
				right: step("Relay"),
				body: [
					h(
						"div",
						{ class: "rw-col" },
						h("p", { class: "rw-eyebrow" }, "Relay"),
						h("h1", { class: "rw-h1 rw-h1-xl" }, h("span", { class: "rw-line rw-pixel" }, "Hi, I'm Relay.")),
						h("p", { class: "rw-lead" }, "Relay is open in this window."),
					),
				],
				hint: "Press ? for the keys at any time.",
			}),
	};
}
