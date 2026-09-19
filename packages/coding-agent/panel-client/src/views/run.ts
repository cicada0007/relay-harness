/**
 * One run: its timeline, read from the run's own log and followed live, its tasks, the commits on their branches with
 * each one's diff (DASH-09), and its report. Events are described in words (`src/panel/timeline.ts`); nothing here
 * shows raw JSON or a model's thinking.
 *
 * The timeline is paged and windowed (DASH-05, DASHBOARD §9 and §11). The page asks the events endpoint for the newest
 * 200 records, and for the next older 200 as the reader scrolls up; the run's stream pushes each record the run
 * writes (DASH-03). Only the lines in view are drawn (`TimelineView`), so a day-long run of 15,000 records opens, and
 * takes each new record, as fast as a short one. The type chips, the task, the search and the jump to a turn all ask
 * the server, which pages by the same rule the page applies to what its stream brings.
 *
 * What a person may be using stays the same element across live updates: the tabs, chips, fields and buttons are
 * made once and changed in place, so a keyboard's focus is never taken away by a record arriving.
 */

import type {
	PanelCommitDiff,
	PanelQueueDetail,
	PanelRunCommits,
	PanelRunDetail,
	PanelRunEvents,
	PanelRunPause,
	PanelRunResume,
	PanelRunStart,
	PanelRunSummary,
	PanelRunTail,
	PanelRunTasks,
	PanelRunTaskUsage,
	PanelTokenBuckets,
} from "../../../src/panel/api-types.js";
import { reportHref, reportIdOf } from "../../../src/panel/report-filters.js";
import type { TimelineFilter } from "../../../src/panel/timeline.js";
import { api, queuePath } from "../api.js";
import { lineArtifacts } from "../artifact-viewer.js";
import { diffBlock } from "../diff.js";
import { type Child, confirmButton, h, onEnter, replace, statusChip, toast } from "../dom.js";
import {
	ago,
	DASH,
	dateTime,
	duration,
	firstLine,
	plural,
	shortModel,
	tokenCount,
	tokenTotal,
	usd,
} from "../format.js";
import { type ControlState, type RunControlStates, runControlStates } from "../run-controls.js";
import { TimelineStore } from "../timeline-store.js";
import { TimelineView } from "../timeline-view.js";
import {
	ATTACHED_RUN_LIVE,
	ATTACHED_RUN_NOTE,
	act,
	BUDGET_WORDS,
	boundLabel,
	bucketsLine,
	FieldSet,
	meter,
	pricesNote,
	runButton,
	runStarted,
	table,
	tokenBars,
} from "../ui.js";
import { attemptSessionHref } from "./attempt-session.js";
import type { View } from "./types.js";

type RunTab = "timeline" | "tasks" | "changes" | "report";

const TABS: ReadonlyArray<{ id: RunTab; label: string }> = [
	{ id: "timeline", label: "Timeline" },
	{ id: "tasks", label: "Tasks" },
	{ id: "changes", label: "Changes" },
	{ id: "report", label: "Report" },
];

/** How long typing in the search waits before asking the server. */
const SEARCH_WAIT_MS = 250;

/**
 * A run page opens on its timeline, or on the tab a link names (`?tab=report` from the Overview's "Needs you"). A link
 * from a task session (`?task=<id>`) opens the timeline on that task alone.
 */
