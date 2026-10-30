/**
 * WHAT EACH AGENT DID, AS ROWS (the canvas match, 30 Oct 2026; C04, C05, T08, T09, T10, P2). One agent's own lines of
 * the task's log (E1), folded into the items every "while it runs" screen draws from:
 *
 * - **items**, oldest first: its reads (reads in a row fold into one, C04 "● Read a, b, c" and "a, b +4"), searches,
 *   edits with their one-line reason and hunk, commands with what their output said, thoughts and plan steps;
 * - **live**: the tool call it started and has not finished (C04 "⠙ Bash pnpm test tests/api  Running tests · 38s"),
 *   or the thought it is in (C04 "⠴ Thinking 22s — "…""), with when it began;
 * - **the status word** (M01, M02): Working, Thinking, Running tests, Reading, Editing, Writing, Verifying. Never a
 *   rotating or whimsical verb.
 *
 * Nothing here draws; the screens word and colour the items themselves. Everything comes from the log as written.
 */

import type { TaskLogEntry, TaskLogHunk } from "@relay/supervisor";
import { theme } from "../theme/theme.js";

export type AgentItem =
	| { kind: "read"; at: number; paths: string[]; lines?: number }
	| { kind: "search"; at: number; pattern: string; paths: string[]; matches?: number }
	| {
			kind: "edit";
			at: number;
			verb: "Edit" | "Write" | "Delete";
			path: string;
			added?: number;
			removed?: number;
			note?: string;
			hunk?: TaskLogHunk;
	  }
	| {
			kind: "run";
			at: number;
			command: string;
			exitCode: number | null;
			timedOut?: boolean;
			summary?: string;
			output?: string;
	  }
	| { kind: "think"; at: number; text: string }
	| { kind: "plan"; at: number; index: number; of: number; text: string };

/** What an agent is in the middle of: a tool call, or a thought. */
export type LiveItem =
	| { kind: "tool"; at: number; verb: string; target: string; lines?: number }
	| { kind: "think"; at: number; text: string };

export interface AgentRows {
	items: AgentItem[];
	live?: LiveItem;
}

/** An agent's own lines, folded: reads in a row are one item; a started call is live until its line comes. */
export function agentRows(entries: readonly TaskLogEntry[], name: string): AgentRows {
	const items: AgentItem[] = [];
	let live: LiveItem | undefined;
	for (const entry of entries) {
		if (entry.actor !== name) continue;
		switch (entry.kind) {
			case "tool":
				live = {
					kind: "tool",
					at: entry.at,
					verb: entry.verb,
					target: entry.target,
					...(entry.lines === undefined ? {} : { lines: entry.lines }),
				};
				continue;
			case "think":
				items.push({ kind: "think", at: entry.at, text: entry.text });
				live = { kind: "think", at: entry.at, text: entry.text };
				continue;
			case "read": {
				const last = items.at(-1);
				const paths = entry.paths ?? [entry.path];
				if (last?.kind === "read") {
					for (const path of paths) if (!last.paths.includes(path)) last.paths.push(path);
					delete last.lines;
				} else {
					items.push({
						kind: "read",
						at: entry.at,
						paths: [...paths],
						...(entry.lines === undefined || paths.length > 1 ? {} : { lines: entry.lines }),
					});
				}
				live = undefined;
				continue;
			}
			case "search":
				items.push({
					kind: "search",
					at: entry.at,
					pattern: entry.pattern,
					paths: entry.paths ?? [],
					...(entry.matches === undefined ? {} : { matches: entry.matches }),
				});
				live = undefined;
				continue;
			case "edit":
				items.push({
					kind: "edit",
					at: entry.at,
					verb: entry.deleted ? "Delete" : entry.write ? "Write" : "Edit",
					path: entry.path,
					...(entry.added === undefined ? {} : { added: entry.added }),
					...(entry.removed === undefined ? {} : { removed: entry.removed }),
					...(entry.note ? { note: entry.note } : {}),
					...(entry.hunk ? { hunk: entry.hunk } : {}),
				});
				live = undefined;
				continue;
			case "run":
				if (entry.clean) continue;
				items.push({
					kind: "run",
					at: entry.at,
					command: entry.command,
					exitCode: entry.exitCode,
					...(entry.timedOut ? { timedOut: true } : {}),
					...(entry.summary ? { summary: entry.summary } : {}),
					...(entry.output ? { output: entry.output } : {}),
				});
				live = undefined;
				continue;
			case "plan":
				items.push({ kind: "plan", at: entry.at, index: entry.index, of: entry.of, text: entry.text });
				continue;
			case "said":
			case "ended":
				live = undefined;
				continue;
			default:
				continue;
		}
	}
	return { items, ...(live ? { live } : {}) };
}

