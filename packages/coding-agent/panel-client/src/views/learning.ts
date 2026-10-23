/**
 * Learning: what refine has written for this machine, what each refinement expected, snapshots to go back to, and the
 * switch that stops refine writing. Every entry is an expectation: no run records an observed outcome, so nothing in
 * the entries themselves says a refinement helped.
 *
 * Whether learning helps at all is answered in one place only: the three-arm ablation (TEAM-15), which runs the same
 * task stream with learning on, off and frozen and compares the arms. Until every arm has enough finished tasks the
 * page says so and shows no rate.
 */

import type {
	PanelClient,
	PanelClientFact,
	PanelLearning,
	PanelLearningArm,
	PanelLearningEntry,
	PanelLearningShare,
	PanelLessonProposal,
	PanelShareLine,
	PanelWorkflowChange,
} from "../../../src/panel/api-types.js";
import { api } from "../api.js";
import { confirmButton, h, replace } from "../dom.js";
import { ago, DASH, dateTime, firstLine, plural, share, usd } from "../format.js";
import { act, FieldSet, flag, pageHead, section, table } from "../ui.js";
import type { View } from "./types.js";

export function learningView(): View {
	const root = h("div", { class: "content" });
	const fields = new FieldSet();
	let data: PanelLearning | undefined;
	let kind = "";

	async function refresh(): Promise<void> {
		data = await api.get<PanelLearning>("learning");
		render();
	}

	const post = (path: string, body: unknown, done: string) =>
		act(
			() => api.post<PanelLearning>(`learning/${path}`, body),
			done,
			(next) => {
				if (next && typeof next === "object") data = next as PanelLearning;
				render();
			},
		);

	function render(): void {
		if (!data) return;
		const learning = data;
		const kinds = [...new Set(learning.entries.map((entry) => entry.kind))];
		const entries = learning.entries.filter((entry) => !kind || entry.kind === kind);
		const label = fields.input("snapshot-label", { placeholder: "A label for the snapshot (optional)" });
		const writes = learning.queueLearning.reduce((sum, row) => sum + row.writes, 0);
		replace(
			root,
			pageHead(
				"Learning",
				learning.enabled ? "Refine is writing" : "Refine is paused",
				"What the harness has written about how to work, and whether it helped. It helps only when the ablation below says so.",
				learning.enabled
					? confirmButton(
							"Pause learning",
							"Click again to pause",
							() => post("pause", {}, "Paused. Sessions still read what refine wrote; it writes nothing new."),
							"",
						)
					: h(
							"button",
							{
								type: "button",
								class: "primary",
								onclick: () => post("resume", {}, "Refine writes again from the next session."),
							},
							"Resume learning",
						),
			),
			h(
				"div",
				{ class: "tiles" },
				h(
					"div",
					{ class: "tile" },
					h("span", { class: "eyebrow" }, "Did it help"),
					didItHelp(learning.ablation),
					h("span", { class: "note" }, learning.ablation.note),
				),
				h(
					"div",
					{ class: "tile" },
					h("span", { class: "eyebrow" }, "Entries"),
					h("span", { class: "value" }, String(learning.entries.length)),
					h("span", { class: "note" }, kinds.join(", ") || "none yet"),
				),
				h(
					"div",
					{ class: "tile" },
					h("span", { class: "eyebrow" }, "Written by queue runs · 30 days"),
					h("span", { class: "value" }, String(writes)),
					h("span", { class: "note" }, "refinements in task sessions; activity, not improvement"),
				),
				h(
					"div",
					{ class: "tile" },
					h("span", { class: "eyebrow" }, "Snapshots"),
					h("span", { class: "value" }, String(learning.snapshots.length)),
					h(
						"span",
						{ class: "note" },
						learning.snapshots[0] ? `latest ${ago(learning.snapshots[0].createdAt)}` : "none yet",
					),
				),
			),
			...(learning.client ? [whatRelayKnowsAboutYou(learning.client, post)] : []),
			...(learning.gate?.on ? [whatRelayLearned(learning, post)] : []),
			...(learning.workflowChanges ? [workflowChanges(learning.workflowChanges, post)] : []),
			...(learning.share ? [shareWhatRelayLearned(learning.share, post)] : []),
			section(
				"What it has learned",
				h(
					"div",
					{ class: "chips" },
					["", ...kinds].map((value) =>
						h(
							"button",
							{
								type: "button",
								class: `chip${kind === value ? " active" : ""}`,
								"aria-pressed": kind === value ? "true" : "false",
								onclick: () => {
									kind = value;
									render();
								},
							},
							value || "All",
						),
					),
				),
				table(
					[
						{
							label: "Entry",
							cell: (entry: PanelLearningEntry) =>
								h(
									"details",
									{},
									h(
										"summary",
										{},
										h("span", { class: "title" }, entry.title || entry.id),
										" ",
										h("span", { class: "pill" }, entry.kind),
									),
									h("pre", { class: "term" }, entry.content),
								),
						},
						{ label: "Scope", class: "mono small", cell: (entry) => entry.scope ?? "global" },
						{ label: "Written by", class: "small", cell: (entry) => provenance(entry) },
						{
							label: "Changed",
							class: "num",
							cell: (entry) => (entry.updatedAt ? ago(Date.parse(entry.updatedAt)) : DASH),
						},
						{
							label: "",
							cell: (entry) =>
								confirmButton("Forget", "Click again to forget", () =>
									post(
										"forget",
										{ kind: entry.kind, id: entry.id },
										`Forgot ${entry.title || entry.id}. A snapshot was taken first.`,
									),
								),
						},
					],
					entries,
					{ empty: "Refine has written nothing yet." },
				),
				h("p", { class: "faint small mono" }, learning.statePath),
			),
			section(
				"What each refinement expected",
				h(
					"p",
					{ class: "muted small" },
					"Newest first. Each says what it expected to change; none records what did.",
				),
				table(
					[
						{
							label: "Refinement",
							cell: (row: PanelLearning["history"][number]) => [
								h("div", { class: "title" }, firstLine(row.summary, 120) || row.id),
								h("div", { class: "sub" }, row.id),
							],
						},
						{
							label: "Expected",
							cell: (row) => [flag("off", "expected"), " ", firstLine(row.expectedOutcome, 160) || DASH],
						},
						{
							label: "Edits",
							class: "num",
							cell: (row) => (row.rollbackOf ? `rolled back ${row.rollbackOf}` : plural(row.edits, "edit")),
						},
						{ label: "Scope", class: "mono small", cell: (row) => row.scope ?? "global" },
					],
					learning.history,
					{ empty: "No refinement recorded yet." },
				),
			),
			section(
				"Snapshots",
				h(
					"p",
					{ class: "muted small" },
					"A snapshot keeps what refine has written so far. Restoring one takes a snapshot of the current state first, so it can be undone.",
				),
				h(
					"div",
					{ class: "row grow" },
					label,
					h(
						"button",
						{
							type: "button",
							class: "primary",
							onclick: () => {
								post("snapshot", { label: fields.value("snapshot-label") }, "Snapshot taken.");
								fields.set("snapshot-label", "");
							},
						},
						"Take a snapshot",
					),
				),
				table(
					[
						{
							label: "Snapshot",
							cell: (snapshot: PanelLearning["snapshots"][number]) => [
								h("div", { class: "title" }, snapshot.label ?? snapshot.id),
								h("div", { class: "sub" }, snapshot.id),
							],
						},
						{ label: "Taken", class: "num", cell: (snapshot) => dateTime(snapshot.createdAt) },
						{ label: "Entries", class: "num", cell: (snapshot) => String(snapshot.entries) },
						{
							label: "",
							cell: (snapshot) =>
								confirmButton(
									"Restore",
									"Click again to restore",
									() => post("restore", { id: snapshot.id }, "Restored. Sessions that start now read it."),
									"",
								),
						},
					],
					learning.snapshots,
					{ empty: "No snapshot yet." },
				),
			),
			section(
				"The learning ablation",
				h(
					"p",
					{ class: "muted small" },
					learning.ablation.enabled
						? "Each task is put in one of three arms from its id, so the same task always lands in the same arm: on reads and writes what has been learned, frozen reads it and writes nothing back, off does neither. An arm's rate is shown only once it has enough finished tasks to mean something."
						: "The three-arm ablation is off, so every task runs with learning on. Turn it on in the organization's policy to split the task stream between learning on, off and frozen and measure what learning is worth here.",
				),
				table(
					[
						{ label: "Arm", cell: (row: PanelLearningArm) => h("span", { class: "pill" }, row.arm) },
						{
							label: "Resolved",
							class: "num",
							cell: (row) => (row.finished > 0 ? `${row.resolved}/${row.finished}` : DASH),
						},
						{ label: "Rate", class: "num", cell: (row) => share(row.rate) },
						{
							label: "95% interval",
							class: "num",
							// Shown only once the arm has enough tasks: below that the interval is nearly the whole range
							// and printing it invites reading a difference into noise.
							cell: (row) =>
								row.finished >= learning.ablation.minPerArm && row.low !== undefined && row.high !== undefined
									? `${share(row.low)} – ${share(row.high)}`
									: DASH,
						},
						{
							label: "Turns per task",
							class: "num",
							cell: (row) => (row.turns === undefined ? DASH : String(Math.round(row.turns))),
						},
						{ label: "Spend per task", class: "num", cell: (row) => usd(row.usdPerTask) },
						{
							label: "Still needs",
							class: "num",
							cell: (row) => {
								const need = learning.ablation.needs.find((entry) => entry.arm === row.arm);
								return need ? plural(need.tasks, "task") : DASH;
							},
						},
					],
					learning.ablation.arms,
					{ empty: "No arm has run yet." },
				),
			),
			section(
				"By repository",
				table(
					[
						{ label: "Repository", cell: (row: PanelLearning["queueLearning"][number]) => row.name },
						{ label: "Refinements in 30 days", class: "num", cell: (row) => String(row.writes) },
					],
					learning.queueLearning,
					{ empty: "No repository yet." },
				),
			),
		);
	}

	return {
		element: root,
		title: "Learning",
		load: refresh,
		onChange() {},
		dispose() {},
	};
}