export function runView(key: string, runId: string, openOn?: string, openTask?: string): View {
	const path = `${queuePath(key)}/runs/${encodeURIComponent(runId)}`;
	const store = new TimelineStore((query) => api.get<PanelRunEvents>(`${path}/events${query ? `?${query}` : ""}`));
	// DASH-11: an attempt's lines open the session it worked in. DASH-12: a check's lines open the file it kept.
	const timeline = new TimelineView(store, (error) => toast(error.message, "error"), {
		link: (event) =>
			(event.type === "attempt.started" || event.type === "attempt.finished") && event.taskId
				? {
						href: attemptSessionHref(key, runId, event.taskId, attemptOf(event.attempt)),
						label: "Open session",
					}
				: undefined,
		artifact: lineArtifacts(path),
	});
	const fields = new FieldSet();
	let detail: PanelRunDetail | undefined;
	let queue: PanelQueueDetail | undefined;
	let usage: PanelRunTasks | undefined;
	let tab: RunTab = openOn === "tasks" || openOn === "changes" || openOn === "report" ? openOn : "timeline";
	let types = new Set<string>();
	let taskFilter = openTask ?? "";
	/** The run's task branches and their commits, read when the Changes tab is first opened. */
	let changes: { view?: PanelRunCommits; error?: string } | undefined;
	/** What the Changes tab last drew: a live run redraws the page on every record, and an open diff must stay open. */
	let changesShown: typeof changes;
	/** Each commit's diff, read when it is first opened (DASHBOARD §9: diffs fetched per commit). */
	const diffs = new Map<string, { view?: PanelCommitDiff; box: HTMLElement }>();
	let searchTimer: number | undefined;
	const shown = new Map<HTMLElement, string>();
	/** The header's message form is open. */
	let messageOpen = false;
	/** A resume from this page left the queue with no run and tasks waiting, so the page offers to start one. */
	let offerStart = false;
	/** The message form waits to be drawn again until a person stops typing (`onChange`). */
	let stale = false;

	// THE PAGE'S PARTS, MADE ONCE

	const root = h("div", { class: "content" });
	const heading = h("div");
	const pills = h("div", { class: "row" });
	// DASH-10: Pause, Resume, Message and Stop. Each is the queue's own control held to this run, made once and turned
	// on or off in place, so one waiting for its second click stays armed while the run goes on; one that cannot act
	// now is off, saying why. Pause is pause now: the running attempt stops at the end of its turn rather than
	// finishing, as it does when the queue page drains the queue.
	const pause = confirmButton(
		"Pause",
		"Click again to pause",
		() =>
			act(
				() => api.post<PanelRunPause>(`${path}/pause`),
				(result) =>
					result.pausing.length > 0
						? `Pausing. ${result.pausing.length === 1 ? "The attempt stops" : `${result.pausing.length} attempts stop`} at the end of the turn; the next run resumes ${result.pausing.length === 1 ? "it" : "them"}.`
						: "Paused. This run starts no new task.",
				catchUp,
			),
		"",
	);
	const resume = h(
		"button",
		{
			type: "button",
			onclick: () =>
				act(
					() => api.post<PanelRunResume>(`${path}/resume`),
					(result) =>
						result.carriedOn.length > 0
							? "Resumed. The attempt goes on without pausing."
							: !result.idle
								? "Resumed. The run working the queue goes on."
								: result.queued > 0
									? "Resumed. No run is working the queue: start one to go on."
									: "Resumed. Nothing is waiting in the queue.",
					(result) => {
						offerStart = result.idle && result.queued > 0;
						return catchUp();
					},
				),
		},
		"Resume",
	);
	const message = h(
		"button",
		{
			type: "button",
			"aria-expanded": "false",
			onclick: () => {
				messageOpen = !messageOpen;
				render();
			},
		},
		"Message",
	);
	const stop = confirmButton("Stop the run", "Click again to stop", () =>
		act(() => api.post(`${path}/stop`), "Stopping. Running attempts go back to the queue.", catchUp),
	);
	const controlRow = h(
		"div",
		{ class: "row", role: "group", "aria-label": "Run controls" },
		pause,
		resume,
		message,
		stop,
	);
	/** Under the header: what the controls say is happening, the message form, and the offer to start a run. */
	const noteBox = h("div");
	const messageBox = h("div");
	const offerBox = h("div");
	const copyId = h(
		"button",
		{
			type: "button",
			class: "quiet small-button",
			title: "Copy the run's id",
			onclick: () => {
				navigator.clipboard
					.writeText(runId)
					.then(() => toast("Copied the run's id."))
					.catch(() => toast("Copy did not work; select the id instead.", "error"));
			},
		},
		"Copy id",
	);
	const tabButtons = new Map<RunTab, HTMLButtonElement>(
		TABS.map(({ id, label }) => [
			id,
			h(
				"button",
				{
					type: "button",
					role: "tab",
					id: `run-tab-${id}`,
					"aria-controls": "run-tab-panel",
					onclick: () => setTab(id),
				},
				label,
			),
		]),
	);
	const tablist = h("div", { class: "row", role: "tablist", "aria-label": "Run" }, [...tabButtons.values()]);
	// Arrow keys move between the tabs, as a tab list's do.
	tablist.addEventListener("keydown", (event) => {
		if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
		const open = TABS.filter(({ id }) => !tabButtons.get(id)?.disabled);
		const at = open.findIndex(({ id }) => id === tab);
		const next = open[(at + (event.key === "ArrowRight" ? 1 : open.length - 1)) % open.length];
		if (!next) return;
		event.preventDefault();
		setTab(next.id);
		tabButtons.get(next.id)?.focus();
	});
	const taskSelect = h("select", { class: "auto-width", "aria-label": "Show one task" });
	taskSelect.addEventListener("change", () => {
		taskFilter = taskSelect.value;
		void reopen();
	});
	const search = fields.input("search", {
		type: "search",
		placeholder: "Search this run",
		"aria-label": "Search this run",
	});
	search.addEventListener("input", () => {
		window.clearTimeout(searchTimer);
		searchTimer = window.setTimeout(() => void reopen(), SEARCH_WAIT_MS);
	});
	const chips = h("div", { class: "chips", role: "group", "aria-label": "Event types" });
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
	const toolbar = h(
		"div",
		{ class: "stack" },
		h(
			"div",
			{ class: "toolbar" },
			h("div", { class: "row" }, taskSelect, search),
			h(
				"div",
				{ class: "row", role: "group", "aria-label": "Jump" },
				turnField,
				h("button", { type: "button", onclick: () => void jump() }, "Go to turn"),
				h("button", { type: "button", class: "quiet", onclick: () => timeline.latest() }, "Latest"),
			),
		),
		chips,
	);
	const tasksBox = h("div", { class: "stack" });
	const changesBox = h("div", { class: "stack" });
	const reportBox = h("div", { class: "report card" });
	// DASH-08: the Report page ticks off this report's Needs you and links each task's own report.
	const reportLink = h(
		"p",
		{ class: "note" },
		"Its Needs you can be ticked off on ",
		h("a", { href: reportHref(reportIdOf("run", key, runId)) }, "the Report page"),
		", which also links each task's own report.",
	);
	const timelineCard = h("div", { class: "card timeline-card" }, timeline.element);
	const panel = h("div", { id: "run-tab-panel", role: "tabpanel" });
	let mounted = false;

	// READING

	function filter(): TimelineFilter {
		const q = fields.value("search");
		return {
			...(types.size > 0 ? { types: [...types].sort() } : {}),
			...(taskFilter ? { task: taskFilter } : {}),
			...(q ? { q } : {}),
		};
	}

	/** Asks for the records after the ones this page has: on a gap in what the stream sent, and after a control. */
	async function catchUp(): Promise<void> {
		const from = store.next;
		apply({ ...(await api.get<PanelRunDetail>(`${path}?from=${from}`)), from });
	}

	/** Starts the timeline again from its newest page: a filter changed, or the log started over. */
	async function reopen(): Promise<void> {
		let behind: boolean;
		try {
			behind = await store.open(filter());
		} catch (error) {
			toast(error instanceof Error ? error.message : String(error), "error");
			return;
		}
		timeline.reset();
		drawChips();
		// Records the stream pushed while the new page was on its way are past its end: ask for them, or a run that
		// has gone quiet (its last records, "Run finished") would never show them.
		if (behind) void catchUp().catch((error: Error) => toast(error.message, "error"));
	}

	/** Adds what the server sent: an answer to `catchUp`, or a message of the run's stream. */
	function apply(tail: PanelRunTail): void {
		const applied = store.apply(tail);
		detail = { ...tail, events: [], reportHtml: tail.reportHtml ?? detail?.reportHtml };
		render();
		if (applied === "restart") void reopen();
		else if (applied === "gap") void catchUp().catch((error: Error) => toast(error.message, "error"));
		else timeline.render();
	}

	/** The queue's tasks and what each used in this run, for the Tasks tab. */
	async function loadTasks(): Promise<void> {
		[queue, usage] = await Promise.all([
			api.get<PanelQueueDetail>(queuePath(key)).catch(() => queue),
			api.get<PanelRunTasks>(`${path}/tasks`).catch(() => usage),
		]);
		if (tab === "tasks") renderTasks();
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
				if (page) toast(`No attempt reached turn ${turn}${taskFilter ? ` in ${taskFilter}` : ""}.`);
				return;
			}
			// The pages between the newest and that turn, one after another, as scrolling up would load them.
			while (store.start > index && !store.complete) {
				if (!(await timeline.loadOlder())) break;
			}
		}
		timeline.jump(index);
	}

	// DRAWING

	const live = () => detail?.state === "running";

	/** Puts a part's content in place only when its words changed, so what a person is using is left alone. */
	function show(element: HTMLElement, signature: string, build: () => void): void {
		if (shown.get(element) === signature) return;
		shown.set(element, signature);
		build();
	}

	function render(): void {
		if (!detail) return;
		const { run } = detail;
		const lede = [
			run.id,
			run.tiers?.strong
				? `decider ${shortModel(run.tiers.decider)}, strong ${shortModel(run.tiers.strong)}, fast ${shortModel(run.tiers.fast)}`
				: shortModel(run.model),
			run.sandboxChecks === false ? "checks on this machine" : "checks in sandboxes when signed in",
		].join(" · ");
		show(heading, JSON.stringify([detail.queueName, run.startedAt, lede]), () =>
			replace(
				heading,
				h("p", { class: "eyebrow" }, h("a", { href: `#/${queuePath(key)}` }, detail?.queueName), " · run"),
				h("h1", {}, dateTime(run.startedAt)),
				h("p", { class: "lede mono row", style: "font-size: 13px" }, h("span", {}, lede), copyId),
			),
		);
		const states = runControlStates(detail);
		if (!states.message.enabled) messageOpen = false;
		show(
			pills,
			JSON.stringify([
				states.chip,
				run.costUsd,
				run.tokens,
				run.tokensUnknown,
				run.bound,
				run.finishedAt,
				live(),
				detail.attached,
				pricesNote(),
			]),
			() =>
				replace(
					pills,
					statusChip(states.chip.status, states.chip.label),
					h("span", { class: "pill", title: pricesNote() }, `${usd(run.costUsd)} spent`),
					tokensPill(run),
					run.bound
						? h(
								"span",
								{ class: "pill", title: "Attempts in this run that a budget stopped" },
								`budget that bound: ${boundLabel(run.bound)}`,
							)
						: null,
					h("span", { class: "pill" }, run.finishedAt ? duration(run.finishedAt - run.startedAt) : "live"),
					// D-64: a run this panel started on Free stops when the panel closes.
					live() && detail?.attached
						? h("span", { class: "pill", title: ATTACHED_RUN_LIVE }, "attached to the panel")
						: null,
				),
		);
		const buttons: Array<[HTMLButtonElement, ControlState]> = [
			[pause, states.pause],
			[resume, states.resume],
			[message, states.message],
			[stop, states.stop],
		];
		for (const [button, state] of buttons) {
			button.disabled = !state.enabled;
			button.title = state.title;
		}
		message.setAttribute("aria-expanded", String(messageOpen));
		drawNotices(detail, states);
		for (const { id, label } of TABS) {
			const button = tabButtons.get(id);
			if (!button) continue;
			const selected = tab === id;
			button.className = selected ? "primary" : "";
			button.setAttribute("aria-selected", String(selected));
			button.tabIndex = selected ? 0 : -1;
			if (id === "tasks") button.textContent = `${label} · ${run.taskIds.length}`;
			if (id === "report") {
				button.disabled = !detail.reportHtml;
				button.title = detail.reportHtml ? "" : "The report is written when the run ends";
			}
		}
		panel.setAttribute("aria-labelledby", `run-tab-${tab}`);
		toolbar.hidden = tab !== "timeline";
		show(taskSelect, JSON.stringify(run.taskIds), () =>
			replace(
				taskSelect,
				h("option", { value: "" }, "All tasks"),
				run.taskIds.map((task) => h("option", { value: task, selected: task === taskFilter }, task)),
			),
		);
		taskSelect.hidden = run.taskIds.length < 2;
		drawChips();
		show(panel, tab, () => {
			if (tab === "timeline") replace(panel, timelineCard);
			else if (tab === "tasks") replace(panel, tasksBox);
			else if (tab === "changes") replace(panel, changesBox);
			else replace(panel, reportLink, reportBox);
		});
		if (tab === "changes") renderChanges();
		if (tab === "report") renderReport();
		if (!mounted) {
			mounted = true;
			replace(
				root,
				h("div", { class: "page-head" }, heading, h("div", { class: "stack tight" }, pills, controlRow)),
				noteBox,
				messageBox,
				offerBox,
				tablist,
				toolbar,
				panel,
			);
		}
	}

	/**
	 * What the controls say is happening, the message form and the offer to start a run. Each is drawn again only when
	 * its words change, and the form never under a person typing in a field: it waits for `onChange`.
	 */
	function drawNotices(current: PanelRunDetail, states: RunControlStates): void {
		show(noteBox, states.note ?? "", () =>
			replace(noteBox, states.note ? h("p", { class: "notice" }, states.note) : null),
		);
		noteBox.hidden = !states.note;
		const form = messageOpen && states.message.enabled ? states.messageable : undefined;
		const formSignature = JSON.stringify(form ?? null);
		stale = fields.focused && shown.get(messageBox) !== formSignature;
		if (!stale) show(messageBox, formSignature, () => replace(messageBox, form ? messageForm(states) : null));
		messageBox.hidden = !form;
		// Until a run starts or the queue is paused again, from here or anywhere else.
		const offering = offerStart && current.controls.idle && !current.controls.queuePaused;
		show(offerBox, JSON.stringify(offering ? [current.controls.queued, current.controls.startsAttached] : null), () =>
			replace(offerBox, offering ? startOffer(current) : null),
		);
		offerBox.hidden = !offering;
	}

	/** The drawer's message, from the run's header: to its one running attempt, or to the one chosen. */
	function messageForm(states: RunControlStates): HTMLElement {
		const text = fields.textarea("run-message", {
			placeholder: "Tell the agent something. It reads it at the end of its current turn.",
			rows: 3,
			"aria-label": "Message",
		});
		const choice =
			states.messageable.length > 1
				? fields.select(
						"run-message-task",
						states.messageable.map((attempt) => ({
							value: attempt.taskId,
							label: `${attempt.taskId} · ${firstLine(attempt.title, 60)}`,
						})),
					)
				: undefined;
		return h(
			"form",
			{
				class: "stack card",
				onsubmit: (event: Event) => {
					event.preventDefault();
					const taskId = choice?.value ?? states.messageable[0]?.taskId;
					act(
						() => api.post(`${path}/message`, { text: text.value, ...(taskId ? { taskId } : {}) }),
						"Sent. It reaches the agent at the end of its turn.",
						() => {
							fields.set("run-message", "");
							messageOpen = false;
							return catchUp();
						},
					);
				},
			},
			h("h3", {}, "Send a message"),
			choice ? h("label", { class: "field" }, "To", choice) : null,
			text,
			h("div", {}, h("button", { class: "primary", type: "submit" }, "Send")),
		);
	}

	/** After a resume leaves the queue with no run (D-63, D-64): the queue's own start, attached on Free. */
	function startOffer(current: PanelRunDetail): HTMLElement {
		const { controls } = current;
		return h(
			"div",
			{ class: "notice row between" },
			h(
				"span",
				{},
				`No run is working the queue, and ${plural(controls.queued, "task")} ${controls.queued === 1 ? "waits" : "wait"}. A paused attempt resumes its session.`,
			),
			runButton("Start a run", { attached: controls.startsAttached }, (confirmed) =>
				act(
					() => api.post<PanelRunStart>(`${queuePath(key)}/run`, confirmed),
					runStarted,
					() => {
						offerStart = false;
						window.location.hash = `#/${queuePath(key)}`;
					},
				),
			),
			controls.startsAttached ? h("span", { class: "note" }, ATTACHED_RUN_NOTE) : null,
		);
	}

	/**
	 * A chip for every type of record the run wrote, with how many; none pressed shows them all. A chip stays the same
	 * button as its count grows, so one a keyboard is on keeps its focus.
	 */
	function drawChips(): void {
		const counts = store.types;
		const total = Object.values(counts).reduce((sum, count) => sum + count, 0);
		const names = Object.keys(counts).sort();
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
			...names.map((name) =>
				chip(name, `${name.replace(".", " ")} · ${(counts[name] ?? 0).toLocaleString()}`, types.has(name)),
			),
		];
		show(chips, JSON.stringify(names), () => {
			const focused = [...chipButtons.values()].find((button) => button === document.activeElement);
			replace(chips, wanted);
			focused?.focus();
		});
	}

	function toggleType(name: string): void {
		if (name === "") types = new Set();
		else if (types.has(name)) types.delete(name);
		else types.add(name);
		drawChips();
		void reopen();
	}

	function setTab(next: RunTab): void {
		tab = next;
		render();
		if (next === "tasks") void loadTasks();
		if (next === "timeline") timeline.render();
	}

	/** Reads the run's task branches and their commits, once. */
	function loadChanges(): void {
		if (changes) return;
		changes = {};
		api.get<PanelRunCommits>(`${path}/commits`)
			.then((view) => {
				changes = { view };
			})
			.catch((error: Error) => {
				changes = { error: error.message };
			})
			.finally(() => {
				if (tab === "changes") renderChanges();
			});
	}

	function renderChanges(): void {
		if (changes !== undefined && changes === changesShown) return;
		changesShown = changes;
		if (!changes?.view && !changes?.error) {
			loadChanges();
			replace(changesBox, h("p", { class: "loading" }, "Reading the branches…"));
			return;
		}
		if (changes.error || !changes.view) {
			replace(changesBox, h("p", { class: "notice" }, changes.error ?? "The branches could not be read."));
			return;
		}
		const { tasks } = changes.view;
		replace(
			changesBox,
			tasks.length === 0
				? h("div", { class: "empty" }, h("p", {}, "No task in this run has started an attempt yet."))
				: tasks.map((task) =>
						h(
							"section",
							{ class: "card stack" },
							h(
								"div",
								{ class: "card-head" },
								h(
									"div",
									{},
									h("h3", {}, task.title ?? task.taskId),
									h(
										"p",
										{ class: "mono small faint" },
										`${task.taskId} · ${task.branch}${task.base ? ` from ${task.base}` : ""}`,
									),
								),
								task.exists ? null : h("span", { class: "pill" }, "branch gone"),
							),
							!task.exists
								? h(
										"p",
										{ class: "muted" },
										`${task.branch} is no longer in the repository, so its commits cannot be shown.`,
									)
								: task.commits.length === 0
									? h("p", { class: "muted" }, `${task.branch} has no commits of its own yet.`)
									: h(
											"div",
											{ class: "stack commits" },
											task.commits.map((commit) => commitDetails(commit)),
											task.more
												? h("p", { class: "faint small" }, "Older commits on the branch are not listed.")
												: null,
										),
						),
					),
			h(
				"p",
				{ class: "faint small" },
				"Each branch's commits since the branch it started from, newest first. Open one to read its diff; a long diff is cut to fit.",
			),
		);
	}

	/** A commit that opens to its diff, read the first time it is opened. */
	function commitDetails(commit: PanelRunCommits["tasks"][number]["commits"][number]): HTMLElement {
		const box = diffs.get(commit.sha)?.box ?? h("div", { class: "detail stack" });
		return h(
			"details",
			{
				class: "commit",
				ontoggle: (event: Event) => {
					if ((event.target as HTMLDetailsElement).open) loadDiff(commit.sha, box);
				},
			},
			h(
				"summary",
				{ class: "mono small" },
				`${commit.sha.slice(0, 10)}  `,
				h("span", {}, commit.subject),
				commit.attempt ? h("span", { class: "pill" }, `attempt ${commit.attempt}`) : null,
				h("span", { class: "faint" }, `  ${commit.author} · ${ago(commit.at)}`),
			),
			box,
		);
	}

	function loadDiff(sha: string, box: HTMLElement): void {
		if (diffs.has(sha)) return;
		diffs.set(sha, { box });
		replace(box, h("p", { class: "loading" }, "Reading the commit…"));
		api.get<PanelCommitDiff>(`${path}/diff?commit=${encodeURIComponent(sha)}`)
			.then((view) => {
				diffs.set(sha, { view, box });
				replace(box, commitBody(view));
			})
			.catch((error: Error) => {
				// Asked again the next time it is opened.
				diffs.delete(sha);
				replace(box, h("p", { class: "notice" }, error.message));
			});
	}

	function renderTasks(): void {
		if (!detail) return;
		const byId = new Map((queue?.tasks ?? []).map((task) => [task.id, task]));
		const rows = detail.run.taskIds.map((id) => ({
			id,
			task: byId.get(id),
			usage: usage?.tasks[id] ?? EMPTY_USAGE,
		}));
		replace(
			tasksBox,
			runTokens(detail.run, live()),
			table(
				[
					{
						label: "Task",
						cell: (row: (typeof rows)[number]) => [
							h(
								"div",
								{ class: "row" },
								row.task
									? statusChip(
											row.task.stopped ? "paused" : row.task.status,
											row.task.stopped ? "stopped" : row.task.status,
										)
									: null,
								h(
									"a",
									{ class: "title", href: `#/${queuePath(key)}?task=${encodeURIComponent(row.id)}` },
									row.task?.title ?? row.id,
								),
							),
							h(
								"div",
								{ class: "sub" },
								[
									row.id,
									row.task?.route ? `${row.task.route.tier} · ${shortModel(row.task.route.model)}` : undefined,
								]
									.filter(Boolean)
									.join(" · "),
							),
						],
					},
					{
						label: "Turns",
						cell: (row) =>
							budgetCell(
								`${row.usage.turns ?? 0} of ${row.task?.budgets.turns ?? DASH}`,
								row.usage.turns,
								row.task?.budgets.turns,
							),
					},
					{
						label: "Spend",
						cell: (row) =>
							row.task?.budgets.usd
								? budgetCell(
										`${usd(row.usage.costUsd)} of ${usd(row.task.budgets.usd)}`,
										row.usage.costUsd,
										row.task.budgets.usd,
									)
								: h("span", { class: "num" }, usd(row.usage.costUsd)),
					},
					{
						label: "In this run",
						class: "small",
						cell: (row) =>
							[
								row.usage.attempts ? plural(row.usage.attempts, "attempt") : undefined,
								row.usage.handoffs ? plural(row.usage.handoffs, "fresh session") : undefined,
								row.usage.consults ? plural(row.usage.consults, "consult") : undefined,
								row.usage.controls ? plural(row.usage.controls, "command") : undefined,
								row.usage.outcome ? `ended ${row.usage.outcome.replaceAll("_", " ")}` : undefined,
								...row.usage.bound.map(
									(bound) => `${BUDGET_WORDS[bound.budget]} budget bound attempt ${bound.attempt}`,
								),
							]
								.filter(Boolean)
								.join(" · ") || DASH,
					},
					{
						label: "Judge",
						cell: (row) =>
							row.usage.review
								? h("span", { class: "small" }, firstLine(row.usage.review, 120))
								: h("span", { class: "faint small" }, "not reviewed"),
					},
					{
						label: "",
						cell: (row) => [
							// DASH-11: the session of its latest attempt in this run.
							row.usage.attempts > 0
								? h(
										"a",
										{
											class: "button quiet",
											href: attemptSessionHref(
												key,
												runId,
												row.id,
												row.usage.lastAttempt ?? row.usage.attempts,
											),
										},
										"Open session",
									)
								: null,
							row.task?.status === "running" && live()
								? h(
										"a",
										{ class: "button", href: `#/${queuePath(key)}?task=${encodeURIComponent(row.id)}` },
										"Controls",
									)
								: null,
						],
					},
				],
				rows,
				{ empty: "No task has started in this run yet." },
			),
			h(
				"p",
				{ class: "faint small" },
				`The judge is the Decider's review of a verified task. Pause, Resume, Message and Stop are at the top of this page; a running task's budget and cancel are in its queue drawer. ${pricesNote()}`,
			),
		);
	}

	function renderReport(): void {
		reportLink.hidden = !detail?.reportHtml;
		show(reportBox, detail?.reportHtml ?? "", () => {
			if (!detail?.reportHtml) {
				replace(reportBox, h("p", { class: "faint" }, "The report is written when the run ends."));
				return;
			}
			// The server renders the report with raw HTML escaped and only safe links kept.
			reportBox.innerHTML = detail.reportHtml;
		});
	}

	return {
		element: root,
		get title() {
			return detail ? `${detail.queueName} · run` : runId;
		},
		async load() {
			// The newest page first, then the run's summary from where that page ends: the page never holds the whole log.
			await store.open(filter());
			const from = store.next;
			apply({ ...(await api.get<PanelRunDetail>(`${path}?from=${from}`)), from });
			if (tab === "tasks") void loadTasks();
		},
		onChange() {
			// The records come on the stream; only the Tasks tab reads again.
			if (tab === "tasks") void loadTasks();
			if (stale && !fields.focused) render();
		},
		stream() {
			return {
				path: `${path}/stream?from=${store.next}`,
				on: { records: (data) => apply(JSON.parse(data) as PanelRunTail) },
			};
		},
		dispose() {
			window.clearTimeout(searchTimer);
			timeline.dispose();
		},
	};
}

