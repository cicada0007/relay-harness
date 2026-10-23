/**
 * 8 · Home, direction A, the checklist (D-83). One line per thing, in four groups: NOW, NEEDS YOU, DONE, NEXT, each
 * with its time or one action, under the project's name in the person's own words, with the AI and the spending limit
 * on the right. Built only from Relay's self record (`GET /api/self`, D-77): a line the record has no source for is not
 * shown, and every line opens to say where it came from and when (click it, or press Enter or s on it).
 *
 * The lines are `core/self/home-lines.ts`, which the terminal's Home draws too (D-86), so the two say the same thing.
 * Commands are shown the way people type them: the record's test command carries Relay's own JUnit wrapper, and Home
 * shows `npm run test` (`core/self/typed-command.ts`).
 */

import {
	type HomeText,
	homeActionRequests,
	homeActionStartsRun,
	homeBuiltLine,
	homeGroups,
	homeName,
	homeSeen,
	homeUnreadTitle,
	type HomeLine as RecordLine,
	withCode,
} from "../../../../src/core/self/home-lines.js";
import type { SelfRecord, SelfSourced, WindowState } from "../../../../src/panel/api-types.js";
import { api } from "../../api.js";
import { type Child, h, replace } from "../../dom.js";
import { go, type Screen } from "../screen.js";
import { frame } from "../shell.js";
import { button, caption, problem, readState, when } from "../ui.js";
import { aiAndLimit, FREE_RUN_NOTICE } from "./project.js";

const REFRESH_MS = 5000;

/** One line of Home: what it says, its time or its one action, and where it came from. */
interface HomeLine {
	id: string;
	text: Child;
	/** Read out for the line, when the text alone would not say enough. */
	label: string;
	right?: string;
	action?: {
		label: string;
		run: () => Promise<unknown>;
		/** Said on the first click; the second does it (a run started on Free, D-64). */
		confirm?: { say: string; label: string };
	};
	from: SelfSourced & { more?: string[] };
}

export function homeScreen(): Screen {
	let timer: number | undefined;
	let openLine: string | undefined;
	let lastJson = "";
	let draw: (() => void) | undefined;
	const stop = () => {
		if (timer !== undefined) window.clearInterval(timer);
		timer = undefined;
	};
	return {
		title: "Home",
		keys: [
			["s", "where the line came from"],
			["Tab", "to the line's button"],
		],
		onKey(event) {
			const target = event.target as HTMLElement | null;
			if (event.key === "s" && target?.getAttribute("data-line")) {
				event.preventDefault();
				target.click();
				return true;
			}
			return false;
		},
		async render() {
			const state = await readState();
			const path = state.aboutYou.project?.path ?? state.here.repository?.path;
			if (!path) {
				go("welcome");
				return h("main", { class: "rw-main", id: "main" });
			}
			const body = h("div", { class: "rw-col rw-wide rw-home" });
			const right = h("span", {});
			const element = frame({
				right,
				tight: true,
				body: [body],
				hint: "↑ ↓ line · Enter or s where it came from · Tab to its button · ? keys",
			});
			let record: SelfRecord | undefined;
			const refresh = async () => {
				const next = await api.get<SelfRecord>(`self?path=${encodeURIComponent(path)}`);
				// "Read just now" stamps change on every build; only a change in what the record says redraws Home.
				const json = JSON.stringify(next, (key, value) =>
					(key === "at" || key === "builtAt") && value === next.builtAt ? 0 : value,
				);
				if (json === lastJson) return;
				lastJson = json;
				record = next;
				draw?.();
			};
			draw = () => {
				if (!record) return;
				const focused = (document.activeElement as HTMLElement | null)?.getAttribute?.("data-line") ?? undefined;
				const name = homeName(record, state);
				replace(right, aiAndLimit(record, state));
				replace(
					body,
					...homeBody(
						record,
						name,
						state,
						openLine,
						(id) => {
							openLine = openLine === id ? undefined : id;
							draw?.();
							body.querySelector<HTMLElement>(`[data-line="${id}"]`)?.focus();
						},
						refresh,
					),
				);
				if (focused) body.querySelector<HTMLElement>(`[data-line="${focused}"]`)?.focus();
			};
			try {
				await refresh();
			} catch (error) {
				replace(body, problem(error instanceof Error ? error.message : String(error)));
			}
			stop();
			timer = window.setInterval(() => void refresh().catch(() => {}), REFRESH_MS);
			return element;
		},
		dispose: stop,
	};
}

