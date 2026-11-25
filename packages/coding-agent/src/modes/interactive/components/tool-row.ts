/**
 * THE CHAT'S TOOL ROWS (C02, canvas round 2, 31 Oct 2026; worded to the TUI craft spec §6, 25 Nov 2026). The chat's
 * own agent works in kernel cells; a cell that runs one shell command is drawn as a tool call, by what the command did,
 * in the person's terms and never by the tool's name:
 *
 *     ✓ Read src/api/upload.ts, src/lib/share.ts  142 + 58 lines
 *     ✓ Searched for "shareToken" in src/  6 matches · src/api/upload.ts, src/lib/share.ts +1
 *     ✓ Ran `git log -L 28,34:src/api/upload.ts --oneline`
 *       └  9f1c2ab feat(share): allow uploads through a share link (#142)
 *          … +2 lines · Ctrl+O shows details
 *
 * - **Read** is `cat`, `head`, `tail`, `nl`, `bat` or `sed -n` of files: the files, then each one's line count ("142 +
 *   58 lines"), counted from the output for one file and from the files themselves for several.
 * - **Searched for** is `rg`, `grep` or `git grep`: the pattern in quotes, "in" the folder (when one is named), then
 *   the matches (the output's lines) and the files they are in, the first two named and "+N" for the rest.
 * - **Ran** is any other command: "the tests" when it runs them, else the command (shortened), its first line of
 *   output under "└", and "… +N lines" when there is more, with the expand key where the chat says it.
 *
 * One glyph per state (spec §1.2): ✓ done, ✗ failed, the working glyph while it runs, ○ waiting. Only the glyph is
 * coloured; the verb is bold and bright, the summary quiet. Cells that do more than one command, or Python, keep their
 * own row.
 */

import { readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { truncateToWidth, visibleWidth } from "@relay/tui";
import { theme } from "../theme/theme.js";
import { detailsHintText, detailsKey } from "./keybinding-hints.js";
import { isTestRun, shortCommand } from "./tool-action.js";

export type ToolVerb = "Read" | "Search" | "Run";

export interface ToolRow {
	verb: ToolVerb;
	/** What it acted on: the files, the pattern and folder, or the command. */
	target: string;
	/** The quiet words after it ("142 + 58 lines", "6 matches"), when the output says them. */
	summary?: string;
	/** Search only: the files the matches are in, after the summary ("src/api/upload.ts, src/lib/share.ts +1"). */
	files?: string;
	/** Run only: the output's first line, and how many more there are. */
	first?: string;
	more?: number;
}

const READ_COMMANDS = new Set(["cat", "head", "tail", "nl", "bat"]);
const SEARCH_COMMANDS = new Set(["rg", "grep", "egrep", "fgrep"]);

/** Splits a command line into words the way a shell would, near enough for naming what it does. */
export function shellWords(command: string): string[] | undefined {
	const words: string[] = [];
	let current = "";
	let quote: string | undefined;
	let started = false;
	for (const char of command) {
		if (quote) {
			if (char === quote) quote = undefined;
			else current += char;
			continue;
		}
		if (char === "'" || char === '"') {
			quote = char;
			started = true;
			continue;
		}
		if (/\s/u.test(char)) {
			if (started) words.push(current);
			current = "";
			started = false;
			continue;
		}
		// A pipe, a list or a redirect is more than one thing: the cell keeps its own row.
		if ("|;&<>`$(".includes(char)) return undefined;
		current += char;
		started = true;
	}
	if (quote) return undefined;
	if (started) words.push(current);
	return words;
}

function lineCount(text: string): number {
	const trimmed = text.replace(/\n+$/u, "");
	return trimmed ? trimmed.split("\n").length : 0;
}

function plural(count: number, one: string, many: string): string {
	return `${count} ${count === 1 ? one : many}`;
}

function fileLines(cwd: string | undefined, file: string): number | undefined {
	try {
		return lineCount(readFileSync(isAbsolute(file) || !cwd ? file : join(cwd, file), "utf8"));
	} catch {
		return undefined;
	}
}

/** The files a command names: its words that are not flags (and not a flag's value, for the flags that take one). */
function operands(words: readonly string[], valued: ReadonlySet<string>): string[] {
	const found: string[] = [];
	for (let index = 0; index < words.length; index++) {
		const word = words[index] ?? "";
		if (word === "--") {
			found.push(...words.slice(index + 1));
			break;
		}
		if (word.startsWith("-")) {
			if (valued.has(word)) index++;
			continue;
		}
		found.push(word);
	}
	return found;
}

function readRow(words: readonly string[], output: string, cwd: string | undefined): ToolRow | undefined {
	const [command, ...rest] = words;
	let files: string[];
	if (command === "sed") {
		if (rest[0] !== "-n") return undefined;
		files = rest.slice(2).filter((word) => !word.startsWith("-"));
	} else {
		files = operands(rest, new Set(["-n", "-c"]));
	}
	if (files.length === 0) return undefined;
	// Foundations §8: a read names its targets, two at most, then "+N" ("Read src/api/upload.ts, src/lib/redis.ts +3"),
	// never "Read 5 files". The line counts follow only while every file is named (C02 "142 + 58 lines").
	if (files.length > NAMED_TARGETS) return { verb: "Read", target: namedTargets(files) };
	let summary: string | undefined;
	if (files.length === 1) summary = plural(lineCount(output), "line", "lines");
	else {
		const counts = files.map((file) => fileLines(cwd, file));
		if (counts.every((count) => count !== undefined)) summary = `${counts.join(" + ")} lines`;
	}
	return { verb: "Read", target: files.join(", "), ...(summary ? { summary } : {}) };
}

/** How many targets a collapsed read or search names before "+N" (Foundations §8). */
export const NAMED_TARGETS = 2;

/** "src/api/upload.ts, src/lib/redis.ts +3": the first two targets, then how many more. */
export function namedTargets(targets: readonly string[]): string {
	const named = targets.slice(0, NAMED_TARGETS).join(", ");
	return targets.length > NAMED_TARGETS ? `${named} +${targets.length - NAMED_TARGETS}` : named;
}

function searchRow(words: readonly string[], output: string): ToolRow | undefined {
	const rest = words[0] === "git" ? words.slice(2) : words.slice(1);
	const found = operands(rest, new Set(["-e", "-g", "--glob", "-t", "--type", "-A", "-B", "-C", "-m", "--max-count"]));
	const flagged = rest.indexOf("-e");
	const pattern = flagged >= 0 ? rest[flagged + 1] : found.shift();
	if (pattern === undefined) return undefined;
	const where = found.length > 0 ? ` in ${found.join(", ")}` : "";
	const lines = output.split("\n").filter((line) => line.trim().length > 0);
	const files: string[] = [];
	for (const line of lines) {
		const file = /^([^:\n]+):\d+[:-]/u.exec(line)?.[1] ?? /^([^:\n]+):/u.exec(line)?.[1];
		if (file && !files.includes(file)) files.push(file);
	}
	return {
		verb: "Search",
		target: `"${pattern}"${where}`,
		summary: plural(lines.length, "match", "matches"),
		...(files.length > 0 ? { files: namedTargets(files) } : {}),
	};
}

/**
 * The canvas row for one shell command and its output, or undefined when the command is more than one thing (a pipe,
 * a list, a redirect), which keeps the cell's own row.
 */
export function toolRowOf(command: string, output: string, cwd?: string): ToolRow | undefined {
	const text = command.trim();
	if (!text || text.includes("\n")) return undefined;
	const words = shellWords(text);
	if (!words || words.length === 0) return undefined;
	const head = words[0] ?? "";
	if (READ_COMMANDS.has(head) || head === "sed") {
		const row = readRow(words, output, cwd);
		if (row) return row;
	}
	if (SEARCH_COMMANDS.has(head) || (head === "git" && words[1] === "grep")) {
		const row = searchRow(words, output);
		if (row) return row;
	}
	const lines = output.replace(/\n+$/u, "").split("\n");
	const first = lines.find((line) => line.trim().length > 0);
	return {
		verb: "Run",
		target: text,
		...(first ? { first: first.trimEnd(), more: Math.max(0, lines.length - 1) } : {}),
	};
}

export type ToolRowState = "done" | "error" | "running" | "queued";

/** How wide a command may be in a tool row before it is cut with "…". */
const ROW_COMMAND_WIDTH = 60;

export interface ToolRowOptions {
	/** The working glyph's frame while the row runs. */
	glyph?: string;
	/** Whether "… +N lines" says the expand key after it; the chat says it on the latest tool row only. */
	showHint?: boolean;
}

/** The verb and what it acted on, as the row says them: "Read" a.ts, "Searched for" "x", "Ran" the tests. */
function rowWords(row: ToolRow): { verb: string; target: string } {
	switch (row.verb) {
		case "Read":
			return { verb: "Read", target: row.target };
		case "Search":
			return { verb: "Searched for", target: row.target };
		case "Run":
			return isTestRun(row.target)
				? { verb: "Ran", target: "the tests" }
				: { verb: "Ran", target: `\`${shortCommand(row.target, ROW_COMMAND_WIDTH)}\`` };
	}
}

/** The row's lines at a width: the call, then a command's first line of output and the count of the rest. */
export function renderToolRow(
	row: ToolRow,
	state: ToolRowState,
	width: number,
	options: ToolRowOptions = {},
): string[] {
	const marker =
		state === "error"
			? theme.fg("error", "✗")
			: state === "running"
				? theme.fg("working", options.glyph ?? "●")
				: state === "queued"
					? theme.fg("dim", "○")
					: theme.fg("success", "✓");
	const quiet = (text: string) => theme.fg("muted", text);
	const words = rowWords(row);
	let call = `${marker} ${theme.bold(theme.fg("text", words.verb))} ${theme.fg("text", words.target)}`;
	if (row.summary) call += `  ${quiet(row.files ? `${row.summary} ·` : row.summary)}`;
	if (row.files) call += ` ${theme.fg("text", row.files)}`;
	const lines = [call];
	if (row.first !== undefined) {
		lines.push(quiet(`  └  ${row.first}`));
		if ((row.more ?? 0) > 0) {
			const hint = options.showHint === false ? "" : ` · ${detailsHintText(detailsKey("app.tools.expand"), false)}`;
			lines.push(quiet(`     … +${plural(row.more ?? 0, "line", "lines")}${hint}`));
		}
	}
	return lines.map((line) => (visibleWidth(line) <= width ? line : truncateToWidth(line, width, "…")));
}