const EMPTY_USAGE: PanelRunTaskUsage = { bound: [], attempts: 0, handoffs: 0, consults: 0, controls: 0 };

/** A record's attempt number; an attempt record without one is the first. */
function attemptOf(value: unknown): number {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : 1;
}

/** The run's tokens in its header, with the buckets on hover, or nothing before an attempt has ended. */
function tokensPill(run: PanelRunSummary): HTMLElement | null {
	if (run.tokens) {
		const left = run.tokensUnknown
			? `; ${plural(run.tokensUnknown, "attempt")} logged before token counts left out`
			: "";
		return h(
			"span",
			{ class: "pill", title: `${bucketsLine(run.tokens)}, from the attempts that ended${left}` },
			`${tokenCount(tokenTotal(run.tokens))} tokens`,
		);
	}
	return run.tokensUnknown
		? h("span", { class: "pill", title: "This run's log is older than token counts" }, "tokens unknown")
		: null;
}

/**
 * The run's tokens by bucket, cache writes apart (DASH-07), summed from its attempts' records as its spend is: an
 * attempt's tokens count once it ends. A log older than token counts says so, rather than showing none.
 */
function runTokens(run: PanelRunSummary, live: boolean): HTMLElement {
	const counted: PanelTokenBuckets | undefined = run.tokens;
	const unknown = run.tokensUnknown ?? 0;
	return h(
		"div",
		{ class: "card stack" },
		h(
			"div",
			{ class: "row between" },
			h("h2", {}, "Tokens by bucket"),
			h("span", { class: "num mono" }, counted ? `${tokenCount(tokenTotal(counted))} in all` : DASH),
		),
		counted ? tokenBars(counted, "Tokens this run's attempts used, by bucket") : null,
		h(
			"p",
			{ class: "faint small" },
			[
				counted
					? "From the record of each attempt that ended, as the run's spend is. Cache writes are shown apart: providers bill them above input."
					: unknown > 0
						? "Unknown: this run's log is older than token counts."
						: live
							? "An attempt's tokens are counted when it ends."
							: "No attempt ended in this run.",
				counted && unknown > 0
					? ` ${plural(unknown, "attempt")} logged before token counts ${unknown === 1 ? "is" : "are"} not in them.`
					: "",
				counted && live ? " A running attempt's tokens are counted when it ends." : "",
				" The Decider's calls record their spend, not their tokens.",
			].join(""),
		),
	);
}

