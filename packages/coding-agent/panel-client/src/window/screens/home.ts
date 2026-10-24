/**
 * 8 · Home, direction A, the checklist (D-83). One line per thing, in four groups: NOW, NEEDS YOU, DONE, NEXT, each
 * with its time or one action, under the project's name in the person's own words, with the AI and the spending limit
 * on the right. Built only from Relay's self record (`GET /api/self`, D-77): a line the record has no source for is not
 * shown, and every line opens to say where it came from and when (click it, or press Enter or s on it).
 *
 * Commands are shown the way people type them: the record's test command carries Relay's own JUnit wrapper, and Home
 * shows `npm run test` (`core/self/typed-command.ts`).
 *
 * Under the project's name, the week's "what Relay learned" note for this project when there is one not shown yet
 * (D-101, amended 25 Oct 2026): taken once as Home opens, so it is shown once across the chat, this window and the
 * panel, and kept on Home while it stays open.
 */

import { typedCommandsIn, withoutRelayWrappers } from "../../../../src/core/self/typed-command.js";
import type { PanelLearnedNotes, SelfRecord, SelfSourced, WindowState } from "../../../../src/panel/api-types.js";
import { api, queuePath, reportPath, taskPath } from "../../api.js";
import { type Child, h, replace } from "../../dom.js";
import { go, type Screen } from "../screen.js";
import { frame } from "../shell.js";
import { button, caption, problem, readState, when } from "../ui.js";
import { aiAndLimit, dollars, FREE_RUN_NOTICE } from "./project.js";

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
	/** The week's note, once taken: it stays on Home while this screen is open. */
	let learned: string | undefined;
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
				const name = nameOf(record, state);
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
						learned,
					),
				);
				if (focused) body.querySelector<HTMLElement>(`[data-line="${focused}"]`)?.focus();
			};
			try {
				await refresh();
			} catch (error) {
				replace(body, problem(error instanceof Error ? error.message : String(error)));
			}
			void api
				.post<PanelLearnedNotes>("learned-notes", { path })
				.then((answer) => {
					const note = answer.notes[0]?.text;
					if (!note) return;
					learned = note;
					draw?.();
				})
				.catch(() => {});
			stop();
			timer = window.setInterval(() => void refresh().catch(() => {}), REFRESH_MS);
			return element;
		},
		dispose: stop,
	};
}

/** The project's name in the person's words when this is the project they set up, else its own name. */
function nameOf(record: SelfRecord, state: WindowState): string {
	const about = record.aboutYou ?? state.aboutYou;
	if (about.name && about.project && about.project.path === record.project.path) return about.name.value;
	return record.project.name;
}

