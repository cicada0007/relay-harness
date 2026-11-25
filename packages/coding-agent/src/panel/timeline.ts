/**
 * A run's timeline in words (DASH-05): the line each record is drawn as, what opens under it, how turns fold into one
 * line, and which records a filter keeps. Plain functions over the API's types, with no Node or DOM, as
 * `run-filters.ts`: the page draws with them, and the server pages and searches with them, so a search on the server
 * finds exactly the words the page shows.
 *
 * Events are described in words; nothing here shows raw JSON or a model's thinking (the plan6 rule). A type this code
 * does not know shows its name.
 */

import type { PanelBudget, PanelEvent, PanelIndexedEvent, PanelRunTaskUsage, PanelTokenBuckets } from "./api-types.js";
import { BUDGET_WORDS, DASH, duration, firstLine, shortModel, tokenCount, tokenTotal, usd } from "./format.js";
import { describeSessionEvent, isSessionRecord, queueEventOf, sessionEventDetails } from "./session-timeline.js";

/** The most records one page of the events endpoint holds (DASHBOARD §11: "the timeline pages 200 at a time"). */
export const EVENTS_PAGE = 200;

/** The records that make a line stand out: a run's and a task's ends. */
export const MAJOR_EVENTS: ReadonlySet<string> = new Set([
	"run.started",
	"run.finished",
	"task.verified",
	"task.parked",
	"attempt.finished",
	"review.final",
]);

// WORDS FOR ONE RECORD