/** One commit: its message, the files it changed, and its patch, said when it was cut. */
function commitBody(view: PanelCommitDiff): Child {
	const added = view.files.reduce((sum, file) => sum + (file.added ?? 0), 0);
	const deleted = view.files.reduce((sum, file) => sum + (file.deleted ?? 0), 0);
	return [
		view.body ? h("p", { class: "small muted", style: "white-space: pre-wrap" }, view.body) : null,
		h(
			"p",
			{ class: "mono small" },
			`${plural(view.files.length, "file")}${view.filesTruncated ? " or more" : ""} · +${added} −${deleted} · on ${view.branches.join(", ")}`,
		),
		view.files.length > 0
			? h(
					"ul",
					{ class: "plain mono small" },
					view.files.map((file) =>
						h(
							"li",
							{},
							h(
								"span",
								{ class: "faint" },
								file.added === undefined ? "binary " : `+${file.added} −${file.deleted ?? 0} `,
							),
							file.path,
						),
					),
				)
			: null,
		view.patch ? diffBlock(view.patch) : h("p", { class: "muted" }, "The commit changes no file's text."),
		view.truncated
			? h("p", { class: "notice" }, "The diff was cut to fit the page. git show on the commit gives all of it.")
			: null,
	];
}

function budgetCell(label: string, used: number | undefined, limit: number | undefined): HTMLElement {
	return h("div", { class: "meter-cell" }, h("span", { class: "num small" }, label), meter(used, limit, label));
}
