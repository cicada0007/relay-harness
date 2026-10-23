/**
 * 7 · The first plan, in the terminal (D-86). The queue's own planner splits the person's words into tasks (the panel's
 * plan job, `POST /api/queues/<key>/plan`), read back in plain words with a time where this computer can say one
 * (`GET /api/window/plan`, `panel/window-project.ts`), exactly as the window shows them. Start runs the queue as the
 * window does, held to D-64: on Free, a second Enter after saying the run lives while this `relay` is open. Change the
 * plan takes the plan's tasks back out and goes back to the idea. Anything typed below it is added as a task.
 *
 * For someone who codes every day the step is the repository's first-task suggestions instead, one or all of them.
 */

import { homeAiAndLimit } from "../../../../core/self/home-lines.js";
import {
	addedToPlan,
	dailyHeading,
	doAll,
	FIRST_RUN_WORDS,
	planChecksLine,
	setUpWords,
	TERMINAL_WORDS,
} from "../../../../core/window/first-run.js";
import { queuePath, taskPath } from "../../../../panel/api-paths.js";
import type {
	PanelSuggestions,
	PanelTask,
	SelfRecord,
	WindowPlanView,
	WindowSetupView,
	WindowState,
} from "../../../../panel/api-types.js";
import {
	type Choice,
	doneLine,
	Field,
	Menu,
	messageOf,
	problemLines,
	type WorkContext,
	type WorkScreen,
} from "../kit.js";
import { label, look, notice, spread, withCodeFace, wrap } from "../look.js";

const POLL_MS = 700;

interface CliJob {
	id: string;
	phase: "working" | "done" | "failed";
	lines: string[];
}