export function describeEvent(event: PanelEvent): string {
	if (isSessionRecord(event)) {
		// DASH-11: a task session's line. One the supervisor wrote into the session reads as it does on the run's page.
		const queued = queueEventOf(event);
		return queued ? describeEvent(queued) : describeSessionEvent(event);
	}
	switch (event.type) {
		case "run.started": {
			const tiers =
				event.tiers && typeof event.tiers === "object" ? (event.tiers as Record<string, unknown>) : undefined;
			const routed = tiers && text(tiers.strong) && text(tiers.strong) !== text(tiers.fast);
			return routed
				? `Run started, routing between ${shortModel(text(tiers.strong))} and ${shortModel(text(tiers.fast))} with ${shortModel(text(tiers.decider))} deciding, base ${text(event.base) || DASH}`
				: `Run started on ${text(event.model) ? shortModel(text(event.model)) : "the default model"}, base ${text(event.base) || DASH}`;
		}
		case "run.finished": {
			// D-115: tasks with a requirement marked not met are counted apart, and what was proven is said with the end.
			const partly = num(event.partlyProven) ?? 0;
			const proved = provenWords(event.requirements);
			return `Run finished: ${(num(event.verified) ?? 0) - partly} verified, ${partly > 0 ? `${partly} partly proven, ` : ""}${num(event.parked) ?? 0} parked, ${num(event.retried) ?? 0} retried, ${usd(num(event.costUsd))}${proved ? `, ${proved}` : ""} (${words(event.stopReason) || "ended"})`;
		}
		case "check.final": {
			// D-115: the one check of a planned request's combined result against the whole request.
			if (text(event.note)) return `Final check of the request could not be used: ${firstLine(text(event.note))}`;
			const unmet = Array.isArray(event.unmet) ? event.unmet.length : 0;
			return `Final check of the request: ${num(event.met) ?? 0} of ${num(event.total) ?? 0} stated details met${unmet > 0 ? `, ${unmet} not met` : ""}`;
		}
		case "route.assigned":
			return `Routed to ${text(event.tier) ? `the ${text(event.tier)} tier` : "a tier"}, ${shortModel(text(event.model))}${text(event.row) ? ` (${text(event.row)})` : ""}`;
		case "attempt.started":
			return `Attempt ${num(event.attempt) ?? 1} started on ${text(event.branch) || "its branch"}`;
		case "attempt.session":
			// DASH-11: the session file the attempt writes, which its line opens; the path itself is not shown.
			return "Its session is saved on this machine";
		case "attempt.progress":
			return `Turn ${num(event.turn) ?? DASH} · ${usd(num(event.costUsd))} · ${num(event.toolCalls) ?? 0} tool calls${event.changed === true ? " · worktree changed" : ""}`;
		case "attempt.finished": {
			const budget = budgetOf(event);
			// DASH-07: the attempt's tokens, every bucket together, when its record names them (an older log's does not).
			const tokens = tokensOf(event.tokens);
			// DASH-09: the commit the attempt left on its branch, which the run page's Changes tab opens.
			const commit = text(event.commit);
			return `Attempt ${num(event.attempt) ?? 1} ended: ${words(event.outcome) || "no outcome recorded"}, ${num(event.turns) ?? 0} turns, ${usd(num(event.costUsd))}${tokens ? `, ${tokenCount(tokenTotal(tokens))} tokens` : ""}${budget ? `; its ${BUDGET_WORDS[budget]} budget bound` : ""}${commit ? `; commit ${commit.slice(0, 10)}` : ""}`;
		}
		case "attempt.stuck":
			return `Looked stuck${text(event.signal) ? ` (${words(event.signal)})` : ""}${text(event.detail) ? `: ${firstLine(text(event.detail))}` : ""}`;
		case "attempt.viability":
			return event.viable === true
				? "Its model said the task can still be finished"
				: `Its model said the task cannot be finished${text(event.reason) ? `: ${firstLine(text(event.reason))}` : ""}`;
		case "attempt.handoff":
			return "Started a fresh session";
		// E1: what the agent did, as it did it, which the task's own log keeps too.
		case "arm.command": {
			const code = num(event.exitCode);
			return `Ran ${text(event.command) || "a command"}${code === undefined ? "" : `, exit ${code}`}${text(event.summary) ? ` (${text(event.summary)}, its own count)` : ""}`;
		}
		case "arm.edit":
			return `${event.write === true ? "Wrote" : event.deleted === true ? "Deleted" : "Edited"} ${text(event.path) || "a file"}`;
		case "arm.stalled":
			return `No output for ${Math.round((num(event.quietMs) ?? 0) / 1000)} s`;
		case "arm.active":
			return `Output again after ${Math.round((num(event.quietMs) ?? 0) / 1000)} s of silence`;
		// 25 Nov 2026: a streak of failing model calls, once, and the call that answered again.
		case "models.failing":
			return `${text(event.who) || "The models"} ${/models$/u.test(text(event.who)) ? "aren't" : "isn't"} answering (${text(event.reason) || "an error on every call"}); trying again`;
		case "models.answering":
			return `The models answer again after ${Math.round((num(event.failedMs) ?? 0) / 1000)} s`;
		case "attempt.said":
			return "The agent said it is done; not verified yet";
		case "consult.request":
			return `Consulted the Decider: ${words(event.reason) || "no reason given"}${event.skipped ? " (not asked: budget)" : ""}`;
		case "consult.direction":
			return `The Decider says ${words(event.direction) || "nothing"}${text(event.instructions) ? `: ${firstLine(text(event.instructions))}` : ""}`;
		case "decider.replaced":
			return `The provider refused the Decider's model ${shortModel(text(event.from))}, so ${shortModel(text(event.to))} decides from here`;
		case "check.sandbox": {
			const cost = num(event.usd);
			return `Checks ran in a sandbox for ${num(event.minutes) ?? 0} min${cost === undefined ? "" : `, about ${usd(cost)}`}`;
		}
		case "attempt.sandbox":
			// D-89: the attempt's own E2B sandbox, what it ran and what it cost by E2B's prices.
			return `Worked in E2B sandbox ${text(event.sandboxId) || "?"} for ${Math.max(1, Math.round((num(event.seconds) ?? 0) / 60))} min, about ${usd(num(event.usd))}`;
		case "check.fallback":
			return `Checks ran on this machine${text(event.reason) ? `: ${firstLine(text(event.reason))}` : ""}`;
		case "check.runner": {
			// D-69, D-70: the team's own runner, by its ssh host, the command's first word or the workflow's file.
			const target = text(event.target);
			const kind = text(event.kind);
			const where =
				kind === "ssh"
					? `on ${target || "your host"} over ssh`
					: kind === "github_actions"
						? `on GitHub Actions${target ? ` (${target})` : ""}`
						: `by your command${target ? ` (${target})` : ""}`;
			const took = num(event.durationMs);
			return `Checks ran ${where}${took === undefined ? "" : ` in ${duration(took)}`}`;
		}
		case "check.tests": {
			const tests = num(event.tests) ?? 0;
			const failed = num(event.failed) ?? 0;
			const skipped = num(event.skipped) ?? 0;
			return `${text(event.command) || "Tests"}: ${tests - failed - skipped} passed, ${failed} failed, ${skipped} skipped`;
		}
		case "check.artifact":
			return `Kept ${text(event.kind) || "a file"}${text(event.path) ? ` ${text(event.path)}` : ""}`;
		case "fix.tried": {
			// REPO-06: the failing setup command the task was chosen to fix, and how it went on the task's branch. Since
			// REPO-12 it is one of the task's gates, so a verified task has passed it; older runs tried it once more after.
			const command = text(event.command) || "the setup command";
			const branch = text(event.branch) || "its branch";
			const detail = firstLine(text(event.detail));
			if (text(event.outcome) === "passed") {
				return `${command} passes on ${branch}; it becomes a gate once that branch is merged`;
			}
			return text(event.outcome) === "not tried"
				? `Could not try ${command} on ${branch}${detail ? `: ${detail}` : ""}`
				: `${command} still fails on ${branch}${detail ? ` (${detail})` : ""}, so it is still not a gate`;
		}
		case "setup.found": {
			// D-84: what Relay's setup found on a new project's set-up task's commit; the tasks built on it are checked with it.
			const checks = [event.test, event.lint, event.build].flatMap((list) =>
				Array.isArray(list) ? list.map(text).filter(Boolean) : [],
			);
			return checks.length > 0
				? `Set the project up: the tasks after it are checked with ${checks.join(", then ")}`
				: "Set the project up so every change can be tested";
		}
		// D-92: how the adapter fitted a task before its first attempt, while RELAY_ADAPTER is on.
		case "task.adapted": {
			const reasons =
				event.reasons && typeof event.reasons === "object" ? (event.reasons as Record<string, unknown>) : {};
			const why = text(reasons.tier);
			return why
				? `Fitted by the adapter: ${firstLine(why)}`
				: text(event.tier)
					? `Fitted by the adapter to the ${text(event.tier)} tier`
					: "Fitted by the adapter";
		}
		// D-88: the release a task was pinned to, and a task held for another, while RELAY_PIN_TASK_RELEASE is on.
		case "release.pinned": {
			const lessons =
				event.lessons && typeof event.lessons === "object"
					? num((event.lessons as Record<string, unknown>).count)
					: undefined;
			return text(event.version)
				? `Pinned to Relay ${text(event.version)}${text(event.build) ? ` (${text(event.build)})` : ""}${lessons === undefined ? "" : ` with ${lessons} ${lessons === 1 ? "lesson" : "lessons"}`}, for every attempt`
				: "Pinned to the release of Relay it started on, for every attempt";
		}
		case "release.held":
			return text(event.reason)
				? `Held: ${firstLine(text(event.reason))}`
				: "Held: it started on another release of Relay";
		case "quota.tick":
			return `Sandbox minutes: ${num(event.taskMinutes) ?? 0} of ${num(event.taskLimit) ?? DASH} for the task, ${num(event.dayMinutes) ?? 0} of ${num(event.dayLimit) ?? DASH} today`;
		case "review.final":
			return `${event.taskId ? "Task" : "Run"} reviewed by the Decider${text(event.summary) ? `: ${firstLine(text(event.summary), 160)}` : ""}`;
		case "task.verified": {
			// D-115: a requirement Relay's own checks marked not met makes the task partly proven.
			const proved = provenWords(event.requirements);
			return event.partlyProven === true ? `Partly proven${proved ? `: ${proved}` : ""}` : "Verified";
		}
		case "task.parked":
			return `Parked${text(event.reason) ? `: ${firstLine(text(event.reason))}` : ""}`;
		case "task.retry":
			return `Not verified${text(event.outcome) ? ` (${words(event.outcome)})` : ""}; one more attempt`;
		case "task.rebased":
			return `Builds on ${upstreamWords(event.dependsOn) || "the base branch"} instead: ${text(event.passedOver) || "its upstream"} was parked`;
		case "request.check": {
			const unmet = Array.isArray(event.unmet) ? event.unmet.length : 0;
			return text(event.note)
				? "The request check could not be used"
				: unmet > 0
					? `Checked against the request: sent back for ${unmet} detail${unmet === 1 ? "" : "s"} it may not meet`
					: "Checked against the request: every stated detail met";
		}
		case "task.requeued":
			return `Back in the queue${text(event.reason) ? `: ${firstLine(text(event.reason))}` : ""}`;
		case "task.interrupted":
			return "Interrupted; back in the queue";
		case "task.paused":
			return "Paused; back in the queue, and the next run resumes its session";
		case "task.cancelled":
			return `Cancelled by a person${text(event.note) ? `: ${firstLine(text(event.note))}` : ""}`;
		case "control.applied":
			return describeControl(event);
		case "policy.block":
			return `A policy refused an action${text(event.command) ? `: ${firstLine(text(event.command))}` : ""}`;
		// The panel's own records of spend (state.ts), never in a run's log, worded in case one is ever drawn.
		case "plan.created":
			return `Planned before the run${text(event.decider) ? ` by ${shortModel(text(event.decider))}` : ""}, ${usd(num(event.costUsd))}`;
		case "run.cost":
			return `The run spent ${usd(num(event.costUsd))}${text(event.model) ? ` on ${shortModel(text(event.model))}` : ""}`;
		default:
			return event.type.replaceAll(".", " ");
	}
}

