/**
 * 7 · The first plan (D-83). The queue's own planner (`relay queue plan`, the panel's plan job) splits the person's
 * words into tasks, shown in plain words with a time where this computer can say one. Start runs the queue as Relay
 * does today (on Free, attached to the `relay` that opened the window, after a second click); Change the plan takes the
 * plan's tasks back out and goes back to the idea. Anything typed below is added to the queue as a task of its own.
 *
 * For someone who codes every day the step is the first-task suggestions instead (`relay queue suggest`): the
 * repository's failing checks, open issues, coverage gaps and TODO notes, as the panel's First tasks offers them.
 */

import { typedCommandsIn } from "../../../../src/core/self/typed-command.js";
import type {
	PanelSuggestions,
	PanelTask,
	SelfRecord,
	WindowPlanView,
	WindowSetupView,
	WindowState,
} from "../../../../src/panel/api-types.js";
import { api, queuePath, taskPath } from "../../api.js";
import { h, onEnter, replace } from "../../dom.js";
import { go, type Screen } from "../screen.js";
import { frame } from "../shell.js";
import { actions, button, caption, done, eyebrow, heading, lead, problem, readState, tick } from "../ui.js";
import { FREE_RUN_NOTICE, projectLine } from "./project.js";

const POLL_MS = 700;

interface CliJob {
	id: string;
	phase: "working" | "done" | "failed";
	lines: string[];
}

async function queueOf(): Promise<{ key: string; path: string } | undefined> {
	const setup = await api.get<WindowSetupView>("window/setup");
	if (setup.queueKey && setup.path) return { key: setup.queueKey, path: setup.path };
	return undefined;
}

export function planScreen(): Screen {
	let timer: number | undefined;
	const stop = () => {
		if (timer !== undefined) window.clearInterval(timer);
		timer = undefined;
	};
	return {
		title: "Your first plan",
		back: "setup",
		async render() {
			const state = await readState();
			const queue = await queueOf();
			if (!queue) {
				go("setup");
				return h("main", { class: "rw-main", id: "main" });
			}
			const self = await api.get<SelfRecord>(`self?path=${encodeURIComponent(queue.path)}`).catch(() => undefined);
			const name = state.aboutYou.name?.value ?? self?.project.name ?? "Your project";
			const body = h("div", { class: "rw-col rw-wide" });
			const element = frame({
				right: h("span", {}, projectLine(name, self, state)),
				tight: true,
				body: [body],
				hint: "↑ ↓ to choose · Enter to do it · Esc to go back",
			});
			// Filled in after the frame is up, so the screen shows while the planner works.
			const fill =
				state.aboutYou.goal?.value === "daily"
					? drawCoderPlan(body, queue, self)
					: drawPlan(body, queue, state, (id) => {
							stop();
							timer = id;
						});
			void fill.catch((error: Error) => replace(body, problem(error.message)));
			return element;
		},
		dispose: stop,
	};
}

/** The planner's plan for the person's words: made now, unless one was made since the idea last changed. */
async function drawPlan(
	body: HTMLElement,
	queue: { key: string; path: string },
	state: WindowState,
	setTimer: (id: number) => void,
): Promise<void> {
	const ideaAt = state.aboutYou.idea?.at ?? 0;
	const existing = await api.get<WindowPlanView>(
		`window/plan?key=${encodeURIComponent(queue.key)}&since=${encodeURIComponent(String(ideaAt))}`,
	);
	const setup = await api.get<WindowSetupView>("window/setup").catch(() => undefined);
	if (existing.planId) {
		showPlan(body, queue, existing, setup);
		return;
	}
	replace(
		body,
		eyebrow("Your first plan"),
		heading("Making a plan for the first version…"),
		caption("Relay's planner reads your words and the project, then splits the work into steps."),
	);
	const status = h("div", { class: "rw-col", "aria-live": "polite" });
	body.appendChild(status);
	const job = await api
		.post<CliJob>(`${queuePath(queue.key)}/plan`, { text: state.aboutYou.idea?.words ?? "" })
		.catch((error: Error) => {
			replace(status, problem(error.message));
			return undefined;
		});
	if (!job) return;
	const poll = window.setInterval(() => {
		void api.get<CliJob>(`jobs/${encodeURIComponent(job.id)}`).then(async (next) => {
			if (next.phase === "working") {
				const last = next.lines.at(-1);
				if (last) replace(status, caption(last));
				return;
			}
			window.clearInterval(poll);
			if (next.phase === "failed") {
				replace(
					status,
					problem(next.lines.at(-1) ?? "The planner couldn't make a plan."),
					actions(button("Try again", () => go("plan"), "primary")),
				);
				return;
			}
			showPlan(
				body,
				queue,
				await api.get<WindowPlanView>(
					`window/plan?key=${encodeURIComponent(queue.key)}&since=${encodeURIComponent(String(ideaAt))}`,
				),
				setup,
			);
		});
	}, POLL_MS);
	setTimer(poll);
}

