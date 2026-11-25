/**
 * T20 · /CHAT, DRAWN (design spec 09b, 1 Nov 2026). The rows of the read-only chat, word for word:
 *
 *     › /chat
 *     chat · scriptonia · codex (gpt-6.1-sol, your ChatGPT plan) · reads the repo, never writes to it
 *
 *     you    why does upload.ts accept anonymous uploads at all?
 *
 *     relay  Line 31 skips the session check when the request carries a share token
 *            (src/api/upload.ts:31). It came in with PR #142 so people with a share link
 *            can add files without an account. There's no limit on it today.
 *            Read src/api/upload.ts, src/lib/share.ts · PR #142   ctrl+o full transcript
 *
 *     relay  That's a task, not a question. From this conversation:
 *
 *              R1  6th anonymous upload in 60s from one IP returns 429
 *              R2  signed-in uploads are never limited by this rule
 *
 *            proven ✓ when Relay runs both as tests on a clean copy and they pass · scope: src/api/upload.ts and its tests
 *            small · 1 agent · ~4% of your codex 5-hour window · runs alongside the 1 task already running
 *
 *     ? Start it as a task?   Y start   e edit requirements   n keep chatting
 *
 * The speaker column: `you` inverse then four spaces, `relay` quiet then two; the words start at column 8 and wrap at
 * a reading measure, continuation lines indented 7. Reads, searches and lists collapse to one quiet line naming the
 * targets (Foundations §8); ctrl+o lists every call.
 */

import { truncateToWidth, visibleWidth } from "@relay/tui";
import type { TaskDifficulty } from "../../../core/meta/types.js";
import { planSharesShortWords, planShareWords } from "../../../core/plan-usage/words.js";
import type { DraftRoute, TaskDraft } from "../../../core/tasks/draft.js";
import { theme } from "../theme/theme.js";
import { agentCount, numberWord } from "./task-card-views.js";

/** Where the words start after the speaker column ("you    ", "relay  "). */
export const SPEAKER_WIDTH = 7;
/** The widest a line of words gets (T20 wraps its answers at this measure). */
export const READING_MEASURE = 78;

const text = (words: string) => theme.fg("text", words);
const quiet = (words: string) => theme.fg("muted", words);
const strong = (words: string) => theme.bold(theme.fg("text", words));
/** The cursor cell: reverse video, written directly so it shows whatever colour support chalk detected. */
const cursor = (words: string) => `\x1b[7m${words}\x1b[27m`;
const indent = (count: number) => " ".repeat(count);

function cut(line: string, width: number): string {
	return visibleWidth(line) <= width ? line : truncateToWidth(line, width, "…");
}

/** Words wrapped to `width` columns, each paragraph on its own; a word longer than the line is cut across lines. */
export function wrapWords(words: string, width: number): string[] {
	const room = Math.max(8, width);
	const out: string[] = [];
	for (const paragraph of words.replace(/\r/gu, "").split("\n")) {
		let line = "";
		for (const word of paragraph.split(/\s+/u).filter(Boolean)) {
			let rest = word;
			while (visibleWidth(rest) > room) {
				if (line) {
					out.push(line);
					line = "";
				}
				out.push(rest.slice(0, room));
				rest = rest.slice(room);
			}
			if (!line) line = rest;
			else if (visibleWidth(line) + 1 + visibleWidth(rest) <= room) line = `${line} ${rest}`;
			else {
				out.push(line);
				line = rest;
			}
		}
		out.push(line);
	}
	while (out.length > 1 && out.at(-1) === "") out.pop();
	return out;
}

/** The measure the words wrap at on a line `width` wide. */
function measure(width: number): number {
	return Math.min(READING_MEASURE, Math.max(8, width - SPEAKER_WIDTH));
}

/** "you    why does upload.ts accept …": the person's words, `you` inverse. */
export function youRows(words: string, width: number): string[] {
	const lines = wrapWords(words, measure(width));
	return lines.map((line, index) =>
		cut(`${index === 0 ? theme.inverse("you    ") : indent(SPEAKER_WIDTH)}${text(line)}`, width),
	);
}

/** "relay  Line 31 skips …": Relay's words, `relay` quiet. */
export function relayRows(words: string, width: number): string[] {
	const lines = wrapWords(words, measure(width));
	return lines.map((line, index) =>
		cut(`${index === 0 ? `${quiet("relay")}  ` : indent(SPEAKER_WIDTH)}${text(line)}`, width),
	);
}

/** A row of Relay's that is not its words (a working line, an error), in the speaker column. */
export function relayLine(content: string, width: number): string {
	return cut(`${quiet("relay")}  ${content}`, width);
}

/** One read-only tool call as the chat names it. */
export interface ChatToolRow {
	name: string;
	target: string;
}

/** "Read a, b +3": the first two names, then how many more. */
function named(verb: string, targets: readonly string[]): string {
	const unique = [...new Set(targets.filter(Boolean))];
	if (unique.length === 0) return verb;
	const shown = unique.slice(0, 2).join(", ");
	return `${verb} ${shown}${unique.length > 2 ? ` +${unique.length - 2}` : ""}`;
}

/** What one git call reads as: the pull request it found ("PR #142"), else the command. */
function gitWords(target: string): string {
	return /^PR #/u.test(target) ? target : `git ${target}`.trim();
}

/**
 * Foundations §8: the calls collapsed to one line that names the targets, a group per kind in the order first used:
 * "Read src/api/upload.ts, src/lib/share.ts · PR #142".
 */
