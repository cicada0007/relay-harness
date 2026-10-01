/**
 * One attempt's session (DASH-11, DASHBOARD §4 Runs and §7 Run detail): the agent session that worked a task's
 * attempt, as a timeline in the spec's words: context built, model calls with their model, tokens and cost, actions,
 * observations, commits, checks, compactions, checkpoints and subagents. Reached from an attempt's line on the run page,
 * a task on its Tasks tab, and a task session's row on the Runs page.
 *
 * It is the run page's timeline: the same store and windowed view, paged 200 lines at a time from the newest, older
 * pages as the reader scrolls up, the type chips, the search and Go to turn asking the server. A turn is the attempt's
 * Nth model call, as the run's turn count has it. While the attempt works, the page asks every two seconds for the
 * lines after the ones it has, and when the disk changes, never for what it already holds.
 *
 * Read-only: nothing here changes the session or sends it anywhere, and a model's thinking is never shown. A long text
 * is cut to fit, and Show more reads the rest of that one record.
 *
 * DASH-12: a check's line opens the file it kept (`artifact-viewer.ts`), and the session's subagents are a tree above
 * the timeline, each with its model, turns, tokens, cost and how it ended. Each opens here too, as the same view over
 * its own session (`?agent=sub-…/sub-…`), with the tree to go back up.
 */

import type {
	PanelAttemptSession,
	PanelEvent,
	PanelSessionEvents,
	PanelSessionText,
	PanelSubagentNode,
	PanelSubagentTree,
} from "../../../src/panel/api-types.js";
import {
	isSessionTurn,
	SESSION_KIND_LABELS,
	SESSION_KINDS,
	type SessionKind,
} from "../../../src/panel/session-timeline.js";
import type { TimelineFilter } from "../../../src/panel/timeline.js";
import { api, queuePath } from "../api.js";
import { lineArtifacts } from "../artifact-viewer.js";
import { h, onEnter, replace, statusChip, toast } from "../dom.js";
import { bytes, DASH, plural, shortModel, tokenCount, tokenTotal, usd, usdFor } from "../format.js";
import { TimelineStore } from "../timeline-store.js";
import { TimelineView } from "../timeline-view.js";
import { FieldSet, pageHead } from "../ui.js";
import type { View } from "./types.js";

/** How often a working attempt's session is asked for what it wrote since. */
const FOLLOW_MS = 2000;
/** How long typing in the search waits before asking the server. */
const SEARCH_WAIT_MS = 250;
/** A catch-up that finds more than this many pages stops, and the next one goes on. */
const CATCH_UP_PAGES = 25;

/** The page's link to an attempt's session: the run page, the Tasks tab and the Runs page open it. */
export function attemptSessionHref(key: string, runId: string, taskId: string, attempt: number): string {
	return `#/${queuePath(key)}/runs/${encodeURIComponent(runId)}/sessions/${encodeURIComponent(taskId)}/${attempt}`;
}

