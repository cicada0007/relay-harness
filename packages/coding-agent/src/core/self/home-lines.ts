/**
 * Home, direction A, the checklist (D-83), as lines: one per thing, in four groups, NOW, NEEDS YOU, DONE and NEXT, each
 * with its time or its one action, and where it came from. Built only from Relay's self record (D-77): a line the
 * record has no source for is not made.
 *
 * The Relay window draws these lines (`panel-client/src/window/screens/home.ts`) and so does the terminal (D-86,
 * `modes/interactive/work/screens/home.ts`), so the two say the same thing from the same record. Commands are the way
 * people typed them (`typed-command.ts`). Its imports have none of their own, so the window's page uses it too.
 */

import { queuePath, reportPath, taskPath } from "../../panel/api-paths.js";
import type { SelfRecord, SelfSourced, WindowState } from "../../panel/api-types.js";
import { typedCommandsIn, withoutRelayWrappers } from "./typed-command.js";

export type HomeGroupId = "now" | "needs" | "done" | "next";

/** A piece of a line's words: plain, a command in the code face, or quiet words after the main ones. */
export interface HomeText {
	text: string;
	code?: boolean;
	quiet?: boolean;
}

/** A line's one action, and the panel routes it asks (`homeActionRequests`). */
export type HomeAction =
	| { kind: "done"; label: string; reportId: string; key: string }
	| { kind: "start"; label: string; queueKey: string; attached: boolean }
	| { kind: "add"; label: string; queueKey: string; suggestionId: string }
	/** A new project's set-up task that was set aside (D-84): tried again, and the queue run. */
	| { kind: "set-up"; label: string; queueKey: string; taskId: string; attached: boolean };

/** What Home says when a new project's set-up task was set aside (D-84). */
export const SET_UP_NEED = "I couldn't set the project up so I can test every change.";

/** One line of Home: what it says, its time or its one action, and where it came from. */
export interface HomeLine {
	id: string;
	group: HomeGroupId;
	parts: HomeText[];
	/** Read out for the line, when the words alone would not say enough. */
	label: string;
	right?: string;
	/** A NOW line whose run is working it; false when the run stopped. */
	working?: boolean;
	action?: HomeAction;
	from: SelfSourced & { more?: string[] };
}

export interface HomeGroup {
	id: HomeGroupId;
	title: string;
	/** What the group says when it has no line. */
	empty: string;
	lines: HomeLine[];
}

/** How a time is said, which each surface does in its own way: "9:42 pm", "10:41 today". */
export type SayWhen = (at: number) => string;

/** What Home says under its lines, with when its record was built. */
export function homeBuiltLine(builtAt: string): string {
	return `Built ${builtAt} from Relay's record of this project. Every line says where it came from.`;
}

/** The heading over what Relay could not read, with how many. */
export function homeUnreadTitle(count: number): string {
	return `What Relay couldn't read (${count})`;
}

/** The project's name in the person's words when this is the project they set up, else its own name. */
export function homeName(record: SelfRecord, state: Pick<WindowState, "aboutYou">): string {
	const about = record.aboutYou ?? state.aboutYou;
	if (about.name && about.project && about.project.path === record.project.path) return about.name.value;
	return record.project.name;
}

/** "Claude Sonnet 5.5 · at most $25 a task": the AI the work runs on and the spending limit, from the self record. */
export function homeAiAndLimit(self: SelfRecord | undefined, state: Pick<WindowState, "ai">): string {
	const ai = self?.settings?.model?.name ?? state.ai.names[0];
	const cap = self?.settings?.spendLimit?.perTaskUsd;
	return [ai, cap !== undefined ? `at most ${dollars(cap)} a task` : undefined].filter(Boolean).join(" · ");
}

/** The first things the record sees in the repository, in one quiet line: "Tests run with `npm run test` · …". */
export function homeSeen(record: SelfRecord): string {
	return record.lookingAt
		.slice(0, 3)
		.map((line) => typedCommandsIn(line.text))
		.join(" · ");
}

