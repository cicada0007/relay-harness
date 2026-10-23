/**
 * The Relay window (D-82): the local panel's pages in relayevals.com's look, for people who type only `relay`. One
 * question or one list per screen; the mouse and the keyboard both work on every one (up and down to choose, Enter to
 * go on, Esc to go back, ? for the keys), and each says where its lines came from.
 *
 * This file is the router and the keys every screen shares. The screens are in `screens/`.
 */

import { h, replace } from "../dom.js";
import { moveInList, type Screen } from "./screen.js";
import { routes } from "./screens/index.js";

const root = document.getElementById("window");
if (!root) throw new Error("The window's page is missing its root.");

let current: Screen | undefined;
let showing = 0;
let help: HTMLElement | undefined;

/** The route after `#/`, and what follows its `?`. */
function routeOf(): { name: string; params: URLSearchParams } {
	const route = window.location.hash.replace(/^#\/?/u, "");
	const [name = "", query = ""] = route.split("?");
	return { name, params: new URLSearchParams(query) };
}

async function show(): Promise<void> {
	const { name, params } = routeOf();
	const ticket = ++showing;
	closeHelp();
	current?.dispose?.();
	const screen = await routes(name, params);
	if (ticket !== showing) {
		screen.dispose?.();
		return;
	}
	current = screen;
	let element: HTMLElement;
	try {
		element = await screen.render();
	} catch (error) {
		element = h(
			"main",
			{ class: "rw-main", id: "main" },
			h(
				"div",
				{ class: "rw-col" },
				h("p", { class: "rw-eyebrow" }, "Something went wrong"),
				h("p", { class: "rw-lead" }, error instanceof Error ? error.message : String(error)),
			),
		);
	}
	if (ticket !== showing || !root) return;
	document.title = screen.title ? `${screen.title} · Relay` : "Relay";
	replace(root, element);
	// The first thing to choose takes focus, so Enter does the highlighted thing at once; else the screen itself.
	const first = root.querySelector<HTMLElement>("[data-autofocus]") ?? root.querySelector<HTMLElement>("#main");
	first?.focus({ preventScroll: true });
	window.scrollTo({ top: 0 });
}

function openHelp(): void {
	if (help) return;
	const keys: ReadonlyArray<readonly [string, string]> = [
		["↑ ↓", "move between the choices"],
		["Enter", "do the highlighted thing"],
		...(current?.back !== undefined ? ([["Esc", "go back"]] as const) : []),
		...(current?.keys ?? []),
		["?", "show or hide these keys"],
	];
	const close = h("button", { class: "rw-btn rw-btn-ghost", type: "button", onclick: closeHelp }, "Close");
	help = h(
		"div",
		{ class: "rw-help", role: "dialog", "aria-modal": "true", "aria-labelledby": "rw-help-title" },
		h(
			"div",
			{ class: "rw-help-box" },
			h("p", { class: "rw-eyebrow", id: "rw-help-title" }, "Keys on this screen"),
			h(
				"dl",
				{ class: "rw-help-keys" },
				keys.map(([key, what]) => [h("dt", {}, key), h("dd", {}, what)]),
			),
			h("p", { class: "rw-caption" }, "The mouse works everywhere too: click any choice."),
			h("div", { class: "rw-actions" }, close),
		),
	);
	document.body.appendChild(help);
	close.focus();
}

function closeHelp(): void {
	help?.remove();
	help = undefined;
}

document.addEventListener("keydown", (event) => {
	if (event.metaKey || event.ctrlKey || event.altKey) return;
	if (help) {
		if (event.key === "Escape" || event.key === "?") {
			event.preventDefault();
			closeHelp();
		}
		return;
	}
	const target = event.target as HTMLElement | null;
	const typing = target?.tagName === "INPUT" || target?.tagName === "TEXTAREA";
	if (current?.onKey?.(event)) return;
	if (typing) {
		if (event.key === "Escape") target?.blur();
		return;
	}
	if (event.key === "?") {
		event.preventDefault();
		openHelp();
		return;
	}
	if (event.key === "Escape" && current?.back !== undefined) {
		event.preventDefault();
		window.location.hash = `#/${current.back}`;
		return;
	}
	if (root) moveInList(event, root);
});

window.addEventListener("hashchange", () => void show());
void show();
