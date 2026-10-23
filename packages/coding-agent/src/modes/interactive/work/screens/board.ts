/**
 * The Board, in the terminal (D-87): every task of the project's queue as one row, with its state as a glyph and a word,
 * what it is doing in plain words, and its time and cost at the right; the selected task's detail under a rule. Every
 * line comes from the queue's records and the newest run's events, rewritten in words (`GET /api/window/board`,
 * `core/self/work-words.ts`), never from the log.
 *
 * Enter does the selected task's one thing: a note to a task being worked (it reads it at the end of its turn), what a
 * waiting task needs, a ready task's pull request, another try for one set aside. s says where the row came from.
 */

import { queuePath, taskPath } from "../../../../panel/api-paths.js";
import type { SelfRecord, WindowBoardTask, WindowBoardView, WindowState } from "../../../../panel/api-types.js";
import { Field, messageOf, problemLines, projectHeader, type WorkContext, type WorkScreen } from "../kit.js";
import {
	column,
	GLYPH,
	look,
	notice,
	row,
	sayDollars,
	sayDuration,
	sayWhen,
	titledRule,
	withCodeFace,
	wrap,
} from "../look.js";

const REFRESH_MS = 3000;
const TITLE_COLUMN = 30;

export function boardScreen(context: WorkContext): WorkScreen {
	let state: WindowState | undefined;
	let record: SelfRecord | undefined;
	let board: WindowBoardView | undefined;
	let selected = 0;
	let problem: string | undefined;
	let said: string | undefined;
	let showSource = false;
	let note: Field | undefined;
	const when = (at: number) => sayWhen(at, context.now());
	const current = (): WindowBoardTask | undefined => board?.tasks[selected];

	const refresh = async () => {
		if (!state) return;
		const path = state.aboutYou.project?.path ?? state.here.repository?.path;
		if (!path) return;
		record = await context.api.get<SelfRecord>(`self?path=${encodeURIComponent(path)}`);
		const key = record.project.queue?.key;
		if (!key) return;
		const keep = current()?.id;
		board = await context.api.get<WindowBoardView>(`window/board?key=${encodeURIComponent(key)}`);
		const again = keep ? board.tasks.findIndex((task) => task.id === keep) : -1;
		selected = again >= 0 ? again : Math.min(selected, Math.max(0, board.tasks.length - 1));
		problem = undefined;
		context.update();
	};

	const act = (task: WindowBoardTask) => {
		const key = board?.queueKey;
		if (!key) return;
		said = undefined;
		switch (task.state) {
			case "working":
				note = new Field("It reads this at the end of its turn", { label: "Send it a note" });
				return;
			case "waits":
				context.go("needs", { task: task.id, from: "board" });
				return;
			case "ready":
				if (task.pullRequest) {
					if (context.ports.noBrowser) said = `Pull request #${task.pullRequest.number}: ${task.pullRequest.url}`;
					else context.ports.openUrl(task.pullRequest.url);
				}
				return;
			case "set-aside":
				void context.api
					.post(`${taskPath(key, task.id)}/retry`, {})
					.then(() => {
						said = "It goes back in line, and starts from where it got to when the queue runs.";
						return refresh();
					})
					.catch((error: unknown) => {
						problem = messageOf(error);
						context.update();
					});
				return;
			default:
				return;
		}
	};

	const send = () => {
		const key = board?.queueKey;
		const task = current();
		const text = note?.value.trim();
		if (!key || !task || !text) return;
		void context.api
			.post(`${queuePath(key)}/tasks/${encodeURIComponent(task.id)}/message`, { text })
			.then(() => {
				note = undefined;
				said = "Sent. It reads your note at the end of its turn.";
				context.update();
			})
			.catch((error: unknown) => {
				problem = messageOf(error);
				context.update();
			});
	};

	return {
		header: () => projectHeader(record, state),
		open() {
			void (async () => {
				state = await context.api.get<WindowState>("window");
				await refresh();
			})().catch((error: unknown) => {
				problem = messageOf(error);
				context.update();
			});
			context.every(REFRESH_MS, () => {
				void refresh().catch(() => {});
			});
		},
		body(width) {
			if (!board) {
				return { lines: problem ? problemLines(problem, width) : [look.muted("Reading the queue…")] };
			}
			const lines: string[] = [...wrap(runLine(board, when), width), ""];
			let focus = lines.length;
			if (board.tasks.length === 0)
				lines.push(`   ${look.muted("Nothing to do yet. Add work from Home, or tell Relay in the chat.")}`);
			board.tasks.forEach((task, index) => {
				if (index === selected) focus = lines.length;
				lines.push(taskRow(task, index === selected, width, context.spinner()));
			});
			const task = current();
			if (task) {
				lines.push("", titledRule(task.title, width), ...detailLines(task, width, when));
				if (showSource) {
					lines.push(...wrap(`${look.muted("From  ")}${look.fg(task.source)}`, width, 3));
				}
			}
			if (note) lines.push("", ...note.render(width, true));
			if (said) lines.push("", ...wrap(notice(said), width));
			if (problem) lines.push("", ...problemLines(problem, width));
			return { lines, focus };
		},
		hints() {
			if (note) {
				return [
					{ key: "Enter", does: "send it" },
					{ key: "Esc", does: "not now" },
				];
			}
			const task = current();
			const enter =
				task?.state === "working"
					? "send a note"
					: task?.state === "waits"
						? "what it needs"
						: task?.state === "ready"
							? task.pullRequest
								? `open #${task.pullRequest.number}`
								: undefined
							: task?.state === "set-aside"
								? "try it again"
								: undefined;
			return [
				...(enter ? [{ key: "Enter", does: enter }] : []),
				{ key: "↑↓", does: "task" },
				{ key: "s", does: "where it came from" },
				{ key: "Esc", does: "Home" },
				{ key: "Tab", does: "chat" },
			];
		},
		status() {
			const tasks = board?.tasks ?? [];
			const count = (state: WindowBoardTask["state"]) => tasks.filter((task) => task.state === state).length;
			const working = count("working");
			const needs = count("waits");
			const cost = board?.run?.costUsd ?? 0;
			return {
				glyph:
					working > 0
						? look.green(context.spinner())
						: needs > 0
							? look.amber(GLYPH.waits)
							: look.greenDeep(GLYPH.done),
				counts: [
					working > 0 ? `${working} working` : "",
					count("ready") > 0 ? `${count("ready")} ready` : "",
					needs > 0 ? `${needs} ${needs === 1 ? "needs" : "need"} you` : "",
					count("queued") > 0 ? `${count("queued")} waiting` : "",
					cost > 0 ? `${sayDollars(Math.round(cost * 100) / 100)} this run` : "",
				],
			};
		},
		field: () => note,
		busy: () => (board?.tasks ?? []).some((task) => task.state === "working"),
		help: () => [
			{ key: "Enter", does: "the selected task's one thing: a note, what it needs, its pull request, another try" },
			{ key: "s", does: "where the row came from" },
		],
		key(key) {
			if (note) {
				if (key === "enter") send();
				else if (key === "escape") note = undefined;
				return key === "enter" || key === "escape";
			}
			const count = board?.tasks.length ?? 0;
			if (key === "up" || key === "down") {
				if (count === 0) return false;
				selected = (selected + (key === "up" ? count - 1 : 1)) % count;
				said = undefined;
				showSource = false;
				return true;
			}
			if (key === "source") {
				showSource = !showSource;
				return true;
			}
			if (key === "enter") {
				const task = current();
				if (task) act(task);
				return true;
			}
			return false;
		},
		back: () => "home",
	};
}

