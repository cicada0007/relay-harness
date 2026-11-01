/**
 * /CHAT'S TOOLS: READ AND SEARCH THE REPOSITORY, NEVER CHANGE IT (T20; decision 15, 1 Nov 2026). The chat's own model
 * answers questions about the code in /chat with exactly these four tools and no others:
 *
 *   read   one file's lines (`path`, `offset`, `limit`)
 *   grep   a regular expression across the repository's files (`git grep`, untracked files too)
 *   ls     one folder's entries
 *   git    a read of the history: log, show, diff, blame, status, ls-files
 *
 * The rule is enforced by what the model is given, not by what it is told: the turn's agent holds this list and
 * nothing else, so an edit, a write, a shell command or a task start is a call to a tool that does not exist, which
 * the agent loop refuses ("Tool edit not found"). Each tool also refuses, in its own words, a read outside the
 * repository, a `.env` file, and a git flag that writes a file or runs a program (`--output`, `--ext-diff`,
 * `--textconv`, `--no-index`, `blame --contents`). git runs without a shell, with no pager, no optional locks (so
 * `git status` does not refresh the index) and no fsmonitor hook.
 */

import { execFile } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { AgentTool } from "@relay/agent-core";
import { Type } from "typebox";
import { DEFAULT_MAX_BYTES, truncateHead } from "../tools/truncate.js";

/** The only tools /chat's model is given, in this order. */
export const READ_ONLY_CHAT_TOOL_NAMES = ["read", "grep", "ls", "git"] as const;
export type ReadOnlyChatToolName = (typeof READ_ONLY_CHAT_TOOL_NAMES)[number];

/** The git subcommands the `git` tool runs: each only reads. */
export const GIT_READ_SUBCOMMANDS = ["log", "show", "diff", "blame", "status", "ls-files"] as const;

/** git flags refused anywhere in the arguments: each writes a file, runs a program, or reads outside the repository. */
const GIT_REFUSED_FLAGS = [
	/^--output(?:=|$)/u,
	/^--ext-diff$/u,
	/^--textconv$/u,
	/^--no-index$/u,
	/^--contents(?:=|$)/u,
];

const READ_DEFAULT_LINES = 400;
const LIST_MAX_ENTRIES = 500;
const GREP_MAX_LINES = 200;
const GIT_TIMEOUT_MS = 15_000;

/** A refusal or failure the model reads as the tool's result (the agent loop marks it an error). */
class ChatToolRefusal extends Error {}

/** A `.env` file, or one of its variants: never read in /chat. */
function isEnvFile(path: string): boolean {
	return /^\.env(?:$|\.)/u.test(basename(path));
}

/** The repository's real path. */
function realRoot(root: string): string {
	try {
		return realpathSync(root);
	} catch {
		return resolve(root);
	}
}

/**
 * `path` resolved inside the repository, or a refusal: no `..` out of it, no absolute path elsewhere, no symlink that
 * leads out, no `.env` file. Returns the absolute path and the path relative to the repository.
 */
export function insideRepo(root: string, path: string | undefined): { absolute: string; relative: string } {
	const base = realRoot(root);
	const wanted = path?.trim() ? path.trim() : ".";
	const absolute = isAbsolute(wanted) ? resolve(wanted) : resolve(base, wanted);
	let real = absolute;
	try {
		real = realpathSync(absolute);
	} catch {
		// A path that does not exist: checked as written; reading it fails on its own.
	}
	const rel = relative(base, real);
	if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
		throw new ChatToolRefusal(`${wanted} is outside the repository; /chat reads only the repository.`);
	}
	if (isEnvFile(real)) throw new ChatToolRefusal(`${wanted} is a .env file; /chat never reads those.`);
	return { absolute: real, relative: rel === "" ? "." : rel };
}

function textResult(text: string, details: Record<string, unknown> = {}) {
	return { content: [{ type: "text" as const, text }], details };
}