/** A command that runs tests, so its live word is "Running tests". */
export function isTestCommand(command: string): boolean {
	return /\b(test|tests|vitest|jest|pytest|mocha|spec)\b/u.test(command);
}

/** A file of tests, so editing it is "writing tests" (T10). */
export function isTestFile(path: string): boolean {
	return /(^|\/)(tests?|__tests__|spec)\/|\.(test|spec)\.[a-z]+$/u.test(path);
}

/** M01's status word for what an agent is in the middle of. */
export function liveWord(live: LiveItem | undefined): string {
	if (!live) return "Working";
	if (live.kind === "think") return "Thinking";
	switch (live.verb) {
		case "Bash":
			return isTestCommand(live.target) ? "Running tests" : "Working";
		case "Edit":
		case "Delete":
			return "Editing";
		case "Write":
			return "Writing";
		case "Read":
		case "Grep":
		case "Glob":
			return "Reading";
		default:
			return "Working";
	}
}

/** Paths as a row lists them: up to three, or the first two and how many more ("a, b +4"). */
export function pathList(paths: readonly string[], keep = 3): { shown: string; more: number } {
	if (paths.length <= keep) return { shown: paths.join(", "), more: 0 };
	const first = paths.slice(0, keep - 1);
	return { shown: first.join(", "), more: paths.length - first.length };
}

/** An item's verb and target, as a one-line row names them: "Read", "src/a.ts, src/b.ts". */
export function itemVerb(item: AgentItem): string {
	switch (item.kind) {
		case "read":
			return "Read";
		case "search":
			return "Grep";
		case "edit":
			return item.verb;
		case "run":
			return "Bash";
		case "think":
			return "think";
		case "plan":
			return "plan";
	}
}

/** "+36", "+41 −0", "+22 −1": an edit's size, as the rows write it. A whole-file write has no "−". */
export function editSize(item: Extract<AgentItem, { kind: "edit" }>): { added?: string; removed?: string } {
	const added = item.added === undefined ? undefined : `+${item.added}`;
	const removed =
		item.verb === "Write" ? undefined : item.removed === undefined ? (added ? "−0" : undefined) : `−${item.removed}`;
	return { ...(added ? { added } : {}), ...(removed ? { removed } : {}) };
}

/** The colour an agent's own rows, bar and chip take (C04, C05): codex blue, claude amber, any other the accent. */
export function agentColour(name: string): "info" | "warning" | "accent" {
	if (name === "codex") return "info";
	if (name === "claude") return "warning";
	return "accent";
}

/** C04, C05's chip: the agent's name, bold, in its own colour. */
export function agentChip(name: string): string {
	return theme.bold(theme.fg(agentColour(name), ` ${name} `));
}

/** A note written with `code` in backticks: the code reads brighter, without the backticks (C04 "ip:"). */
export function noteText(note: string, colour: "dim" | "muted" = "muted"): string {
	return note
		.split(/(`[^`]*`)/u)
		.filter((part) => part.length > 0)
		.map((part) =>
			part.startsWith("`") && part.endsWith("`") ? theme.fg("text", part.slice(1, -1)) : theme.fg(colour, part),
		)
		.join("");
}

/** "your Claude plan", "your ChatGPT plan": whose subscription an agent runs on, as C04 and C05 say it. */
export function planPhrase(arm: { name: string; plan?: { provider: "claude" | "codex" } }): string | undefined {
	if (!arm.plan) return arm.name === "relay" ? "Relay's own agent" : undefined;
	return arm.plan.provider === "claude" ? "your Claude plan" : "your ChatGPT plan";
}

/** "Claude 12%", "Codex 8%": a provider's share, capitalised as the T-screens write it. */
export function providerWord(name: string): string {
	return name === "claude" ? "Claude" : name === "codex" ? "Codex" : name;
}
