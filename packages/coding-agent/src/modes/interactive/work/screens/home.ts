/**
 * 8 · Home, direction A, the checklist, in the terminal (D-86). The window's Home (D-83) line for line: the same lines
 * from the same record (`core/self/home-lines.ts` over `GET /api/self`, D-77), in four groups, NOW, NEEDS YOU, DONE and
 * NEXT, each with its time or its one action, under the project's name in the person's words, with the AI and the
 * spending limit on the right. Read again every five seconds and drawn again only when what it says changed.
 *
 * Enter does a line's one action (Start, Add) or, on a line without one, says where it came from; s always says where it
 * came from, and when. What the record could not read is the last line, and opens the same way. With the Board, Needs
 * you and the Morning note (D-87): Enter on a NOW line opens the Board, on a NEEDS YOU line Needs you, b opens the Board
 * from anywhere on Home, and a run that finished while the person was away is shown first, once.
 */

import {
	type HomeGroup,
	type HomeLine,
	type HomeText,
	homeActionRequests,
	homeActionStartsRun,
	homeBuiltLine,
	homeGroups,
	homeSeen,
	homeUnreadTitle,
	withCode,
} from "../../../../core/self/home-lines.js";
import { TERMINAL_WORDS } from "../../../../core/window/first-run.js";
import type { SelfRecord, WindowMorningView, WindowState } from "../../../../panel/api-types.js";
import {
	messageOf,
	problemLines,
	projectHeader,
	type WorkContext,
	type WorkScreen,
	type WorkStatus,
	wrapWords,
} from "../kit.js";
import { GLYPH, label, look, notice, row, sayDollars, sayWhen, wrap } from "../look.js";

const REFRESH_MS = 5000;
/** How often Home says the person is here, so a run that finishes now is not one that finished while they were away. */
const SEEN_MS = 60_000;
const UNREAD = "unread";

