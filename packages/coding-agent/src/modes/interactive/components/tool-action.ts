/**
 * WHAT A TOOL CALL DID, IN THE PERSON'S TERMS (TUI craft spec §6 "Tool rows", 25 Nov 2026).
 *
 *     Read textutil.py · Listed the folder · Searched for slug · Ran the tests · Ran `git status` ·
 *     Edited textutil.py +5 −1 · Ran Python
 *
 * Worded from the calls' own arguments: a shell command by what it runs, a Python cell by what its code plainly does
 * (a file it opens, a command it runs through `bash()` or `subprocess`), an edit by its file and line counts. Never the
 * tool's name ("Ran ipython", "bash ·"): a cell nothing cheap and reliable can word is "Ran Python".
 */

import { isAbsolute, relative } from "node:path";
import { parseIpythonBashCell } from "../../../core/tools/ipython-cell-code.js";

export type ToolActionKind = "edit" | "test" | "write" | "run" | "search" | "read" | "list" | "python" | "other";

export interface ToolAction {
	kind: ToolActionKind;
	/** The files, patterns, folders or commands it acted on, in the order first named. */
	targets: string[];
	/** An edit of one file: the lines it added and removed. */
	added?: number;
	removed?: number;
}

/** A tool call as a turn holds it: the tool's name and its arguments. */
export interface ToolCallLike {
	name: string;
	arguments?: unknown;
}

/** What a turn changed in one file, as the edit summary counts it. */
export interface FileChangeLike {
	path: string;
	added: number;
	removed: number;
}

/** Most telling first: when a turn did several kinds of thing, its row names these first. */
const RANK: Record<ToolActionKind, number> = {
	edit: 0,
	test: 1,
	write: 2,
	run: 3,
	search: 4,
	read: 5,
	list: 6,
	other: 7,
	python: 8,
};

/** How many targets a row names before "+N" (Foundations §8). */
const NAMED = 2;

/** Longest a command is shown in a row before it is cut with "…". */
export const SHORT_COMMAND_WIDTH = 40;

const READ_COMMANDS = new Set(["cat", "head", "tail", "nl", "bat", "less", "more"]);
const LIST_COMMANDS = new Set(["ls", "tree", "find", "fd", "exa", "eza"]);
const SEARCH_COMMANDS = new Set(["rg", "grep", "egrep", "fgrep", "ag", "ack"]);
const WRAPPERS = new Set(["sudo", "time", "timeout", "nice", "env", "command", "exec"]);

/* ── shell commands ─────────────────────────────────────────────────────── */

/** Words of one simple command, quotes removed; near enough a shell's split for naming what it does. */
function words(command: string): string[] {
	const found: string[] = [];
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
			if (started) found.push(current);
			current = "";
			started = false;
			continue;
		}
		current += char;
		started = true;
	}
	if (started) found.push(current);
	return found;
}

/** The simple commands of a line: split at `&&`, `||`, `;` and `|`, outside quotes. */
function segments(line: string): string[] {
	const parts: string[] = [];
	let current = "";
	let quote: string | undefined;
	for (let index = 0; index < line.length; index++) {
		const char = line[index] ?? "";
		if (quote) {
			if (char === quote) quote = undefined;
			current += char;
			continue;
		}
		if (char === "'" || char === '"') {
			quote = char;
			current += char;
			continue;
		}
		if (char === ";" || char === "|" || (char === "&" && line[index + 1] === "&")) {
			parts.push(current);
			current = "";
			if (line[index + 1] === char) index++;
			continue;
		}
		current += char;
	}
	parts.push(current);
	return parts.map((part) => part.trim()).filter((part) => part.length > 0);
}