/** The four groups, in Home's order, each with what it says when it is empty. */
export function homeGroups(record: SelfRecord, state: Pick<WindowState, "attached">, when: SayWhen): HomeGroup[] {
	return [
		{ id: "now", title: "Now", empty: "Nothing is being worked on right now.", lines: nowLines(record, when) },
		{ id: "needs", title: "Needs you", empty: "Nothing needs you.", lines: needsLines(record, state) },
		{ id: "done", title: "Done", empty: "Nothing is done yet.", lines: doneLines(record, when) },
		{ id: "next", title: "Next", empty: "Nothing is waiting.", lines: nextLines(record, state) },
	];
}

/** The panel routes a line's action asks, in order, as the window and the terminal both send them. */
export function homeActionRequests(
	action: HomeAction,
): Array<{ method: "POST"; path: string; body: Record<string, unknown> }> {
	switch (action.kind) {
		case "done":
			return [
				{
					method: "POST",
					path: `${reportPath(action.reportId)}/needs-you/${encodeURIComponent(action.key)}/done`,
					body: {},
				},
			];
		case "start":
			return [{ method: "POST", path: `${queuePath(action.queueKey)}/run`, body: runBody(action.attached) }];
		case "add":
			return [
				{ method: "POST", path: `${queuePath(action.queueKey)}/suggestions`, body: { id: action.suggestionId } },
			];
		case "set-up":
			return [
				{ method: "POST", path: `${taskPath(action.queueKey, action.taskId)}/retry`, body: {} },
				{ method: "POST", path: `${queuePath(action.queueKey)}/run`, body: runBody(action.attached) },
			];
	}
}

/** Whether an action starts a run, which on Free asks a second time first (D-64), and the word for that second time. */
export function homeActionStartsRun(action: HomeAction): string | undefined {
	if (action.kind === "start" && action.attached) return "Start it";
	if (action.kind === "set-up" && action.attached) return "Try it again";
	return undefined;
}

function runBody(attached: boolean): Record<string, unknown> {
	return attached ? { attached: true } : {};
}

function nowLines(record: SelfRecord, when: SayWhen): HomeLine[] {
	return record.doing.map((doing) => ({
		id: `doing:${doing.task.id}`,
		group: "now",
		parts: [{ text: doing.task.title }, ...(doing.step ? [{ text: ` · ${doing.step}`, quiet: true }] : [])],
		label: `${doing.task.title}${doing.step ? `, ${doing.step}` : ""}`,
		right: doing.working
			? `${doing.turn !== undefined ? `turn ${doing.turn} · ` : ""}${when(doing.at)}`
			: "stopped: goes on when the queue runs",
		working: doing.working,
		from: doing,
	}));
}

function needsLines(record: SelfRecord, state: Pick<WindowState, "attached">): HomeLine[] {
	// D-84: a new project's set-up task that was set aside is one plain line with one action, whatever its report says.
	const setUp = record.needsYou.find((need) => need.setUp && need.task);
	const key = record.project.queue?.key;
	const setUpLine: HomeLine[] =
		setUp?.task && key
			? [
					{
						id: `needs:set-up:${setUp.task.id}`,
						group: "needs",
						parts: [{ text: SET_UP_NEED }],
						label: SET_UP_NEED,
						action: {
							kind: "set-up",
							label: "Try again",
							queueKey: key,
							taskId: setUp.task.id,
							attached: state.attached,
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
			group: "needs",
			parts: [...(need.task?.title ? [{ text: `${need.task.title}: ` }] : []), ...withCode(words)],
			label: `${need.task?.title ? `${need.task.title}: ` : ""}${words.replace(/`/gu, "")}`,
			action: { kind: "done", label: "Done", reportId: need.reportId, key: need.key },
			from: { ...need, more: [`the newest run report's Needs you, ${need.needs.replaceAll("_", " ")}`] },
		};
	});
}