function capped(text: string): string {
	const cut = truncateHead(text, { maxBytes: DEFAULT_MAX_BYTES });
	return cut.truncated ? `${cut.content}\n[cut at ${cut.outputLines} lines]` : cut.content;
}

const readSchema = Type.Object({
	path: Type.String({ description: "File path, relative to the repository root." }),
	offset: Type.Optional(Type.Number({ description: "First line to read, 1-based. Default 1." })),
	limit: Type.Optional(Type.Number({ description: `How many lines. Default ${READ_DEFAULT_LINES}.` })),
});

function readTool(root: string): AgentTool<typeof readSchema> {
	return {
		name: "read",
		label: "Read",
		description:
			"Read lines of one file in the repository. Lines come back numbered, so you can cite file:line. Read-only.",
		parameters: readSchema,
		async execute(_id, params) {
			const { absolute, relative: rel } = insideRepo(root, params.path);
			if (!existsSync(absolute)) throw new ChatToolRefusal(`${rel} does not exist.`);
			if (statSync(absolute).isDirectory()) throw new ChatToolRefusal(`${rel} is a folder; use ls.`);
			const buffer = readFileSync(absolute);
			if (buffer.subarray(0, 8192).includes(0)) throw new ChatToolRefusal(`${rel} is a binary file.`);
			const lines = buffer.toString("utf8").split("\n");
			const start = Math.max(1, Math.floor(params.offset ?? 1));
			const count = Math.max(1, Math.floor(params.limit ?? READ_DEFAULT_LINES));
			const shown = lines.slice(start - 1, start - 1 + count);
			const numbered = shown.map((line, index) => `${start + index}\t${line}`).join("\n");
			const more = start - 1 + count < lines.length ? `\n[${lines.length} lines in all]` : "";
			return textResult(capped(numbered) + more, { path: rel });
		},
	};
}

const lsSchema = Type.Object({
	path: Type.Optional(Type.String({ description: "Folder, relative to the repository root. Default the root." })),
});

function lsTool(root: string): AgentTool<typeof lsSchema> {
	return {
		name: "ls",
		label: "List",
		description: "List one folder of the repository: its files, and its folders with a trailing /. Read-only.",
		parameters: lsSchema,
		async execute(_id, params) {
			const { absolute, relative: rel } = insideRepo(root, params.path);
			if (!existsSync(absolute) || !statSync(absolute).isDirectory()) {
				throw new ChatToolRefusal(`${rel} is not a folder.`);
			}
			const entries = readdirSync(absolute, { withFileTypes: true })
				.filter((entry) => entry.name !== ".git")
				.map((entry) => (entry.isDirectory() ? `${entry.name}/` : entry.name))
				.sort((left, right) => left.localeCompare(right));
			const shown = entries.slice(0, LIST_MAX_ENTRIES);
			const more = entries.length > shown.length ? `\n[${entries.length} entries in all]` : "";
			return textResult(shown.join("\n") + more || "(empty)", { path: rel });
		},
	};
}

/** Runs git in the repository without a shell, a pager, optional locks or an fsmonitor hook. */
function runGit(root: string, args: readonly string[], signal?: AbortSignal): Promise<{ code: number; out: string }> {
	return new Promise((done) => {
		execFile(
			"git",
			["-C", realRoot(root), "-c", "core.pager=cat", "-c", "core.fsmonitor=false", "--no-pager", ...args],
			{
				timeout: GIT_TIMEOUT_MS,
				maxBuffer: 8 * 1024 * 1024,
				...(signal ? { signal } : {}),
				env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_PAGER: "cat", PAGER: "cat", GIT_EXTERNAL_DIFF: "" },
			},
			(error, stdout, stderr) => {
				const code = error
					? typeof (error as { code?: unknown }).code === "number"
						? Number((error as { code: number }).code)
						: 1
					: 0;
				done({ code, out: `${stdout}${code !== 0 && stderr ? stderr : ""}` });
			},
		);
	});
}