function homeBody(
	record: SelfRecord,
	name: string,
	state: WindowState,
	openLine: string | undefined,
	toggle: (id: string) => void,
	refresh: () => Promise<void>,
): Child[] {
	const seen = homeSeen(record);
	return [
		h(
			"div",
			{ class: "rw-home-head" },
			h("h1", { class: "rw-h1 rw-h1-md" }, name),
			button("About you", () => go("about-you"), "ghost", { class: "rw-btn rw-btn-ghost rw-btn-small" }),
		),
		seen ? h("p", { class: "rw-caption rw-home-seen" }, ...withCode(seen).map(partOf)) : null,
		...homeGroups(record, state, when).map((group) =>
			h(
				"section",
				{ class: "rw-group", "aria-label": group.title },
				h("h2", { class: "rw-eyebrow rw-group-title" }, group.title),
				group.lines.length === 0
					? h("p", { class: "rw-home-empty" }, group.empty)
					: h(
							"ul",
							{ class: "rw-checklist" },
							group.lines.map((line) => lineOf(windowLine(line), openLine === line.id, toggle, refresh)),
						),
			),
		),
		record.unread.length > 0
			? h(
					"details",
					{ class: "rw-unread" },
					h("summary", {}, homeUnreadTitle(record.unread.length)),
					h(
						"ul",
						{},
						record.unread.map((each) =>
							h("li", {}, h("span", { class: "rw-strong" }, each.source), ` — ${each.why}`),
						),
					),
				)
			: null,
		caption(homeBuiltLine(when(record.builtAt))),
	];
}

/** One of the record's lines as the window draws it: its words in the code face where they are commands. */
function windowLine(line: RecordLine): HomeLine {
	const action = line.action;
	return {
		id: line.id,
		text: line.parts.map(partOf),
		label: line.label,
		...(line.right !== undefined ? { right: line.right } : {}),
		...(action
			? {
					action: {
						label: action.label,
						run: async () => {
							let answer: unknown;
							for (const request of homeActionRequests(action))
								answer = await api.post(request.path, request.body);
							return answer;
						},
						// A run started on Free says what that means first, and starts on the second click (D-64).
						...(homeActionStartsRun(action)
							? { confirm: { say: FREE_RUN_NOTICE, label: homeActionStartsRun(action) ?? "" } }
							: {}),
					},
				}
			: {}),
		from: line.from,
	};
}

function partOf(part: HomeText): Child {
	if (part.code) return h("code", {}, part.text);
	if (part.quiet) return h("span", { class: "rw-quiet" }, part.text);
	return part.text;
}

function lineOf(
	line: HomeLine,
	open: boolean,
	toggle: (id: string) => void,
	refresh: () => Promise<void>,
): HTMLElement {
	const action = line.action;
	const said = h("div", { class: "rw-col", "aria-live": "polite" });
	let armed = false;
	const actionButton = action
		? button(
				action.label,
				() => {
					if (action.confirm && !armed) {
						armed = true;
						if (actionButton) actionButton.textContent = action.confirm.label;
						replace(said, caption(action.confirm.say));
						return;
					}
					void action
						.run()
						.then(refresh)
						.catch((error: Error) => replace(said, problem(error.message)));
				},
				"ghost",
				{ class: "rw-btn rw-btn-ghost rw-btn-small" },
			)
		: null;
	return h(
		"li",
		{ class: `rw-check${open ? " rw-open-line" : ""}` },
		h(
			"div",
			{ class: "rw-check-row" },
			h(
				"button",
				{
					type: "button",
					class: "rw-check-line",
					"data-choice": "",
					"data-line": line.id,
					"aria-expanded": open ? "true" : "false",
					"aria-label": `${line.label}${line.right ? `, ${line.right}` : ""}. Where it came from: press Enter.`,
					onclick: () => toggle(line.id),
				},
				h("span", { class: "rw-check-text" }, line.text),
				line.right ? h("span", { class: "rw-check-time" }, line.right) : null,
			),
			actionButton,
		),
		said,
		open
			? h(
					"dl",
					{ class: "rw-source" },
					h("dt", {}, "From"),
					h("dd", {}, line.from.source),
					h("dt", {}, "When"),
					h("dd", {}, when(line.from.at)),
					...(line.from.more ?? []).map((more) => [h("dt", {}, ""), h("dd", {}, more)]),
				)
			: null,
	);
}
