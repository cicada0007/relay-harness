/** The panel's shell: navigation, the brakes, the live indicator, and the router. */

import type { PanelQueue, PanelSetup } from "../../src/panel/api-types.js";
import { api, followChanges, queuePath } from "./api.js";
import { confirmButton, h, replace, toast } from "./dom.js";
import { accountView } from "./views/account.js";
import { auditView } from "./views/audit.js";
import { overviewView } from "./views/overview.js";
import { queueView } from "./views/queue.js";
import { runView } from "./views/run.js";
import { setupView } from "./views/setup.js";
import type { View, ViewContext } from "./views/types.js";

const app = document.getElementById("app");
if (!app) throw new Error("The panel page is missing its root.");
const version = app.dataset.version ?? "";

const nav = h("nav", { "aria-label": "Panel" });
const crumb = h("span", { class: "crumb" });
const live = h("span", { class: "live", title: "Follows the queues and run logs on this machine" }, "connecting");
const outlet = h("main", { class: "main-body", id: "main" });
let setupState: PanelSetup | undefined;
let queues: PanelQueue[] = [];
let current: View | undefined;
let pendingKey: string | undefined;

const context: ViewContext = {
	setSetupState(setup) {
		setupState = setup;
		renderNav();
	},
	refreshShell() {
		void loadShell();
	},
};

replace(
	app,
	h(
		"div",
		{ class: "shell" },
		h(
			"aside",
			{ class: "side" },
			h("a", { class: "wordmark", href: "#/", style: "text-decoration: none" }, "relay"),
			nav,
			h(
				"div",
				{ class: "foot" },
				live,
				h("span", {}, `panel · v${version}`),
				h(
					"span",
					{},
					h("span", { class: "kbd" }, "g"),
					" then ",
					h("span", { class: "kbd" }, "o"),
					" ",
					h("span", { class: "kbd" }, "q"),
					" ",
					h("span", { class: "kbd" }, "s"),
				),
			),
		),
		h(
			"div",
			{ class: "main" },
			h(
				"header",
				{ class: "top" },
				h("div", { class: "where" }, crumb),
				h(
					"div",
					{ class: "brakes", role: "group", "aria-label": "Brakes" },
					confirmButton("Pause all", "Click again to pause all", () => {
						api.post<{ paused: number }>("brakes/pause-all")
							.then((result) =>
								toast(
									`Paused ${result.paused} ${result.paused === 1 ? "queue" : "queues"}. Running attempts finish first.`,
								),
							)
							.catch((error: Error) => toast(error.message, "error"));
					}),
					confirmButton("Stop all", "Click again to stop everything", () => {
						api.post<{ paused: number; stopped: number[] }>("brakes/stop-all")
							.then((result) =>
								toast(
									`Stopped ${result.stopped.length} ${result.stopped.length === 1 ? "run" : "runs"} and paused every queue. Attempts go back to their queues.`,
								),
							)
							.catch((error: Error) => toast(error.message, "error"));
					}),
				),
			),
			outlet,
		),
	),
);

function renderNav(): void {
	const route = window.location.hash.replace(/^#\/?/, "");
	const setupLeft = setupState ? setupState.steps.filter((step) => !step.done && !step.optional).length : 0;
	const link = (href: string, label: string, active: boolean, count?: string) =>
		h(
			"a",
			{ class: "nav", href, "aria-current": active ? "page" : undefined },
			h("span", {}, label),
			count ? h("span", { class: "count" }, count) : null,
		);
	replace(
		nav,
		link("#/setup", "Get started", route.startsWith("setup"), setupLeft ? `${setupLeft} left` : "✓"),
		link("#/", "Overview", route === "" || route === "overview"),
		h("span", { class: "group eyebrow" }, "Queues"),
		queues.length === 0
			? h("span", { class: "nav faint" }, "none yet")
			: queues.map((queue) =>
					link(
						`#/${queuePath(queue.key)}`,
						queue.name,
						route.startsWith(queuePath(queue.key)),
						queue.run
							? "▸"
							: queue.paused
								? "‖"
								: queue.counts.parked
									? `${queue.counts.parked} parked`
									: String(queue.counts.queued || ""),
					),
				),
		h("span", { class: "group eyebrow" }, "Machine"),
		link("#/account", "Account", route.startsWith("account")),
		link("#/audit", "Audit", route.startsWith("audit")),
	);
}

async function loadShell(): Promise<void> {
	[queues, setupState] = await Promise.all([api.get<PanelQueue[]>("queues"), api.get<PanelSetup>("setup")]);
	renderNav();
}

function viewFor(route: string): View {
	const [path = "", query = ""] = route.split("?");
	const params = new URLSearchParams(query);
	const parts = path.split("/").filter(Boolean).map(decodeURIComponent);
	if (parts[0] === "setup") return setupView(context);
	if (parts[0] === "account") return accountView(context);
	if (parts[0] === "audit") return auditView();
	if (parts[0] === "queues" && parts[1] && parts[2]) {
		const key = `${parts[1]}/${parts[2]}`;
		if (parts[3] === "runs" && parts[4]) return runView(key, parts[4]);
		return queueView(key, params.get("task") ?? undefined);
	}
	return overviewView();
}

async function show(): Promise<void> {
	const route = window.location.hash.replace(/^#\/?/, "");
	// A machine with nothing to show starts at Get started.
	if (route === "" && setupState && !setupState.complete && queues.length === 0) {
		window.location.hash = "#/setup";
		return;
	}
	const key = route;
	pendingKey = key;
	current?.dispose();
	const view = viewFor(route);
	current = view;
	renderNav();
	// A slow first read shows that it is reading, rather than a blank page.
	const slow = window.setTimeout(() => {
		if (pendingKey === key) replace(outlet, h("p", { class: "loading" }, "Reading this machine's queues…"));
	}, 200);
	try {
		await view.load();
	} catch (error) {
		window.clearTimeout(slow);
		if (pendingKey !== key) return;
		replace(
			outlet,
			h(
				"div",
				{ class: "content" },
				h(
					"div",
					{ class: "empty" },
					h("p", {}, error instanceof Error ? error.message : String(error)),
					h("a", { class: "button", href: "#/" }, "Back to the overview"),
				),
			),
		);
		return;
	}
	window.clearTimeout(slow);
	if (pendingKey !== key) return;
	crumb.textContent = view.title ?? "";
	replace(outlet, view.element);
	window.scrollTo({ top: 0 });
}

let leader = false;
let leaderTimer: number | undefined;
document.addEventListener("keydown", (event) => {
	const target = event.target as HTMLElement | null;
	if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT")) return;
	if (event.metaKey || event.ctrlKey || event.altKey) return;
	if (leader) {
		leader = false;
		window.clearTimeout(leaderTimer);
		const first = queues[0];
		const destinations: Record<string, string> = {
			o: "#/",
			s: "#/setup",
			a: "#/account",
			u: "#/audit",
			...(first ? { q: `#/${queuePath(first.key)}` } : {}),
		};
		const destination = destinations[event.key];
		if (destination) {
			event.preventDefault();
			window.location.hash = destination;
		}
		return;
	}
	if (event.key === "g") {
		leader = true;
		leaderTimer = window.setTimeout(() => {
			leader = false;
		}, 1200);
	}
});

window.addEventListener("hashchange", () => void show());

followChanges(
	() => {
		current?.onChange();
		void loadShell();
	},
	(on) => {
		live.className = `live ${on ? "on" : ""}`;
		live.textContent = on ? "live" : "reconnecting";
	},
);

void loadShell()
	.then(show)
	.catch((error: Error) => toast(error.message, "error"));