export function homeScreen(context: WorkContext): WorkScreen {
	let state: WindowState | undefined;
	let path: string | undefined;
	let record: SelfRecord | undefined;
	let lastJson = "";
	let problem: string | undefined;
	let selected = 0;
	let openLine: string | undefined;
	let armed: string | undefined;
	const said = new Map<string, string[]>();
	const when = (at: number) => sayWhen(at, context.now());

	const groups = (): HomeGroup[] => (record && state ? homeGroups(record, state, when) : []);
	/** Every line a person can move to, in the order drawn: the groups' lines, then what could not be read. */
	const ids = (): string[] => [
		...groups().flatMap((group) => group.lines.map((line) => line.id)),
		...(record && record.unread.length > 0 ? [UNREAD] : []),
	];
	const lineById = (id: string | undefined): HomeLine | undefined =>
		groups()
			.flatMap((group) => group.lines)
			.find((line) => line.id === id);
	const selectedId = (): string | undefined => ids()[selected];

	const refresh = async () => {
		if (!path) return;
		const next = await context.api.get<SelfRecord>(`self?path=${encodeURIComponent(path)}`);
		// "Read just now" stamps change on every build; only a change in what the record says redraws Home.
		const json = JSON.stringify(next, (key, value) =>
			(key === "at" || key === "builtAt") && value === next.builtAt ? 0 : value,
		);
		if (json === lastJson) return;
		const keep = selectedId();
		lastJson = json;
		record = next;
		problem = undefined;
		const again = keep ? ids().indexOf(keep) : -1;
		selected = again >= 0 ? again : Math.min(selected, Math.max(0, ids().length - 1));
		context.update();
	};

	const act = (line: HomeLine) => {
		const action = line.action;
		if (!action) return;
		// A run started on Free says what that means first, and starts on the second Enter (D-64).
		if (homeActionStartsRun(action) && armed !== line.id) {
			armed = line.id;
			return;
		}
		armed = undefined;
		said.delete(line.id);
		void (async () => {
			for (const request of homeActionRequests(action)) await context.api.post(request.path, request.body);
		})()
			.then(() => refresh())
			.catch((error: unknown) => {
				said.set(line.id, [messageOf(error)]);
				context.update();
			});
	};

	return {
		header: () => projectHeader(record, state),
		open() {
			void (async () => {
				state = await context.api.get<WindowState>("window");
				path = state.aboutYou.project?.path ?? state.here.repository?.path;
				if (!path) {
					context.go("welcome");
					return;
				}
				await refresh();
				// D-87: a run that finished while the person was away is said first, once; then Relay has seen them here.
				const key = record?.project.queue?.key;
				if (!key) return;
				const morning = await context.api.get<WindowMorningView>(`window/morning?key=${encodeURIComponent(key)}`);
				await context.api.post("window/morning", { key, seen: true });
				if (morning.due) context.go("morning");
			})().catch((error: unknown) => {
				problem = messageOf(error);
				context.update();
			});
			context.every(REFRESH_MS, () => {
				void refresh().catch(() => {});
			});
			context.every(SEEN_MS, () => {
				const key = record?.project.queue?.key;
				if (key) void context.api.post("window/morning", { key, seen: true }).catch(() => {});
			});
		},
		body(width) {
			if (!record || !state) {
				return {
					lines: problem ? problemLines(problem, width) : [look.muted("Reading Relay's record of this project…")],
				};
			}
			const lines: string[] = [];
			let focus = 0;
			const seen = homeSeen(record);
			if (seen) lines.push(...wrap(look.muted(withCode(seen).map(codeFace).join("")), width), "");
			const current = selectedId();
			for (const group of groups()) {
				lines.push(label(group.title.toUpperCase()));
				if (group.lines.length === 0) lines.push(`   ${look.muted(group.empty)}`);
				for (const line of group.lines) {
					if (line.id === current) focus = lines.length;
					lines.push(lineRow(line, line.id === current, width, context.spinner()));
					if (armed === line.id) {
						lines.push(
							...wrap(notice(`${TERMINAL_WORDS.freeRun} Press Enter again to start it.`, "attention"), width, 6),
						);
					}
					for (const message of said.get(line.id) ?? [])
						lines.push(...problemLines(message, width - 6).map((each) => `      ${each}`));
					if (openLine === line.id) lines.push(...sourceLines(line, width, when));
				}
				lines.push("");
			}
			if (record.unread.length > 0) {
				if (current === UNREAD) focus = lines.length;
				lines.push(
					row(
						{
							text: look.muted(homeUnreadTitle(record.unread.length)),
							selected: current === UNREAD,
							plain: { text: homeUnreadTitle(record.unread.length) },
						},
						width,
					),
				);
				if (openLine === UNREAD) {
					for (const each of record.unread) {
						lines.push(...wrap(`${look.fg(each.source)} ${look.muted(`— ${each.why}`)}`, width, 6));
					}
				}
				lines.push("");
			}
			lines.push(...wrap(look.muted(homeBuiltLine(when(record.builtAt))), width));
			return { lines, focus };
		},
		hints() {
			const line = lineById(selectedId());
			const action = line?.action;
			const enter =
				line?.group === "now"
					? "the Board"
					: action
						? action.kind === "done"
							? "what it needs"
							: action.kind === "start"
								? "start it"
								: action.kind === "set-up"
									? "try again"
									: "add it"
						: openLine === selectedId()
							? "close it"
							: "where it came from";
			return [
				{ key: "Enter", does: enter },
				{ key: "↑↓", does: "move" },
				// Enter already says where a line without an action came from.
				...(action ? [{ key: "s", does: "where it came from" }] : []),
				{ key: "b", does: "the Board" },
				{ key: "Tab", does: "chat" },
			];
		},
		status: () => statusOf(record, context.spinner()),
		busy: () => (record?.doing ?? []).some((doing) => doing.working),
		help: () => [
			{ key: "s", does: "where the line came from, and when" },
			{ key: "b", does: "the Board: every task, what it is doing, its time and cost" },
		],
		key(key) {
			const count = ids().length;
			if (key === "up" || key === "down") {
				if (count === 0) return false;
				selected = (selected + (key === "up" ? count - 1 : 1)) % count;
				armed = undefined;
				return true;
			}
			const id = selectedId();
			if (key === "source") {
				openLine = openLine === id ? undefined : id;
				return true;
			}
			if (key === "escape") {
				if (armed || openLine) {
					armed = undefined;
					openLine = undefined;
					return true;
				}
				return false;
			}
			if (key === "board") {
				context.go("board");
				return true;
			}
			if (key === "enter") {
				const line = lineById(id);
				// D-87: what is being worked opens the Board, and what needs the person opens Needs you.
				if (line?.group === "now") context.go("board");
				else if (line?.group === "needs" && line.action?.kind === "done") {
					context.go("needs", { key: line.action.key, from: "home" });
				} else if (line?.action) act(line);
				else openLine = openLine === id ? undefined : id;
				return true;
			}
			return false;
		},
	};
}