function homeBody(
	record: SelfRecord,
	name: string,
	state: WindowState,
	openLine: string | undefined,
	toggle: (id: string) => void,
	refresh: () => Promise<void>,
	learned: string | undefined,
): Child[] {
	const groups: Array<[string, HomeLine[], string]> = [
		["Now", nowLines(record), "Nothing is being worked on right now."],
		["Needs you", needsLines(record, state), "Nothing needs you."],
		["Done", doneLines(record), "Nothing is done yet."],
		["Next", nextLines(record, state), "Nothing is waiting."],
	];
	const seen = record.lookingAt.slice(0, 3).map((line) => typedCommandsIn(line.text));
	return [
		h(
			"div",
			{ class: "rw-home-head" },
			h("h1", { class: "rw-h1 rw-h1-md" }, name),
			button("About you", () => go("about-you"), "ghost", { class: "rw-btn rw-btn-ghost rw-btn-small" }),
		),
		seen.length > 0 ? h("p", { class: "rw-caption rw-home-seen" }, ...withCode(seen.join(" · "))) : null,
		learned ? h("p", { class: "rw-caption rw-home-learned", role: "status" }, learned) : null,
		...groups.map(([title, lines, empty]) =>
			h(
				"section",
				{ class: "rw-group", "aria-label": title },
				h("h2", { class: "rw-eyebrow rw-group-title" }, title),
				lines.length === 0
					? h("p", { class: "rw-home-empty" }, empty)
					: h(
							"ul",
							{ class: "rw-checklist" },
							lines.map((line) => lineOf(line, openLine === line.id, toggle, refresh)),
						),
			),
		),
		record.unread.length > 0
			? h(
					"details",
					{ class: "rw-unread" },
					h("summary", {}, `What Relay couldn't read (${record.unread.length})`),
					h(
						"ul",
						{},
						record.unread.map((each) =>
							h("li", {}, h("span", { class: "rw-strong" }, each.source), ` — ${each.why}`),
						),
					),
				)
			: null,
		caption(`Built ${when(record.builtAt)} from Relay's record of this project. Every line says where it came from.`),
	];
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

function nowLines(record: SelfRecord): HomeLine[] {
	return record.doing.map((doing) => ({
		id: `doing:${doing.task.id}`,
		text: [doing.task.title, doing.step ? h("span", { class: "rw-quiet" }, ` · ${doing.step}`) : null],
		label: `${doing.task.title}${doing.step ? `, ${doing.step}` : ""}`,
		right: doing.working
			? `${doing.turn !== undefined ? `turn ${doing.turn} · ` : ""}${when(doing.at)}`
			: "stopped: goes on when the queue runs",
		from: doing,
	}));
}

/** What Home says when a new project's set-up task was set aside (D-84). */
const SET_UP_NEED = "I couldn't set the project up so I can test every change.";

function needsLines(record: SelfRecord, state: WindowState): HomeLine[] {
	// D-84: a new project's set-up task that was set aside is one plain line with one action, whatever its report says.
	const setUp = record.needsYou.find((need) => need.setUp && need.task);
	const key = record.project.queue?.key;
	const setUpLine: HomeLine[] =
		setUp?.task && key
			? [
					{
						id: `needs:set-up:${setUp.task.id}`,
						text: SET_UP_NEED,
						label: SET_UP_NEED,
						action: {
							label: "Try again",
							run: async () => {
								await api.post(`${taskPath(key, setUp.task?.id ?? "")}/retry`, {});
								return api.post(`${queuePath(key)}/run`, state.attached ? { attached: true } : {});
							},
							...(state.attached ? { confirm: { say: FREE_RUN_NOTICE, label: "Try it again" } } : {}),
						},
						from: { ...setUp, more: [`the newest run report's Needs you, about ${setUp.task.id}`] },
					},
				]
			: [];
	const rest = record.needsYou.filter((need) => !(setUp?.task && need.task?.id === setUp.task.id));
	return [...setUpLine, ...needsOf(rest)];
}

function needsOf(needs: SelfRecord["needsYou"]): HomeLine[] {
	return needs.map((need) => {
		const words = plainMarkdown(typedCommandsIn(need.action));
		return {
			id: `needs:${need.key}`,
			text: [need.task?.title ? `${need.task.title}: ` : "", ...withCode(words)],
			label: `${need.task?.title ? `${need.task.title}: ` : ""}${words.replace(/`/gu, "")}`,
			action: {
				label: "Done",
				run: () => api.post(`${reportPath(need.reportId)}/needs-you/${encodeURIComponent(need.key)}/done`, {}),
			},
			from: { ...need, more: [`the newest run report's Needs you, ${need.needs.replaceAll("_", " ")}`] },
		};
	});
}

