import { posix } from "node:path";
import { parse as parseYaml } from "yaml";

/**
 * Where in a GitHub Actions workflow a detected command was read (D-64), so a person can see which job the team runs
 * it in, and which value of a matrix it was read with.
 */
export interface WorkflowOrigin {
	/** The workflow file, as `.github/workflows/ci.yml`. */
	file: string;
	/** The job's id: its key under `jobs:`. */
	job: string;
	/** The job's `name:`, when it has one. */
	jobName?: string;
	/** The step's `name:`, when it has one. */
	step?: string;
	/** Where the step runs the command, relative to the repository root, when that is not the root. */
	workingDirectory?: string;
	/** Every value of each key in the job's matrix, in the order the workflow lists them. */
	matrix?: Record<string, string[]>;
	/** The one value used for each matrix key the command names: it runs once here, not once per value. */
	matrixChoice?: Record<string, string>;
}

/** One command a check job runs, as its step would run it. */
export interface WorkflowCommand extends Omit<WorkflowOrigin, "file" | "workingDirectory"> {
	/** The command, with the matrix and `env` values it names filled in. `&&` chains are kept whole. */
	run: string;
	/** The directory it runs in, relative to the repository root: `.` for the root. */
	directory: string;
	/** An expression only CI can fill in, such as a secret or another step's output, is still in `run`. */
	unresolved: boolean;
}

/**
 * The commands a workflow's check jobs run, in the order the file lists them, or undefined when the file does not
 * parse. Steps that use an action (checkout, setup-node, a cache) set the machine up and are never commands.
 */
export function readWorkflowCommands(text: string): WorkflowCommand[] | undefined {
	let workflow: unknown;
	try {
		// Every value a string, so `python-version: [3.9, 3.10]` keeps its `3.10`, which YAML's core schema reads as 3.1.
		// Anchors and aliases resolve as they do on GitHub; `merge` lets `<<: *defaults` add its keys rather than be one.
		workflow = parseYaml(text, { schema: "failsafe", merge: true });
	} catch {
		return undefined;
	}
	if (!isRecord(workflow)) return undefined;
	const commands: WorkflowCommand[] = [];
	for (const [id, job] of isRecord(workflow.jobs) ? Object.entries(workflow.jobs) : []) {
		if (!isRecord(job)) continue;
		const jobName = stringValue(job.name);
		if (!isCheckJob(id, jobName)) continue;
		const matrix = chooseMatrix(isRecord(job.strategy) ? job.strategy.matrix : undefined);
		const env = { ...stringRecord(workflow.env), ...stringRecord(job.env) };
		const os = runnerOs(job["runs-on"], { matrix: matrix?.chosen, env });
		const jobContext: Context = { matrix: matrix?.chosen, env, os };
		// A job allowed to fail, such as a nightly toolchain's, is not a check the team relies on.
		if (allowedToFail(job, jobContext) || !mayRun(job.if, { env, os })) continue;
		const defaults = { ...runDefaults(workflow.defaults), ...runDefaults(job.defaults) };
		for (const step of Array.isArray(job.steps) ? job.steps : []) {
			// A step is an action or a script, never both; one that names an action is the action's, whatever else it says.
			if (!isRecord(step) || typeof step.run !== "string" || step.uses !== undefined) continue;
			const context: Context = { ...jobContext, env: { ...env, ...stringRecord(step.env) } };
			// A step that runs only when an earlier one failed, or only on another OS or matrix value, is not this job's check.
			if (allowedToFail(step, context) || !mayRun(step.if, context)) continue;
			// A pwsh, cmd or python step is written for another interpreter than the shell the gates run in, and pwsh is
			// what a Windows runner uses when the workflow names no shell.
			const shell = stringValue(step.shell) ?? defaults.shell ?? (os === "Windows" ? "pwsh" : undefined);
			if (shell !== undefined && !/^(?:bash|sh)\b/u.test(shell)) continue;
			const where = fill(stringValue(step["working-directory"]) ?? defaults.workingDirectory ?? ".", context);
			const start = where.unresolved ? undefined : moveTo(".", where.text);
			if (start === undefined) continue;
			const stepName = stringValue(step.name);
			for (const found of stepCommands(step.run, { directory: start, matrixKeys: where.matrixKeys }, context)) {
				const matrixChoice = Object.fromEntries(
					found.matrixKeys.map((key) => [key, display(matrix?.chosen[key])] as const),
				);
				commands.push({
					run: found.run,
					directory: found.directory,
					unresolved: found.unresolved,
					job: id,
					...(jobName ? { jobName } : {}),
					...(stepName ? { step: stepName } : {}),
					...(matrix && Object.keys(matrix.values).length > 0 ? { matrix: matrix.values } : {}),
					...(found.matrixKeys.length > 0 ? { matrixChoice } : {}),
				});
			}
		}
	}
	return commands;
}