export function attemptSessionView(
	key: string,
	runId: string,
	taskId: string,
	attempt: number,
	fileParam?: string,
	agentParam?: string,
): View {
	const runPath = `${queuePath(key)}/runs/${encodeURIComponent(runId)}`;
	const base = `${runPath}/sessions/${encodeURIComponent(taskId)}/${attempt}`;
	/** DASH-12: the subagent shown, by its folders below the attempt's session; none shows the session itself. */
	const agent = agentParam || undefined;
	const agentQuery = agent ? `&agent=${encodeURIComponent(agent)}` : "";
	const runHref = `#/${queuePath(key)}/runs/${encodeURIComponent(runId)}?task=${encodeURIComponent(taskId)}`;
	let about: PanelAttemptSession | undefined;
	/** The session file's subagents, and the one shown, when a subagent is (DASH-12). */
	let tree: PanelSubagentTree | undefined;
	let node: PanelSubagentNode | undefined;
	/** Which of the attempt's session files the page shows. */
	let file = 0;
	let live = false;
	let starts: PanelSessionEvents["starts"] = [];
	let read = 0;
	let types = new Set<string>();
	let timer: number | undefined;
	let searchTimer: number | undefined;
	let following: Promise<void> | undefined;
	let disposed = false;
	/** The page has followed the attempt while it worked, so it looks once more when the attempt ends. */
	let followed = false;
	/** What the head and the chips last drew, so a live page redraws them only when their words change. */
	let headShown = "";
	let chipsShown = "";
	const fields = new FieldSet();

	/** Notes what every page of lines says about the file: whether it is followed, where attempts start, its size. */
	const took = (page: PanelSessionEvents): PanelSessionEvents => {
		live = page.live;
		starts = page.starts;
		read = page.bytes;
		return page;
	};
	const store = new TimelineStore(
		async (query) =>
			took(await api.get<PanelSessionEvents>(`${base}/events?file=${file}${agentQuery}${query ? `&${query}` : ""}`)),
		(event, turn) => isSessionTurn(event, turn, attempt),
	);
	const timeline = new TimelineView(store, (error) => toast(error.message, "error"), {
		start: "Start of the session.",
		more: (event: PanelEvent) =>
			api.get<PanelSessionText>(
				`${base}/record?file=${file}${agentQuery}&at=${numberOf(event.at)}&part=${numberOf(event.part)}`,
			),
		artifact: lineArtifacts(runPath),
	});

	// THE PAGE'S PARTS, MADE ONCE

	const root = h("div", { class: "content" });
	const head = h("div");
	const filesBox = h("div");
	const noteBox = h("div");
	const treeBox = h("div");
	const search = fields.input("search", {
		type: "search",
		placeholder: "Search this session",
		"aria-label": "Search this session",
	});
	search.addEventListener("input", () => {
		window.clearTimeout(searchTimer);
		searchTimer = window.setTimeout(() => void reopen(), SEARCH_WAIT_MS);
	});
	const chips = h("div", { class: "chips", role: "group", "aria-label": "Kinds of line" });
	const chipButtons = new Map<string, HTMLButtonElement>();
	const turnField = onEnter(
		fields.input("turn", {
			type: "number",
			min: 1,
			step: 1,
			inputmode: "numeric",
			placeholder: "Turn",
			"aria-label": "Turn to jump to",
			class: "turn-input",
		}),
		() => void jump(),
	);
	const attemptStart = h(
		"button",
		{ type: "button", class: "quiet", onclick: () => void toAttemptStart() },
		`Start of attempt ${attempt}`,
	);
	const toolbar = h(
		"div",
		{ class: "stack" },
		h(
			"div",
			{ class: "toolbar" },
			h("div", { class: "row" }, search),
			h(
				"div",
				{ class: "row", role: "group", "aria-label": "Jump" },
				turnField,
				h("button", { type: "button", onclick: () => void jump() }, "Go to turn"),
				attemptStart,
				h("button", { type: "button", class: "quiet", onclick: () => timeline.latest() }, "Latest"),
			),
		),
		chips,
	);
	const timelineCard = h("div", { class: "card timeline-card" }, timeline.element);

	// READING

	function filter(): TimelineFilter {
		const q = fields.value("search");
		return { ...(types.size > 0 ? { types: [...types].sort() } : {}), ...(q ? { q } : {}) };
	}

	/** Starts the timeline again from its newest page: a filter changed, or the file was read again from the start. */
	async function reopen(): Promise<void> {
		try {
			await store.open(filter());
		} catch (error) {
			toast(error instanceof Error ? error.message : String(error), "error");
			return;
		}
		timeline.reset();
		drawChips();
		drawHead();
	}

	/**
	 * Asks for the lines after the ones the page has, whatever its filters, as a run's stream sends records: the store
	 * keeps what its filters keep and counts every kind. One catch-up at a time.
	 */
	function catchUp(): Promise<void> {
		if (following) return following;
		const running = followOn();
		following = running;
		return running;
	}

	async function followOn(): Promise<void> {
		try {
			for (let page = 0; page < CATCH_UP_PAGES && !disposed; page++) {
				const from = store.next;
				const answer = took(
					await api.get<PanelSessionEvents>(
						`${base}/events?file=${file}${agentQuery}&after=${from - 1}&limit=200`,
					),
				);
				const applied = store.apply({
					events: answer.records.map((record) => record.event),
					from,
					next: answer.next,
					generation: answer.generation,
				});
				if (applied === "restart") {
					await reopen();
					break;
				}
				timeline.render();
				drawChips();
				if (applied === "gap" || answer.later === 0) break;
			}
		} catch (error) {
			toast(error instanceof Error ? error.message : String(error), "error");
		} finally {
			following = undefined;
			drawHead();
			schedule();
		}
	}

	/** Asks again in a moment while the attempt works; stops once it has ended. */
	function schedule(): void {
		window.clearTimeout(timer);
		if (disposed) return;
		if (live) {
			followed = true;
			timer = window.setTimeout(() => void catchUp(), FOLLOW_MS);
		} else if (followed) {
			followed = false;
			timer = window.setTimeout(() => void ended(), FOLLOW_MS);
		}
	}

	/**
	 * The attempt ended, or started a fresh session, while the page followed it: once more for the lines the queue
	 * wrote as it ended, and the attempt again, for how it ended and any file it started since.
	 */
	async function ended(): Promise<void> {
		about = await api.get<PanelAttemptSession>(base).catch(() => about);
		// DASH-12: and its subagents again, which it may have started while the page followed it.
		tree = await api.get<PanelSubagentTree>(`${base}/tree?file=${file}`).catch(() => tree);
		if (agent && tree) node = findNode(tree.root, agent) ?? node;
		headShown = "";
		drawHead();
		drawFiles();
		drawTree();
		await catchUp();
	}

	async function jump(): Promise<void> {
		const turn = Number(fields.value("turn"));
		if (!Number.isInteger(turn) || turn < 1) {
			toast("Type a turn number, 1 or more.", "error");
			return;
		}
		let index = store.findTurn(turn);
		if (index === undefined) {
			const page = await timeline.loadOlder(turn);
			index = page?.turnIndex;
			if (index === undefined) {
				if (page) {
					toast(
						node
							? `This subagent made no turn ${turn}.`
							: `Attempt ${attempt} made no turn ${turn} in this session.`,
					);
				}
				return;
			}
			await loadDownTo(index);
		}
		timeline.jump(index);
	}

	/** Where this attempt's first line is, from the queue's own record of it starting. */
	async function toAttemptStart(): Promise<void> {
		const start = starts.find((known) => known.attempt === attempt)?.index;
		if (start === undefined) return;
		await loadDownTo(start);
		timeline.jump(start);
	}

	/** The pages between the newest and a line, one after another, as scrolling up would load them. */
	async function loadDownTo(index: number): Promise<void> {
		while (store.start > index && !store.complete) {
			if (!(await timeline.loadOlder())) break;
		}
	}

	// DRAWING

	function drawHead(): void {
		if (!about) return;
		if (node) {
			drawSubagentHead(about, node);
			return;
		}
		const current = about.files[file];
		attemptStart.hidden = !starts.some((known) => known.attempt === attempt);
		// Its size is said once the attempt has ended: a head drawn again every two seconds would take the keyboard off
		// its link.
		const signature = JSON.stringify([live, live ? 0 : read]);
		if (signature === headShown) return;
		headShown = signature;
		replace(
			head,
			pageHead(
				"Session · read-only",
				`Attempt ${attempt} of ${about.title ?? taskId}`,
				[
					h(
						"span",
						{ class: "mono" },
						[taskId, about.branch, shortModel(about.model)].filter(Boolean).join(" · "),
					),
					" ",
					about.state === "running"
						? statusChip("running", live ? "working, followed" : "working")
						: about.state === "stopped"
							? statusChip("paused", "stopped")
							: statusChip(
									about.outcome === "verified" ? "verified" : "parked",
									words(about.outcome) || "ended",
								),
					` ${about.turns === undefined ? DASH : plural(about.turns, "turn")} · ${usdFor(about.model, about.costUsd)}`,
					current ? ` · ${current.name}${live ? "" : `, ${bytes(Math.max(read, current.bytes ?? 0))}`}` : "",
					". Read from this machine's saved session. Nothing here changes it or sends it anywhere.",
				],
				h("a", { class: "button quiet", href: runHref }, "Back to the run"),
			),
		);
	}

	/** A subagent's head: who it is, what it used, how it ended, and the way back up to its parent. */
	function drawSubagentHead(about: PanelAttemptSession, shown: PanelSubagentNode): void {
		const signature = JSON.stringify(["agent", live, live ? 0 : read]);
		if (signature === headShown) return;
		headShown = signature;
		const parent = shown.path.split("/").slice(0, -1).join("/");
		replace(
			head,
			pageHead(
				"Subagent session · read-only",
				shown.name,
				[
					h("span", { class: "mono" }, [shown.path, shortModel(shown.model)].filter(Boolean).join(" · ")),
					" ",
					outcomeChip(shown, about.state === "running"),
					` ${nodeFacts(shown)}. Started by attempt ${attempt} of ${about.title ?? taskId}. Read from this machine's saved session. Nothing here changes it or sends it anywhere.`,
				],
				[
					h(
						"a",
						{ class: "button quiet", href: sessionHref(parent) },
						parent ? "Its parent" : "The attempt's session",
					),
					h("a", { class: "button quiet", href: runHref }, "Back to the run"),
				],
			),
		);
	}

	/** The Session view of the agent `path` names below this session file; empty is the session itself. */
	function sessionHref(path: string): string {
		return `${attemptSessionHref(key, runId, taskId, attempt)}?file=${file}${path ? `&agent=${encodeURIComponent(path)}` : ""}`;
	}

	/** The session's subagents, parent above children, each opening its own session here. */
	function drawTree(): void {
		if (!tree || (tree.root.children.length === 0 && !tree.root.note)) {
			replace(treeBox);
			return;
		}
		const running = about?.state === "running";
		const line = (each: PanelSubagentNode): HTMLElement => {
			const here = each.path === (agent ?? "");
			const name = each.readable
				? h("a", { href: sessionHref(each.path), ...(here ? { "aria-current": "page" } : {}) }, each.name)
				: h("span", {}, each.name);
			return h(
				"div",
				{ class: "node" },
				name,
				" ",
				h(
					"span",
					{ class: "meta" },
					[each.id, shortModel(each.model), nodeFacts(each), outcomeWords(each.outcome, running)]
						.filter((part) => part && part !== DASH)
						.join(" · "),
				),
				each.notice ? h("span", { class: "meta" }, ` · its parent says it ${each.notice}`) : null,
				each.readable ? null : h("p", { class: "faint small" }, each.note ?? "Its session cannot be opened."),
			);
		};
		const list = (nodes: readonly PanelSubagentNode[]): HTMLUListElement =>
			h(
				"ul",
				{ class: "subagent-tree" },
				nodes.map((each) => h("li", {}, line(each), each.children.length > 0 ? list(each.children) : null)),
			);
		const count = tree.shown - 1;
		replace(
			treeBox,
			h(
				"section",
				{ class: "card subagents stack", "aria-label": "Subagents" },
				h(
					"div",
					{ class: "row between baseline" },
					h("h2", {}, "Subagents"),
					h(
						"span",
						{ class: "faint small" },
						`${plural(count, "subagent")} started with rlm(...), from this session's folder. Numbers are each agent's own model calls.`,
					),
				),
				tree.root.note ? h("p", { class: "notice" }, tree.root.note) : null,
				list([tree.root]),
				tree.truncated
					? h(
							"p",
							{ class: "faint small" },
							"The panel lists 200 agents, eight levels deep. The rest are in the session's folder.",
						)
					: null,
			),
		);
	}

	/** The attempt's other session files, when a stuck session made it start a fresh one (D-43). */
	function drawFiles(): void {
		if (!about || about.files.length < 2 || node) {
			replace(filesBox);
			return;
		}
		replace(
			filesBox,
			h(
				"nav",
				{ class: "row", "aria-label": "This attempt's sessions" },
				h("span", { class: "faint small" }, "This attempt's sessions:"),
				about.files.map((entry) =>
					h(
						"a",
						{
							class: entry.n === file ? "button primary" : "button quiet",
							href: `${attemptSessionHref(key, runId, taskId, attempt)}?file=${entry.n}`,
							...(entry.n === file ? { "aria-current": "page" } : {}),
						},
						entry.n === 0 ? "First" : `Fresh start ${entry.n}`,
					),
				),
			),
		);
	}

	/** A chip for every kind of line the session has, with how many; none pressed shows them all. */
	function drawChips(): void {
		const counts = store.types;
		const total = Object.values(counts).reduce((sum, count) => sum + count, 0);
		const kinds = SESSION_KINDS.filter((kind) => (counts[kind] ?? 0) > 0 || types.has(kind));
		const chip = (name: string, label: string, pressed: boolean) => {
			let button = chipButtons.get(name);
			if (!button) {
				button = h("button", { type: "button", "data-type": name, onclick: () => toggleType(name) });
				chipButtons.set(name, button);
			}
			button.className = `chip${pressed ? " active" : ""}`;
			button.setAttribute("aria-pressed", String(pressed));
			if (button.textContent !== label) button.textContent = label;
			return button;
		};
		const wanted = [
			chip("", `All · ${total.toLocaleString()}`, types.size === 0),
			...kinds.map((kind: SessionKind) =>
				chip(kind, `${SESSION_KIND_LABELS[kind]} · ${(counts[kind] ?? 0).toLocaleString()}`, types.has(kind)),
			),
		];
		const signature = JSON.stringify(["", ...kinds]);
		if (signature === chipsShown) return;
		chipsShown = signature;
		const focused = [...chipButtons.values()].find((button) => button === document.activeElement);
		replace(chips, wanted);
		focused?.focus();
	}

	function toggleType(name: string): void {
		if (name === "") types = new Set();
		else if (types.has(name)) types.delete(name);
		else types.add(name);
		drawChips();
		void reopen();
	}

	/** What stands where the timeline would, when there is no session to show. */
	function missing(): HTMLElement | undefined {
		if (!about) return undefined;
		if (about.files.length === 0) {
			return h(
				"div",
				{ class: "empty" },
				h(
					"p",
					{},
					"No session is linked to this attempt: its run's log is older than the link from an attempt to its session, and the task has no session on this machine.",
				),
			);
		}
		const current = about.files[file];
		if (current && !current.readable) {
			return h("div", { class: "empty" }, h("p", {}, current.note ?? "This session file cannot be opened."));
		}
		if (node && !node.readable) {
			return h("div", { class: "empty" }, h("p", {}, node.note ?? "This subagent's session cannot be opened."));
		}
		return undefined;
	}

	function sourceNote(): HTMLElement | null {
		if (about?.source !== "task") return null;
		return h(
			"p",
			{ class: "notice" },
			"This run's log is older than the link from an attempt to its session, so this is the task's latest session. It may hold the task's other attempts too.",
		);
	}

	return {
		element: root,
		get title() {
			return node ? `Subagent ${node.name}` : `Attempt ${attempt} session`;
		},
		async load() {
			about = await api.get<PanelAttemptSession>(base);
			const asked = fileParam === undefined ? Number.NaN : Number(fileParam);
			file =
				Number.isInteger(asked) && about.files.some((entry) => entry.n === asked) ? asked : about.files.length - 1;
			if (about.files[file]?.readable) {
				// A subagent's page needs its tree to know it; the session's own page does without one it cannot read.
				const reading = api.get<PanelSubagentTree>(`${base}/tree?file=${file}`);
				tree = agent ? await reading : await reading.catch(() => undefined);
			}
			if (agent) {
				node = tree ? findNode(tree.root, agent) : undefined;
				if (!node) throw new Error("This session has no such subagent.");
			}
			const gone = missing();
			replace(noteBox, node ? null : sourceNote());
			drawTree();
			if (gone) {
				drawHead();
				replace(root, head, filesBox, noteBox, treeBox, gone);
				drawFiles();
				return;
			}
			await store.open(filter());
			drawHead();
			drawFiles();
			drawChips();
			replace(root, head, filesBox, noteBox, treeBox, toolbar, timelineCard);
			timeline.render();
			schedule();
		},
		onChange() {
			// A run log or queue changed on disk: a working attempt may have written more.
			if (live && !disposed && about?.files[file]?.readable) void catchUp();
		},
		dispose() {
			disposed = true;
			window.clearTimeout(timer);
			window.clearTimeout(searchTimer);
			timeline.dispose();
		},
	};
}