/**
 * "What Relay knows about you" (D-96): one line per fact, with where it came from. A fact that may have come from
 * someone else waits here with Keep and Forget; every other fact is in use already and has a Forget.
 */
function whatRelayKnowsAboutYou(
	client: PanelClient,
	post: (path: string, body: unknown, done: string) => unknown,
): HTMLElement {
	const waiting = client.facts.filter((fact) => fact.held).length;
	return section(
		"What Relay knows about you",
		h(
			"p",
			{ class: "muted small" },
			`${waiting > 0 ? `${plural(waiting, "fact")} ${waiting === 1 ? "waits" : "wait"} for you. ` : ""}${client.words}`,
		),
		client.facts.length === 0
			? h(
					"div",
					{ class: "empty" },
					h(
						"p",
						{},
						"Nothing yet. Relay learns from what you tell it in chat, your About you answers, and what happens to its pull requests.",
					),
				)
			: h(
					"div",
					{ class: "stack" },
					client.facts.map((fact) => clientFactRow(fact, post)),
				),
		h(
			"div",
			{ class: "row" },
			client.facts.length > 0
				? confirmButton("Forget everything", "Click again to forget everything Relay knows about you", () =>
						post("client-forget-all", {}, "Relay forgot everything it knew about you."),
					)
				: false,
			h(
				"span",
				{ class: "faint small mono" },
				`${client.path}${client.replaced > 0 ? ` · ${plural(client.replaced, "older fact")} replaced` : ""}`,
			),
		),
	);
}