/**
 * The words in a job's id or name that say it checks the code (§5.1): test, lint, check, typecheck and build, the forms
 * job names give them, and the tools whose job is nothing but a check. A workflow's other jobs, such as a release, a
 * deployment or a security scan, run commands a checkout here should not.
 */
const CHECK_JOB_WORDS = new Set([
	"test",
	"tests",
	"testing",
	"unit",
	"integration",
	"e2e",
	"pytest",
	"unittest",
	"lint",
	"lints",
	"linting",
	"linter",
	"clippy",
	"rustfmt",
	"fmt",
	"format",
	"eslint",
	"ruff",
	"flake8",
	"check",
	"checks",
	"typecheck",
	"types",
	"mypy",
	"pyright",
	"tsc",
	"build",
	"builds",
	"ci",
]);

/** Words that make a job something other than a check, whatever else it says: `build-docs`, `release-build`. */
const OTHER_JOB_WORDS = new Set([
	"deploy",
	"deployment",
	"release",
	"publish",
	"docs",
	"documentation",
	"pages",
	"docker",
	"image",
]);

export function isCheckJob(id: string, name?: string): boolean {
	const words = `${id} ${name ?? ""}`
		.replace(/\$\{\{[^}]*\}\}/gu, " ")
		.replace(/([a-z])([A-Z])/gu, "$1 $2")
		.toLowerCase()
		.split(/[^a-z0-9]+/u);
	return words.some((word) => CHECK_JOB_WORDS.has(word)) && !words.some((word) => OTHER_JOB_WORDS.has(word));
}

// MATRICES

/** The most combinations looked through for one that `exclude` leaves in. */
const MAX_COMBINATIONS = 256;

interface Matrix {
	/** Each key's values as the workflow lists them, `include` entries' values after, for the record. */
	values: Record<string, string[]>;
	/** One job of the matrix: the first that runs on Linux, as the gates do, and that `exclude` leaves in. */
	chosen: Record<string, unknown>;
}

/**
 * One representative job of a matrix, so a command that names a matrix value runs once rather than once per value. A
 * matrix CI computes, such as `${{ fromJSON(needs.plan.outputs.matrix) }}`, has no values to choose from.
 */
function chooseMatrix(matrix: unknown): Matrix | undefined {
	if (!isRecord(matrix)) return undefined;
	const include = Array.isArray(matrix.include) ? matrix.include.filter(isRecord) : [];
	const exclude = Array.isArray(matrix.exclude) ? matrix.exclude.filter(isRecord) : [];
	const keys = Object.entries(matrix)
		.filter(
			(entry): entry is [string, unknown[]] => !["include", "exclude"].includes(entry[0]) && Array.isArray(entry[1]),
		)
		.map(([key, list]) => ({ key, list: linuxFirst(list) }));
	const values: Record<string, string[]> = {};
	for (const [key, list] of Object.entries(matrix)) {
		if (Array.isArray(list) && key !== "include" && key !== "exclude") values[key] = list.map(display);
	}
	for (const entry of include) {
		for (const [key, value] of Object.entries(entry)) {
			values[key] = [...new Set([...(values[key] ?? []), display(value)])];
		}
	}
	let chosen: Record<string, unknown> | undefined;
	const total = keys.length === 0 ? 0 : keys.reduce((count, { list }) => count * list.length, 1);
	for (let index = 0; index < Math.min(total, MAX_COMBINATIONS) && !chosen; index++) {
		// The last key varies fastest, as GitHub orders the jobs.
		const combination: Record<string, unknown> = {};
		let rest = index;
		for (const { key, list } of [...keys].reverse()) {
			combination[key] = list[rest % list.length];
			rest = Math.floor(rest / list.length);
		}
		if (!exclude.some((entry) => Object.entries(entry).every(([key, value]) => same(value, combination[key])))) {
			chosen = combination;
		}
	}
	if (!chosen) {
		// A matrix of `include` entries alone: each entry is one job.
		return { values, chosen: { ...(linuxFirst(include)[0] ?? {}) } };
	}
	for (const entry of include) {
		// An entry that agrees with the chosen job on the keys they share adds its other keys to that job.
		const shared = Object.keys(entry).filter((key) => keys.some((matrixKey) => matrixKey.key === key));
		if (shared.every((key) => same(entry[key], chosen[key]))) {
			for (const [key, value] of Object.entries(entry)) {
				if (!shared.includes(key)) chosen[key] = value;
			}
		}
	}
	return { values, chosen };
}

