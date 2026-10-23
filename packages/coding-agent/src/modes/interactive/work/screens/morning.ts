/**
 * The Morning note, in the terminal (D-87): the first thing Home shows after a run finished while the person was away,
 * once. What is ready, with its pull request; what needs them; what each changed; what it all cost
 * (`GET /api/window/morning`, `panel/window-work.ts`). Showing it marks it shown, so the next Home is Home.
 *
 * Enter opens a ready task's pull request, or says what a waiting task needs; Esc goes on to Home.
 */

import type { SelfRecord, WindowMorningTask, WindowMorningView, WindowState } from "../../../../panel/api-types.js";
import { messageOf, problemLines, projectHeader, type WorkContext, type WorkScreen } from "../kit.js";
import { GLYPH, look, notice, row, sayDollars, sayDuration, sayWhen, wrap } from "../look.js";

const TITLE_COLUMN = 26;
const STATUS_COLUMN = 17;

export function morningScreen(context: WorkContext): WorkScreen {
	let state: WindowState | undefined;
	let record: SelfRecord | undefined;
	let note: WindowMorningView | undefined;
	let selected = 0;
	let problem: string | undefined;
	let said: string | undefined;
	const when = (at: number) => sayWhen(at, context.now());
	const current = (): WindowMorningTask | undefined => note?.tasks[selected];

	return {
		header: () => projectHeader(record, state),
		open() {
			void (async () => {
				state = await context.api.get<WindowState>("window");
				const path = state.aboutYou.project?.path ?? state.here.repository?.path;
				if (!path) return;
				record = await context.api.get<SelfRecord>(`self?path=${encodeURIComponent(path)}`);
				const key = record.project.queue?.key;
				if (!key) return;
				note = await context.api.get<WindowMorningView>(`window/morning?key=${encodeURIComponent(key)}`);
				// Shown once: the next Home is Home.
				if (note.run) await context.api.post("window/morning", { key, shown: note.run.id });
				context.update();
			})().catch((error: unknown) => {
				problem = messageOf(error);
				context.update();
			});
		},
		body(width) {
			if (!note?.run) {
				return { lines: problem ? problemLines(problem, width) : [look.muted("Reading the last run…")] };
			}
			const run = note.run;
			const totals = [
				`${note.tasks.length} ${note.tasks.length === 1 ? "task" : "tasks"}`,
				run.workMs > 0 ? `${sayDuration(run.workMs)} of work` : "",
				run.costUsd > 0 ? sayDollars(Math.round(run.costUsd * 100) / 100) : "",
			].filter(Boolean);
			const lines = [
				`${look.bold(look.fg("While you were away"))}  ${look.muted(totals.join(" · "))}`,
				look.muted(`The run finished at ${when(run.finishedAt)}.`),
				"",
			];
			const focus = lines.length + selected;
			lines.push(...note.tasks.map((task, index) => taskRow(task, index === selected, width)));
			if (note.tasks.length === 0) lines.push(`   ${look.muted("It finished without working a task.")}`);
			if (said) lines.push("", ...wrap(notice(said), width));
			if (problem) lines.push("", ...problemLines(problem, width));
			return { lines, focus };
		},
		hints() {
			const task = current();
			return [
				...(task?.pullRequest ? [{ key: "Enter", does: `open #${task.pullRequest.number}` }] : []),
				...(task?.state === "waits" || task?.state === "set-aside"
					? [{ key: "Enter", does: "what it needs" }]
					: []),
				{ key: "↑↓", does: "move" },
				{ key: "Esc", does: "Home" },
				{ key: "Tab", does: "chat" },
			];
		},
		status() {
			const tasks = note?.tasks ?? [];
			const ready = tasks.filter((task) => task.state === "ready").length;
			const needs = tasks.filter((task) => task.state === "waits" || task.state === "set-aside").length;
			return {
				glyph: needs > 0 ? look.amber(GLYPH.waits) : look.greenDeep(GLYPH.done),
				counts: [
					ready > 0 ? `${ready} ${ready === 1 ? "pull request" : "pull requests"} ready` : "",
					needs > 0 ? `${needs} ${needs === 1 ? "needs" : "need"} you` : "",
				],
			};
		},
		key(key) {
			const count = note?.tasks.length ?? 0;
			if (key === "up" || key === "down") {
				if (count === 0) return false;
				selected = (selected + (key === "up" ? count - 1 : 1)) % count;
				said = undefined;
				return true;
			}
			if (key !== "enter") return false;
			const task = current();
			if (task?.pullRequest) {
				if (context.ports.noBrowser) said = `Pull request #${task.pullRequest.number}: ${task.pullRequest.url}`;
				else context.ports.openUrl(task.pullRequest.url);
			} else if (task?.state === "waits" || task?.state === "set-aside") {
				context.go("needs", { task: task.id, from: "home" });
			}
			return true;
		},
		back: () => "home",
	};
}

/** `✓  #14  Add notes count   ready to review   +84 −3   tests pass` */
function taskRow(task: WindowMorningTask, selected: boolean, width: number): string {
	const glyph =
		task.state === "ready"
			? look.green(GLYPH.done)
			: task.state === "waits"
				? look.amber(GLYPH.waits)
				: task.state === "set-aside"
					? look.red(GLYPH.failed)
					: look.muted(GLYPH.queued);
	const number = (task.pullRequest ? `#${task.pullRequest.number}` : "").padEnd(5);
	const title = task.title.length > TITLE_COLUMN - 2 ? `${task.title.slice(0, TITLE_COLUMN - 3)}…` : task.title;
	const unfinished = task.state === "queued" || task.state === "stopped" || task.state === "working";
	const status =
		task.state === "waits" || task.state === "set-aside"
			? "one step to finish"
			: unfinished
				? "goes on next run"
				: task.words;
	const tone =
		task.state === "ready"
			? look.fg
			: task.state === "waits"
				? look.amber
				: task.state === "set-aside"
					? look.red
					: look.muted;
	const change = task.change ? `${look.green(`+${task.change.added}`)} ${look.red(`−${task.change.deleted}`)}` : "";
	const plainChange = task.change ? `+${task.change.added} −${task.change.deleted}` : "";
	const tests = task.tests === "pass" ? "tests pass" : task.tests === "fail" ? "tests fail" : "";
	const waiting = task.state === "waits" || task.state === "set-aside";
	const words = waiting ? task.words : status;
	return row(
		{
			glyph,
			text: `${look.muted(number)}${look.fg(title.padEnd(TITLE_COLUMN))}${tone(words.padEnd(STATUS_COLUMN))}`,
			right: [change, tests ? look.muted(tests) : waiting ? look.muted(status) : ""].filter(Boolean).join("   "),
			selected,
			plain: {
				text: `${number}${title.padEnd(TITLE_COLUMN)}${words.padEnd(STATUS_COLUMN)}`,
				right: [plainChange, tests || (waiting ? status : "")].filter(Boolean).join("   "),
			},
		},
		width,
	);
}