function clientFactRow(
	fact: PanelClientFact,
	post: (path: string, body: unknown, done: string) => unknown,
): HTMLElement {
	return h(
		"div",
		{
			class: "row grow",
			title: fact.held ? `${fact.source}\nNot used until you keep it: ${fact.held}.` : fact.source,
		},
		fact.held ? flag("warn", "waits") : flag("on", "in use"),
		h("span", { class: "title" }, fact.text),
		h(
			"span",
			{ class: "muted small" },
			`${fact.kind}, ${fact.sure}${fact.project ? ` · ${fact.project}` : ""} · ${fact.source}`,
		),
		fact.held
			? h(
					"button",
					{
						type: "button",
						class: "primary",
						onclick: () => post("client-keep", { id: fact.id }, `Kept: ${fact.text}.`),
					},
					"Keep",
				)
			: false,
		h(
			"button",
			{ type: "button", onclick: () => post("client-forget", { id: fact.id }, `Forgot: ${fact.text}.`) },
			"Forget",
		),
	);
}

/**
 * "What Relay learned · personal" (D-90): one line per lesson. A lesson that passed the gate is already in use; one held
 * back (tainted, or a check failed) waits here with Keep and Forget, and nothing else is asked of the person.
 */
function whatRelayLearned(
	learning: PanelLearning,
	post: (path: string, body: unknown, done: string) => unknown,
): HTMLElement {
	const lessons = learning.proposals ?? [];
	const waiting = learning.gate?.waiting ?? 0;
	return section(
		"What Relay learned · personal",
		h(
			"p",
			{ class: "muted small" },
			waiting > 0
				? `${plural(waiting, "lesson")} ${waiting === 1 ? "waits" : "wait"} for you. Lessons that pass the checks are in use already.`
				: "Lessons that pass the checks are in use already. Nothing waits for you.",
		),
		lessons.length === 0
			? h("div", { class: "empty" }, h("p", {}, "Nothing learned yet."))
			: h(
					"div",
					{ class: "stack" },
					lessons.map((lesson) => lessonRow(lesson, post)),
				),
	);
}

