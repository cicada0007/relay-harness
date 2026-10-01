/**
 * A task session's timeline in words (DASH-11, DASHBOARD §4 Runs and §12.2 Timeline): the line each of the session's
 * records is drawn as, and what opens under it, in the spec's words: context built, model call, action, observation,
 * commit, check, compaction, checkpoint and subagent. `session-records.ts` sorts a session file's entries into these;
 * this file only words them. Plain functions over the API's types with no Node or DOM, as `timeline.ts`, which hands
 * a session's records here, so the server searches the words the page draws.
 *
 * A session record that carries a queue event (`queue`, the `relay.queue` entries the supervisor writes into the
 * session) is worded by the run timeline's own `describeEvent`, so "Attempt 2 started" reads the same on both pages.
 * A model's thinking is never read into a record, so nothing here can show it.
 */

import type { PanelEvent, PanelTokenBuckets } from "./api-types.js";
import { bytes, firstLine, plural, shortModel, tokenCount, tokenTotal, usd, usdFor } from "./format.js";
import type { TimelineDetail } from "./timeline.js";

/** Every kind of line a session's timeline has, in the order its type chips show them. */
export const SESSION_KINDS = [
	"session.context",
	"session.model",
	"session.action",
	"session.observation",
	"session.commit",
	"session.check",
	"session.compaction",
	"session.checkpoint",
	"session.subagent",
	"session.other",
] as const;

export type SessionKind = (typeof SESSION_KINDS)[number];

/** A kind's name on its type chip. */
export const SESSION_KIND_LABELS: Record<SessionKind, string> = {
	"session.context": "Context built",
	"session.model": "Model call",
	"session.action": "Action",
	"session.observation": "Observation",
	"session.commit": "Commit",
	"session.check": "Check",
	"session.compaction": "Compaction",
	"session.checkpoint": "Checkpoint",
	"session.subagent": "Subagent",
	"session.other": "Other",
};

const PREFIX = "session.";

/** Whether a record is a session's line rather than a run's. */
export function isSessionRecord(event: PanelEvent): boolean {
	return typeof event.type === "string" && event.type.startsWith(PREFIX);
}

/**
 * The queue event a session line carries, when it carries a whole one: the run timeline words it. Never another
 * session line, so the words never go round in a circle.
 */
export function queueEventOf(event: PanelEvent): PanelEvent | undefined {
	const queue = event.queue;
	if (!queue || typeof queue !== "object" || Array.isArray(queue)) return undefined;
	const record = queue as Record<string, unknown>;
	const type = record.type;
	if (typeof type !== "string" || !/^[a-z]+(?:\.[a-z_]+)+$/u.test(type) || type.startsWith(PREFIX)) return undefined;
	return { ...record, type, ts: typeof record.ts === "string" ? record.ts : event.ts };
}

/** Whether a line is the model call of turn `turn`, of `attempt` when the session says which attempt it was in. */
export function isSessionTurn(event: PanelEvent, turn: number, attempt?: number): boolean {
	return (
		event.type === "session.model" &&
		event.turn === turn &&
		(attempt === undefined || event.attempt === undefined || event.attempt === attempt)
	);
}

/** Where turn `turn` of `attempt` is: the latest model call with that number, since a resumed attempt counts on. */
export function sessionTurn(events: readonly PanelEvent[], turn: number, attempt?: number): number | undefined {
	for (let index = events.length - 1; index >= 0; index--) {
		const event = events[index];
		if (event && isSessionTurn(event, turn, attempt)) return index;
	}
	return undefined;
}

// WORDS FOR ONE LINE

