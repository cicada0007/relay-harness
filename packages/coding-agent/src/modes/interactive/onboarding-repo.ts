/**
 * PICK A REPO, CHECK MAIN IS GREEN (O07; 30 Oct 2026).
 *
 * First run's third stage asks which repository Relay should work in: the folder `relay` started in when it is one,
 * then the git repositories under ~/code (and the other usual folders: ~/src, ~/projects, ~/dev, ~/Developer, ~/repos,
 * ~/git, ~/work), most recent commit first, each with its branch, whether it is clean, its last commit's age, its
 * language and its package manager.
 *
 * For the repository picked it names the proof commands its own files declare (detectProject, the same reading `relay
 * init` does) and offers to run them once on the default branch, in a clean copy (a detached git worktree, with the
 * checkout's installed dependencies linked in, so nothing is downloaded), never in the working tree and never by an
 * agent: it uses no AI. Green says so with the counts it could read. Red says which command failed, which tests it
 * names, and stops: Relay cannot prove a change on a red main, so the person fixes it first, marks those failures as
 * known (they go into .relay/config.toml, and every proof that relies on them lists them), or picks another repo.
 *
 * Every outside call goes through OnboardingRepoPorts, so the step is tested with stand-in repositories and commands.
 */

import { execFile } from "node:child_process";
import {
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import {
	addDetachedWorktree,
	commandSucceeded,
	type DetectedCommand,
	defaultBaseBranch,
	detectProject,
	type GateRun,
	removeWorktree,
	runCommand,
} from "@relay/supervisor";
import { isHomeFolder } from "../../utils/git.js";

const execFileAsync = promisify(execFile);

export type CommandKind = DetectedCommand["kind"];

export interface RepoCandidate {
	name: string;
	path: string;
	branch: string;
	/** Files with uncommitted changes. */
	dirty: number;
	/** The last commit's time, ms since the epoch; 0 with no commit. */
	lastCommitMs: number;
	language?: string;
	packageManager?: string;
	/** The folder `relay` started in. */
	here?: boolean;
}

export interface ProofCommand {
	kind: CommandKind;
	command: string;
	/** Where it came from: "package.json scripts.test". */
	origin: string;
	/** What it runs, as its file says it: the package.json script's own words ("vitest run", "tsc --noEmit"). */
	runs?: string;
}

export type BaselineState = "waiting" | "running" | "passed" | "failed";

export interface BaselineRow {
	command: string;
	kind: CommandKind;
	state: BaselineState;
	exitCode?: number | null;
	timedOut?: boolean;
	ms?: number;
	passed?: number;
	/** Tests the runner said it skipped, when it said. */
	skipped?: number;
	failed?: number;
	/** What failed, as the command's output names it: test files or test names, at most five. */
	failing?: string[];
	/** The last lines of output of a failed command. */
	tail?: string[];
	/** It failed because a tool it needs is not installed here: not a failing test (spec §2 rule 8). */
	missing?: MissingTool;
}

export interface BaselineResult {
	base: string;
	/** The short commit the copy was made at. */
	commit: string;
	rows: BaselineRow[];
	green: boolean;
	ms: number;
}

export interface OnboardingRepoPorts {
	/** The repositories to offer, most recent first. */
	scan(): Promise<RepoCandidate[]>;
	proofCommands(repo: string): Promise<{ commands: ProofCommand[]; source?: string }>;
	/** Runs the commands once on the default branch in a clean copy, telling `onRow` as each row changes. */
	baseline(
		repo: string,
		commands: readonly ProofCommand[],
		onRow: (rows: BaselineRow[]) => void,
		signal: AbortSignal,
	): Promise<BaselineResult>;
}

/** The folders first run looks in, under the home folder. */
export const REPO_ROOTS = ["code", "src", "projects", "dev", "Developer", "repos", "git", "work"] as const;
const MAX_REPOS = 40;

/** "~/code/scriptonia" for a path under the home folder. */
export function displayPath(path: string, home: string = homedir()): string {
	return path === home ? "~" : path.startsWith(`${home}/`) ? `~/${path.slice(home.length + 1)}` : path;
}

/** "2h ago", "3d ago", "1w ago", "5mo ago". */
export function formatAge(ms: number, now: number = Date.now()): string {
	if (ms <= 0) return "no commits";
	const minutes = Math.max(0, Math.round((now - ms) / 60_000));
	if (minutes < 60) return `${Math.max(1, minutes)}m ago`;
	const hours = Math.round(minutes / 60);
	if (hours < 24) return `${hours}h ago`;
	const days = Math.round(hours / 24);
	if (days < 7) return `${days}d ago`;
	if (days < 31) return `${Math.round(days / 7)}w ago`;
	return `${Math.round(days / 30)}mo ago`;
}

/** One repository's row (O07): "main · clean · last commit 2h ago · TypeScript · pnpm". */
export function formatRepoRow(repo: RepoCandidate, now: number = Date.now(), first = false): string {
	const state = repo.dirty === 0 ? "clean" : `${repo.dirty} uncommitted file${repo.dirty === 1 ? "" : "s"}`;
	const age = `${first ? "last commit " : ""}${formatAge(repo.lastCommitMs, now)}`;
	return [repo.branch, state, age, repo.language, repo.packageManager].filter(Boolean).join(" · ");
}

/** "exit 0 · 412 passed · 0 failed · 0 skipped · 38s", or "exit 1 · 3 failed · 41s" (O07). */
export function formatBaselineRow(row: BaselineRow): string {
	if (row.state === "waiting") return "waiting";
	if (row.state === "running") return "running";
	if (row.state === "failed" && row.missing) return missingToolLine(row.missing);
	const parts = [row.timedOut ? "timed out" : `exit ${row.exitCode ?? "?"}`];
	if (row.passed !== undefined) parts.push(`${row.passed} passed`);
	if (row.failed !== undefined) parts.push(`${row.failed} failed`);
	if (row.skipped !== undefined) parts.push(`${row.skipped} skipped`);
	if (row.ms !== undefined) parts.push(formatSeconds(row.ms));
	return parts.join(" · ");
}

function formatSeconds(ms: number): string {
	return ms < 10_000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms / 1000)}s`;
}

/** The green line: "main is green · 412 tests passed in 38s · used no AI". */
export function formatGreenLine(result: BaselineResult): string {
	const passed = result.rows.reduce((sum, row) => sum + (row.passed ?? 0), 0);
	const what =
		passed > 0
			? `${passed} test${passed === 1 ? "" : "s"} passed`
			: `${result.rows.length} check${result.rows.length === 1 ? "" : "s"} passed`;
	return `${result.base} is green · ${what} in ${formatSeconds(result.ms)} · used no AI`;
}

/** Whether every command that failed did so only because a tool it needs is not installed: main is not red. */
export function onlyMissingTools(result: Pick<BaselineResult, "rows">): boolean {
	const failed = result.rows.filter((row) => row.state === "failed");
	return failed.length > 0 && failed.every((row) => row.missing !== undefined);
}

/**
 * The red line: "main is red · pnpm test failed (exit 1) · 3 tests failed". A command that could not run because a
 * tool is missing never makes main red: "pytest isn't installed here, so the tests can't run yet · → pip install pytest".
 */
export function formatRedLine(result: BaselineResult): string {
	const failed = result.rows.filter((row) => row.state === "failed");
	const missing = failed.find((row) => row.missing)?.missing;
	if (missing && onlyMissingTools(result)) return missingToolLine(missing);
	const real = failed.filter((row) => !row.missing);
	const first = real[0];
	if (!first) return `${result.base} is red`;
	const how = first.timedOut ? "timed out" : `exit ${first.exitCode ?? "?"}`;
	const more = real.length > 1 ? ` · ${real.length - 1} more failed` : "";
	const count = first.failed ? ` · ${first.failed} test${first.failed === 1 ? "" : "s"} failed` : "";
	return `${result.base} is red · ${first.command} failed (${how})${count}${more}`;
}

/** Counts and failing names a test runner printed: vitest, jest, pytest, go test and mocha say them alike enough. */
export function readTestOutput(output: string): {
	passed?: number;
	failed?: number;
	skipped?: number;
	failing: string[];
} {
	const plain = output.replace(/\x1b\[[0-9;]*m/gu, "");
	const last = (pattern: RegExp) => {
		let found: number | undefined;
		for (const match of plain.matchAll(pattern)) found = Number(match[1]);
		return found;
	};
	// node --test says "ℹ pass 2" (or "# pass 2" in TAP).
	const passed =
		last(/(\d+)\s+(?:tests?\s+)?passed/giu) ?? last(/(\d+)\s+passing/giu) ?? last(/^[#ℹ]\s*pass\s+(\d+)/gmu);
	const failed =
		last(/(\d+)\s+(?:tests?\s+)?failed/giu) ?? last(/(\d+)\s+failing/giu) ?? last(/^[#ℹ]\s*fail\s+(\d+)/gmu);
	const skipped =
		last(/(\d+)\s+(?:tests?\s+)?skipped/giu) ?? last(/(\d+)\s+pending/giu) ?? last(/^[#ℹ]\s*skipped\s+(\d+)/gmu);
	const failing: string[] = [];
	for (const line of plain.split("\n")) {
		const match = /^\s*(?:FAIL|FAILED|✗|×|✕|--- FAIL:)\s+(.+?)\s*$/u.exec(line);
		const name = match?.[1]?.replace(/\s+\[.*\]$/u, "").trim();
		if (name && !failing.includes(name)) failing.push(name);
		if (failing.length >= 5) break;
	}
	return {
		...(passed !== undefined ? { passed } : {}),
		...(failed !== undefined ? { failed } : {}),
		...(skipped !== undefined ? { skipped } : {}),
		failing,
	};
}

/**
 * A tool the command needs that is not on this machine (25 Nov 2026, spec §2 rule 8: a missing tool is never a failing
 * test). `next` is the one obvious step, when there is one.
 */
export interface MissingTool {
	tool: string;
	next?: string;
}

const NODE_RUNNERS = new Set([
	"vitest",
	"jest",
	"mocha",
	"tsc",
	"eslint",
	"ava",
	"tap",
	"playwright",
	"tsx",
	"ts-node",
]);
const PYTHON_RUNNERS = new Set(["pytest", "ruff", "mypy", "nose2", "tox", "black", "flake8"]);

/** The obvious next step for a missing `tool`, from how `command` runs it. */
function nextStepFor(tool: string, command: string, python: boolean): string | undefined {
	const first = command.trim().split(/\s+/u)[0] ?? "";
	if (first === "uv") return "uv sync";
	if (first === "poetry") return "poetry install";
	if (python || PYTHON_RUNNERS.has(tool)) return `pip install ${tool}`;
	const manager = ["npm", "pnpm", "yarn", "bun"].includes(first) ? first : "npm";
	if (NODE_RUNNERS.has(tool) || first === "npx" || ["npm", "pnpm", "yarn", "bun"].includes(first)) {
		return tool === manager ? undefined : `${manager} install`;
	}
	return undefined;
}

/** The module a Python test command runs: "python3 -m pytest" → pytest, "pytest -q" → pytest, "uv run pytest" → pytest. */
function pythonRunnerOf(command: string): string | undefined {
	const words = command.trim().split(/\s+/u);
	const dashM = words.indexOf("-m");
	if (dashM >= 0) return words[dashM + 1];
	const runner = words.find((word) => !["uv", "run", "poetry", "pipenv", "python", "python3"].includes(word));
	return runner?.split("/").pop();
}

/**
 * The tool a failed command could not find, from how it ended: exit 127, "command not found", "No module named x",
 * "is not recognized as an internal or external command", or "Cannot find module" for a package. Undefined for a run
 * that ran and failed: once the runner counted tests, the tests ran, and what failed is the code.
 */
export function readMissingTool(
	command: string,
	run: { exitCode: number | null; timedOut?: boolean; output: string },
): MissingTool | undefined {
	if (run.exitCode === 0 || run.timedOut) return undefined;
	const plain = run.output.replace(/\x1b\[[0-9;]*m/gu, "");
	const counted = readTestOutput(plain);
	if (counted.passed !== undefined || (counted.failed ?? 0) > 0) return undefined;
	const tool = (name: string, python = false): MissingTool => {
		const next = nextStepFor(name, command, python);
		return { tool: name, ...(next ? { next } : {}) };
	};
	// "sh: pytest: command not found", "/bin/sh: 1: pnpm: not found", "zsh: command not found: pnpm".
	// Only a shell's own words: a test's output that ends in "user: not found" is not a missing tool.
	const notFound =
		/(?:^|\n)(?:[\w./-]*\/)?(?:ba|z|da|k)?sh(?:: \d+)?: (?:line \d+: )?([\w.@/+-]+): (?:command )?not found\s*(?:\n|$)/u.exec(
			plain,
		)?.[1] ?? /(?:^|\n)(?:ba|z)?sh: command not found: ([\w.@/+-]+)/u.exec(plain)?.[1];
	if (notFound) return tool(notFound.split("/").pop() as string);
	// make: "make: pytest: No such file or directory" then "make: *** [test] Error 127".
	const noSuchFile = /Error 127\b/u.test(plain)
		? /(?:^|\n)[^\n]*?([\w.@+-]+): No such file or directory/u.exec(plain)?.[1]
		: undefined;
	if (noSuchFile) return tool(noSuchFile);
	const windows = /'([^']+)' is not recognized as an internal or external command/u.exec(plain)?.[1];
	if (windows) return tool(windows);
	// Only the runner itself ("python3 -m pytest" with no pytest): a module the code or its tests import is the code's
	// failure to report, never a missing tool (a typo in an import must not read as "isn't installed").
	const module = /No module named ['"]?([\w.]+)['"]?/u.exec(plain)?.[1]?.split(".")[0];
	if (module && module === pythonRunnerOf(command)) return tool(module, true);
	const cannot = /Cannot find (?:module|package) ['"]([^'"]+)['"]/u.exec(plain)?.[1];
	if (cannot && !cannot.startsWith(".")) {
		// "/repo/node_modules/vitest/vitest.mjs" or "vitest/config": the package's own name.
		const inModules = /node_modules\/((?:@[^/]+\/)?[^/]+)/u.exec(cannot)?.[1];
		const name =
			inModules ??
			(cannot.startsWith("/")
				? undefined
				: cannot
						.split("/")
						.slice(0, cannot.startsWith("@") ? 2 : 1)
						.join("/"));
		if (name) {
			const first = command.trim().split(/\s+/u)[0] ?? "";
			const manager = ["npm", "pnpm", "yarn", "bun"].includes(first) ? first : "npm";
			return { tool: name, next: `${manager} install` };
		}
	}
	if (run.exitCode === 127) return tool(command.trim().split(/\s+/u)[0] ?? command);
	return undefined;
}

/** "pytest isn't installed here, so the tests can't run yet" (spec §2 rule 8). */
export function missingToolWords(missing: MissingTool): string {
	return `${missing.tool} isn't installed here, so the tests can't run yet`;
}

/** The words and the one next step: "pytest isn't installed here, so the tests can't run yet · → pip install pytest". */
export function missingToolLine(missing: MissingTool): string {
	return `${missingToolWords(missing)}${missing.next ? ` · → ${missing.next}` : ""}`;
}

/* ── the real ports ─────────────────────────────────────────────────────── */

async function git(repo: string, args: string[]): Promise<string> {
	const { stdout } = await execFileAsync("git", ["-C", repo, ...args], {
		env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" },
		timeout: 10_000,
		maxBuffer: 4 * 1024 * 1024,
	});
	return stdout.trim();
}

/** Language and package manager from the files at the root, as a person would name them. */
export function readStack(files: readonly string[]): { language?: string; packageManager?: string } {
	const has = (name: string) => files.includes(name);
	let language: string | undefined;
	if (has("package.json"))
		language = has("tsconfig.json") ? "TypeScript" : has("astro.config.mjs") ? "Astro" : "JavaScript";
	else if (has("pyproject.toml") || has("requirements.txt") || has("setup.py")) language = "Python";
	else if (has("go.mod")) language = "Go";
	else if (has("Cargo.toml")) language = "Rust";
	else if (has("Gemfile")) language = "Ruby";
	else if (files.some((name) => name.endsWith(".sh"))) language = "shell";
	const packageManager = has("pnpm-lock.yaml")
		? "pnpm"
		: has("yarn.lock")
			? "yarn"
			: has("bun.lockb") || has("bun.lock")
				? "bun"
				: has("package-lock.json")
					? "npm"
					: has("uv.lock")
						? "uv"
						: has("poetry.lock")
							? "poetry"
							: undefined;
	return { ...(language ? { language } : {}), ...(packageManager ? { packageManager } : {}) };
}

/** One repository's row, read with git. Undefined when it is not one git can read. */
export async function readRepo(path: string, here = false): Promise<RepoCandidate | undefined> {
	try {
		const top = await git(path, ["rev-parse", "--show-toplevel"]);
		// The home folder is never a project, even when it is a git repository (1 Nov 2026).
		if (isHomeFolder(top)) return undefined;
		const [branch, status, last] = await Promise.all([
			git(top, ["rev-parse", "--abbrev-ref", "HEAD"]).catch(() => "main"),
			git(top, ["status", "--porcelain"]).catch(() => ""),
			git(top, ["log", "-1", "--format=%ct"]).catch(() => ""),
		]);
		const files = readdirSync(top);
		return {
			name: basename(top),
			path: top,
			branch: branch === "HEAD" ? "detached" : branch,
			dirty: status ? status.split("\n").filter(Boolean).length : 0,
			lastCommitMs: last ? Number(last) * 1000 : 0,
			...readStack(files),
			...(here ? { here: true } : {}),
		};
	} catch {
		return undefined;
	}
}

/** The folder Relay started in (when it is a repository), then the repositories under the usual folders. */
export async function scanRepos(options: { cwd: string; home?: string }): Promise<RepoCandidate[]> {
	const home = options.home ?? homedir();
	const seen = new Set<string>();
	const found: RepoCandidate[] = [];
	const here = await readRepo(options.cwd, true);
	if (here) {
		found.push(here);
		seen.add(realpathOr(here.path));
	}
	const paths: string[] = [];
	const rootsSeen = new Set<string>();
	for (const root of REPO_ROOTS) {
		const dir = join(home, root);
		if (!existsSync(dir)) continue;
		const real = realpathOr(dir);
		if (rootsSeen.has(real)) continue;
		rootsSeen.add(real);
		let entries: string[] = [];
		try {
			entries = readdirSync(dir);
		} catch {
			continue;
		}
		for (const entry of entries) {
			if (entry.startsWith(".")) continue;
			const path = join(dir, entry);
			if (existsSync(join(path, ".git"))) paths.push(path);
		}
	}
	const rows = await Promise.all(paths.slice(0, MAX_REPOS * 2).map((path) => readRepo(path)));
	const others = rows
		.filter((row): row is RepoCandidate => row !== undefined && !seen.has(realpathOr(row.path)))
		.sort((left, right) => right.lastCommitMs - left.lastCommitMs);
	for (const row of others) {
		const real = realpathOr(row.path);
		if (seen.has(real)) continue;
		seen.add(real);
		found.push(row);
		if (found.length >= MAX_REPOS) break;
	}
	return found;
}

function realpathOr(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		return path;
	}
}

/** The repository's package.json scripts, or none. */
function packageScripts(repo: string): Record<string, string> {
	try {
		const scripts = (JSON.parse(readFileSync(join(repo, "package.json"), "utf8")) as { scripts?: unknown }).scripts;
		if (!scripts || typeof scripts !== "object") return {};
		return Object.fromEntries(
			Object.entries(scripts as Record<string, unknown>).filter(
				(entry): entry is [string, string] => typeof entry[1] === "string",
			),
		);
	} catch {
		return {};
	}
}

/** The proof commands: the repository's own test, lint and type check, as detection reads them. */
export async function readProofCommands(repo: string): Promise<{ commands: ProofCommand[]; source?: string }> {
	const detection = await detectProject(repo);
	// The first candidate of each kind is the default, as detection orders them.
	const chosen = new Map<CommandKind, DetectedCommand>();
	for (const candidate of detection.candidates) if (!chosen.has(candidate.kind)) chosen.set(candidate.kind, candidate);
	const scripts = packageScripts(repo);
	const commands: ProofCommand[] = [];
	for (const kind of ["test", "lint", "typecheck"] as const) {
		const found = chosen.get(kind);
		if (!found) continue;
		const script = /^package\.json scripts\.(.+)$/u.exec(found.origin)?.[1];
		const runs = script ? scripts[script]?.trim() : undefined;
		commands.push({ kind, command: found.command, origin: found.origin, ...(runs ? { runs } : {}) });
	}
	const sources = [...new Set(commands.map((command) => command.origin.split(" ")[0]))];
	return { commands, ...(sources.length > 0 ? { source: sources.join(", ") } : {}) };
}

/** Folders of installed dependencies a clean copy borrows from the checkout, so the run downloads nothing. */
const DEPENDENCY_FOLDERS = ["node_modules", ".venv", "venv", "vendor/bundle"] as const;

/**
 * Runs the proof commands once, at the same time, on the default branch in a clean copy: a detached worktree at that
 * branch, with the checkout's installed dependencies linked in. The copy is removed after, whatever happened.
 */
export async function runBaseline(
	repo: string,
	commands: readonly ProofCommand[],
	onRow: (rows: BaselineRow[]) => void,
	signal: AbortSignal,
	options: { timeoutMs?: number } = {},
): Promise<BaselineResult> {
	const started = Date.now();
	const base = await defaultBaseBranch(repo).catch(() => "main");
	const copy = join(mkdtempSync(join(tmpdir(), "relay-baseline-")), "copy");
	await addDetachedWorktree(repo, copy, base);
	try {
		for (const folder of DEPENDENCY_FOLDERS) {
			const from = join(repo, folder);
			if (existsSync(from) && statSync(from).isDirectory() && !existsSync(join(copy, folder))) {
				try {
					symlinkSync(from, join(copy, folder), "dir");
				} catch {
					// The run says what was missing.
				}
			}
		}
		const commit = (await git(copy, ["rev-parse", "--short", "HEAD"]).catch(() => "")) || "?";
		const rows: BaselineRow[] = commands.map((command) => ({
			command: command.command,
			kind: command.kind,
			state: "running",
		}));
		onRow(rows.map((row) => ({ ...row })));
		await Promise.all(
			commands.map(async (command, index) => {
				const run: GateRun = await runCommand(command.command, copy, {
					timeoutMs: options.timeoutMs ?? 10 * 60_000,
					signal,
					env: { CI: "1", FORCE_COLOR: "0" },
				});
				const read = readTestOutput(run.output);
				const ok = commandSucceeded(run);
				const missing = ok ? undefined : readMissingTool(command.command, run);
				rows[index] = {
					command: command.command,
					kind: command.kind,
					state: ok ? "passed" : "failed",
					exitCode: run.exitCode,
					...(run.timedOut ? { timedOut: true } : {}),
					ms: run.durationMs,
					...(command.kind === "test" && read.passed !== undefined ? { passed: read.passed } : {}),
					// A passing run that counted its tests failed none, whether or not the runner says "0 failed" (O07).
					...(command.kind === "test" && (read.failed !== undefined || !ok || read.passed !== undefined)
						? { failed: read.failed ?? 0 }
						: {}),
					...(command.kind === "test" && read.skipped !== undefined ? { skipped: read.skipped } : {}),
					...(!ok && read.failing.length > 0 ? { failing: read.failing } : {}),
					...(missing ? { missing } : {}),
					...(!ok
						? {
								tail: run.output
									.split("\n")
									.map((line) => line.trimEnd())
									.filter(Boolean)
									.slice(-4),
							}
						: {}),
				};
				onRow(rows.map((row) => ({ ...row })));
			}),
		);
		return { base, commit, rows, green: rows.every((row) => row.state === "passed"), ms: Date.now() - started };
	} finally {
		await removeWorktree(repo, copy).catch(() => undefined);
		rmSync(join(copy, ".."), { recursive: true, force: true });
	}
}

/** The ports first run uses. */
export function defaultRepoPorts(cwd: string, home?: string): OnboardingRepoPorts {
	return {
		scan: () => scanRepos({ cwd, ...(home ? { home } : {}) }),
		proofCommands: (repo) => readProofCommands(repo),
		baseline: (repo, commands, onRow, signal) => runBaseline(repo, commands, onRow, signal),
	};
}

/* ── the flow ───────────────────────────────────────────────────────────── */

export type RepoStage =
	| "scanning"
	/** The list of repositories. */
	| "pick"
	/** The proof commands, and "Run them once on main?". */
	| "commands"
	| "running"
	/** The run ended (green or red), or it was skipped: what next. */
	| "result";

export interface RepoChoice {
	id: "run" | "skip-run" | "continue" | "another" | "known" | "stop";
	label: string;
	detail?: string;
}

export interface RepoState {
	stage: RepoStage;
	repos: RepoCandidate[];
	selected: number;
	repo?: RepoCandidate;
	commands: ProofCommand[];
	source?: string;
	rows: BaselineRow[];
	result?: BaselineResult;
	/** The commands whose failures the person marked as known. */
	knownFailures: string[];
	/** The run was skipped: it happens on the first task instead. */
	skipped?: boolean;
	error?: string;
}

/** What the step hands on: the repository, its proof commands and what the baseline found. */
export interface RepoOutcome {
	repo: RepoCandidate;
	commands: ProofCommand[];
	knownFailures: string[];
	result?: BaselineResult;
}

export class OnboardingRepoFlow {
	readonly state: RepoState = { stage: "scanning", repos: [], selected: 0, commands: [], rows: [], knownFailures: [] };
	private abort: AbortController | undefined;
	private disposed = false;

	constructor(
		private readonly ports: OnboardingRepoPorts,
		private readonly events: {
			onChange(): void;
			onContinue(outcome: RepoOutcome | undefined): void;
			/** Main is red and the person stops here to fix it: setup resumes on this step next time. */
			onStop(): void;
		},
	) {}

	dispose(): void {
		this.disposed = true;
		this.abort?.abort();
	}

	async start(): Promise<void> {
		const repos = await this.ports.scan().catch(() => []);
		if (this.disposed) return;
		this.state.repos = repos;
		this.state.stage = "pick";
		this.state.selected = 0;
		this.events.onChange();
	}

	/** The choices under the current stage (the list itself is `repos` while picking). */
	choices(): RepoChoice[] {
		const state = this.state;
		if (state.stage === "commands") {
			return state.commands.length === 0
				? [
						{ id: "continue", label: "Continue — your rules and preferences", detail: "about 30s" },
						{ id: "another", label: "Pick another repo" },
					]
				: [
						{ id: "run", label: "Run them now" },
						{ id: "skip-run", label: "Skip, check on the first task" },
					];
		}
		if (state.stage === "result") {
			// A missing tool is not a red main: nothing to fix in the code or mark as known (spec §2 rule 8).
			const red =
				state.result && !state.result.green && !onlyMissingTools(state.result) && state.knownFailures.length === 0;
			return red
				? [
						{ id: "stop", label: "Stop here and fix main", detail: "setup opens on this step next time" },
						{
							id: "known",
							label: "Mark these as known failures and continue",
							detail: "listed in every proof that relies on them",
						},
						{ id: "another", label: "Pick another repo" },
					]
				: [
						{ id: "continue", label: "Continue — your rules and preferences", detail: "about 30s" },
						{ id: "another", label: "Pick another repo" },
					];
		}
		return [];
	}

	move(delta: number): void {
		const count = this.state.stage === "pick" ? this.state.repos.length : this.choices().length;
		if (count === 0) return;
		this.state.selected = Math.max(0, Math.min(count - 1, this.state.selected + delta));
		this.events.onChange();
	}

	async choose(index = this.state.selected): Promise<void> {
		const state = this.state;
		if (state.stage === "pick") {
			const repo = state.repos[index];
			if (!repo) {
				// Nothing to pick: on, in the folder Relay started in.
				if (state.repos.length === 0) this.events.onContinue(undefined);
				return;
			}
			state.repo = repo;
			state.result = undefined;
			state.rows = [];
			state.knownFailures = [];
			state.skipped = false;
			const found = await this.ports.proofCommands(repo.path).catch(() => ({ commands: [] as ProofCommand[] }));
			if (this.disposed) return;
			state.commands = found.commands;
			state.source = "source" in found ? found.source : undefined;
			state.stage = "commands";
			state.selected = 0;
			this.events.onChange();
			return;
		}
		const choice = this.choices()[index];
		if (!choice) return;
		switch (choice.id) {
			case "run":
				await this.run();
				return;
			case "skip-run":
				state.skipped = true;
				state.stage = "result";
				state.selected = 0;
				this.events.onChange();
				return;
			case "another":
				state.stage = "pick";
				state.selected = Math.max(0, state.repos.indexOf(state.repo as RepoCandidate));
				this.events.onChange();
				return;
			case "known":
				state.knownFailures = state.rows.filter((row) => row.state === "failed").map((row) => row.command);
				state.selected = 0;
				this.events.onChange();
				return;
			case "stop":
				this.events.onStop();
				return;
			case "continue":
				this.events.onContinue({
					repo: state.repo as RepoCandidate,
					commands: state.commands,
					knownFailures: state.knownFailures,
					...(state.result ? { result: state.result } : {}),
				});
				return;
		}
	}

	/** Esc while the run is going: it stops, and the copy is removed. */
	cancelRun(): void {
		if (this.state.stage !== "running") return;
		this.abort?.abort();
	}

	private async run(): Promise<void> {
		const state = this.state;
		const repo = state.repo;
		if (!repo) return;
		state.stage = "running";
		state.rows = state.commands.map((command) => ({
			command: command.command,
			kind: command.kind,
			state: "running",
		}));
		state.error = undefined;
		this.events.onChange();
		this.abort = new AbortController();
		const signal = this.abort.signal;
		try {
			const result = await this.ports.baseline(
				repo.path,
				state.commands,
				(rows) => {
					if (this.disposed) return;
					state.rows = rows;
					this.events.onChange();
				},
				signal,
			);
			if (this.disposed) return;
			if (signal.aborted) {
				state.stage = "commands";
				state.rows = [];
			} else {
				state.result = result;
				state.rows = result.rows;
				state.stage = "result";
			}
		} catch (error) {
			if (this.disposed) return;
			state.error = error instanceof Error ? error.message : String(error);
			state.stage = "commands";
		}
		state.selected = 0;
		this.events.onChange();
	}
}
