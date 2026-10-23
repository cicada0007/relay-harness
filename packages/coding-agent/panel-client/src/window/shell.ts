/**
 * The Relay window's frame (D-82): the site's header (the carabiner and RELAY on the left, one quiet line on the
 * right), the screen in the middle, and the keys that work on it at the bottom. Every screen is drawn into it.
 */

import { type Child, h } from "../dom.js";

const SVG = "http://www.w3.org/2000/svg";

/** The site's logo, drawn as relayevals.com draws it (components/ds/Brand.jsx): no file, no second asset. */
export function relayMark(): SVGSVGElement {
	const svg = document.createElementNS(SVG, "svg");
	svg.setAttribute("class", "rw-mark");
	svg.setAttribute("viewBox", "0 0 46 20");
	svg.setAttribute("aria-hidden", "true");
	svg.setAttribute("focusable", "false");
	const body = document.createElementNS(SVG, "path");
	body.setAttribute("d", "M20 17.5 H10 A7.5 7.5 0 0 1 10 2.5 H36 A7.5 7.5 0 0 1 36 17.5 H26");
	const gate = document.createElementNS(SVG, "path");
	gate.setAttribute("class", "rw-mark-gate");
	gate.setAttribute("d", "M22.4 17.5 H23.6");
	svg.appendChild(body);
	svg.appendChild(gate);
	return svg;
}

export interface Frame {
	/** The header's right side: a step ("STEP 1 OF 4"), or a project's line on Home. */
	right?: Child;
	/** Home and the plan sit higher on the page than the questions. */
	tight?: boolean;
	body: Child[];
	/** The keys this screen answers to, in the footer's words. */
	hint?: string;
}

export function frame(spec: Frame): HTMLElement {
	return h(
		"div",
		{ class: "rw-frame" },
		h(
			"header",
			{ class: "rw-top" },
			h(
				"span",
				{ class: "rw-brand", role: "img", "aria-label": "Relay" },
				relayMark(),
				h("span", { class: "rw-word" }, "RELAY"),
			),
			h("span", { class: "rw-top-right" }, spec.right ?? null),
		),
		h(
			"main",
			{ class: `rw-main${spec.tight ? " rw-tight" : ""}`, id: "main", tabindex: "-1" },
			spec.body,
			h("div", { class: "rw-grow" }),
			spec.hint ? h("p", { class: "rw-hint" }, spec.hint) : null,
		),
	);
}

/** The header's quiet uppercase label. */
export function step(text: string): HTMLElement {
	return h("span", { class: "rw-eyebrow" }, text);
}