export function describeSessionEvent(event: PanelEvent): string {
	switch (event.type) {
		case "session.context":
			return describeContext(event);
		case "session.model":
			return describeModelCall(event);
		case "session.action": {
			if (text(event.what) === "shell") {
				const exit = num(event.exitCode);
				return `A person ran $ ${firstLine(text(event.args), 120) || "a command"}${exit === undefined ? "" : ` · exit ${exit}`}${event.large === true ? ` · ${tooBig(event)}` : ""}`;
			}
			const args = firstLine(text(event.args), 120);
			return `${text(event.tool) || "A tool"}${args ? `: ${args}` : ""}`;
		}
		case "session.observation": {
			const tool = text(event.tool) || "A tool";
			if (event.large === true) return `${tool} output ${tooBig(event)}`;
			const size = num(event.bytes);
			const first = firstLine(text(event.text), 100);
			const images = num(event.images);
			const said = size ? `${event.error === true ? "failed with" : "returned"} ${bytes(size)}` : "returned nothing";
			return `${tool} ${said}${first ? `: ${first}` : ""}${images ? ` · ${plural(images, "image")} not shown` : ""}`;
		}
		case "session.commit": {
			const sha = text(event.sha);
			if (sha) {
				const attempt = num(event.attempt);
				return `Committed ${sha.slice(0, 10)}${attempt ? ` at the end of attempt ${attempt}` : ""}`;
			}
			const message = firstLine(text(event.message), 100);
			return `Committed${text(event.tool) ? ` with ${text(event.tool)}` : ""}${message ? `: ${message}` : ""}`;
		}
		case "session.check":
			return "A check ran";
		case "session.compaction": {
			if (text(event.what) === "outcome") return `Compaction: ${firstLine(text(event.text), 120) || "done"}`;
			if (text(event.what) === "summary") return "Earlier turns were summarised to save room";
			const before = num(event.tokensBefore);
			return `Compacted: ${before ? `${tokenCount(before)} tokens of ` : ""}earlier turns summarised to save room`;
		}
		case "session.checkpoint":
			if (text(event.what) === "label") {
				return text(event.label) ? `Marked “${firstLine(text(event.label), 80)}”` : "A mark was taken off";
			}
			if (text(event.what) === "branch") return "Went back to an earlier point; the branch left was summarised";
			return "A point the session can go back to";
		case "session.subagent":
			return describeSubagent(event);
		default:
			return describeOther(event);
	}
}

function describeContext(event: PanelEvent): string {
	switch (text(event.what)) {
		case "start":
			return `Session started${text(event.cwd) ? ` in ${text(event.cwd)}` : ""}${event.subagent === true ? ", a subagent's own session" : ""}`;
		case "prompt": {
			const first = firstLine(text(event.text), 120);
			const images = num(event.images);
			if (event.large === true) return `Prompt ${tooBig(event)}`;
			return `Prompt: ${first || "no text"}${images ? ` · ${plural(images, "image")} not shown` : ""}`;
		}
		case "model":
			return `Model set to ${text(event.model) ? shortModel(text(event.model)) : "another model"}`;
		case "thinking":
			// The level the model thinks at, never what it thought.
			return `Thinking level set to ${text(event.level) || "another level"}`;
		case "tier":
			return `Service tier set to ${text(event.tier) || "another tier"}`;
		case "name":
			return text(event.name) ? `Named “${firstLine(text(event.name), 80)}”` : "Its name was cleared";
		case "state":
			return `Session marked ${text(event.status) || "with a new state"}`;
		case "status":
			return `Status: ${firstLine(text(event.text), 120) || "no summary"}`;
		case "git": {
			const commit = text(event.commit);
			return `Git: ${text(event.branch) || "no branch"}${commit ? ` at ${commit.slice(0, 10)}` : ""}`;
		}
		case "note":
			return `Note: ${firstLine(text(event.text), 120) || "no text"}`;
		case "refine":
			return "Refine recorded what it learned";
		default:
			return "Context";
	}
}

