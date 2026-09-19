/**
 * The panel's shell: the navigation in the brief's order, the brakes in the top bar, the live indicator, the router,
 * and the keyboard (g then a letter to go somewhere; j and k to move through a table; Enter to open; / to search).
 */

import type { PanelPriceSheet, PanelQueue, PanelSetup } from "../../src/panel/api-types.js";
import { api, followLive, type LiveStream } from "./api.js";
import { confirmButton, h, replace, toast } from "./dom.js";
import { setPriceSheet } from "./ui.js";
import { attemptSessionView } from "./views/attempt-session.js";
import { auditView } from "./views/audit.js";
import { boardView } from "./views/board.js";
import { brakesView } from "./views/brakes.js";
import { experimentsView } from "./views/experiments.js";
import { fleetView } from "./views/fleet.js";
import { learningView } from "./views/learning.js";
import { modelsView } from "./views/models.js";
import { overviewView } from "./views/overview.js";
import { policiesView } from "./views/policies.js";
import { queueView } from "./views/queue.js";
import { reportsView, reportView } from "./views/reports.js";
import { reposView, repoView } from "./views/repos.js";
import { runView } from "./views/run.js";
import { runsView } from "./views/runs.js";
import { schedulesView } from "./views/schedules.js";
import { sessionView } from "./views/session.js";
import { settingsView } from "./views/settings.js";
import { setupView } from "./views/setup.js";
import type { View, ViewContext } from "./views/types.js";
import { usageView } from "./views/usage.js";

const app = document.getElementById("app");
if (!app) throw new Error("The panel page is missing its root.");
const version = app.dataset.version ?? "";

interface Destination {
	route: string;
	label: string;
	key: string;
	/** Other first path segments that belong to this entry. */
	also?: string[];
}

/** The brief's left navigation, in its order. */
const DESTINATIONS: Destination[] = [
	{ route: "", label: "Overview", key: "o" },
	{ route: "queue", label: "Queue", key: "q", also: ["queues"] },
	{ route: "runs", label: "Runs", key: "r", also: ["sessions"] },
	{ route: "reports", label: "Reports", key: "t" },
	{ route: "repos", label: "Repos", key: "p" },
	{ route: "usage", label: "Usage", key: "c" },
	{ route: "fleet", label: "Fleet", key: "f" },
	{ route: "schedules", label: "Schedules", key: "h" },
	{ route: "models", label: "Models", key: "m" },
	{ route: "policies", label: "Budgets & Policies", key: "b" },
	{ route: "learning", label: "Learning", key: "l" },
	{ route: "experiments", label: "Experiments", key: "e" },
	{ route: "brakes", label: "Brakes", key: "x" },
	{ route: "audit", label: "Audit", key: "u" },
	{ route: "settings", label: "Settings", key: "s", also: ["account"] },
];

const nav = h("nav", { "aria-label": "Panel" });
const crumb = h("span", { class: "crumb" });
const live = h("span", { class: "live", title: "Follows the queues and run logs on this machine" }, "connecting");
const outlet = h("main", { class: "main-body", id: "main" });
let setupState: PanelSetup | undefined;
let queues: PanelQueue[] = [];
let current: View | undefined;
let pendingKey: string | undefined;
/** The one stream this tab holds: the page's own, or the shared one. */
let following: { path: string; stop(): void } | undefined;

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
			h("a", { class: "wordmark", href: "#/" }, "relay"),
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
					" then a letter · ",
					h("span", { class: "kbd" }, "j"),
					h("span", { class: "kbd" }, "k"),
					" rows · ",
					h("span", { class: "kbd" }, "/"),
					" search",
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
					h("a", { class: "button quiet", href: "#/brakes" }, "More brakes"),
				),
			),
			outlet,
		),
	),
);