export function planScreen(context: WorkContext): WorkScreen {
	const words = FIRST_RUN_WORDS.plan;
	let state: WindowState | undefined;
	let self: SelfRecord | undefined;
	let queue: { key: string; path: string } | undefined;
	let setup: WindowSetupView | undefined;
	let plan: WindowPlanView | undefined;
	let suggestions: PanelSuggestions | undefined;
	let making: string | undefined;
	let problem: string | undefined;
	let confirming: string[] | undefined;
	const added: string[] = [];
	const ask = new Field(words.ownWords, { label: words.tellMe, spaced: true });
	const menu = new Menu(6);
	const daily = () => state?.aboutYou.goal?.value === "daily";

	const refreshMenu = () => {
		if (daily()) {
			const picked = (suggestions?.suggestions ?? []).slice(0, 3);
			menu.set(
				picked.length > 0
					? [
							{ id: "all", name: confirming ? words.startIt : doAll(picked.length) },
							...picked.map((each, index) => ({
								id: `one:${each.id}`,
								name: String(index + 1),
								detail: `${each.title}  ${each.why}`,
							})),
						]
					: [],
			);
			return;
		}
		if (!plan) {
			menu.set(problem ? [{ id: "again", name: FIRST_RUN_WORDS.signIn.tryAgain }] : []);
			return;
		}
		const items: Array<Choice | Field> = [
			{ id: "start", name: confirming ? words.startIt : words.start, disabled: plan.cannotRun !== undefined },
			{ id: "change", name: words.change },
			ask,
		];
		menu.set(items);
	};

	const readPlan = async (since: number) => {
		if (!queue) return;
		plan = await context.api.get<WindowPlanView>(
			`window/plan?key=${encodeURIComponent(queue.key)}&since=${encodeURIComponent(String(since))}`,
		);
	};

	const makePlan = async () => {
		if (!queue || !state) return;
		const ideaAt = state.aboutYou.idea?.at ?? 0;
		await readPlan(ideaAt);
		if (plan?.planId) return;
		plan = undefined;
		making = words.making;
		refreshMenu();
		context.update();
		const job = await context.api.post<CliJob>(`${queuePath(queue.key)}/plan`, {
			text: state.aboutYou.idea?.words ?? "",
		});
		let done = false;
		context.every(POLL_MS, () => {
			if (done) return;
			void context.api
				.get<CliJob>(`jobs/${encodeURIComponent(job.id)}`)
				.then(async (next) => {
					if (next.phase === "working") {
						making = next.lines.at(-1) ?? words.making;
						context.update();
						return;
					}
					done = true;
					making = undefined;
					if (next.phase === "failed") {
						problem = next.lines.at(-1) ?? words.couldNot;
					} else {
						await readPlan(ideaAt);
					}
					refreshMenu();
					context.update();
				})
				.catch(() => {});
		});
	};

	const run = async (ids: string[]) => {
		if (!queue) return;
		try {
			for (const id of ids) await context.api.post(`${queuePath(queue.key)}/suggestions`, { id });
			const attached = daily() ? state?.attached : plan?.attached;
			await context.api.post(`${queuePath(queue.key)}/run`, attached ? { attached: true } : {});
			context.go("home");
		} catch (error) {
			problem = messageOf(error);
			context.update();
		}
	};

	const start = (ids: string[]) => {
		const attached = daily() ? state?.attached : plan?.attached;
		// On Free a run started here says what that means first, and starts on a second Enter (D-64).
		if (attached && !confirming) {
			confirming = ids;
			refreshMenu();
			menu.select(daily() ? "all" : "start");
			context.update();
			return;
		}
		void run(confirming ?? ids);
	};

	const change = () => {
		if (!queue || !plan) return;
		const key = queue.key;
		// The plan's tasks go back out of the queue, as Cancel takes one; the idea is where the plan comes from.
		void Promise.all(
			plan.tasks
				.filter((task) => task.status === "queued")
				.map((task) => context.api.delete(taskPath(key, task.id)).catch(() => undefined)),
		).then(() => context.go("idea", { from: "plan" }));
	};

	const addTask = () => {
		const text = ask.value.trim();
		if (!text || !queue) return;
		void context.api
			// D-84: in a new project what is added builds on the set-up task, as the plan's own steps do.
			.post<PanelTask>(`${queuePath(queue.key)}/tasks`, { text, ...(plan?.setUp ? { after: plan.setUp.id } : {}) })
			.then((task) => {
				ask.value = "";
				added.push(doneLine(addedToPlan(task.title)));
				context.update();
			})
			.catch((error: unknown) => {
				added.push(...problemLines(messageOf(error), 78));
				context.update();
			});
	};

	return {
		header() {
			const name = state?.aboutYou.name?.value ?? self?.project.name ?? "Your project";
			const right = state ? homeAiAndLimit(self, state) : "";
			return { project: name, ...(self?.branch ? { branch: self.branch.name } : {}), ...(right ? { right } : {}) };
		},
		open() {
			void (async () => {
				state = await context.api.get<WindowState>("window");
				setup = await context.api.get<WindowSetupView>("window/setup");
				if (!setup.queueKey || !setup.path) {
					context.go("setup");
					return;
				}
				queue = { key: setup.queueKey, path: setup.path };
				self = await context.api
					.get<SelfRecord>(`self?path=${encodeURIComponent(queue.path)}`)
					.catch(() => undefined);
				if (daily()) {
					suggestions = await context.api.get<PanelSuggestions>(`${queuePath(queue.key)}/suggestions`);
					await readPlan(0);
				} else {
					await makePlan();
				}
				refreshMenu();
				context.update();
			})().catch((error: unknown) => {
				making = undefined;
				problem = messageOf(error);
				refreshMenu();
				context.update();
			});
		},
		body(width) {
			return daily() ? dailyBody(width) : planBody(width);
		},
		hints() {
			if (menu.field() === ask) {
				return [
					{ key: "Enter", does: "add it" },
					{ key: "↑", does: "the plan" },
					{ key: "Esc", does: "back" },
				];
			}
			const chosen = menu.selected()?.id;
			return [
				{
					key: "Enter",
					does:
						chosen === "change"
							? "change the plan"
							: chosen === "again"
								? "try again"
								: confirming
									? "start it"
									: daily() && chosen?.startsWith("one:")
										? "do just this one"
										: "start",
				},
				{ key: "↑↓", does: "choose" },
				{ key: "Esc", does: "back" },
			];
		},
		field: () => menu.field(),
		busy: () => making !== undefined,
		key(key) {
			if (key === "up" || key === "down") return menu.move(key === "up" ? -1 : 1);
			if (key === "escape" && confirming) {
				confirming = undefined;
				refreshMenu();
				return true;
			}
			if (key !== "enter") return false;
			if (menu.field() === ask) {
				addTask();
				return true;
			}
			const chosen = menu.selected();
			if (!chosen) return true;
			if (chosen.id === "again") {
				problem = undefined;
				context.go("plan");
			} else if (chosen.id === "change") change();
			else if (chosen.id === "start") start([]);
			else if (chosen.id === "all") start((suggestions?.suggestions ?? []).slice(0, 3).map((each) => each.id));
			else if (chosen.id.startsWith("one:")) start([chosen.id.slice("one:".length)]);
			return true;
		},
		back: () => "setup",
	};

	function planBody(width: number) {
		const made = setUpWords((setup?.lines ?? []).filter((line) => line.state === "done").map((line) => line.title));
		const head = [...(made ? [...wrap(doneLine(`Set up: ${made}`), width), ""] : []), label(words.eyebrow)];
		if (!plan) {
			const lines = [
				...head,
				look.bold(look.fg(words.making)),
				...wrap(look.muted(words.planner), width),
				"",
				...(making ? [`${look.green(context.spinner())} ${look.muted(making)}`] : []),
				...(problem ? problemLines(problem, width) : []),
			];
			const shown = menu.render(width);
			return {
				lines: [...lines, ...(shown.lines.length > 0 ? ["", ...shown.lines] : [])],
				focus: lines.length + 1 + shown.focus,
			};
		}
		const rows =
			plan.tasks.length > 0
				? plan.tasks.map((task, index) =>
						spread(
							`   ${look.muted(String(index + 1).padStart(2))}  ${look.fg(task.title)}`,
							look.muted(task.time),
							width,
						),
					)
				: wrap(look.muted(words.noSteps), width);
		const lines = [
			...head,
			look.bold(look.fg(words.heading)),
			"",
			...rows,
			"",
			...(plan.tasks[0]?.setsUp ? wrap(look.muted(words.setUpFirst), width) : []),
			...(plan.checks.length > 0
				? wrap(look.muted(withCodeFace(planChecksLine(plan.checks.map((check) => `\`${check}\``)))), width)
				: plan.setUp && !plan.cannotRun
					? wrap(look.muted(words.checksAfter), width)
					: []),
			...(plan.cannotRun ? problemLines(plan.cannotRun, width) : wrap(look.fg(TERMINAL_WORDS.keepGoing), width)),
			"",
		];
		const shown = menu.render(width);
		const tail = [
			...(confirming
				? ["", ...wrap(notice(`${TERMINAL_WORDS.freeRun} Press Enter again to start it.`, "attention"), width)]
				: []),
			...(problem ? ["", ...problemLines(problem, width)] : []),
			...(added.length > 0 ? ["", ...added] : []),
		];
		return { lines: [...lines, ...shown.lines, ...tail], focus: lines.length + shown.focus };
	}

	function dailyBody(width: number) {
		const picked = (suggestions?.suggestions ?? []).slice(0, 3);
		const seen = (self?.lookingAt ?? []).slice(0, 2).map((line) => line.text.replace(/`/gu, ""));
		const lines = [
			label(words.dailyEyebrow),
			look.bold(look.fg(dailyHeading(self?.project.name ?? "this repository"))),
			...(seen.length > 0 ? wrap(look.muted(`I read it: ${seen.join(". ")}.`), width) : []),
			"",
			...(suggestions && picked.length === 0 ? wrap(look.muted(suggestions.empty ?? words.nothing), width) : []),
		];
		const shown = menu.render(width);
		const tail = [
			"",
			...(picked.length > 0 ? [look.muted(TERMINAL_WORDS.pickOne)] : []),
			...wrap(look.muted(words.yourWay), width),
			...(confirming
				? ["", ...wrap(notice(`${TERMINAL_WORDS.freeRun} Press Enter again to start it.`, "attention"), width)]
				: []),
			...(problem ? ["", ...problemLines(problem, width)] : []),
		];
		return { lines: [...lines, ...shown.lines, ...tail], focus: lines.length + shown.focus };
	}
}