/** A command's words without what only sets it up: `FOO=1`, `sudo`, `timeout 60`, `npx`, `uv run`. */
function coreWords(segment: string): string[] {
	let rest = words(segment);
	for (;;) {
		const head = rest[0];
		if (head === undefined) return rest;
		if (/^[A-Za-z_][A-Za-z0-9_]*=/u.test(head)) rest = rest.slice(1);
		else if (WRAPPERS.has(head)) {
			rest = rest.slice(1);
			if (head === "timeout" && rest[0] && /^\d/u.test(rest[0])) rest = rest.slice(1);
		} else if (head === "npx" || head === "bunx" || head === "pnpx") rest = rest.slice(1);
		else if (["uv", "poetry", "pipenv", "pdm", "hatch", "rye"].includes(head) && rest[1] === "run")
			rest = rest.slice(2);
		else if (head === "bundle" && rest[1] === "exec") rest = rest.slice(2);
		else if (/^python[\d.]*$/u.test(head) && rest[1] === "-m") rest = rest.slice(2);
		else return rest;
	}
}

export interface DescribeOptions {
	/** The repository's own test command, as setup saved it, when the caller knows it. */
	testCommand?: string;
	/** The session's folder: a file under it is named relative to it. */
	cwd?: string;
}

/** A file as a row names it: relative to the session's folder when it is under it. */
export function displayPath(path: string, options: DescribeOptions = {}): string {
	if (!options.cwd || !isAbsolute(path)) return path;
	const inside = relative(options.cwd, path);
	return inside && !inside.startsWith("..") && !isAbsolute(inside) ? inside : path;
}

function normalized(command: string): string {
	return command.trim().replace(/\s+/gu, " ");
}

/** True when one simple command runs tests: pytest, vitest, jest, `npm test`, `go test`, the repo's own command, … */
export function isTestRun(command: string, options: DescribeOptions = {}): boolean {
	const own = options.testCommand ? normalized(options.testCommand) : undefined;
	return segments(command).some((segment) => {
		if (own && normalized(segment).startsWith(own)) return true;
		const [head = "", second = "", third = ""] = coreWords(segment);
		const tool = head.split("/").at(-1) ?? head;
		if (
			["pytest", "py.test", "vitest", "jest", "mocha", "ava", "tox", "nox", "rspec", "phpunit", "ctest"].includes(
				tool,
			)
		)
			return true;
		if (tool === "unittest" || tool === "nose2") return true;
		if (["npm", "pnpm", "yarn", "bun"].includes(tool)) {
			const script = second === "run" ? third : second;
			return script === "test" || script.startsWith("test:") || script === "t";
		}
		if (["go", "cargo", "deno", "dotnet", "mix", "mvn", "gradle", "gradlew", "swift"].includes(tool))
			return second === "test" || (tool === "cargo" && second === "nextest");
		if (tool === "make") return second === "test" || second === "check";
		return false;
	});
}

/** A command cut to fit a row: one line, at most `SHORT_COMMAND_WIDTH` characters, "…" where it was cut. */
export function shortCommand(command: string, width = SHORT_COMMAND_WIDTH): string {
	const line = normalized(command.split("\n").find((part) => part.trim().length > 0) ?? "");
	return line.length <= width ? line : `${line.slice(0, Math.max(1, width - 1)).trimEnd()}…`;
}