const grepSchema = Type.Object({
	pattern: Type.String({ description: "Extended regular expression to search for." }),
	path: Type.Optional(Type.String({ description: "Folder or file to search in, relative to the root. Default all." })),
	ignoreCase: Type.Optional(Type.Boolean({ description: "Match without regard to case." })),
});

function grepTool(root: string): AgentTool<typeof grepSchema> {
	return {
		name: "grep",
		label: "Search",
		description:
			"Search the repository's files (tracked and untracked, binary files skipped) for a regular expression. Returns file:line:text. Read-only.",
		parameters: grepSchema,
		async execute(_id, params, signal) {
			const { relative: rel } = insideRepo(root, params.path);
			const args = ["grep", "-n", "-I", "--no-color", "-E", ...(params.ignoreCase ? ["-i"] : [])];
			const inRepo = existsSync(join(realRoot(root), ".git"));
			const search = [...args, ...(inRepo ? ["--untracked"] : ["--no-index"]), "-e", params.pattern, "--", rel];
			const { code, out } = await runGit(root, search, signal);
			if (code === 1 && !out.trim()) return textResult("No matches.", { pattern: params.pattern, path: rel });
			if (code > 1) throw new ChatToolRefusal(out.trim() || "the search failed.");
			const lines = out.split("\n").filter((line) => !isEnvFile(line.split(":")[0] ?? ""));
			const shown = lines.slice(0, GREP_MAX_LINES).join("\n");
			const more = lines.length > GREP_MAX_LINES ? `\n[${lines.length} matching lines in all]` : "";
			return textResult(capped(shown) + more, { pattern: params.pattern, path: rel });
		},
	};
}

const gitSchema = Type.Object({
	args: Type.Array(Type.String(), {
		description: `git arguments, the subcommand first. Only ${GIT_READ_SUBCOMMANDS.join(", ")}.`,
	}),
});

/** Why `args` is refused for the `git` tool, or undefined when it only reads. */
export function gitRefusal(args: readonly string[]): string | undefined {
	const sub = args[0];
	if (!sub || !(GIT_READ_SUBCOMMANDS as readonly string[]).includes(sub)) {
		return `${sub ? `git ${sub}` : "git with no subcommand"} is not a read; /chat runs only git ${GIT_READ_SUBCOMMANDS.join(", ")}.`;
	}
	const flag = args.slice(1).find((arg) => GIT_REFUSED_FLAGS.some((refused) => refused.test(arg)));
	if (flag) return `git ${sub} ${flag} can write a file or run a program; /chat never does.`;
	return undefined;
}

function gitTool(root: string): AgentTool<typeof gitSchema> {
	return {
		name: "git",
		label: "git",
		description: `Read the repository's history: git ${GIT_READ_SUBCOMMANDS.join(", ")} (for example ["log", "-5", "--", "src/api/upload.ts"]). Nothing that changes the repository runs.`,
		parameters: gitSchema,
		async execute(_id, params, signal) {
			const refused = gitRefusal(params.args);
			if (refused) throw new ChatToolRefusal(refused);
			const [sub, ...rest] = params.args;
			const safe =
				sub === "status" || sub === "ls-files" || sub === "blame" ? [] : ["--no-ext-diff", "--no-textconv"];
			const { code, out } = await runGit(root, [sub!, ...safe, ...rest], signal);
			if (code !== 0) throw new ChatToolRefusal(out.trim() || `git ${sub} failed.`);
			return textResult(capped(out) || "(no output)", { args: params.args });
		},
	};
}

/** /chat's tool set for the repository at `root`: read, grep, ls and git, nothing else. */
export function createReadOnlyChatTools(root: string): AgentTool[] {
	return [readTool(root), grepTool(root), lsTool(root), gitTool(root)] as AgentTool[];
}
