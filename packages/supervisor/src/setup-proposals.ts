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
import { dirname, isAbsolute, join, normalize } from "node:path";
import type { SetupField } from "./blueprint.js";
import { cannotFail, detectionFiles, programWords, shellSegments, unsafeReason } from "./detect.js";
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
 * Rules more than CI's, because a team's CI line is the team's while a model's line is the model's, and what the
 * repository's files say can steer it:
 * - it runs the project's own scripts and tools, never code written into the command (`node -e`, `python -c`,
 *   `sh -c`, `eval`);
 * - it fetches nothing to run and adds no package the project's files do not list (`npx --yes`, `pnpm dlx`, `uvx`,
 *   `npm install left-pad`, `pip install requests`), and changes no package manager's settings;
 * - its exit code is its check's: commands joined only with `&&`, no `;`, `||`, pipe, `&` or `exit`, and not made
 *   only of programs that check nothing (`true`, `echo`), so a gate cannot pass whatever the code does (D-09).
 */
export function guardProposal(command: string): string | undefined {
	if (!command.trim()) return "it gave no command";
	const segments = shellSegments(command).map(bareWords);
	return (
		unsafeReason(command) ??
		(cannotFail(command) ? "it is written so it cannot fail, so it would check nothing" : undefined) ??
		shapeReason(command) ??
		segments.reduce<string | undefined>((why, words) => why ?? segmentReason(words), undefined) ??
		(segments.every(([program = ""]) => NO_CHECK.has(program))
			? "it runs nothing that checks the project, so it would check nothing"
			: undefined)
	);
}

/**
 * Why a proposal joins commands so its exit code need not be its check's, or runs one inside another. Only `&&` may
 * join commands: after `;` or `||` the last command decides, `npm test; true` passes whatever the tests did, a pipe
 * ends with its last program's code, `&` does not wait at all, and `$( )` or backquotes run a command no rule here
 * reads. A team's CI line may do these; a model's line has no reason to.
 */