/** A line of Home: the group's glyph, its words with commands in the code face, its time or its action at the right. */
function lineRow(line: HomeLine, selected: boolean, width: number, spinner: string): string {
	const glyph = glyphOf(line, spinner);
	const text = line.parts.map(codeFace).join("");
	const plain = line.parts.map((part) => part.text).join("");
	const action = line.action && line.right === undefined ? line.action.label : undefined;
	const right = line.right !== undefined ? look.muted(line.right) : action ? actionTone(line)(action) : undefined;
	return row(
		{
			glyph,
			text,
			...(right ? { right } : {}),
			selected,
			plain: { text: plain, ...((line.right ?? action) ? { right: line.right ?? action } : {}) },
		},
		width,
	);
}

function glyphOf(line: HomeLine, spinner: string): string {
	switch (line.group) {
		case "now":
			return line.working ? look.green(spinner) : look.muted(GLYPH.queued);
		case "needs":
			return look.amber(GLYPH.waits);
		case "done":
			return look.greenDeep(GLYPH.done);
		default:
			return line.id.startsWith("next:") ? look.muted(GLYPH.queued) : " ";
	}
}

function actionTone(line: HomeLine): (text: string) => string {
	return line.group === "needs" ? look.amber : look.green;
}

function codeFace(part: HomeText): string {
	if (part.code) return look.code(part.text);
	if (part.quiet) return look.muted(part.text);
	return look.fg(part.text);
}

/** Where a line came from and when, under it: `From` and `When` in muted labels, then anything more it has. */
function sourceLines(line: HomeLine, width: number, when: (at: number) => string): string[] {
	return [
		...labelled("From", line.from.source, width),
		...labelled("When", when(line.from.at), width),
		...(line.from.more ?? []).flatMap((more) => labelled("", more, width)),
	];
}

/** A label and its value, the value wrapped under itself and a path too long for the line cut where it must be. */
function labelled(name: string, value: string, width: number): string[] {
	const indent = "      ";
	const room = Math.max(10, width - indent.length - 6);
	const parts = wrapWords(value, room).flatMap((part) => {
		const pieces: string[] = [];
		for (let at = 0; at < part.length; at += room) pieces.push(part.slice(at, at + room));
		return pieces;
	});
	return parts.map((part, index) => `${indent}${index === 0 ? look.muted(name.padEnd(6)) : "      "}${look.fg(part)}`);
}

/** The status line: what runs, what needs the person, what waits, and what the month cost. */
function statusOf(record: SelfRecord | undefined, spinner: string): WorkStatus {
	if (!record) return {};
	const working = record.doing.filter((doing) => doing.working).length;
	const needs = record.needsYou.length;
	const waiting = record.waiting?.length ?? 0;
	const spend = record.lately.spend?.usd ?? 0;
	const counts = [
		working > 0 ? `${working} working` : "",
		needs > 0 ? `${needs} ${needs === 1 ? "needs" : "need"} you` : "",
		waiting > 0 ? `${waiting} waiting` : "",
		spend > 0 ? `${sayDollars(Math.round(spend * 100) / 100)} in ${record.lately.days} days` : "",
	];
	const glyph =
		working > 0
			? look.green(spinner)
			: needs > 0
				? look.amber(GLYPH.waits)
				: waiting > 0
					? look.muted(GLYPH.queued)
					: look.greenDeep(GLYPH.done);
	return { glyph, counts };
}