function doneLines(record: SelfRecord, when: SayWhen): HomeLine[] {
	const lines: HomeLine[] = (record.done ?? []).map((task) => ({
		id: `done:${task.task.id}`,
		group: "done",
		parts: [{ text: task.task.title }],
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
			group: "done",
			parts: [
				{ text: "Checks passed: " },
				...withCode(commands.map((command) => `\`${command}\``).join(", ")),
				...(counts ? [{ text: ` · ${counts}`, quiet: true }] : []),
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
			group: "done",
			parts: [{ text }, { text: ` · last ${record.lately.days} days`, quiet: true }],
			label: `${text} in the last ${record.lately.days} days`,
			...(pulls.stale ? { right: `as of ${when(pulls.at)}` } : {}),
			from: { source: pulls.source, at: pulls.at, more: pulls.why ? [pulls.why] : [] },
		});
	}
	const spend = record.lately.spend;
	if (spend && spend.usd > 0) {
		lines.push({
			id: "done:spend",
			group: "done",
			parts: [
				{ text: `${dollars(Math.round(spend.usd * 100) / 100)} spent` },
				{ text: ` · last ${record.lately.days} days`, quiet: true },
			],
			label: `${dollars(spend.usd)} spent in the last ${record.lately.days} days`,
			from: spend,
		});
	}
	return lines;
}

function nextLines(record: SelfRecord, state: Pick<WindowState, "attached">): HomeLine[] {
	const key = record.project.queue?.key;
	// D-84: while the set-up task waits on the person, its Try again is the one way on; nothing after it can run.
	const startable = record.doing.length === 0 && !record.needsYou.some((need) => need.setUp);
	const waiting: HomeLine[] = (record.waiting ?? []).map((task, index) => {
		const first = index === 0 && startable;
		return {
			id: `next:${task.task.id}`,
			group: "next",
			parts: [{ text: task.task.title }],
			label: task.task.title,
			...(first ? {} : { right: "waiting" }),
			...(first && key
				? { action: { kind: "start", label: "Start", queueKey: key, attached: state.attached } }
				: {}),
			from: task,
		};
	});
	const worth: HomeLine[] = record.worthDoing.map((suggestion) => ({
		id: `worth:${suggestion.id}`,
		group: "next",
		parts: [{ text: suggestion.title }, { text: ` · ${suggestion.source}`, quiet: true }],
		label: `${suggestion.title}, from ${suggestion.source}`,
		...(key ? { action: { kind: "add", label: "Add", queueKey: key, suggestionId: suggestion.id } } : {}),
		from: { ...suggestion, source: `first-task suggestions: ${suggestion.source}` },
	}));
	return [...waiting, ...worth];
}

/** Whether a "Last check" line says every command passed: setup's, Verify now's and a run's gates word a failure so. */
function checkPassed(text: string): boolean {
	return !/did not pass|`\s+(?:failed|timed out|exit \d+|no exit code)/u.test(text);
}

/** Markdown as words: links to their text, emphasis to plain, `code` kept for the code face. */
export function plainMarkdown(text: string): string {
	return text
		.replace(/\[([^\]]+)\]\([^)]+\)/gu, "$1")
		.replace(/\*\*([^*]+)\*\*/gu, "$1")
		.replace(/(^|\s)[*_]([^*_]+)[*_](?=\s|$|[.,;:])/gu, "$1$2")
		.replace(/\s+/gu, " ")
		.trim();
}

/** Text with each `command` as a piece in the code face. */
export function withCode(text: string): HomeText[] {
	return text
		.split(/(`[^`]+`)/u)
		.filter((part) => part !== "")
		.map((part) =>
			part.startsWith("`") && part.endsWith("`") && part.length > 1
				? { text: part.slice(1, -1), code: true }
				: { text: part },
		);
}

/** "$25", or "$12.50" when there are cents. */
export function dollars(value: number): string {
	return Number.isInteger(value) ? `$${value}` : `$${value.toFixed(2)}`;
}