/** The files a command names: its words that are not flags. */
function operands(rest: readonly string[], valued: ReadonlySet<string>): string[] {
	const found: string[] = [];
	for (let index = 0; index < rest.length; index++) {
		const word = rest[index] ?? "";
		if (word === "--") {
			found.push(...rest.slice(index + 1));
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

function folderTarget(folder: string | undefined): string {
	return folder === undefined || folder === "." || folder === "./" ? "the folder" : folder.replace(/\/+$/u, "") || "/";
}

/** One simple command (no pipes, no lists), worded; undefined when it is nothing more than `cd`. */
function describeSegment(segment: string, options: DescribeOptions): ToolAction | undefined {
	const core = coreWords(segment);
	const head = core[0];
	if (head === undefined) return undefined;
	if (head === "cd" || head === "pushd" || head === "popd" || head === "export" || head === "source") return undefined;
	if (isTestRun(segment, options)) return { kind: "test", targets: [] };
	const rest = core.slice(1);
	if (READ_COMMANDS.has(head) || (head === "sed" && rest[0] === "-n")) {
		const files =
			head === "sed" ? rest.slice(2).filter((word) => !word.startsWith("-")) : operands(rest, new Set(["-n", "-c"]));
		if (files.length > 0) return { kind: "read", targets: files.map((file) => displayPath(file, options)) };
	}
	if (LIST_COMMANDS.has(head)) {
		const where =
			head === "find" ? rest.find((word) => !word.startsWith("-")) : operands(rest, new Set(["-L", "-I"]))[0];
		return { kind: "list", targets: [folderTarget(where)] };
	}
	if (SEARCH_COMMANDS.has(head) || (head === "git" && rest[0] === "grep")) {
		const args = head === "git" ? rest.slice(1) : rest;
		const flagged = args.indexOf("-e");
		const pattern =
			flagged >= 0
				? args[flagged + 1]
				: operands(args, new Set(["-g", "--glob", "-t", "--type", "-A", "-B", "-C", "-m", "--max-count"]))[0];
		if (pattern) return { kind: "search", targets: [pattern] };
	}
	return { kind: "run", targets: [shortCommand(segment)] };
}

/** What a shell command did: its lines and their simple commands, worded, `cd` and the like left out. */
export function describeCommand(command: string, options: DescribeOptions = {}): ToolAction[] {
	const actions: ToolAction[] = [];
	const lines = command
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line.length > 0 && !line.startsWith("#"));
	for (const line of lines) {
		const parts = segments(line);
		// A pipe reads as its first command ("cat a.py | head" read a.py); a list as each of its commands.
		const piped = line.includes("|") && !line.includes("||");
		for (const part of piped ? parts.slice(0, 1) : parts) {
			const action = describeSegment(part, options);
			if (action) actions.push(action);
		}
	}
	return actions;
}

/* ── Python cells ───────────────────────────────────────────────────────── */

const STRING = String.raw`(?:[rRbBuU]?(?:"([^"\n\\{}]*)"|'([^'\n\\{}]*)'))`;

function literal(match: RegExpExecArray, from: number): string | undefined {
	return match[from] ?? match[from + 1];
}

/** What a Python cell does, read from its code where that is plain: files it opens, commands it runs, folders it lists. */
export function describePython(code: string, options: DescribeOptions = {}): ToolAction[] {
	const bashCell = parseIpythonBashCell(code);
	if (bashCell) {
		const actions = describeCommand(bashCell.body, options);
		// Only `cd` and the like: say the command itself rather than nothing.
		return actions.length > 0 || !bashCell.body.trim()
			? actions
			: [{ kind: "run", targets: [shortCommand(bashCell.body)] }];
	}
	const actions: ToolAction[] = [];
	const found: { at: number; action: ToolAction[] }[] = [];
	const add = (at: number, action: ToolAction[]) => found.push({ at, action });

	// `!cmd` lines and `bash("cmd")`, `subprocess.run("cmd" | ["cmd", …])`, `os.system("cmd")`.
	for (const match of code.matchAll(/^[ \t]*!(.+)$/gmu))
		add(match.index ?? 0, describeCommand(match[1] ?? "", options));
	const call = new RegExp(
		String.raw`(?:\bbash|\bsubprocess\.(?:run|call|check_call|check_output|Popen)|\bos\.system)\(\s*${STRING}`,
		"gu",
	);
	for (const match of code.matchAll(call)) {
		const command = literal(match, 1);
		if (command) add(match.index ?? 0, describeCommand(command, options));
	}
	const listCall = /\bsubprocess\.(?:run|call|check_call|check_output|Popen)\(\s*\[([^\]\n]*)\]/gu;
	for (const match of code.matchAll(listCall)) {
		const parts = [...(match[1] ?? "").matchAll(new RegExp(STRING, "gu"))].map((part) => literal(part, 1));
		if (parts.length > 0 && parts.every((part) => part !== undefined))
			add(match.index ?? 0, describeCommand(parts.join(" "), options));
	}

	// open("path"[, "w"]) and Path("path").read_text() / .write_text().
	const open = new RegExp(String.raw`\bopen\(\s*${STRING}(?:\s*,\s*(?:mode\s*=\s*)?${STRING})?`, "gu");
	for (const match of code.matchAll(open)) {
		const path = literal(match, 1);
		if (!path) continue;
		const mode = literal(match, 3) ?? "r";
		add(match.index ?? 0, [{ kind: /[wax+]/u.test(mode) ? "write" : "read", targets: [displayPath(path, options)] }]);
	}
	const pathCall = new RegExp(
		String.raw`\bPath\(\s*${STRING}\s*\)\.(read_text|read_bytes|write_text|write_bytes|iterdir|glob|rglob)\(`,
		"gu",
	);
	for (const match of code.matchAll(pathCall)) {
		const path = literal(match, 1);
		const method = match[3] ?? "";
		if (!path) continue;
		const kind: ToolActionKind = method.startsWith("read") ? "read" : method.startsWith("write") ? "write" : "list";
		add(match.index ?? 0, [{ kind, targets: [kind === "list" ? folderTarget(path) : displayPath(path, options)] }]);
	}
	const listing = new RegExp(String.raw`\b(?:os\.listdir|os\.scandir|os\.walk|glob\.glob)\(\s*(?:${STRING})?`, "gu");
	for (const match of code.matchAll(listing))
		add(match.index ?? 0, [{ kind: "list", targets: [folderTarget(literal(match, 1))] }]);

	for (const entry of found.sort((a, b) => a.at - b.at)) actions.push(...entry.action);
	return actions.length > 0 ? actions : [{ kind: "python", targets: [] }];
}

/* ── tool calls ─────────────────────────────────────────────────────────── */

function stringArg(args: unknown, ...keys: string[]): string | undefined {
	if (!args || typeof args !== "object") return undefined;
	for (const key of keys) {
		const value = (args as Record<string, unknown>)[key];
		if (typeof value === "string" && value.trim().length > 0) return value;
	}
	return undefined;
}

/** What one tool call did, from its name and arguments. */
export function describeToolCall(call: ToolCallLike, options: DescribeOptions = {}): ToolAction[] {
	const args = call.arguments;
	switch (call.name) {
		case "ipython":
		case "python": {
			const code = stringArg(args, "code");
			return code ? describePython(code, options) : [{ kind: "python", targets: [] }];
		}
		case "bash": {
			const command = stringArg(args, "command");
			const actions = command ? describeCommand(command, options) : [];
			return actions.length > 0 ? actions : [{ kind: "run", targets: command ? [shortCommand(command)] : [] }];
		}
		case "edit":
		case "write": {
			const path = stringArg(args, "path", "file_path");
			return [{ kind: call.name === "edit" ? "edit" : "write", targets: path ? [displayPath(path, options)] : [] }];
		}
		case "read": {
			const path = stringArg(args, "path", "file_path");
			return [{ kind: "read", targets: path ? [displayPath(path, options)] : [] }];
		}
		case "grep": {
			const pattern = stringArg(args, "pattern");
			return [{ kind: "search", targets: pattern ? [pattern] : [] }];
		}
		case "ls":
		case "find":
			return [{ kind: "list", targets: [folderTarget(stringArg(args, "path"))] }];
		default:
			// A tool this file does not know: its name as words ("web_search" → "Used web search").
			return [{ kind: "other", targets: [call.name.replace(/[_-]+/gu, " ").trim()] }];
	}
}

/* ── words ──────────────────────────────────────────────────────────────── */

function named(targets: readonly string[]): string {
	const unique = [...new Set(targets)];
	const shown = unique.slice(0, NAMED).join(", ");
	return unique.length > NAMED ? `${shown} +${unique.length - NAMED}` : shown;
}

/** One kind of action as words: "Read textutil.py", "Ran the tests", "Edited textutil.py +5 −1". */
export function actionWords(action: ToolAction): string {
	const targets = [...new Set(action.targets)];
	switch (action.kind) {
		case "edit": {
			if (targets.length === 0) return "Edited a file";
			const counts =
				targets.length === 1 && action.added !== undefined && action.removed !== undefined
					? ` ${[action.added > 0 || action.removed === 0 ? `+${action.added}` : "", action.removed > 0 ? `−${action.removed}` : ""].filter(Boolean).join(" ")}`
					: "";
			return `Edited ${named(targets)}${counts}`;
		}
		case "test":
			return "Ran the tests";
		case "write":
			return targets.length > 0 ? `Wrote ${named(targets)}` : "Wrote a file";
		case "run":
			return targets.length > 0 ? `Ran ${named(targets.map((target) => `\`${target}\``))}` : "Ran a command";
		case "search":
			return targets.length > 0 ? `Searched for ${named(targets)}` : "Searched";
		case "read":
			return targets.length > 0 ? `Read ${named(targets)}` : "Read a file";
		case "list":
			return targets.length > 0 ? `Listed ${named(targets)}` : "Listed the folder";
		case "other":
			return targets.length > 0 ? `Used ${named(targets)}` : "Worked";
		case "python":
			return "Ran Python";
	}
}

/**
 * A turn's actions as one clause: its kinds merged ("Read a.py, b.py"), the two most telling kept in the order they
 * happened, the second lower-cased ("Edited textutil.py +5 −1, ran the tests"). "Ran Python" only when nothing else
 * can be said. The file changes, when given, put the edit's line counts on it.
 */
export function summarizeActions(actions: readonly ToolAction[], changes: readonly FileChangeLike[] = []): string {
	const byKind = new Map<ToolActionKind, { first: number; action: ToolAction }>();
	actions.forEach((action, index) => {
		const known = byKind.get(action.kind);
		if (known) known.action.targets.push(...action.targets);
		else byKind.set(action.kind, { first: index, action: { ...action, targets: [...action.targets] } });
	});
	if (changes.length > 0) {
		const edit = byKind.get("edit");
		const paths = changes.map((change) => change.path);
		const one = changes.length === 1 ? changes[0] : undefined;
		const merged: ToolAction = {
			kind: "edit",
			targets: paths,
			...(one ? { added: one.added, removed: one.removed } : {}),
		};
		byKind.set("edit", { first: edit?.first ?? -1, action: merged });
		// A file written and then counted as changed is said once, as the edit.
		const write = byKind.get("write");
		if (write) {
			write.action.targets = write.action.targets.filter((target) => !paths.some((path) => samePath(path, target)));
			if (write.action.targets.length === 0) byKind.delete("write");
		}
	}
	if (byKind.size > 1) byKind.delete("python");
	const kept = [...byKind.values()]
		.sort((a, b) => RANK[a.action.kind] - RANK[b.action.kind])
		.slice(0, 2)
		.sort((a, b) => a.first - b.first);
	const words = kept.map((entry) => actionWords(entry.action));
	return words.map((text, index) => (index === 0 ? text : lowerFirst(text))).join(", ") || "Worked";
}

function samePath(a: string, b: string): boolean {
	const strip = (path: string) => path.replace(/^\.\//u, "");
	return strip(a) === strip(b) || strip(a).endsWith(`/${strip(b)}`) || strip(b).endsWith(`/${strip(a)}`);
}

function lowerFirst(text: string): string {
	return text.charAt(0).toLowerCase() + text.slice(1);
}

/** True when the clause says something more than "Ran Python" / "Worked". */
export function isTellingSummary(actions: readonly ToolAction[], changes: readonly FileChangeLike[] = []): boolean {
	return changes.length > 0 || actions.some((action) => action.kind !== "python" && action.kind !== "other");
}

/* ── the model's own narration ──────────────────────────────────────────── */

/**
 * The model's text with stray tags taken out (`<think>`, `</think`, `<tool_call>…</tool_call>`); lines kept. A whole
 * `<think>…</think>` block goes with its tags: raw thinking is not a row's words (TUI craft spec §5.3).
 */
export function stripStrayTags(text: string): string {
	return text
		.replace(/<(think|thinking)>[\s\S]*?<\/\1\s*>/giu, " ")
		.replace(/<(tool_call|function_calls|tool_use)\b[^>]*>[\s\S]*?(<\/\1\s*>|$)/giu, " ")
		.replace(
			/<\/?(think|thinking|tool_call|tool_use|function_calls|invoke|parameter|answer|reasoning)\b[^>\n]*>?/giu,
			" ",
		);
}

/** One line of the model's words made fit for a row: tags gone, spaces single, a trailing colon dropped. */
export function cleanNarration(text: string): string {
	return stripStrayTags(text)
		.replace(/\s+/gu, " ")
		.trim()
		.replace(/\s*[:：]+$/u, "")
		.trim();
}