/**
 * Linux values first, Windows values last, keeping their order otherwise: the gates run on Linux, so `ubuntu-latest`
 * stands for `os`, and a macOS runner's bash is closer to it than a Windows runner's PowerShell.
 */
function linuxFirst<T>(list: T[]): T[] {
	const rank = (value: T) => {
		const os = osOf(display(value));
		return os === "Linux" ? 0 : os === "Windows" ? 2 : 1;
	};
	return [0, 1, 2].flatMap((wanted) => list.filter((value) => rank(value) === wanted));
}

/** The OS a runner label names, when it names one. */
function osOf(label: string): Context["os"] | undefined {
	if (/ubuntu|linux/iu.test(label)) return "Linux";
	if (/windows/iu.test(label)) return "Windows";
	if (/macos|osx/iu.test(label)) return "macOS";
	return undefined;
}

/** The OS a job's `runs-on` picks, with the matrix filled in. A self-hosted runner's labels seldom say; Linux is assumed. */
function runnerOs(runsOn: unknown, context: Context): Context["os"] {
	const labels = Array.isArray(runsOn)
		? runsOn.map(display)
		: isRecord(runsOn)
			? [
					display(runsOn.group),
					...(Array.isArray(runsOn.labels) ? runsOn.labels.map(display) : [display(runsOn.labels)]),
				]
			: [display(runsOn)];
	const named = labels.map((label) => osOf(fill(label, context).text)).find(Boolean);
	return named ?? "Linux";
}

function display(value: unknown): string {
	return typeof value === "string" ? value : JSON.stringify(value ?? null);
}

function same(a: unknown, b: unknown): boolean {
	return display(a) === display(b);
}

// EXPRESSIONS

interface Context {
	matrix?: Record<string, unknown>;
	env: Record<string, string>;
	/** The runner's OS, as `runner.os` names it. */
	os?: "Linux" | "macOS" | "Windows";
}

interface Filled {
	text: string;
	/** The matrix keys the text named. */
	matrixKeys: string[];
	/** An expression was left in, because only CI knows its value. */
	unresolved: boolean;
}

/**
 * The repository root, which a shell step reads as `$GITHUB_WORKSPACE`. `${{ github.workspace }}` becomes it too, so a
 * `cd` into it goes to the root from wherever the script is, and a command that names it is given the way back.
 */
const WORKSPACE = /\$(?:GITHUB_WORKSPACE\b|\{GITHUB_WORKSPACE\})/gu;

