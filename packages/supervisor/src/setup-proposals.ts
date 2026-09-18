/**
 * Commands a model proposes for setup (REPO-05, LOGIN_BUILD §5.2 and §5.3).
 *
 * Detection reads the repository's own files first (D-64). For a blueprint field they leave empty, and once for a
 * command that fails, a model is asked for a command. Nothing it answers is trusted: each proposal passes the guard CI
 * commands pass (REPO-02), may name only files the checkout has, and is then tried once like any detected command and
 * kept only if it passes (D-09).
 *
 * The model is the person's own, asked through the queue's Decider plumbing (D-46); nothing here calls one. This module
 * says what the model is shown, reads what it answers, and guards each proposal.
 */

import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { isAbsolute, join, normalize } from "node:path";
import type { SetupField } from "./blueprint.js";
import { cannotFail, commandWords, detectionFiles, unsafeReason } from "./detect.js";
import type { Checked } from "./route.js";

/** How much of a failing command's output the model is shown, and the log with it: its last lines (§5.3). */
export const OUTPUT_TAIL_LINES = 20;

/** What the model is shown of one file, and of all of them together, so one request stays small. */
const MAX_FILE_CHARS = 6_000;
const MAX_FILES_CHARS = 30_000;
const MAX_BECAUSE_CHARS = 200;

/** A command the model answered with. The field is as it wrote it; setup checks it before anything runs. */
export interface CommandProposal {
	field: string;
	command: string;
	/** Its one-line reason. */
	because: string;
}

/** A file the model is shown, with anything that names a secret taken out. */
export interface SetupContextFile {
	path: string;
	content: string;
}

/** What the model is asked for the fields the repository's files named no command for (§5.2). */
export interface ProposalRequest {
	/** The clean checkout of the base branch setup tries commands in. */
	dir: string;
	/** The fields to fill, and the only ones a proposal may fill: never one detection filled. */
	fields: SetupField[];
	/** What detection found for the other fields, which the model must not repeat or replace. */
	found: Partial<Record<SetupField, string[]>>;
	/** The line detection logged: `Node 22 (.nvmrc), pnpm (pnpm-lock.yaml), vitest; CI: ci.yml`. */
	detected: string;
	/** The manifests and CI workflows detection read (`detectionFiles`), with secrets taken out. */
	files: SetupContextFile[];
	/** The secret names the blueprint lists. Nothing that names one reaches the model. */
	secrets: string[];
}

/** What the model is asked when a command fails: one command in its place (§5.3). */
export interface FixRequest {
	dir: string;
	field: SetupField;
	command: string;
	/** How it ended: `exit 1`, `timed out`, `exit 1, 3 passed, 1 failed`. */
	outcome: string;
	/** The last lines of its output, with secrets taken out. */
	output: string;
	detected: string;
	files: SetupContextFile[];
	secrets: string[];
}

/**
 * Asks a model for setup commands (REPO-05). The queue implements it with the person's own model; setup guards and
 * tries whatever comes back. Both calls resolve to nothing, never reject, when the model pass is off, skipped or fails:
 * the implementation says why in the log, once.
 */
export interface SetupAdvisor {
	/** One request: a command for each of `request.fields` the files show one for. */
	proposeCommands(request: ProposalRequest): Promise<CommandProposal[]>;
	/** One request: a command in place of one that failed, or none. */
	proposeFix(request: FixRequest): Promise<CommandProposal | undefined>;
}

// THE GUARD

/**
 * Why a proposed command may not be tried, or undefined when it may. It is held to what a CI command is held to
 * (REPO-02), since setup runs it before anyone has read it: one line, no `sudo`, no `curl` or `wget`, nothing that sets
 * the machine up, publishes, deploys, pushes or uploads, and nothing written outside the checkout. A command written so
 * it cannot fail would pass as a gate that checks nothing, so it is refused too.
 *
 * One rule more than CI's: a proposal runs the project's own scripts and tools, never code written into the command,
 * as `node -e` or `python -c` would. A team's CI line is the team's; code in a model's line is the model's, and what the
 * repository's files say can steer it.
 */
export function guardProposal(command: string): string | undefined {
	if (!command.trim()) return "it gave no command";
	const inline = commandWords(command).flatMap(([program = "", ...args]) => {
		const name = program.split("/").at(-1) ?? program;
		const flag = args.find((arg) => INLINE_CODE[name]?.includes(arg.split("=")[0] ?? arg));
		return flag ? [`${name} ${flag.split("=")[0]}`] : [];
	})[0];
	return (
		unsafeReason(command) ??
		(cannotFail(command) ? "it is written so it cannot fail, so it would check nothing" : undefined) ??
		(inline ? `it runs code written into the command (${inline}), not the project's own` : undefined)
	);
}