/**
 * D-97: the changes Relay proposes to saved workflows, one line each, as a held lesson is shown: Keep writes the change
 * to the workflow's file, Forget drops it. The line's tooltip is the change itself.
 */
function workflowChanges(
	changes: readonly PanelWorkflowChange[],
	post: (path: string, body: unknown, done: string) => unknown,
): HTMLElement {
	return section(
		"Workflow changes · personal",
		h(
			"p",
			{ class: "muted small" },
			changes.length > 0
				? `${plural(changes.length, "change")} to your saved workflows ${changes.length === 1 ? "waits" : "wait"} for you. Nothing changes until you press Keep.`
				: "Nothing waits for you. After a few runs of a workflow, Relay may propose a change to it here.",
		),
		changes.length === 0
			? false
			: h(
					"div",
					{ class: "stack" },
					changes.map((change) =>
						h(
							"div",
							{ class: "row grow", title: change.diff },
							flag("warn", "waits"),
							h("span", { class: "title" }, change.line),
							h("span", { class: "muted small" }, `${change.queueName} · ${ago(change.createdAt)}`),
							h(
								"button",
								{
									type: "button",
									class: "primary",
									onclick: () =>
										post("keep-workflow", { queue: change.queue, id: change.id }, `Kept: ${change.line}.`),
								},
								"Keep",
							),
							h(
								"button",
								{
									type: "button",
									onclick: () =>
										post(
											"forget-workflow",
											{ queue: change.queue, id: change.id },
											`Forgot: ${change.line}.`,
										),
								},
								"Forget",
							),
						),
					),
				),
	);
}

function lessonRow(
	lesson: PanelLessonProposal,
	post: (path: string, body: unknown, done: string) => unknown,
): HTMLElement {
	const state =
		lesson.status === "held"
			? flag("warn", "waits")
			: lesson.status === "live"
				? flag("on", "in use")
				: flag("off", "refused");
	return h(
		"div",
		{ class: "row grow", title: `${lesson.why}\n${lesson.source} · ${lesson.model} · ${lesson.taint}` },
		state,
		h("span", { class: "title" }, lesson.title),
		h("span", { class: "muted small" }, `${lesson.gate} · ${lesson.source} · ${lesson.model}`),
		lesson.canKeep
			? h(
					"button",
					{
						type: "button",
						class: lesson.status === "held" ? "primary" : "",
						onclick: () => post("keep", { id: lesson.id }, `Kept ${lesson.title}.`),
					},
					"Keep",
				)
			: false,
		lesson.canForget
			? h(
					"button",
					{ type: "button", onclick: () => post("forget-lesson", { id: lesson.id }, `Forgot ${lesson.title}.`) },
					"Forget",
				)
			: false,
	);
}

/**
 * "Share what Relay learned" (D-94): the words that say exactly what goes out, the person's switch, and every lesson a
 * send would carry, as it would carry it. Off until the person turns it on, and nothing is sent until they press Share
 * now.
 */
