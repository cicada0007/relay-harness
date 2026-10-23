/**
 * 6 · Relay sets itself up, in the terminal (D-86): the lines of what it will set up, in plain words, then each one as it
 * is done. The panel's own setup (`GET|POST /api/window/setup`, `panel/window-project.ts`) does the work and words each
 * line, as it does for the window; this screen draws them in the guide's glyphs: ○ to come, the spinner while it runs,
 * ✓ done, ✗ not done.
 */

import { withoutRelayWrappers } from "../../../../core/self/typed-command.js";
import { FIRST_RUN_STEPS, FIRST_RUN_WORDS, setupHeading } from "../../../../core/window/first-run.js";
import type { RepoJobView, WindowSetupLine, WindowSetupView, WindowState } from "../../../../panel/api-types.js";
import { Menu, messageOf, problemLines, type WorkContext, type WorkScreen } from "../kit.js";
import { column, GLYPH, label, look, wrap } from "../look.js";

const POLL_MS = 500;
const TITLE_COLUMN = 22;

export function setupScreen(context: WorkContext): WorkScreen {
	const words = FIRST_RUN_WORDS.setup;
	let view: WindowSetupView | undefined;
	let state: WindowState | undefined;
	let details = false;
	let working: string | undefined;
	let problem: string | undefined;
	let following = false;
	const menu = new Menu(TITLE_COLUMN);
	const refreshMenu = () => {
		if (!view) return;
		menu.set([
			...(view.phase === "failed" ? [{ id: "again", name: FIRST_RUN_WORDS.signIn.tryAgain }] : []),
			...(view.phase === "ready" ? [{ id: "start", name: words.setItUp }] : []),
			{ id: "details", name: words.details },
		]);
	};
	const draw = (next: WindowSetupView) => {
		view = next;
		if (next.phase === "done") {
			context.go("plan");
			return;
		}
		if (next.phase === "failed") problem = next.message ?? words.didNotFinish;
		refreshMenu();
		context.update();
	};
	const follow = () => {
		if (following) return;
		following = true;
		context.every(POLL_MS, () => {
			if (view?.phase !== "working") return;
			void context.api
				.get<WindowSetupView>("window/setup")
				.then(async (next) => {
					draw(next);
					if (next.phase === "working" && next.checksJob) {
						const job = await context.api
							.get<RepoJobView>(`repos/jobs/${encodeURIComponent(next.checksJob)}`)
							.catch(() => undefined);
						const last = job?.setup.at(-1)?.line ?? job?.lines.at(-1);
						if (last) working = withoutRelayWrappers(last);
						context.update();
					}
				})
				.catch(() => {});
		});
	};
	const start = () => {
		problem = undefined;
		working = words.settingUp;
		context.update();
		void context.api
			.post<WindowSetupView>("window/setup")
			.then((next) => {
				draw(next);
				follow();
			})
			.catch((error: unknown) => {
				working = undefined;
				problem = messageOf(error);
				context.update();
			});
	};
	return {
		header: () => ({ right: FIRST_RUN_STEPS.setup }),
		open() {
			refreshMenu();
			void Promise.all([context.api.get<WindowState>("window"), context.api.get<WindowSetupView>("window/setup")])
				.then(([read, current]) => {
					state = read;
					draw(current);
					if (current.phase === "working") follow();
				})
				.catch((error: unknown) => {
					problem = messageOf(error);
					context.update();
				});
		},
		body(width) {
			const name = state?.aboutYou.name?.value ?? "your idea";
			const head = [label(words.eyebrow), look.bold(look.fg(setupHeading(name))), ""];
			const lines = (view?.lines ?? []).flatMap((line) => setupLine(line, width, context.spinner()));
			const shown = menu.render(width);
			const detailLines = details
				? [
						"",
						...(view?.lines ?? []).flatMap((line) => [
							look.fg(line.title),
							...wrap(look.muted(words.detailOf[line.id]), width, 3),
						]),
					]
				: [];
			const status =
				view?.phase === "working" && working
					? [`${look.green(context.spinner())} ${look.muted(working)}`]
					: problem
						? problemLines(problem, width)
						: [];
			const top = [...head, ...lines, ""];
			return {
				lines: [...top, ...shown.lines, ...detailLines, ...(status.length > 0 ? ["", ...status] : [])],
				focus: top.length + shown.focus,
			};
		},
		hints: () => [
			{
				key: "Enter",
				does: menu.selected()?.id === "details" ? (details ? "hide the details" : "show the details") : "set it up",
			},
			{ key: "↑↓", does: "choose" },
			{ key: "Esc", does: "back" },
		],
		busy: () => view?.phase === "working",
		key(key) {
			if (key === "up" || key === "down") return menu.move(key === "up" ? -1 : 1);
			if (key !== "enter") return false;
			const chosen = menu.selected();
			if (chosen?.id === "details") details = !details;
			else if (chosen?.id === "start" || chosen?.id === "again") start();
			return true;
		},
		back: () => (view?.phase === "working" ? undefined : "idea"),
	};
}

/** One thing setup does: its glyph, its title in a column, and its detail wrapped under the detail column. */
function setupLine(line: WindowSetupLine, width: number, spinner: string): string[] {
	const glyph =
		line.state === "done"
			? look.green(GLYPH.done)
			: line.state === "failed"
				? look.red(GLYPH.failed)
				: line.state === "working"
					? look.green(spinner)
					: look.muted(GLYPH.queued);
	const indent = 3 + 3 + TITLE_COLUMN;
	const [first = "", ...rest] = wrap(look.muted(line.detail), width, indent);
	return [`   ${glyph}  ${look.fg(column(line.title, TITLE_COLUMN))}${first.slice(indent)}`, ...rest];
}
