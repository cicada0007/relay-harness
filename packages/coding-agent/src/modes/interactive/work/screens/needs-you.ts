/**
 * Needs you, in the terminal (D-87): one item of the newest run report's "Needs you" (`panel/needs-you.ts`, through the
 * self record) as a sentence and its choices, so the person can unblock it in one step. A task waiting on the person
 * says why in the agent's own words (D-74) and takes a note; one set aside is tried again; a pull request is opened;
 * anything else is ticked done. The words are `core/self/work-words.ts`, which the window's Needs you says too.
 *
 * It goes through the routes the panel's pages use: another try with a note (`tasks/<id>/retry`), skipping the task
 * (`tasks/<id>/cancel`), and ticking the item done on its report (`reports/<id>/needs-you/<key>/done`).
 */

import { homeActionRequests } from "../../../../core/self/home-lines.js";
import { type NeedChoice, type NeedView, needView } from "../../../../core/self/work-words.js";
import { taskPath } from "../../../../panel/api-paths.js";
import type {
	SelfNeed,
	SelfRecord,
	WindowBoardTask,
	WindowBoardView,
	WindowState,
} from "../../../../panel/api-types.js";
import {
	Field,
	Menu,
	messageOf,
	problemLines,
	projectHeader,
	type WorkContext,
	type WorkRoute,
	type WorkScreen,
} from "../kit.js";
import { look, notice, withCodeFace, wrap } from "../look.js";

export function needsYouScreen(context: WorkContext, params: Record<string, string>): WorkScreen {
	const from: WorkRoute = params.from === "board" ? "board" : "home";
	let state: WindowState | undefined;
	let record: SelfRecord | undefined;
	let need: SelfNeed | undefined;
	let view: NeedView | undefined;
	let task: WindowBoardTask | undefined;
	let problem: string | undefined;
	let said: string | undefined;
	let writing: Field | undefined;
	const menu = new Menu(26);

	const refreshMenu = () => {
		menu.set([
			...(view?.choices ?? []).map((choice) => ({ id: choice.id, name: choice.name, detail: choice.detail })),
			...(writing ? [writing] : []),
		]);
	};

	const answer = (choice: NeedChoice) => {
		const key = record?.project.queue?.key;
		problem = undefined;
		switch (choice.id) {
			case "note":
				writing = new Field("What should it know?", { label: "Your note", spaced: true });
				refreshMenu();
				menu.select(writing);
				return;
			case "open":
				if (choice.url && !context.ports.noBrowser) context.ports.openUrl(choice.url);
				else if (choice.url) said = choice.url;
				return;
			case "retry":
			case "skip":
				if (!key || !task) return;
				void done(context.api.post(`${taskPath(key, task.id)}/${choice.id === "retry" ? "retry" : "cancel"}`, {}));
				return;
			case "done":
				if (!need) return;
				// Ticked done on its report, as Home's Done does.
				void done(
					(async () => {
						const tick = { kind: "done", label: "Done", reportId: need.reportId, key: need.key } as const;
						for (const request of homeActionRequests(tick)) await context.api.post(request.path, request.body);
					})(),
				);
				return;
		}
	};

	const sendNote = () => {
		const key = record?.project.queue?.key;
		const text = writing?.value.trim();
		if (!key || !task || !text) return;
		void done(context.api.post(`${taskPath(key, task.id)}/retry`, { note: text }));
	};

	/** Once an answer is taken, back to where the person came from, which now shows what changed. */
	const done = async (work: Promise<unknown>) => {
		try {
			await work;
			context.go(from);
		} catch (error) {
			problem = messageOf(error);
			context.update();
		}
	};

	return {
		header: () => projectHeader(record, state),
		open() {
			void (async () => {
				state = await context.api.get<WindowState>("window");
				const path = state.aboutYou.project?.path ?? state.here.repository?.path;
				if (!path) return;
				record = await context.api.get<SelfRecord>(`self?path=${encodeURIComponent(path)}`);
				need = record.needsYou.find((each) =>
					params.key ? each.key === params.key : params.task ? each.task?.id === params.task : true,
				);
				const key = record.project.queue?.key;
				const taskId = need?.task?.id ?? params.task;
				if (key && taskId) {
					const board = await context.api.get<WindowBoardView>(`window/board?key=${encodeURIComponent(key)}`);
					task = board.tasks.find((each) => each.id === taskId);
				}
				if (need || task) view = needView(need, task);
				refreshMenu();
				context.update();
			})().catch((error: unknown) => {
				problem = messageOf(error);
				context.update();
			});
		},
		body(width) {
			if (!view) {
				return { lines: problem ? problemLines(problem, width) : [look.muted("Reading what needs you…")] };
			}
			const head = [
				look.bold(look.fg(withCodeFace(view.heading))),
				"",
				...wrap(look.fg(withCodeFace(view.reason)), width, 3),
				"",
			];
			const shown = menu.render(width);
			const tail = [
				...(said ? ["", ...wrap(notice(said), width)] : []),
				...(problem ? ["", ...problemLines(problem, width)] : []),
			];
			return { lines: [...head, ...shown.lines, ...tail], focus: head.length + shown.focus };
		},
		hints: () =>
			menu.field()
				? [
						{ key: "Enter", does: "send it" },
						{ key: "↑", does: "the choices" },
						{ key: "Esc", does: "later" },
					]
				: [
						{ key: "Enter", does: "choose" },
						{ key: "↑↓", does: "move" },
						...(need ? [{ key: "s", does: "where it came from" }] : []),
						{ key: "Esc", does: "later" },
					],
		field: () => menu.field(),
		key(key) {
			if (key === "up" || key === "down") return menu.move(key === "up" ? -1 : 1);
			if (key === "source") {
				said = need ? `From ${need.source}, ${need.needs.replaceAll("_", " ")}` : undefined;
				return true;
			}
			if (key !== "enter") return false;
			if (menu.field()) {
				sendNote();
				return true;
			}
			const id = menu.selected()?.id;
			const choice = view?.choices.find((each) => each.id === id);
			if (choice) answer(choice);
			return true;
		},
		back: () => from,
	};
}