function doneLines(record: SelfRecord): HomeLine[] {
	const lines: HomeLine[] = (record.done ?? []).map((task) => ({
		id: `done:${task.task.id}`,
		text: task.task.title,
		label: task.task.title,
		right: task.pullRequest ? `#${task.pullRequest.number} · ${when(task.at)}` : when(task.at),
		from: { ...task, more: task.pullRequest ? [task.pullRequest.url] : [] },
	}));
	const check = record.lookingAt.find((line) => line.text.startsWith("Last check:"));
	if (check && checkPassed(check.text)) {
		// Setup's line names each command's field; installing is not a check, so it is left out of the words.
		const commands = [...typedCommandsIn(check.text).matchAll(/(?:(\w+) )?`([^`]+)`/gu)]
			.filter((match) => match[1] !== "initialize")
			.map((match) => match[2] ?? "");
		const counts = /(\d+ passed, \d+ failed(?:, \d+ skipped)?)/u.exec(check.text)?.[1];
		lines.push({
			id: "done:check",
			text: [
				"Checks passed: ",
				...withCode(commands.map((command) => `\`${command}\``).join(", ")),
				counts ? h("span", { class: "rw-quiet" }, ` · ${counts}`) : null,
			],
			label: `Checks passed: ${commands.join(", ")}${counts ? `, ${counts}` : ""}`,
			right: when(check.at),
			from: { ...check, more: [withoutRelayWrappers(check.text)] },
		});
	}
	const pulls = record.lately.pullRequests;
	if (pulls && pulls.at !== undefined && (pulls.merged ?? 0) + (pulls.closed ?? 0) > 0) {
		const text = `${pulls.merged ?? 0} merged · ${pulls.closed ?? 0} closed · ${pulls.reverted ?? 0} reverted`;
		lines.push({
			id: "done:pulls",
			text: [text, h("span", { class: "rw-quiet" }, ` · last ${record.lately.days} days`)],
			label: `${text} in the last ${record.lately.days} days`,
			right: pulls.stale ? `as of ${when(pulls.at)}` : undefined,
			from: { source: pulls.source, at: pulls.at, more: pulls.why ? [pulls.why] : [] },
		});
	}
	const spend = record.lately.spend;
	if (spend && spend.usd > 0) {
		lines.push({
			id: "done:spend",
			text: [
				`${dollars(Math.round(spend.usd * 100) / 100)} spent`,
				h("span", { class: "rw-quiet" }, ` · last ${record.lately.days} days`),
			],
			label: `${dollars(spend.usd)} spent in the last ${record.lately.days} days`,
			from: spend,
		});
	}
	return lines;
}

function nextLines(record: SelfRecord, state: WindowState): HomeLine[] {
	const key = record.project.queue?.key;
	// D-84: while the set-up task waits on the person, its Try again is the one way on; nothing after it can run.
	const startable = record.doing.length === 0 && !record.needsYou.some((need) => need.setUp);
	const waiting: HomeLine[] = (record.waiting ?? []).map((task, index) => ({
		id: `next:${task.task.id}`,
		text: task.task.title,
		label: task.task.title,
		right: index === 0 && startable ? undefined : "waiting",
		...(index === 0 && startable && key
			? {
					action: {
						label: "Start",
						run: () => api.post(`${queuePath(key)}/run`, state.attached ? { attached: true } : {}),
						...(state.attached ? { confirm: { say: FREE_RUN_NOTICE, label: "Start it" } } : {}),
					},
				}
			: {}),
		from: task,
	}));
	const worth: HomeLine[] = record.worthDoing.map((suggestion) => ({
		id: `worth:${suggestion.id}`,
		text: [suggestion.title, h("span", { class: "rw-quiet" }, ` · ${suggestion.source}`)],
		label: `${suggestion.title}, from ${suggestion.source}`,
		...(key
			? {
					action: {
						label: "Add",
						run: () => api.post(`${queuePath(key)}/suggestions`, { id: suggestion.id }),
					},
				}
			: {}),
		from: { ...suggestion, source: `first-task suggestions: ${suggestion.source}` },
	}));
	return [...waiting, ...worth];
}

/** Whether a "Last check" line says every command passed: setup's, Verify now's and a run's gates word a failure so. */
function checkPassed(text: string): boolean {
	return !/did not pass|`\s+(?:failed|timed out|exit \d+|no exit code)/u.test(text);
}

/** Markdown as words: links to their text, emphasis to plain, `code` kept for the code face. */
function plainMarkdown(text: string): string {
	return text
		.replace(/\[([^\]]+)\]\([^)]+\)/gu, "$1")
		.replace(/\*\*([^*]+)\*\*/gu, "$1")
		.replace(/(^|\s)[*_]([^*_]+)[*_](?=\s|$|[.,;:])/gu, "$1$2")
		.replace(/\s+/gu, " ")
		.trim();
}

/** Text with each `command` in the code face. */
function withCode(text: string): Child[] {
	return text
		.split(/(`[^`]+`)/u)
		.map((part) =>
			part.startsWith("`") && part.endsWith("`") && part.length > 1 ? h("code", {}, part.slice(1, -1)) : part,
		);
}