function shareWhatRelayLearned(
	share: PanelLearningShare,
	post: (path: string, body: unknown, done: string) => unknown,
): HTMLElement {
	const due = share.lines.filter((line) => line.state !== "sent");
	const blocked = !share.gate
		? "Lessons are proposals only with the learning gate on (learning.proposals). Without it nothing records which model wrote a lesson or what its session read, so no lesson can be shared."
		: !share.signedIn
			? "This machine is not signed in to Relay, so nothing can be sent."
			: !share.address
				? "There is no address to share with from here, so nothing can be sent."
				: undefined;
	const body = share.machine
		? { consent: share.consent, machine: share.machine, lessons: due.map((line) => line.lesson) }
		: undefined;
	return section(
		"Share what Relay learned",
		h(
			"div",
			{ class: "row grow" },
			share.on ? flag("on", "on") : flag("off", "off"),
			h(
				"span",
				{ class: "muted small" },
				share.on
					? `you agreed to these words, version ${share.consent}`
					: `these words are version ${share.consent}`,
			),
		),
		...share.words.map((words) => h("p", { class: "small" }, words)),
		h(
			"div",
			{ class: "row" },
			share.on
				? h(
						"button",
						{
							type: "button",
							onclick: () => post("share", { on: false }, "Sharing is off. Nothing more will be sent."),
						},
						"Turn sharing off",
					)
				: h(
						"button",
						{
							type: "button",
							class: "primary",
							onclick: () =>
								post("share", { on: true }, "Sharing is on. Nothing is sent until you press Share now."),
						},
						"Turn sharing on",
					),
			share.on && !blocked && due.length > 0
				? h(
						"button",
						{ type: "button", class: "primary", onclick: () => post("share-now", {}, "Asked relayevals.com.") },
						"Share now",
					)
				: false,
			share.machine && share.signedIn && share.address
				? confirmButton("Delete what was shared", "Click again to ask relayevals.com to delete it", () =>
						post("share-delete", {}, "Asked relayevals.com to delete what this machine shared."),
					)
				: false,
		),
		blocked ? h("p", { class: "muted small" }, blocked) : false,
		share.last
			? h("p", { class: "muted small" }, `${share.last.words} ${dateTime(Date.parse(share.last.at))}`)
			: false,
		table(
			[
				{
					label: "Lesson, as it would be sent",
					cell: (line: PanelShareLine) =>
						h(
							"details",
							{},
							h(
								"summary",
								{},
								h("span", { class: "title" }, line.lesson.title),
								" ",
								h("span", { class: "pill" }, line.lesson.kind),
							),
							h("pre", { class: "term" }, line.lesson.text),
						),
				},
				{ label: "Model", class: "mono small", cell: (line) => line.lesson.model },
				{ label: "Passed tasks", class: "num", cell: (line) => String(line.lesson.passes) },
				{ label: "Taken out", class: "mono small", cell: (line) => line.replaced.join(" ") || DASH },
				{
					label: "",
					class: "small",
					cell: (line) =>
						line.state === "sent" ? "sent" : line.state === "new" ? "not sent yet" : "sent; more passes since",
				},
			],
			share.lines,
			{
				empty: `No lesson qualifies yet: each needs ${plural(share.minPassingTasks, "task")} that used it and then passed their checks.`,
			},
		),
		body
			? h(
					"details",
					{},
					h("summary", { class: "small" }, "The request Share now would send"),
					h("pre", { class: "term" }, JSON.stringify(body, null, 2)),
				)
			: false,
		share.waiting.length > 0
			? h(
					"p",
					{ class: "muted small" },
					`${plural(share.waiting.length, "lesson")} not proven yet: ${share.waiting.map((lesson) => `${lesson.title} (${lesson.why})`).join("; ")}.`,
				)
			: false,
		share.refused.length > 0
			? h(
					"div",
					{ class: "stack" },
					h("p", { class: "muted small" }, "Never sent as they are:"),
					share.refused.map((lesson) =>
						h(
							"div",
							{ class: "row grow small" },
							flag("off", "kept here"),
							h("span", { class: "title" }, lesson.title),
							h("span", { class: "muted" }, lesson.why),
						),
					),
				)
			: false,
	);
}

/** The tile's answer: a difference in points once every arm has enough tasks, and otherwise plainly that it has not. */
function didItHelp(ablation: PanelLearning["ablation"]): HTMLElement {
	const on = ablation.arms.find((arm) => arm.arm === "on")?.rate;
	const off = ablation.arms.find((arm) => arm.arm === "off")?.rate;
	if (ablation.status !== "measured" || on === undefined || off === undefined) {
		return h("span", { class: "unmeasured" }, ablation.enabled ? "Not enough data yet" : "Not yet measurable");
	}
	const separated = (ablation.separated ?? []).some(
		([left, right]) => (left === "on" && right === "off") || (left === "off" && right === "on"),
	);
	const points = Math.round((on - off) * 100);
	return h(
		"span",
		{ class: separated ? "value" : "unmeasured" },
		`${points > 0 ? "+" : points < 0 ? "\u2212" : "\u00b1"}${Math.abs(points)} pts`,
	);
}

function provenance(entry: PanelLearningEntry): string {
	const source = entry.source ?? "";
	if (!source) return "not recorded";
	if (/refine|auto/iu.test(source)) return `refine (${source})`;
	return source;
}