function describeControl(event: PanelEvent): string {
	switch (text(event.action)) {
		case "message":
			return "Received a person's message";
		case "budget": {
			const parts = [
				num(event.turns) ? `${num(event.turns)} turns` : "",
				num(event.usd) ? usd(num(event.usd)) : "",
			].filter(Boolean);
			return `A person changed the budget${parts.length ? ` to ${parts.join(" and ")}` : ""}`;
		}
		case "cancel":
			return "A person cancelled the task; stopping at the end of the turn";
		// DASH-10: a pause stops the attempt at the end of a turn, and a resume sent before then calls it off.
		case "pause":
			if (event.atStart === true) {
				return `Paused by a person before the session made a call${text(event.reason) ? ` (${firstLine(text(event.reason))})` : ""}; the attempt goes back to the queue`;
			}
			return `Paused by a person at the end of turn ${num(event.turn) ?? DASH}${text(event.reason) ? ` (${firstLine(text(event.reason))})` : ""}; the session is kept for the next run`;
		case "resume":
			return event.cleared === true
				? "A person resumed the queue before the turn ended; going on"
				: "A person resumed the queue";
		default:
			return "Applied a person's command";
	}
}

/** What opens under a line: a record's gates, its log, the Decider's review. The page turns each block into elements. */
export type TimelineDetail =
	| { kind: "gates"; gates: Array<{ command: string; passed: boolean; took: string }> }
	| { kind: "log"; text: string }
	| { kind: "text"; text: string }
	| { kind: "list"; title: string; items: string[] }
	| { kind: "changes"; title: string; items: Array<{ path: string; note: string }> }
	/** DASH-11: a session's text, cut to fit when `cut`; the page reads the rest when asked (Show more). */
	| { kind: "output"; text: string; cut: boolean; bytes?: number };