/** "✓ Set up: a home for it, every version saved, a memory and checks": what setup did, from its own lines. */
function setUpLine(setup: WindowSetupView | undefined): HTMLElement | null {
	const made = (setup?.lines ?? []).filter((line) => line.state === "done").map((line) => line.title.toLowerCase());
	if (made.length === 0) return null;
	const words = made.length === 1 ? made[0] : `${made.slice(0, -1).join(", ")} and ${made.at(-1)}`;
	return done(tick(), ` Set up: ${words}`);
}

function showPlan(
	body: HTMLElement,
	queue: { key: string; path: string },
	plan: WindowPlanView,
	setup?: WindowSetupView,
): void {
	const status = h("div", { class: "rw-col", "aria-live": "polite" });
	const rows = plan.tasks.map((task, index) =>
		h(
			"div",
			{ class: "rw-plan-row", role: "listitem" },
			h("span", { class: "rw-plan-number", "aria-hidden": "true" }, String(index + 1)),
			h("span", { class: "rw-plan-title" }, task.title),
			h("span", { class: "rw-plan-time", title: task.timeSource }, task.time),
		),
	);
	// D-84: a new project's first step is Relay's own, so the steps after it have the project's tests to meet.
	const setUpFirst = plan.tasks[0]?.setsUp === true;
	let confirming = false;
	const start = button(
		"Start",
		() => {
			if (plan.cannotRun) return;
			if (plan.attached && !confirming) {
				confirming = true;
				start.textContent = "Start it";
				replace(status, caption(`${FREE_RUN_NOTICE} Click Start it to go on.`));
				return;
			}
			start.disabled = true;
			void api
				.post<{ pid?: number; alreadyRunning?: number }>(`${queuePath(queue.key)}/run`, {
					...(plan.attached ? { attached: true } : {}),
				})
				.then(() => go("home"))
				.catch((error: Error) => {
					start.disabled = false;
					replace(status, problem(error.message));
				});
		},
		"primary",
		{ "data-autofocus": "", "data-choice": "", disabled: plan.cannotRun !== undefined },
	);
	const change = button(
		"Change the plan",
		() => {
			// The plan's tasks go back out of the queue, as Cancel takes one; the idea is where the plan comes from.
			void Promise.all(
				plan.tasks
					.filter((task) => task.status === "queued")
					.map((task) => api.delete(`${taskPath(queue.key, task.id)}`).catch(() => undefined)),
			).then(() => go("idea?from=plan"));
		},
		"ghost",
		{ "data-choice": "" },
	);
	const ask = h("input", {
		type: "text",
		id: "ask",
		class: "rw-field rw-field-line",
		placeholder: "In your own words",
		autocomplete: "off",
	}) as HTMLInputElement;
	const added = h("div", { class: "rw-col", "aria-live": "polite" });
	onEnter(ask, () => {
		const text = ask.value.trim();
		if (!text) return;
		void api
			.post<PanelTask>(`${queuePath(queue.key)}/tasks`, { text, ...(plan.setUp ? { after: plan.setUp.id } : {}) })
			.then((task) => {
				ask.value = "";
				added.appendChild(done(tick(), ` Added to the plan: ${task.title}`));
			})
			.catch((error: Error) => added.appendChild(problem(error.message)));
	});
	replace(
		body,
		setUpLine(setup),
		eyebrow("Your first plan"),
		heading("Here's my plan for the first version."),
		plan.tasks.length > 0
			? h("div", { class: "rw-plan", role: "list", "aria-label": "The plan" }, rows)
			: caption("The planner made no steps from these words. Change the plan, and say a little more."),
		setUpFirst
			? caption(
					"Step 1 sets the project up so I can test every change: a simple way to build your idea, its first files, and a test that passes. If it needs anything from the internet, I'll say so.",
				)
			: null,
		plan.checks.length > 0
			? caption(`I'll check every step with ${plan.checks.join(", then ")} before it counts.`)
			: plan.setUp && !plan.cannotRun
				? caption("After that, I check every step with the project's own tests before it counts.")
				: null,
		plan.cannotRun ? problem(plan.cannotRun) : null,
		plan.cannotRun
			? null
			: h(
					"p",
					{ class: "rw-body" },
					"You can close this window: I keep going, and Home shows each step as it's done.",
				),
		actions(start, change),
		status,
		h("div", { class: "rw-grow" }),
		h("label", { class: "rw-label", for: "ask" }, "Or tell me anything"),
		ask,
		added,
	);
}