/** A variable only a runner sets, such as `$GITHUB_OUTPUT` or `$RUNNER_TEMP`: the command cannot run the same here. */
const RUNNER_VARIABLE = /\$\{?(?:GITHUB_(?!WORKSPACE\b)|RUNNER_|ACTIONS_)\w*/u;

/** Fills in the `${{ }}` expressions detection can know: the matrix, literal `env` values, the workspace and the OS. */
function fill(text: string, context: Context): Filled {
	const matrixKeys: string[] = [];
	let unresolved = RUNNER_VARIABLE.test(text);
	const filled = text.replace(/\$\{\{\s*(.*?)\s*\}\}/gu, (whole, expression: string) => {
		const value = expressionValue(expression, context, matrixKeys);
		if (value === undefined) {
			unresolved = true;
			return whole;
		}
		return value;
	});
	return { text: filled, matrixKeys: [...new Set(matrixKeys)], unresolved };
}

function expressionValue(expression: string, context: Context, matrixKeys: string[]): string | undefined {
	if (expression === "github.workspace") return "$GITHUB_WORKSPACE";
	if (expression === "runner.os") return context.os ?? "Linux";
	const reference = expression.match(/^(matrix|env)((?:\.[\w-]+|\[\s*'[^']+'\s*\])+)$/u);
	if (!reference) return undefined;
	const path = [...(reference[2] ?? "").matchAll(/\.([\w-]+)|\[\s*'([^']+)'\s*\]/gu)].map(
		(part) => part[1] ?? part[2] ?? "",
	);
	// A value of more than one line would put a second command into the one it fills.
	if (reference[1] === "env") {
		const value = path.length === 1 ? context.env[path[0] ?? ""] : undefined;
		return value?.includes("${{") || value?.includes("\n") ? undefined : value;
	}
	let value: unknown = context.matrix;
	for (const key of path) value = isRecord(value) ? value[key] : undefined;
	if (typeof value !== "string" || value.includes("\n")) return undefined;
	matrixKeys.push(path[0] ?? "");
	return value;
}

/** `continue-on-error: true`, or an expression that is true for the job detection stands for. */
function allowedToFail(entry: Record<string, unknown>, context: Context): boolean {
	const value = stringValue(entry["continue-on-error"]);
	return value !== undefined && fill(value, context).text.trim() === "true";
}

/**
 * Whether an `if:` condition can hold for the one job detection stands for: its runner's OS, the matrix values chosen,
 * and a run in which nothing has failed. Only that is decided. A condition on anything else, such as the event or the
 * branch, may hold, and so may one this reading does not follow, such as a grouped expression.
 */
function mayRun(condition: unknown, context: Context): boolean {
	const text = stringValue(condition)?.trim();
	if (text === undefined || text === "") return true;
	const expression = text.replace(/^\$\{\{\s*([\s\S]*)\s*\}\}$/u, "$1").trim();
	if (expression.replace(/\b(?:success|always|failure|cancelled)\(\)/gu, "").includes("(")) return true;
	// `&&` binds tighter than `||`, so the condition holds unless every one of its alternatives is known to be false.
	return expression
		.split("||")
		.some((alternative) => alternative.split("&&").every((term) => termValue(term.trim(), context) !== false));
}

/** One term of a condition: true, false, or undefined when detection cannot know. */
function termValue(term: string, context: Context): boolean | undefined {
	const negated = /^!\s*/u.exec(term);
	const bare = negated ? term.slice(negated[0].length) : term;
	let value: boolean | undefined;
	if (bare === "true" || bare === "false") {
		value = bare === "true";
	} else if (/^(?:success|always)\(\)$/u.test(bare)) {
		value = true;
	} else if (/^(?:failure|cancelled)\(\)$/u.test(bare)) {
		// A step that runs when the job failed reports or cleans up; it is not the check.
		value = false;
	} else {
		const comparison = /^([\w.[\]'-]+)\s*(==|!=)\s*(?:'([^']*)'|([\w.-]+))$/u.exec(bare);
		const known = comparison ? expressionValue(comparison[1] ?? "", context, []) : undefined;
		if (comparison && known !== undefined) {
			// GitHub compares strings without regard to case.
			const same = known.toLowerCase() === (comparison[3] ?? comparison[4] ?? "").toLowerCase();
			value = comparison[2] === "==" ? same : !same;
		}
	}
	return value === undefined || !negated ? value : !value;
}

// SCRIPTS

/** Words that start a line which runs no project command: output, shell settings, file shuffling and control flow. */
const NOISE = new Set([
	"echo",
	"printf",
	"set",
	"export",
	"unset",
	"shopt",
	"trap",
	"source",
	".",
	"alias",
	"declare",
	"local",
	"readonly",
	"true",
	"false",
	":",
	"exit",
	"return",
	"sleep",
	"wait",
	"pwd",
	"ls",
	"cat",
	"head",
	"tail",
	"mkdir",
	"rm",
	"cp",
	"mv",
	"ln",
	"touch",
	"chmod",
	"chown",
	"tee",
	"which",
	"type",
	"printenv",
	"date",
	"whoami",
	"uname",
	"df",
	"du",
	"if",
	"then",
	"else",
	"elif",
	"fi",
	"for",
	"while",
	"until",
	"do",
	"done",
	"case",
	"esac",
	";;",
	"function",
	"{",
	"}",
	"[",
	"[[",
	"test",
]);

interface Place {
	/** Undefined once a `cd` leaves for somewhere detection cannot follow, such as `$HOME` or a temporary folder. */
	directory: string | undefined;
	/** The matrix keys that chose the directory. */
	matrixKeys: string[];
}

/**
 * A compound command a script is inside. The first branch of an `if` is read, as the one-line form's is; its other
 * branches are skipped, and so is the body of a loop, which runs once per value, and of a function, which only defines it.
 */
interface Block {
	kind: "if" | "loop" | "case" | "function";
	skipping: boolean;
}

/**
 * Follows the compound commands a line opens and closes, and says whether the line runs as a command of its own. A
 * line that opens or closes one, or is inside a part that is skipped, does not.
 */
function readsAsCommand(line: string, blocks: Block[]): boolean {
	const first = line.split(/[\s;]+/u)[0] ?? "";
	const close = (kind: Block["kind"]) => {
		const index = blocks.map((block) => block.kind).lastIndexOf(kind);
		if (index !== -1) blocks.splice(index);
	};
	// A compound command written on one line, `if ...; then ...; fi`, opens nothing.
	if (first === "if" && !/;\s*fi\b/u.test(line)) {
		blocks.push({ kind: "if", skipping: false });
	} else if (first === "else" || first === "elif") {
		const block = blocks.at(-1);
		if (block?.kind === "if") block.skipping = true;
	} else if (first === "fi") {
		close("if");
	} else if (["for", "while", "until", "select"].includes(first) && !/;\s*done\b/u.test(line)) {
		blocks.push({ kind: "loop", skipping: true });
	} else if (first === "done") {
		close("loop");
	} else if (first === "case" && !/\besac\b/u.test(line)) {
		blocks.push({ kind: "case", skipping: true });
	} else if (first === "esac") {
		close("case");
	} else if (/^(?:function\s+[\w-]+(?:\s*\(\s*\))?|[\w-]+\s*\(\s*\))\s*\{?$/u.test(line)) {
		blocks.push({ kind: "function", skipping: true });
	} else if (line === "}" && blocks.at(-1)?.kind === "function") {
		blocks.pop();
	} else {
		return !blocks.some((block) => block.skipping);
	}
	return false;
}

/**
 * Follows one step's script, line by line. A `cd` moves every later line, as it does in the one shell a step runs; `cd
 * dir && command` moves the rest of the line with it, and `(cd dir && command)` only that command.
 */
function stepCommands(
	script: string,
	start: { directory: string; matrixKeys: string[] },
	context: Context,
): Array<{ run: string; directory: string; matrixKeys: string[]; unresolved: boolean }> {
	const commands: Array<{ run: string; directory: string; matrixKeys: string[]; unresolved: boolean }> = [];
	let place: Place = start;
	const pushed: Place[] = [];
	const blocks: Block[] = [];
	for (const raw of scriptLines(script)) {
		if (!readsAsCommand(raw, blocks)) continue;
		const filled = fill(raw, context);
		// `if [ -f requirements.txt ]; then pip install -r requirements.txt; fi` on one line runs its first branch.
		let line =
			filled.text.match(/^if\s.+?;\s*then\s+(.+?)(?:\s*;\s*(?:else|elif)\b.*?)?\s*;?\s*fi$/u)?.[1] ?? filled.text;
		const subshell = line.match(/^\((.*)\)$/u)?.[1];
		if (subshell !== undefined) line = subshell.trim();
		let here: Place = place;
		for (;;) {
			// A guard such as `[ -f package.json ] &&` decides whether the rest runs, not what it runs.
			const guard = line.match(/^(?:\[\[?\s[^\]]*\]\]?|test\s[^&|;]*)\s*&&\s*/u);
			const move = line.match(/^(cd|pushd)(?:\s+("[^"]*"|'[^']*'|[^\s;&|]+))?\s*(?:(?:&&|;)\s*|$)/u);
			const back = line.match(/^popd\b\s*(?:(?:&&|;)\s*|$)/u);
			if (guard) {
				line = line.slice(guard[0].length);
			} else if (move) {
				if (move[1] === "pushd") pushed.push(here);
				here = {
					directory: here.directory === undefined ? undefined : moveTo(here.directory, move[2]),
					matrixKeys: [...here.matrixKeys, ...filled.matrixKeys],
				};
				line = line.slice(move[0].length);
			} else if (back) {
				here = pushed.pop() ?? start;
				line = line.slice(back[0].length);
			} else {
				break;
			}
		}
		if (subshell === undefined) place = here;
		const first = line.split(/\s+/u)[0] ?? "";
		if (!line || here.directory === undefined || NOISE.has(first) || /^[A-Za-z_]\w*=\S*$/u.test(line)) continue;
		commands.push({
			run: line.replace(WORKSPACE, rootFrom(here.directory)),
			directory: here.directory,
			matrixKeys: [...new Set([...here.matrixKeys, ...filled.matrixKeys])],
			unresolved: filled.unresolved,
		});
	}
	return commands;
}

/** The way from a directory back to the repository root: `..` from `web`, `.` from the root. */
function rootFrom(directory: string): string {
	return directory === "."
		? "."
		: directory
				.split("/")
				.map(() => "..")
				.join("/");
}

/**
 * The script's lines, each one whole command: continued lines joined, and comments left out. A line that feeds a
 * here-document to its command is left out with the document, since the command without it is not what CI runs.
 */
function scriptLines(script: string): string[] {
	const lines: string[] = [];
	let pending = "";
	let heredoc: string | undefined;
	for (const raw of script.split("\n")) {
		if (heredoc !== undefined) {
			if (raw.trim() === heredoc) heredoc = undefined;
			continue;
		}
		const joined = `${pending}${raw.trim()}`;
		if (joined.endsWith("\\")) {
			pending = `${joined.slice(0, -1).trimEnd()} `;
			continue;
		}
		// A trailing comment is dropped only where no quote could hold a `#` that is not one.
		const line = (/["'`]/u.test(joined) ? joined : joined.replace(/(?:^|\s+)#.*$/u, "")).trimEnd();
		// The shell reads a line that ends in `&&`, `||` or `|` on into the next, past blank lines and comments.
		if (/(?:&&|\|\|?)$/u.test(line)) {
			pending = `${line} `;
			continue;
		}
		pending = "";
		if (!line) continue;
		heredoc = line.match(/(?<!<)<<-?\s*(["']?)([A-Za-z_]\w*)\1/u)?.[2];
		if (heredoc === undefined) lines.push(line);
	}
	return lines;
}

/** Where `cd target` goes from `base`, relative to the repository root, or undefined when it leaves the repository. */
function moveTo(base: string, target: string | undefined): string | undefined {
	// `cd` alone goes home.
	if (target === undefined) return undefined;
	let from = base;
	let path = target.replace(/^(["'])(.*)\1$/u, "$2");
	const workspace = path.match(/^\$\{?GITHUB_WORKSPACE\}?(?=\/|$)/u);
	if (workspace) {
		from = ".";
		path = `.${path.slice(workspace[0].length)}`;
	}
	if (path.includes("$") || path.startsWith("~") || path.startsWith("/") || path === "-") return undefined;
	const normal = posix.normalize(posix.join(from, path)).replace(/\/+$/u, "") || ".";
	return normal === ".." || normal.startsWith("../") ? undefined : normal;
}

function runDefaults(defaults: unknown): { shell?: string; workingDirectory?: string } {
	const run = isRecord(defaults) && isRecord(defaults.run) ? defaults.run : {};
	const shell = stringValue(run.shell);
	const workingDirectory = stringValue(run["working-directory"]);
	return { ...(shell ? { shell } : {}), ...(workingDirectory ? { workingDirectory } : {}) };
}

function stringRecord(value: unknown): Record<string, string> {
	return isRecord(value)
		? Object.fromEntries(
				Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
			)
		: {};
}

function stringValue(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