/** The flags that make each interpreter run the code it is given on its command line. */
const INLINE_CODE: Readonly<Record<string, readonly string[]>> = {
	node: ["-e", "--eval", "-p", "--print"],
	bun: ["-e", "--eval", "-p", "--print"],
	deno: ["eval"],
	python: ["-c"],
	python3: ["-c"],
	ruby: ["-e"],
	perl: ["-e", "-E"],
	php: ["-r"],
};

/**
 * Why a proposed command names a file the checkout does not have, or undefined when every file it names is there
 * (§5.2). Asked just before the command runs, so what the commands before it installed, such as `node_modules`, counts.
 */
export function missingFileReason(command: string, dir: string): string | undefined {
	for (const named of namedFiles(command)) {
		if (named.outside) return `it names ${named.path}, outside the checkout`;
		if (!named.made && !existsSync(join(dir, named.at))) {
			return `it names ${named.path}, which is not in the checkout`;
		}
	}
	return undefined;
}

/**
 * Words that make a test or a check do less of itself: select, skip, deselect or ignore tests or files, or pass when
 * there are none.
 */
const NARROWING =
	/(?:^|\s)(?:-k|--deselect|--ignore|--ignore-glob|--skip|--exclude|--testPathIgnorePatterns|--pass-?with-?no-?tests|--passWithNoTests|--only)(?=[\s=]|$)/iu;

/**
 * Why a fix for a gate would check less than the command that failed, or undefined. A fix is meant to run the checks
 * the project has, not fewer of them: a test run that fails because the code is wrong stays a failure (D-09, D-64).
 */
export function narrowingReason(field: SetupField, failed: string, fix: string): string | undefined {
	if (field === "initialize") return undefined;
	const added = fix.match(NARROWING)?.[0]?.trim();
	return added && !NARROWING.test(failed) ? `it would check less than \`${failed}\` (${added})` : undefined;
}

interface NamedFile {
	/** As the command names it. */
	path: string;
	/** From the checkout's root, after any `cd` before it. */
	at: string;
	outside: boolean;
	/** A folder or file an earlier `mkdir` or `touch` in the command makes. */
	made: boolean;
}

/** File extensions that make a word a file's name even without a `/`: `manage.py`, `jest.config.js`, `build.mk`. */
const FILE_EXTENSION =
	/\.(?:[cm]?[jt]sx?|json5?|jsonc|ya?ml|toml|ini|cfg|conf|py|rb|go|rs|sh|bash|zsh|ps1|mk|make|txt|lock|xml|gradle|kts|java|kt|scala|php|exs?|cs|csproj|fsproj|sln|swift|c|cc|cpp|h|hpp)$/u;

/** A path outside the checkout: absolute, in a home folder, or above the root. */
const OUTSIDE_PATH = /^(?:\/|~|\.\.(?:\/|$))/u;

/**
 * The files and folders a command names. A word names one when it holds a `/` or ends in a file extension; a flag's or
 * an assignment's value after `=` counts too, a glob names the folder before its first wildcard, `./...` is Go's way of
 * naming every package, and a pytest node id names its file. What a `>` writes to is written, not read.
 */
function namedFiles(command: string): NamedFile[] {
	const named: NamedFile[] = [];
	const made: string[] = [];
	let cwd = ".";
	for (const words of commandWords(command.replace(/\d*>>?&?\s*[^\s;&|]+/gu, " "))) {
		const [program = "", ...args] = words;
		const name = program.split("/").at(-1) ?? program;
		if (name === "mkdir" || name === "touch") {
			made.push(...args.filter((arg) => !arg.startsWith("-")).map((arg) => fromRoot(cwd, arg)));
			continue;
		}
		const changesDirectory = name === "cd" || name === "pushd";
		const paths = changesDirectory
			? args.filter((arg) => !arg.startsWith("-")).slice(0, 1)
			: words.flatMap((word) => namedPath(word) ?? []);
		for (const path of paths) {
			const at = fromRoot(cwd, path);
			// `a/../../b` climbs out as surely as `../b` does.
			const outside = OUTSIDE_PATH.test(path) || OUTSIDE_PATH.test(at);
			named.push({
				path,
				at,
				outside,
				made: made.some((dir) => at === dir || at.startsWith(`${dir}/`)),
			});
			if (changesDirectory && !outside) cwd = at;
		}
	}
	return named;
}

/** A path from the checkout's root, without a trailing `/`, or the path itself when it is absolute. */
function fromRoot(cwd: string, path: string): string {
	return (isAbsolute(path) ? path : normalize(join(cwd, path))).replace(/(.)\/+$/u, "$1");
}