function describeModelCall(event: PanelEvent): string {
	const turn = num(event.turn);
	const model = text(event.model);
	const what = text(event.what) === "overhead" ? "Claude Code's own model use" : turn ? `Turn ${turn}` : "Model call";
	const head = `${what}${model ? ` · ${shortModel(model)}` : ""}`;
	if (event.large === true) return `${head} · ${tooBig(event)}`;
	const tokens = tokensOf(event.tokens);
	const cost = num(event.costUsd);
	const calls = num(event.calls);
	const error = firstLine(text(event.error), 100);
	const stop = text(event.stop);
	return [
		head,
		tokens ? `${tokenCount(tokenTotal(tokens))} tokens` : "",
		cost === undefined ? "" : usdFor(model, cost),
		calls ? plural(calls, "tool call") : "",
		error
			? `failed: ${error}`
			: stop === "error"
				? "failed"
				: stop === "aborted"
					? "stopped"
					: stop === "length"
						? "cut off at its output limit"
						: "",
	]
		.filter(Boolean)
		.join(" · ");
}

function describeSubagent(event: PanelEvent): string {
	switch (text(event.what)) {
		case "spawn": {
			const name = firstLine(text(event.name), 60);
			const task = firstLine(text(event.task), 100);
			return `Started a subagent${name ? ` “${name}”` : ""}${task ? `: ${task}` : ""}`;
		}
		case "usage": {
			const tokens = tokensOf(event.tokens);
			const cost = num(event.costUsd);
			const spent = [tokens ? `${tokenCount(tokenTotal(tokens))} tokens` : "", cost === undefined ? "" : usd(cost)]
				.filter(Boolean)
				.join(", ");
			return `A subagent's model call${spent ? `: ${spent}` : ""}, counted in this session's spend`;
		}
		case "message":
			return `A message between agents${firstLine(text(event.text), 120) ? `: ${firstLine(text(event.text), 120)}` : ""}`;
		case "notice":
			return firstLine(text(event.text), 140) || "A subagent ended";
		default:
			return "A subagent";
	}
}

function describeOther(event: PanelEvent): string {
	if (event.large === true) return `A record ${tooBig(event)}`;
	switch (text(event.what)) {
		case "unreadable":
			return `A line that is not a record${num(event.bytes) ? `, ${bytes(num(event.bytes))}` : ""}`;
		case "custom":
			return `A ${words(event.customType) || "custom"} record`;
		case "message":
			return `A ${words(event.role) || "kind of"} message this page does not know`;
		default:
			return text(event.entryType)
				? `A ${words(event.entryType)} record this page does not know`
				: "A record this page does not know";
	}
}

/** A record over a page's size, said with its size. */
function tooBig(event: PanelEvent): string {
	const size = num(event.bytes);
	return `of ${size ? bytes(size) : "more than a page"}, too big to read here`;
}

// WHAT OPENS UNDER A LINE

export function sessionEventDetails(event: PanelEvent): TimelineDetail[] {
	const blocks: TimelineDetail[] = [];
	if (event.type === "session.model") {
		const tokens = tokensOf(event.tokens);
		if (tokens) {
			blocks.push({
				kind: "list",
				title: "Tokens",
				items: [
					`${tokenCount(tokens.input)} input`,
					`${tokenCount(tokens.output)} output`,
					`${tokenCount(tokens.cacheRead)} cache read`,
					`${tokenCount(tokens.cacheWrite)} cache write`,
				],
			});
		}
	}
	const body = text(event.text);
	// A line whose text was cut, or a record too big to read, opens to what there is and a way to read the rest.
	if (body || event.cut === true || event.large === true) {
		const size = num(event.bytes);
		blocks.push({
			kind: "output",
			text: body,
			cut: event.cut === true || event.large === true,
			...(size === undefined ? {} : { bytes: size }),
		});
	}
	return blocks;
}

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

/** A code word in a sentence: `thinking_level_change` reads "thinking level change". */
function words(value: unknown): string {
	return text(value)
		.replaceAll(/[_.-]+/gu, " ")
		.trim();
}

function num(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}