/** For someone who codes every day: the first-task suggestions for the repository, one or all of them, then a run. */
async function drawCoderPlan(
	body: HTMLElement,
	queue: { key: string; path: string },
	self: SelfRecord | undefined,
): Promise<void> {
	const suggestions = await api.get<PanelSuggestions>(`${queuePath(queue.key)}/suggestions`);
	const picked = suggestions.suggestions.slice(0, 3);
	const status = h("div", { class: "rw-col", "aria-live": "polite" });
	const plan = await api.get<WindowPlanView>(`window/plan?key=${encodeURIComponent(queue.key)}&since=0`);
	const start = async (ids: string[]) => {
		try {
			for (const id of ids) await api.post(`${queuePath(queue.key)}/suggestions`, { id });
			await api.post(`${queuePath(queue.key)}/run`, plan.attached ? { attached: true } : {});
			go("home");
		} catch (error) {
			replace(status, problem(error instanceof Error ? error.message : String(error)));
		}
	};
	// On Free a run started here says what that means first, and starts on a second click (D-64).
	const run = async (ids: string[]) => {
		if (!plan.attached) return start(ids);
		replace(
			status,
			caption(FREE_RUN_NOTICE),
			actions(button("Start it", () => void start(ids), "primary", { "data-choice": "" })),
		);
	};
	const rows = picked.map((suggestion, index) =>
		h(
			"button",
			{
				type: "button",
				class: "rw-plan-row rw-plan-pick",
				"data-choice": "",
				"aria-label": `Do this one: ${suggestion.title}, from ${suggestion.why}`,
				onclick: () => void run([suggestion.id]),
			},
			h("span", { class: "rw-plan-number", "aria-hidden": "true" }, String(index + 1)),
			h("span", { class: "rw-plan-title" }, suggestion.title),
			h("span", { class: "rw-plan-time" }, suggestion.why),
		),
	);
	const seen = (self?.lookingAt ?? []).slice(0, 2).map((line) => typedCommandsIn(line.text).replace(/`/gu, ""));
	replace(
		body,
		eyebrow("Your first plan · daily coding"),
		heading(`Here's what I'd do first in ${self?.project.name ?? "this repository"}.`),
		seen.length > 0 ? lead(`I read it: ${seen.join(". ")}.`) : null,
		picked.length > 0
			? h("div", { class: "rw-plan", role: "list", "aria-label": "What I'd do first" }, rows)
			: caption(suggestions.empty ?? "I found nothing to suggest yet."),
		picked.length > 0
			? actions(
					button(
						`Do ${picked.length === 1 ? "it" : `all ${picked.length}`}`,
						() => void run(picked.map((each) => each.id)),
						"primary",
						{
							"data-autofocus": "",
							"data-choice": "",
						},
					),
					caption("Or click one to do just that one."),
				)
			: null,
		caption(
			"I'll work the way your repository does: its own checks, a branch per task, and a pull request when GitHub lets me open one.",
		),
		status,
	);
}