/** "Working since 9:42 pm." and what closing Relay does to the run; or that nothing runs. */
function runLine(board: WindowBoardView, when: (at: number) => string): string {
	const run = board.run;
	if (!run?.running) {
		return `${look.fg(run?.finishedAt ? `The last run finished at ${when(run.finishedAt)}.` : "Nothing is running.")}  ${look.muted("Start the next task from Home.")}`;
	}
	const after = run.attached
		? "On Free it works while Relay is open here; leaving Relay puts it back in line."
		: "You can close the terminal. Relay keeps going.";
	return `${look.fg(`Working since ${when(run.startedAt)}.`)}  ${look.muted(after)}`;
}

function taskRow(task: WindowBoardTask, selected: boolean, width: number, spinner: string): string {
	const glyph =
		task.state === "working"
			? look.amber(spinner)
			: task.state === "ready"
				? look.green(GLYPH.done)
				: task.state === "waits"
					? look.amber(GLYPH.waits)
					: task.state === "set-aside"
						? look.red(GLYPH.failed)
						: look.muted(GLYPH.queued);
	const tone =
		task.state === "ready"
			? look.green
			: task.state === "waits"
				? look.amber
				: task.state === "set-aside"
					? look.red
					: task.state === "working"
						? look.fg
						: look.muted;
	const facts = [
		task.ms !== undefined ? sayDuration(task.ms) : "",
		task.costUsd !== undefined ? sayDollars(task.costUsd) : "",
	]
		.filter(Boolean)
		.join("   ");
	const title = column(shorten(task.title, TITLE_COLUMN - 2), TITLE_COLUMN);
	return row(
		{
			glyph,
			text: `${look.fg(title)}${tone(task.words)}`,
			...(facts ? { right: look.muted(facts) } : {}),
			selected,
			plain: { text: `${title}${task.words}`, ...(facts ? { right: facts } : {}) },
		},
		width,
	);
}

/** The selected task's detail: what it is doing now, why it stopped, or where its work is. */
function detailLines(task: WindowBoardTask, width: number, when: (at: number) => string): string[] {
	// The label in a column of its own, and the words wrapped under themselves.
	const fact = (name: string, value: string) =>
		wrap(look.fg(withCodeFace(value)), width, 11).map(
			(line, index) => `   ${index === 0 ? look.muted(name.padEnd(8)) : "        "}${line.slice(11)}`,
		);
	switch (task.state) {
		case "working":
			return fact("Now", `${task.words} · since ${when(task.at)}`);
		case "waits":
		case "set-aside":
			return fact("Why", task.why ?? task.words);
		case "ready":
			return task.pullRequest ? fact("Review", task.pullRequest.url) : fact("Branch", task.branch);
		default:
			return fact("Next", task.words);
	}
}

function shorten(text: string, size: number): string {
	return text.length > size ? `${text.slice(0, size - 1)}…` : text;
}