export function eventDetails(event: PanelEvent): TimelineDetail[] {
	if (isSessionRecord(event)) {
		const queued = queueEventOf(event);
		return queued ? eventDetails(queued) : sessionEventDetails(event);
	}
	const blocks: TimelineDetail[] = [];
	if (event.type === "attempt.finished" && Array.isArray(event.gates)) {
		const gates = objects(event.gates).map((gate) => ({
			command: text(gate.command) || "a gate",
			passed: gate.exitCode === 0 && gate.timedOut !== true,
			took: duration(num(gate.durationMs)),
		}));
		if (gates.length > 0) blocks.push({ kind: "gates", gates });
		if (text(event.detail)) blocks.push({ kind: "log", text: text(event.detail) });
	}
	if (event.type === "review.final") {
		if (text(event.summary)) blocks.push({ kind: "text", text: text(event.summary) });
		const needsYou = Array.isArray(event.needsYou) ? event.needsYou.map(text).filter(Boolean) : [];
		if (needsYou.length > 0) blocks.push({ kind: "list", title: "Needs you", items: needsYou });
		const changes = Array.isArray(event.changes)
			? objects(event.changes)
					.filter((change) => text(change.path))
					.map((change) => ({
						path: text(change.path),
						note: `${change.major === true ? "major" : "minor"}${text(change.reason) ? `: ${text(change.reason)}` : ""}`,
					}))
			: [];
		if (changes.length > 0) blocks.push({ kind: "changes", title: "Changes", items: changes });
	}
	if (event.type === "consult.direction" && text(event.instructions).length > 80) {
		blocks.push({ kind: "text", text: text(event.instructions) });
	}
	if (event.type === "task.parked" && text(event.reason).includes("\n")) {
		blocks.push({ kind: "log", text: text(event.reason) });
	}
	return blocks;
}