function routeParts(): { path: string; params: URLSearchParams; parts: string[] } {
	const route = window.location.hash.replace(/^#\/?/, "");
	const [path = "", query = ""] = route.split("?");
	return { path, params: new URLSearchParams(query), parts: path.split("/").filter(Boolean).map(decodeURIComponent) };
}

function renderNav(): void {
	const { parts } = routeParts();
	const first = parts[0] ?? "";
	const setupLeft = setupState ? setupState.steps.filter((step) => !step.done && !step.optional).length : 0;
	const running = queues.filter((queue) => queue.run).length;
	const parked = queues.reduce((sum, queue) => sum + queue.counts.parked, 0);
	const waiting = queues.reduce((sum, queue) => sum + queue.counts.queued, 0);
	const counts: Record<string, string> = {
		queue: running ? `${running} ▸` : parked ? `${parked} parked` : waiting ? String(waiting) : "",
		repos: queues.length ? String(queues.length) : "",
		brakes: queues.some((queue) => queue.quarantined)
			? "quarantine"
			: queues.some((queue) => queue.paused)
				? "paused"
				: "",
	};
	const link = (href: string, label: string, active: boolean, count?: string, key?: string) =>
		h(
			"a",
			{
				class: "nav",
				href,
				"aria-current": active ? "page" : undefined,
				"aria-keyshortcuts": key ? `g ${key}` : undefined,
			},
			h("span", {}, label),
			count ? h("span", { class: "count" }, count) : null,
		);
	replace(
		nav,
		setupState && !setupState.complete
			? link("#/setup", "Get started", first === "setup", setupLeft ? `${setupLeft} left` : undefined, "n")
			: null,
		DESTINATIONS.map((destination) =>
			link(
				`#/${destination.route}`,
				destination.label,
				first === destination.route || (destination.also ?? []).includes(first),
				counts[destination.route],
				destination.key,
			),
		),
		setupState?.complete ? link("#/setup", "Get started", first === "setup", "✓", "n") : null,
	);
}

async function loadShell(): Promise<void> {
	let prices: PanelPriceSheet;
	[queues, setupState, prices] = await Promise.all([
		api.get<PanelQueue[]>("queues"),
		api.get<PanelSetup>("setup"),
		api.get<PanelPriceSheet>("prices"),
	]);
	setPriceSheet(prices);
	renderNav();
}

function viewFor(parts: string[], params: URLSearchParams): View {
	const [first, second, third, fourth, fifth, sixth, seventh, eighth] = parts;
	switch (first) {
		case "setup":
			return setupView(context);
		case "queue":
			return boardView(params);
		case "queues":
			if (second && third) {
				const key = `${second}/${third}`;
				if (fourth === "runs" && fifth && sixth === "sessions" && seventh && eighth && /^\d{1,6}$/u.test(eighth)) {
					// DASH-11: an attempt's session, from its line on the run page or its row on the Runs page.
					// DASH-12: `?agent=sub-…/sub-…` is one of its subagents' own sessions.
					return attemptSessionView(
						key,
						fifth,
						seventh,
						Number(eighth),
						params.get("file") ?? undefined,
						params.get("agent") ?? undefined,
					);
				}
				if (fourth === "runs" && fifth) {
					return runView(key, fifth, params.get("tab") ?? undefined, params.get("task") ?? undefined);
				}
				return queueView(key, params.get("task") ?? undefined);
			}
			return boardView(params);
		case "runs":
			return runsView(params);
		case "reports":
			// `#/reports/<kind>/<owner>/<name>/<id>` is one report; the id is those four parts.
			return parts.length === 5 ? reportView(parts.slice(1).join("/")) : reportsView(params);
		case "sessions":
			return second ? sessionView(second) : runsView(new URLSearchParams("view=interactive"));
		case "usage":
			return usageView(params);
		case "repos":
			return second && third ? repoView(`${second}/${third}`) : reposView();
		case "fleet":
			return fleetView();
		case "schedules":
			return schedulesView();
		case "models":
			return modelsView(context);
		case "policies":
			return policiesView();
		case "learning":
			return learningView();
		case "experiments":
			return experimentsView();
		case "brakes":
			return brakesView(context);
		case "audit":
			return auditView(params);
		case "settings":
		case "account":
			return settingsView(context);
		default:
			return overviewView();
	}
}

async function show(): Promise<void> {
	const { path, params, parts } = routeParts();
	// A machine with nothing to show starts at Get started.
	if (path === "" && setupState && !setupState.complete && queues.length === 0) {
		window.location.hash = "#/setup";
		return;
	}
	const key = window.location.hash;
	pendingKey = key;
	current?.dispose();
	const view = viewFor(parts, params);
	current = view;
	renderNav();
	// A slow first read shows that it is reading, rather than a blank page.
	const slow = window.setTimeout(() => {
		if (pendingKey === key) replace(outlet, h("p", { class: "loading" }, "Reading this machine…"));
	}, 200);
	try {
		await view.load();
	} catch (error) {
		window.clearTimeout(slow);
		if (pendingKey !== key) return;
		follow(undefined);
		crumb.textContent = "";
		document.title = "Relay panel";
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
	follow(view.stream?.());
	crumb.textContent = view.title ?? "";
	document.title = view.title ? `${view.title} · Relay panel` : "Relay panel";
	replace(outlet, view.element);
	rowCursor = -1;
	window.scrollTo({ top: 0 });
}

let leader = false;
let leaderTimer: number | undefined;
let rowCursor = -1;

function moveRow(step: number): void {
	const rows = [...outlet.querySelectorAll<HTMLTableRowElement>("tr.clickable")];
	if (rows.length === 0) return;
	for (const row of rows) row.classList.remove("cursor");
	rowCursor = Math.max(0, Math.min(rows.length - 1, rowCursor + step));
	const row = rows[rowCursor];
	if (!row) return;
	row.classList.add("cursor");
	row.scrollIntoView({ block: "nearest" });
}

document.addEventListener("keydown", (event) => {
	const target = event.target as HTMLElement | null;
	if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT")) {
		if (event.key === "Escape") target.blur();
		return;
	}
	if (event.metaKey || event.ctrlKey || event.altKey) return;
	if (leader) {
		leader = false;
		window.clearTimeout(leaderTimer);
		const destination =
			event.key === "n" ? "#/setup" : DESTINATIONS.find((candidate) => candidate.key === event.key)?.route;
		if (destination !== undefined) {
			event.preventDefault();
			window.location.hash = destination.startsWith("#") ? destination : `#/${destination}`;
		}
		return;
	}
	if (event.key === "g") {
		leader = true;
		leaderTimer = window.setTimeout(() => {
			leader = false;
		}, 1200);
		return;
	}
	if (event.key === "j" || event.key === "k") {
		event.preventDefault();
		moveRow(event.key === "j" ? 1 : -1);
		return;
	}
	if (event.key === "Enter" && rowCursor >= 0) {
		const row = outlet.querySelectorAll<HTMLTableRowElement>("tr.clickable")[rowCursor];
		if (row) {
			event.preventDefault();
			row.click();
		}
		return;
	}
	if (event.key === "/") {
		const search = outlet.querySelector<HTMLInputElement>('input[type="search"]');
		if (search) {
			event.preventDefault();
			search.focus();
		}
	}
});

window.addEventListener("hashchange", () => void show());

/**
 * Opens the page's own stream, or the shared one for a page without. One connection per tab: a browser opens only six
 * to one host, and every stream also says when anything changed, for the navigation's counts.
 */
function follow(stream: LiveStream | undefined): void {
	const path = stream?.path ?? "stream";
	if (!stream && following?.path === path) return;
	following?.stop();
	const mine = {
		path,
		stop: followLive(stream, {
			onChange() {
				current?.onChange();
				void loadShell();
			},
			onLive(on) {
				live.className = `live ${on ? "on" : ""}`;
				live.textContent = on ? "live" : "reconnecting";
			},
			onRefused() {
				// The run or queue is gone; the shared stream still keeps the navigation current.
				if (following === mine && stream) follow(undefined);
			},
		}),
	};
	following = mine;
}

follow(undefined);

void loadShell()
	.then(show)
	.catch((error: Error) => toast(error.message, "error"));