/** The agent `path` names in a tree, when it is there. */
function findNode(root: PanelSubagentNode, path: string): PanelSubagentNode | undefined {
	if (root.path === path) return root;
	for (const child of root.children) {
		const found = path === child.path || path.startsWith(`${child.path}/`) ? findNode(child, path) : undefined;
		if (found) return found;
	}
	return undefined;
}

/** An agent's own turns, tokens and cost. */
function nodeFacts(node: PanelSubagentNode): string {
	return [
		plural(node.turns, "turn"),
		node.tokens ? `${tokenCount(tokenTotal(node.tokens))} tokens` : "",
		node.costUsd === undefined ? "" : usd(node.costUsd),
	]
		.filter(Boolean)
		.join(" · ");
}

function outcomeWords(outcome: PanelSubagentNode["outcome"], running: boolean): string {
	switch (outcome) {
		case "done":
			return "ended";
		case "failed":
			return "failed";
		case "cancelled":
			return "cancelled";
		case "unfinished":
			return running ? "working, or stopped mid-turn" : "stopped mid-turn";
		default:
			return "no model call yet";
	}
}

function outcomeChip(node: PanelSubagentNode, running: boolean): HTMLElement {
	const words = outcomeWords(node.outcome, running);
	if (node.outcome === "unfinished" && running) return statusChip("running", words);
	return statusChip(node.outcome === "done" ? "verified" : node.outcome === "none" ? "queued" : "parked", words);
}

function numberOf(value: unknown): number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function words(value: string | undefined): string {
	return (value ?? "").replaceAll("_", " ");
}