// LINES: TURNS FOLDED

/** One line of the timeline: a record, or a run of turns. */
export interface TimelineEntry {
	/** The record the line is about; for a run of turns, the first. */
	event: PanelEvent;
	/** The index of the first record the line covers, and of the last. */
	first: number;
	last: number;
	/** A run of consecutive turn updates from one attempt, shown as one line. */
	turns?: PanelEvent[];
}

/**
 * Lines from records, oldest first. Consecutive turn updates of one attempt fold into one line, whichever pages they
 * came in: a run of turns split by a page's edge is one line once both pages are loaded. Turns of another attempt,
 * or another task, start a line of their own.
 */
export function groupProgress(records: readonly PanelIndexedEvent[]): TimelineEntry[] {
	const entries: TimelineEntry[] = [];
	let open: TimelineEntry | undefined;
	for (const { index, event } of records) {
		if (event.type !== "attempt.progress") {
			entries.push({ event, first: index, last: index });
			open = undefined;
			continue;
		}
		if (open?.turns && open.event.taskId === event.taskId && open.event.attempt === event.attempt) {
			open.turns.push(event);
			open.last = index;
			continue;
		}
		open = { event, first: index, last: index, turns: [event] };
		entries.push(open);
	}
	return entries;
}

export function describeTurns(turns: readonly PanelEvent[]): string {
	const first = turns[0];
	const last = turns.at(-1);
	if (!first || !last) return "";
	const tools = turns.reduce((total, turn) => total + (num(turn.toolCalls) ?? 0), 0);
	const changed = turns.some((turn) => turn.changed === true);
	const span =
		turns.length === 1
			? `Turn ${num(first.turn) ?? DASH}`
			: `Turns ${num(first.turn) ?? DASH}–${num(last.turn) ?? DASH}`;
	return `${span} · ${usd(num(last.costUsd))} so far · ${tools} tool calls${changed ? " · worktree changed" : ""}`;
}

/** The words of one line. */
export function describeEntry(entry: TimelineEntry): string {
	return entry.turns ? describeTurns(entry.turns) : describeEvent(entry.event);
}

// FILTERS

/** What narrows the timeline. Empty keeps every record. */
export interface TimelineFilter {
	/** Keep only these types. */
	types?: readonly string[];
	/** One task's records, and the run's own (which name no task). */
	task?: string;
	/** Words the line, or its task, contains; any case. */
	q?: string;
}

/** Whether a filter keeps every record. */
export function keepsAll(filter: TimelineFilter): boolean {
	return !filter.types?.length && !filter.task && !filter.q?.trim();
}

/** A test for the records a filter keeps, built once for a page's worth of records. */
export function timelineMatcher(filter: TimelineFilter): (event: PanelEvent) => boolean {
	const types = filter.types?.length ? new Set(filter.types) : undefined;
	const task = filter.task || undefined;
	const needle = filter.q?.trim().toLowerCase() || undefined;
	return (event) =>
		(!types || types.has(event.type)) &&
		(!task || !event.taskId || event.taskId === task) &&
		(!needle || searchText(event).includes(needle));
}

/** Records never change once written, so each one's words are made once however often a page searches them. */
const SEARCH_TEXT = new WeakMap<PanelEvent, string>();

function searchText(event: PanelEvent): string {
	let found = SEARCH_TEXT.get(event);
	if (found === undefined) {
		found = `${event.taskId ?? ""} ${describeEvent(event)}`.toLowerCase();
		SEARCH_TEXT.set(event, found);
	}
	return found;
}

/** Where a page of the events endpoint starts, and the turn to find on the way. */
export interface EventsCursor {
	before?: number;
	after?: number;
	turn?: number;
	limit?: number;
}