function namedPath(word: string): string | undefined {
	let path = word;
	const assigned = /^(?:-[\w-]*|[A-Za-z_]\w*)=/u.exec(path);
	if (assigned) {
		path = path.slice(assigned[0].length);
	} else if (path.startsWith("-")) {
		return undefined;
	}
	// A URL, a variable, a command substitution or a scoped package (`@types/node`) names no file here.
	if (!path || /:\/\/|[$`]/u.test(path) || path.startsWith("@")) return undefined;
	path = path.replace(/::.*$/u, "");
	const wildcard = path.search(/[*?[{]/u);
	if (wildcard >= 0) {
		path = path.slice(0, path.lastIndexOf("/", wildcard) + 1);
	}
	path = path.replace(/\/\.\.\.$/u, "");
	if (!path || path === "." || path === "./") return undefined;
	return path.includes("/") || FILE_EXTENSION.test(path) || isAbsolute(path) ? path : undefined;
}

// WHAT THE MODEL IS SHOWN

/**
 * Files whose contents never reach a model, and whose names are left out of what it is shown: environment files,
 * private keys and the credential files package managers read.
 */
const SECRET_FILE =
	/(?:^|\/)(?:\.env(?:\.[^/]*)?|[^/]+\.env|\.npmrc|\.yarnrc\.yml|\.pypirc|\.netrc|\.git-credentials|id_(?:rsa|dsa|ecdsa|ed25519)[^/]*)$|\.(?:pem|key|p12|pfx|jks|keystore)$/u;

/** Whether a path is one the model is never shown: a secret's file, or one the blueprint's secret names name. */
export function isSecretPath(path: string, secrets: readonly string[]): boolean {
	return SECRET_FILE.test(path) || secrets.some((name) => name.length > 0 && path.includes(name));
}

/**
 * The text with each line that names one of the blueprint's secrets cut after the name, so a value set beside it never
 * reaches the model: `DATABASE_URL: postgres://…` reads `DATABASE_URL: [redacted]`.
 */
export function redactSecrets(text: string, secrets: readonly string[]): string {
	const names = secrets.filter((name) => /^\w+$/u.test(name));
	if (names.length === 0) return text;
	const pattern = new RegExp(`\\b(?:${names.join("|")})\\b\\s*[:=]?`, "u");
	return text
		.split("\n")
		.map((line) => {
			const match = pattern.exec(line);
			return match ? `${line.slice(0, match.index + match[0].length)} [redacted]` : line;
		})
		.join("\n");
}

/**
 * The files detection read, as the model is shown them: the manifests, task runners and runtime pins at the root, then
 * the GitHub Actions workflows, each cut short and all of them together kept small. A file of secrets is never read,
 * and a line that names a secret is cut after the name.
 */
export async function readSetupFiles(dir: string, secrets: readonly string[]): Promise<SetupContextFile[]> {
	const files: SetupContextFile[] = [];
	let total = 0;
	for (const path of await detectionFiles(dir)) {
		const room = Math.min(MAX_FILE_CHARS, MAX_FILES_CHARS - total);
		if (room <= 0) break;
		if (isSecretPath(path, secrets)) continue;
		const text = await readFile(join(dir, path), "utf8").catch(() => undefined);
		if (!text?.trim()) continue;
		const redacted = redactSecrets(text.trimEnd(), secrets);
		const content = redacted.length > room ? `${redacted.slice(0, room - 3)}...` : redacted;
		total += content.length;
		files.push({ path, content });
	}
	return files;
}

/** The last lines of a command's output, which is what the model and the log are shown of a failure. */
export function outputTail(output: string, lines = OUTPUT_TAIL_LINES): string {
	return output.trimEnd().split("\n").slice(-lines).join("\n");
}

/** The model's reason as one short line. */
export function oneLine(text: string): string {
	const line = text.replace(/\s+/gu, " ").trim();
	return line.length > MAX_BECAUSE_CHARS ? `${line.slice(0, MAX_BECAUSE_CHARS - 3)}...` : line;
}

// WHAT THE MODEL ANSWERS

/**
 * Reads `{"commands": [{"field", "command", "reason"}]}`. Only the shape is checked here: each entry comes back as
 * written, so setup can log why it drops one rather than dropping it unseen.
 */
export function checkSetupProposals(value: unknown): Checked<CommandProposal[]> {
	if (!isRecord(value) || !Array.isArray(value.commands)) {
		return { ok: false, problems: ['The answer must be one JSON object, {"commands": [...]}.'] };
	}
	return {
		ok: true,
		value: value.commands.filter(isRecord).map((entry) => ({
			field: text(entry.field),
			command: text(entry.command),
			because: oneLine(text(entry.reason)),
		})),
	};
}

/** Reads `{"command": "..." or null, "reason": "..."}`: one fix, or none, with why. */
export function checkSetupFix(value: unknown): Checked<{ command?: string; because: string }> {
	if (!isRecord(value) || !("command" in value)) {
		return { ok: false, problems: ['The answer must be one JSON object, {"command": ..., "reason": ...}.'] };
	}
	const command = text(value.command).trim();
	return { ok: true, value: { ...(command ? { command } : {}), because: oneLine(text(value.reason)) } };
}

function text(value: unknown): string {
	return typeof value === "string" ? value : "";
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