function shapeReason(command: string): string | undefined {
	if (/\$\(|`/u.test(command)) return "it runs a command inside another ($( ) or backquotes)";
	const bare = command
		.replace(/"[^"]*"|'[^']*'/gu, '""')
		.replace(/&&/gu, " ")
		.replace(/\d*>&\d*|&>>?/gu, " ");
	if (bare.includes("||")) return "it runs another command when one fails (||), so it may pass when the check fails";
	if (bare.includes("|")) return "it pipes (|), so its exit code is the last program's, not the check's";
	if (bare.includes(";"))
		return "it runs a command whatever the one before it did (;), so it may pass when the check fails";
	if (bare.includes("&")) return "it runs a command in the background (&), so it passes without waiting for it";
	return undefined;
}

/** A command's words from its program: environment assignments and `env` left out, wrappers such as `npx` kept. */
function bareWords(words: string[]): string[] {
	let rest = words;
	for (;;) {
		if (rest.length > 1 && /^[A-Za-z_]\w*=/u.test(rest[0] ?? "")) {
			rest = rest.slice(1);
		} else if (rest[0] === "env" && rest.length > 1) {
			rest = rest.slice(1);
			while ((rest[0] ?? "").startsWith("-")) rest = rest.slice(1);
		} else {
			return rest;
		}
	}
}

/**
 * Why one command of a proposal may not run: code written into it, a package fetched to run or added to the project,
 * a program that ends the shell early, or a package manager's settings changed for the machine.
 */
function segmentReason(raw: string[]): string | undefined {
	const [program = "", ...args] = raw;
	const name = program.split("/").at(-1) ?? program;
	const [verb = "", ...more] = args.filter((arg) => !arg.startsWith("-"));
	if (name === "exit") return "it ends the shell early (exit), so what follows never runs";
	if (name === "eval" || name === "source" || name === ".") {
		return `it runs code written into the command (${name}), not the project's own`;
	}
	// `uv run python -c`, `npx node -e`: what a wrapper runs is judged as the command it is.
	const inner = programWords(raw);
	const innerName = inner[0]?.split("/").at(-1) ?? "";
	const flag = inner.slice(1).find((arg) => INLINE_CODE[innerName]?.includes(arg.split("=")[0] ?? arg));
	if (flag) return `it runs code written into the command (${innerName} ${flag.split("=")[0]}), not the project's own`;
	// A package fetched to run, which no file of the project names, is a download as one with curl would be. `npx` and
	// the like run the project's own copy when it has one, which missingFileReason asks for when the command's turn comes.
	if (runnerPackage(raw) !== undefined) {
		const fetches = args.find((arg) => ["--yes", "-y", "--package", "-p"].includes(arg.split("=")[0] ?? arg));
		if (fetches) return `it would download a package to run (${name} ${fetches})`;
	} else if (
		name === "uvx" ||
		name === "pipx" ||
		(["pnpm", "yarn"].includes(name) && ["dlx", "create"].includes(verb)) ||
		(["npm", "bun"].includes(name) && ["init", "create"].includes(verb))
	) {
		return `it would download a package to run (${[name, ...(name === "uvx" || name === "pipx" ? [] : [verb])].join(" ")})`;
	}
	if (["npm", "pnpm", "yarn", "bun"].includes(name) && (verb === "config" || verb === "set")) {
		return `it changes ${name}'s settings for the machine (${name} ${verb})`;
	}
	const added = addedPackages(name, verb, args, more);
	if (added.length > 0) {
		return `it installs a package the project's files do not list (${added.join(" ")})`;
	}
	return undefined;
}

/**
 * The package a command runs through `npx`, `bunx`, `npm exec` or `bun x`, which fetch it when the project has no copy,
 * or undefined for any other command. A version pinned with `@` is fetched whatever the project has.
 */
function runnerPackage(raw: string[]): string | undefined {
	const [program = "", ...args] = raw;
	const name = program.split("/").at(-1) ?? program;
	const rest =
		name === "npx" || name === "bunx"
			? args
			: (name === "npm" && ["exec", "x"].includes(args[0] ?? "")) || (name === "bun" && args[0] === "x")
				? args.slice(1)
				: undefined;
	return rest?.find((arg) => !arg.startsWith("-") && arg !== "--") ?? (rest ? "" : undefined);
}

/** Programs that check nothing of the project: a proposal made only of them passes whatever the code does. */
const NO_CHECK = new Set(["true", ":", "echo", "printf", "sleep", "test", "[", "exit"]);

/**
 * The packages an install names that the project's files do not: `npm install left-pad`, `pip install requests`.
 * Installing what the files list (`npm ci`, `pip install -r requirements-dev.txt`, `pip install -e .[test]`) names none.
 */
function addedPackages(name: string, verb: string, args: string[], more: string[]): string[] {
	if (["npm", "pnpm", "yarn", "bun"].includes(name) && ["install", "i", "add"].includes(verb)) return more;
	if (["uv", "poetry", "pdm", "cargo"].includes(name) && verb === "add") return more;
	if (name === "pipenv" && verb === "install") return more;
	const pip =
		name === "pip" || name === "pip3"
			? args
			: name === "uv" && verb === "pip"
				? args.slice(args.indexOf("pip") + 1)
				: (name === "python" || name === "python3") && args[0] === "-m" && args[1] === "pip"
					? args.slice(2)
					: undefined;
	if (!pip || pip[0] !== "install") return [];
	const named: string[] = [];
	for (let index = 1; index < pip.length; index++) {
		const arg = pip[index] ?? "";
		if (["-r", "-c", "-e", "--requirement", "--constraint", "--editable"].includes(arg)) {
			index++;
		} else if (!arg.startsWith("-") && !arg.startsWith(".") && !arg.includes("/")) {
			named.push(arg);
		}
	}
	return named;
}

/** The flags that make each interpreter or shell run the code it is given on its command line. */
const INLINE_CODE: Readonly<Record<string, readonly string[]>> = {
	node: ["-e", "--eval", "-p", "--print"],
	bun: ["-e", "--eval", "-p", "--print"],
	deno: ["eval"],
	python: ["-c"],
	python3: ["-c"],
	ruby: ["-e"],
	perl: ["-e", "-E"],
	php: ["-r"],
	bash: ["-c"],
	sh: ["-c"],
	zsh: ["-c"],
	dash: ["-c"],
	ksh: ["-c"],
};

/**
 * Why a proposed command names a file the checkout does not have, or undefined when every file it names is there
 * (§5.2). Asked just before the command runs, so what the commands before it installed, such as `node_modules`, counts.
 */
export function missingFileReason(command: string, dir: string): string | undefined {
	for (const named of namedFiles(command)) {
		if (named.outside) return `it names ${named.path}, outside the checkout`;
		if (named.installed !== undefined) {
			if (!named.installed || !installedBin(dir, named.at)) {
				return `it runs ${named.path}, which the checkout has not installed, so it would be downloaded`;
			}
			continue;
		}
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
	/** For a package `npx` runs: false when it names a version, which is fetched whatever the checkout has. */
	installed?: boolean;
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
	for (const raw of shellSegments(command.replace(/\d*>>?&?\s*[^\s;&|]+/gu, " "))) {
		const words = programWords(raw);
		const [program = "", ...args] = words;
		// `npx vitest` runs the project's own vitest only when the install put it in node_modules/.bin.
		const runs = runnerPackage(raw);
		if (runs !== undefined) {
			const bin = /^@?[^@]+$/u.test(runs) ? (runs.split("/").at(-1) ?? runs) : undefined;
			const at = fromRoot(cwd, `node_modules/.bin/${bin ?? runs}`);
			named.push({
				path: `${runs || "(no package)"}`,
				at,
				outside: false,
				made: false,
				installed: bin !== undefined,
			});
		}
		const name = program.split("/").at(-1) ?? program;
		if (name === "mkdir" || name === "touch") {
			made.push(...args.filter((arg) => !arg.startsWith("-")).map((arg) => fromRoot(cwd, arg)));
			continue;
		}
		const changesDirectory = name === "cd" || name === "pushd";
		const paths = changesDirectory
			? args.filter((arg) => !arg.startsWith("-")).slice(0, 1)
			: // The assignments before the program count: `NODE_OPTIONS=--require=/tmp/x.js npm test` loads a file too.
				raw.flatMap((word) => namedPath(word) ?? []);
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

/**
 * Whether `node_modules/.bin/<name>` is at `at` or in a folder above it inside the checkout, as npx looks for it, so a
 * workspace's command finds the tools its root installed.
 */
function installedBin(dir: string, at: string): boolean {
	const bin = at.split("/").at(-1) ?? at;
	let folder = dirname(dirname(dirname(at)));
	for (;;) {
		if (existsSync(join(dir, folder, "node_modules", ".bin", bin))) return true;
		if (folder === "." || folder === "/" || folder === "") return false;
		folder = dirname(folder);
	}
}

/** A path from the checkout's root, without a trailing `/`, or the path itself when it is absolute. */
function fromRoot(cwd: string, path: string): string {
	return (isAbsolute(path) ? path : normalize(join(cwd, path))).replace(/(.)\/+$/u, "$1");
}

function namedPath(word: string): string | undefined {
	let path = word;
	let assigned = /^(?:-[\w-]*|[A-Za-z_]\w*)=/u.exec(path);
	if (!assigned && path.startsWith("-")) return undefined;
	while (assigned) {
		path = path.slice(assigned[0].length);
		assigned = /^(?:-[\w-]*|[A-Za-z_]\w*)=/u.exec(path);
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