/** The query of `GET …/runs/<id>/events` for a filter and a cursor, as the server reads it. */
export function eventsQuery(filter: TimelineFilter, cursor: EventsCursor = {}): string {
	const query = new URLSearchParams();
	if (cursor.before !== undefined) query.set("before", String(cursor.before));
	if (cursor.after !== undefined) query.set("after", String(cursor.after));
	if (filter.types?.length) query.set("type", filter.types.join(","));
	if (filter.task) query.set("task", filter.task);
	if (filter.q?.trim()) query.set("q", filter.q.trim());
	if (cursor.turn !== undefined) query.set("turn", String(cursor.turn));
	if (cursor.limit !== undefined) query.set("limit", String(cursor.limit));
	return query.toString();
}

// WHAT EACH TASK USED

/** What each task the records name used and met, from its records in file order. */
export function taskUsageOf(events: readonly PanelEvent[]): Record<string, PanelRunTaskUsage> {
	const tasks: Record<string, PanelRunTaskUsage> = {};
	for (const event of events) {
		const id = event.taskId;
		if (!id) continue;
		tasks[id] ??= { bound: [], attempts: 0, handoffs: 0, consults: 0, controls: 0 };
		const usage = tasks[id];
		if (event.type === "attempt.progress") {
			usage.turns = num(event.turn) ?? usage.turns;
			usage.costUsd = num(event.costUsd) ?? usage.costUsd;
		} else if (event.type === "attempt.started") {
			usage.attempts++;
			usage.lastAttempt = num(event.attempt) ?? usage.lastAttempt ?? usage.attempts;
		} else if (event.type === "attempt.handoff") {
			usage.handoffs++;
		} else if (event.type === "consult.request") {
			usage.consults++;
		} else if (event.type === "control.applied") {
			usage.controls++;
		} else if (event.type === "attempt.finished") {
			usage.outcome = text(event.outcome) || usage.outcome;
			const budget = budgetOf(event);
			if (budget) usage.bound.push({ attempt: num(event.attempt) ?? 1, budget });
		} else if (event.type === "review.final") {
			usage.review = text(event.summary) || (event.skipped ? "review skipped" : "reviewed");
		}
	}
	return tasks;
}

/** The budget an `attempt.finished` record says stopped the attempt, when it names one. */
function budgetOf(event: PanelEvent): PanelBudget | undefined {
	return event.budget === "turns" || event.budget === "spend" || event.budget === "time" ? event.budget : undefined;
}

/** A record's `tokens`, when every bucket is a count. */
function tokensOf(value: unknown): PanelTokenBuckets | undefined {
	if (!value || typeof value !== "object") return undefined;
	const record = value as Record<string, unknown>;
	const input = num(record.input);
	const output = num(record.output);
	const cacheRead = num(record.cacheRead);
	const cacheWrite = num(record.cacheWrite);
	return input === undefined || output === undefined || cacheRead === undefined || cacheWrite === undefined
		? undefined
		: { input, output, cacheRead, cacheWrite };
}

function text(value: unknown): string {
	return typeof value === "string" ? value : "";
}

/** "4 of 6 requirements proven", from an event's `requirements` (D-115), or nothing when it has none. */
function provenWords(value: unknown): string {
	if (typeof value !== "object" || value === null) return "";
	const { proven, total } = value as { proven?: unknown; total?: unknown };
	const of = num(total);
	return of === undefined || num(proven) === undefined
		? ""
		: `${num(proven)} of ${of} ${of === 1 ? "requirement" : "requirements"} proven`;
}

/** A `task.rebased` event's upstreams: one as the event always held it, or several as a list (D-97). */
function upstreamWords(value: unknown): string {
	if (!Array.isArray(value)) return text(value);
	const ids = value.filter((id): id is string => typeof id === "string" && id.length > 0);
	return ids.length <= 1 ? (ids[0] ?? "") : `${ids.slice(0, -1).join(", ")} and ${ids.at(-1)}`;
}

/** A code word in a sentence: `gate_failed` reads "gate failed". */
function words(value: unknown): string {
	return text(value).replaceAll("_", " ");
}

function num(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function objects(values: readonly unknown[]): Array<Record<string, unknown>> {
	return values.filter((value): value is Record<string, unknown> => typeof value === "object" && value !== null);
}