export function collapsedTools(tools: readonly ChatToolRow[]): string {
	const order: string[] = [];
	const byKind = new Map<string, string[]>();
	for (const tool of tools) {
		const kind = tool.name === "git" ? `git:${tool.target}` : tool.name;
		if (!byKind.has(kind)) {
			order.push(kind);
			byKind.set(kind, []);
		}
		byKind.get(kind)!.push(tool.target);
	}
	const words = order.map((kind) => {
		const targets = byKind.get(kind) ?? [];
		if (kind === "read") return named("Read", targets);
		if (kind === "grep") return named("Search", targets);
		if (kind === "ls") return named("List", targets);
		return gitWords(targets[0] ?? "");
	});
	// One git read per pull request found: "PR #142" once, however many calls found it.
	return [...new Set(words)].join(" · ");
}

/** ctrl+o: every call on its own line. */
export function expandedTools(tools: readonly ChatToolRow[]): string[] {
	return tools.map((tool) => {
		if (tool.name === "read") return `Read ${tool.target}`;
		if (tool.name === "grep") return `Search ${tool.target}`;
		if (tool.name === "ls") return `List ${tool.target}`;
		return gitWords(tool.target);
	});
}

/** The quiet tool line(s) under an answer, at the words' column. */
export function toolRows(tools: readonly ChatToolRow[], width: number, expanded: boolean): string[] {
	if (tools.length === 0) return [];
	if (expanded) return expandedTools(tools).map((line) => cut(`${indent(SPEAKER_WIDTH)}${quiet(line)}`, width));
	return [cut(`${indent(SPEAKER_WIDTH)}${quiet(`${collapsedTools(tools)}   ctrl+o full transcript`)}`, width)];
}

/** "codex (gpt-6.1-sol, your ChatGPT plan)": the chat's model, whose plan it runs on when it is a plan. */
export function chatModelWords(model: { provider: string; id: string; name?: string } | undefined): string {
	if (!model) return "no model";
	if (model.provider === "openai-codex") return `codex (${model.id}, your ChatGPT plan)`;
	if (model.provider === "claude-plan") return `claude (${model.id}, your Claude plan)`;
	return model.name || `${model.provider}/${model.id}`;
}

/** The two rows /chat opens with. */
export function chatHeaderRows(repo: string, model: string, width: number): string[] {
	return [
		cut(strong("› /chat"), width),
		cut(quiet(`chat · ${repo} · ${model} · reads the repo, never writes to it`), width),
	];
}

// ── the task, offered from the chat ─────────────────────────────────────────────────────────────────────────────

const SIZE_WORDS: Record<TaskDifficulty, string> = { easy: "small", medium: "medium", hard: "large" };

/** "~4% of your ChatGPT 5-hour window" (§6's long form), or for two the short form: "ChatGPT ~10% · Claude ~15% of 5h". */
function shareWords(route: readonly DraftRoute[]): string | undefined {
	const shares = route
		.filter((row) => row.agent !== "relay" && row.estimatePct !== undefined)
		.map((row) => [row.plan?.provider ?? row.agent, row.estimatePct ?? 0] as const);
	const [only] = shares;
	if (!only) return undefined;
	return shares.length === 1
		? planShareWords(only[0], only[1], { about: true })
		: planSharesShortWords(shares, { about: true });
}

/** "proven ✓ when Relay runs both as tests on a clean copy and they pass · scope: src/api/upload.ts and its tests". */
export function proofWords(draft: TaskDraft): string {
	const count = draft.requirements.length;
	const which = count === 1 ? "it" : count === 2 ? "both" : `all ${numberWord(count)}`;
	const proof = `proven ✓ when Relay runs ${which} as tests on a clean copy and they pass`;
	if (!draft.size) return proof;
	const scope = /\s/u.test(draft.size) ? draft.size : `${draft.size} and its tests`;
	return `${proof} · scope: ${scope}`;
}

/** "small · 1 agent · ~4% of your codex 5-hour window · runs alongside the 1 task already running". */
export function sizeWords(draft: TaskDraft, running: number): string {
	const agents = agentCount(draft);
	const parts = [SIZE_WORDS[draft.profile.difficulty], `${agents} ${agents === 1 ? "agent" : "agents"}`];
	const share = shareWords(draft.route);
	if (share) parts.push(share);
	if (running > 0) parts.push(`runs alongside the ${running} ${running === 1 ? "task" : "tasks"} already running`);
	return parts.join(" · ");
}

/**
 * T20's rows 15–23: the person's message, then "That's a task, not a question. From this conversation:", the
 * requirements, and the proof, scope and size. `running` is how many tasks run now (the board's).
 */
export function chatTaskView(draft: TaskDraft, width: number, running: number): string[] {
	return [
		...youRows(draft.request, width),
		"",
		relayLine(text("That's a task, not a question. From this conversation:"), width),
		"",
		...draft.requirements.map((each) => cut(`${indent(9)}${text(`${each.id}  ${each.text}`)}`, width)),
		"",
		cut(`${indent(SPEAKER_WIDTH)}${quiet(proofWords(draft))}`, width),
		cut(`${indent(SPEAKER_WIDTH)}${quiet(sizeWords(draft, running))}`, width),
	];
}

/** T20's question, in the prompt's place: "? Start it as a task?   Y start   e edit requirements   n keep chatting". */
export function chatTaskQuestion(width: number): string {
	const keys = (pairs: Array<[string, string]>) =>
		pairs.map(([key, verb]) => `${strong(key)} ${quiet(verb)}`).join("   ");
	const full = `${strong("? Start it as a task?")}   ${keys([
		["Y", "start"],
		["e", "edit requirements"],
		["n", "keep chatting"],
	])}${cursor(" ")}`;
	// Nothing wraps (T00 rule 7): on a narrower line the keys are cut from the right.
	return cut(full, width);
}
