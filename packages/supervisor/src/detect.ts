import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import {
	BLUEPRINT_VERSION,
	type Blueprint,
	BROWSER_JUNIT_PATH,
	composeStartCommand,
	DEFAULT_JUNIT_PATH,
	DEFAULT_SCOPE_ALLOW,
	DEFAULT_SCOPE_DENY,
	JUNIT_DIR,
	PACKAGE_MANAGERS,
	type PackageManager,
} from "./blueprint.js";
import { readWorkflowCommands, type WorkflowCommand, type WorkflowOrigin } from "./github-actions.js";

/** `browser` is a browser suite under Relay's profile (D-51); it runs as a test command, after the other tests. */
export type CommandKind = "setup" | "test" | "browser" | "lint" | "typecheck" | "build";

export const COMMAND_KINDS: readonly CommandKind[] = ["setup", "test", "browser", "lint", "typecheck", "build"];

/** The names Playwright looks for its configuration under. */
export const PLAYWRIGHT_CONFIGS: readonly string[] = [
	"playwright.config.ts",
	"playwright.config.mts",
	"playwright.config.js",
	"playwright.config.mjs",
	"playwright.config.cjs",
];

/** The names Cypress looks for its configuration under, the last from before Cypress 10. */
const CYPRESS_CONFIGS: readonly string[] = [
	"cypress.config.ts",
	"cypress.config.mts",
	"cypress.config.cts",
	"cypress.config.js",
	"cypress.config.mjs",
	"cypress.config.cjs",
	"cypress.json",
];

/**
 * How sure detection is that a command is the one the team runs:
 * - `high` when the repository names it: a script, a target, a lockfile's install, or the toolchain's own command for
 *   its manifest (`go test` for go.mod);
 * - `medium` when it is inferred from a tool's configuration or a dependency, or read from a CI step;
 * - `low` when only a folder suggests it.
 *
 * A CI step that runs the same command raises it one step (D-64). It never changes which command is the default.
 */
export type Confidence = "high" | "medium" | "low";

export interface DetectedCommand {
	kind: CommandKind;
	command: string;
	/** The file the command came from, as the blueprint's header names it, so a reader can judge it. */
	source: string;
	/** Exactly where: `package.json scripts.test`, `Makefile target test`, `.github/workflows/ci.yml job test`. */
	origin: string;
	confidence: Confidence;
	/** The CI jobs that run this command too, which is what raised its confidence. */
	confirmedBy?: string[];
	/** For a command read from a GitHub Actions workflow: the job, step, directory and matrix value it came from. */
	workflow?: WorkflowOrigin;
	/** The same command asked to write JUnit output as well, and where that goes (D-45). */
	junit?: { command: string; path: string };
	/**
	 * Why the model proposed the command, in its words (REPO-05). Only a proposal has one, and its `source` and `origin`
	 * are MODEL_ORIGIN: no file names it.
	 */
	because?: string;
	/** The command that failed, which the model proposed this one in place of. */
	fixes?: string;
}

/** The source and origin of a command the model proposed rather than one the repository's files name (REPO-05). */
export const MODEL_ORIGIN = "model";

/** A browser test configuration in the repository, whether or not a detected command runs it. */
export interface BrowserTestConfig {
	runner: "Playwright" | "Cypress";
	config: string;
}

/** A command that runs a browser suite its own way, recorded in the blueprint's `browser_tests` (D-64). */
export interface BrowserTestCommand {
	runner: BrowserTestConfig["runner"];
	command: string;
	/** Where it came from: `package.json scripts.e2e`, or the configuration file its runner reads. */
	origin: string;
}

/** A service a compose file at the repository's root declares, and that file (REPO-08). */
export interface DetectedService {
	name: string;
	file: string;
}

/**
 * What detection read. `runtime`, the package manager, the commands, the browser test commands, `services` and
 * `secrets` reach the blueprint (D-64); the rest, such as Dockerfiles, is for display.
 */
export interface ProjectDetection {
	stack: string[];
	runtime?: string;
	/** The file the runtime was read from. */
	runtimeSource?: string;
	/** The package manager of the first stack found, and the file that says so. */
	packageManager?: { name: string; source: string };
	/** The test runner of the first stack that has one: `vitest`, `pytest`, `go test`. */
	testFramework?: string;
	/** Candidates in priority order; the first of each kind is the default. */
	candidates: DetectedCommand[];
	/** The Makefile, justfile and Taskfile whose targets became candidates. */
	taskRunners: string[];
	/** Each becomes a service the blueprint starts with `docker compose -f <file> up -d <name>` (REPO-08). */
	services: DetectedService[];
	/** Container files at the repository root. Named only; nothing builds them. */
	dockerfiles: string[];
	browserTests: BrowserTestConfig[];
	/** The commands that run those suites. Never gates on their own: only a command also under `test` is one. */
	browserCommands: BrowserTestCommand[];
	secrets: string[];
	/** The CI workflow files a command was read from or confirmed by. */
	ci: string[];
	notes: string[];
}

/** Reads the project's own files to propose how to set it up and verify it. Never runs anything. */
export async function detectProject(dir: string): Promise<ProjectDetection> {
	const detection: ProjectDetection = {
		stack: [],
		candidates: [],
		taskRunners: [],
		services: [],
		dockerfiles: [],
		browserTests: [],
		browserCommands: [],
		secrets: [],
		ci: [],
		notes: [],
	};
	const files = await readdir(dir).catch(() => [] as string[]);
	// D-64: manifests first, CI last. Within the manifests, the Makefile leads, as it always has; a justfile or Taskfile
	// comes after the language manifests, because `just` and `task` are seldom installed where `make` is, and a runner
	// that is missing would cost the project a gate the manifest's own command would have kept.
	await detectMakefile(dir, detection);
	await detectNode(dir, detection);
	await detectPython(dir, files, detection);
	await detectGo(dir, detection);
	await detectRust(dir, detection);
	await detectRuby(dir, files, detection);
	await detectDotnet(dir, detection);
	await detectTaskRunners(dir, files, detection);
	await detectCi(dir, detection);
	detection.services = await detectServices(dir, files);
	// `Dockerfile.dockerignore` is the ignore file Docker reads for that Dockerfile, not a Dockerfile.
	detection.dockerfiles = files
		.filter((name) => /^(?:Dockerfile|Containerfile)(?:\.[\w.-]+)?$|^[\w.-]+\.[Dd]ockerfile$/u.test(name))
		.filter((name) => !/\.(?:docker|container)ignore$/u.test(name))
		.sort();
	detection.browserTests = [
		...PLAYWRIGHT_CONFIGS.filter((name) => files.includes(name)).map((config) => ({
			runner: "Playwright" as const,
			config,
		})),
		...CYPRESS_CONFIGS.filter((name) => files.includes(name)).map((config) => ({
			runner: "Cypress" as const,
			config,
		})),
	];
	addRunnerCommands(detection);
	detection.secrets = await detectSecrets(dir);
	return detection;
}

/** How each Node package manager runs a tool the project installed, as `relay test browser init` runs Playwright. */
const NODE_EXEC: Readonly<Record<string, string>> = {
	npm: "npx",
	pnpm: "pnpm exec",
	yarn: "yarn exec",
	bun: "bunx",
};

/**
 * A browser suite whose configuration is there but that no script runs is recorded with its runner's own command, run
 * the way the project's package manager runs a tool. It is recorded only, never tried, so a runner that is missing
 * costs nothing.
 */
function addRunnerCommands(detection: ProjectDetection): void {
	const exec = NODE_EXEC[detection.packageManager?.name ?? "npm"] ?? "npx";
	for (const config of detection.browserTests) {
		if (detection.browserCommands.some((found) => found.runner === config.runner)) continue;
		const command = `${exec} ${config.runner === "Playwright" ? "playwright test" : "cypress run"}`;
		detection.browserCommands.push({ runner: config.runner, command, origin: config.config });
	}
}

export function defaultCommands(detection: ProjectDetection): Partial<Record<CommandKind, DetectedCommand>> {
	const chosen: Partial<Record<CommandKind, DetectedCommand>> = {};
	for (const candidate of detection.candidates) {
		chosen[candidate.kind] ??= candidate;
	}
	return chosen;
}

/**
 * A blueprint from the default commands. Setup becomes `initialize`, and a type check joins `lint`, since both are
 * static checks and the blueprint has no field of its own for it. Nothing here has been run yet.
 */
export function proposeBlueprint(detection: ProjectDetection): Blueprint {
	const chosen = defaultCommands(detection);
	const junit: Record<string, string> = {};
	const commands = (...kinds: CommandKind[]) =>
		kinds.flatMap((kind) => {
			const command = chosen[kind];
			if (command?.junit) {
				junit[command.junit.command] = command.junit.path;
				return [command.junit.command];
			}
			return command ? [command.command] : [];
		});
	const packageManager = blueprintPackageManager(detection.packageManager?.name);
	return {
		version: BLUEPRINT_VERSION,
		...(detection.runtime ? { runtime: detection.runtime } : {}),
		...(packageManager ? { packageManager } : {}),
		initialize: commands("setup"),
		maintenance: [],
		test: commands("test", "browser"),
		lint: commands("lint", "typecheck"),
		build: commands("build"),
		browserTests: [...new Set(detection.browserCommands.map((found) => found.command))],
		services: detection.services.map((service) => ({
			name: service.name,
			start: composeStartCommand(service.name, service.file),
		})),
		secrets: [...detection.secrets],
		scope: { allow: [...DEFAULT_SCOPE_ALLOW], deny: [...DEFAULT_SCOPE_DENY] },
		junit,
	};
}

/** The blueprint's name for the package manager detection found: Go's module system is `go`. */
export function blueprintPackageManager(name: string | undefined): PackageManager | undefined {
	const spelled = name === "go modules" ? "go" : name;
	return PACKAGE_MANAGERS.find((manager) => manager === spelled);
}

/** The files the default commands came from, in the order they were chosen. A model's proposal came from no file. */
export function detectionSources(detection: ProjectDetection): string[] {
	return [
		...new Set(
			Object.values(defaultCommands(detection)).flatMap((command) =>
				command && command.origin !== MODEL_ORIGIN ? [command.source] : [],
			),
		),
	];
}

const RUNTIME_NAMES: Record<string, string> = {
	node: "Node",
	python: "Python",
	go: "Go",
	rust: "Rust",
	ruby: "Ruby",
	dotnet: ".NET",
};

/**
 * One line naming what detection found, for the log where a blueprint is prepared, so a person can see what the
 * commands about to be tried were read from: `Node 22 (.nvmrc), pnpm (pnpm-lock.yaml), vitest; CI: ci.yml`.
 */
export function describeDetection(detection: ProjectDetection): string {
	const found: string[] = [];
	if (detection.runtime) {
		const [name = "", ...version] = detection.runtime.split(" ");
		const label = [RUNTIME_NAMES[name] ?? name, ...version].join(" ");
		found.push(detection.runtimeSource ? `${label} (${detection.runtimeSource})` : label);
	}
	const manager = detection.packageManager;
	if (manager) {
		// go.mod names both the Go version and the module system; saying the file twice adds nothing.
		found.push(manager.source === detection.runtimeSource ? manager.name : `${manager.name} (${manager.source})`);
	}
	if (detection.testFramework) {
		found.push(detection.testFramework);
	}
	found.push(...detection.taskRunners);
	found.push(...detection.browserTests.map((browser) => `${browser.runner} (${browser.config})`));
	found.push(...detection.dockerfiles);
	const groups = found.length > 0 ? [found.join(", ")] : [];
	if (detection.services.length > 0) {
		groups.push(`services: ${detection.services.map((service) => service.name).join(", ")}`);
	}
	if (detection.ci.length > 0) {
		groups.push(`CI: ${detection.ci.map((file) => file.split("/").at(-1)).join(", ")}`);
	}
	return groups.length > 0 ? groups.join("; ") : "nothing recognised";
}

function add(
	detection: ProjectDetection,
	kind: CommandKind,
	command: string,
	from: { source: string; origin?: string; confidence: Confidence; workflow?: WorkflowOrigin },
	junit?: DetectedCommand["junit"],
): void {
	if (!detection.candidates.some((candidate) => candidate.kind === kind && candidate.command === command)) {
		detection.candidates.push({
			kind,
			command,
			source: from.source,
			origin: from.origin ?? from.source,
			confidence: from.confidence,
			...(from.workflow ? { workflow: from.workflow } : {}),
			...(junit ? { junit } : {}),
		});
	}
}

/** The first runtime found wins, as the stacks are read in priority order. */
function setRuntime(detection: ProjectDetection, found: { runtime: string; source: string } | undefined): void {
	if (found && !detection.runtime) {
		detection.runtime = found.runtime;
		detection.runtimeSource = found.source;
	}
}

/** `.tool-versions`, read by asdf and mise: each line names a tool, then its versions, the first being the one in use. */
async function toolVersion(dir: string, ...tools: string[]): Promise<string | undefined> {
	const text = await readText(join(dir, ".tool-versions"));
	for (const line of text?.split("\n") ?? []) {
		const [tool, version] = line.replace(/#.*/u, "").trim().split(/\s+/u);
		if (tool && version && tools.includes(tool)) {
			return version;
		}
	}
	return undefined;
}

/** The target names a Makefile, justfile or Taskfile uses for each kind of command. */
const TARGETS: Array<[CommandKind, string[]]> = [
	["setup", ["install", "setup", "deps", "bootstrap"]],
	["test", ["test", "tests", "check"]],
	["lint", ["lint"]],
	["typecheck", ["typecheck", "type-check"]],
	["build", ["build"]],
];

function addTargets(
	detection: ProjectDetection,
	targets: ReadonlySet<string>,
	file: string,
	run: (target: string) => string,
): void {
	let used = false;
	for (const [kind, names] of TARGETS) {
		const target = names.find((name) => targets.has(name));
		if (target) {
			add(detection, kind, run(target), { source: file, origin: `${file} target ${target}`, confidence: "high" });
			used = true;
		}
	}
	if (used) {
		detection.taskRunners.push(file);
	}
}

async function detectMakefile(dir: string, detection: ProjectDetection): Promise<void> {
	const makefile = await readText(join(dir, "Makefile"));
	if (!makefile) return;
	const targets = new Set([...makefile.matchAll(/^([A-Za-z0-9_.-]+)\s*:(?!=)/gm)].map((match) => match[1]));
	addTargets(detection, targets, "Makefile", (target) => `make ${target}`);
}

const TASKFILES: readonly string[] = [
	"Taskfile.yml",
	"taskfile.yml",
	"Taskfile.yaml",
	"taskfile.yaml",
	"Taskfile.dist.yml",
	"taskfile.dist.yml",
	"Taskfile.dist.yaml",
	"taskfile.dist.yaml",
];

async function detectTaskRunners(dir: string, files: string[], detection: ProjectDetection): Promise<void> {
	const justfile = ["justfile", "Justfile", ".justfile", "JUSTFILE"].find((name) => files.includes(name));
	const text = justfile ? ((await readText(join(dir, justfile))) ?? "") : "";
	if (justfile && text) {
		// A recipe starts a line with its name, its parameters, then a colon; `name := value` is a variable.
		const names = new Set(
			[...text.matchAll(/^@?([A-Za-z_][A-Za-z0-9_-]*)\b[^:\n]*:(?!=)/gmu)].map((match) => match[1]),
		);
		addTargets(detection, names, justfile, (recipe) => `just ${recipe}`);
	}
	const taskfile = TASKFILES.find((name) => files.includes(name));
	if (!taskfile) return;
	let parsed: unknown;
	try {
		parsed = parseYaml((await readText(join(dir, taskfile))) ?? "");
	} catch {
		return;
	}
	const tasks = isRecord(parsed) && isRecord(parsed.tasks) ? Object.entries(parsed.tasks) : [];
	// An internal task cannot be called from the command line.
	const names = new Set(tasks.filter(([, task]) => !(isRecord(task) && task.internal === true)).map(([name]) => name));
	addTargets(detection, names, taskfile, (task) => `task ${task}`);
}

/** Script names that stand for each kind of check, in package.json and in pdm or hatch scripts. */
const SCRIPT_KINDS: Array<[CommandKind, string[]]> = [
	["lint", ["lint"]],
	["typecheck", ["typecheck", "type-check", "check-types", "tsc"]],
	["build", ["build"]],
];

/** How to name the test runner a package.json test script calls. */
const NODE_TEST_RUNNERS: Array<[string, RegExp]> = [
	["vitest", /\bvitest\b/u],
	["jest", /\bjest\b/u],
	["node:test", /\bnode\b[^|;&]*\s--test\b/u],
	["mocha", /\bmocha\b/u],
	["ava", /\bava\b/u],
	["playwright", /\bplaywright\s+test\b/u],
	["bun test", /\bbun\s+test\b/u],
];

async function detectNode(dir: string, detection: ProjectDetection): Promise<void> {
	const pkg = await readJson(join(dir, "package.json"));
	if (!pkg) return;
	const manager = nodePackageManager(dir);
	detection.stack.push(`Node (${manager.name})`);
	setRuntime(detection, await nodeRuntime(dir, pkg));
	detection.packageManager ??= { name: manager.name, source: manager.lockfile ?? "package.json" };
	add(detection, "setup", manager.install, {
		source: manager.lockfile ?? "package.json",
		confidence: manager.lockfile ? "high" : "medium",
	});

	const scripts = isRecord(pkg.scripts) ? pkg.scripts : {};
	const script = (name: string) => (typeof scripts[name] === "string" ? name : undefined);
	const fromScript = (name: string) => ({
		source: "package.json scripts",
		origin: `package.json scripts.${name}`,
		confidence: "high" as const,
	});
	const test = script("test");
	if (test && !/no test specified/.test(String(scripts.test))) {
		const command = `${manager.name} run test`;
		add(detection, "test", command, fromScript("test"), nodeJunit(manager.name, String(scripts.test), command));
		detection.testFramework ??= NODE_TEST_RUNNERS.find(([, pattern]) => pattern.test(String(scripts.test)))?.[0];
	}
	// D-51: a browser suite set up by `relay test browser init` writes its own JUnit file.
	if (script("test:browser") && PLAYWRIGHT_CONFIGS.some((name) => existsSync(join(dir, name)))) {
		const command = `${manager.name} run test:browser`;
		add(detection, "browser", command, fromScript("test:browser"), { command, path: BROWSER_JUNIT_PATH });
	}
	for (const [kind, names] of SCRIPT_KINDS) {
		const name = names.map(script).find(Boolean);
		if (name) add(detection, kind, `${manager.name} run ${name}`, fromScript(name));
	}
	// D-64: every script that runs Playwright or Cypress is a browser test command, recorded whether or not it is a gate.
	for (const [name, body] of Object.entries(scripts)) {
		const suite = typeof body === "string" ? body.match(BROWSER_SUITE)?.[0] : undefined;
		const command = `${manager.name} run ${name}`;
		if (suite && !detection.browserCommands.some((found) => found.command === command)) {
			detection.browserCommands.push({
				runner: suite.startsWith("playwright") ? "Playwright" : "Cypress",
				command,
				origin: `package.json scripts.${name}`,
			});
		}
	}
	if (pkg.workspaces || existsSync(join(dir, "pnpm-workspace.yaml"))) {
		detection.notes.push("Workspaces detected; commands run from the repository root.");
	}
}

/**
 * The test script's command asked to write JUnit output as well, for runners that take reporters this way (D-45). Node's
 * test runner ignores reporter flags placed after its file pattern, so they go in NODE_OPTIONS, which reaches it
 * through the package manager.
 */
function nodeJunit(manager: string, script: string, command: string): DetectedCommand["junit"] {
	if (/\bnode\b[^|;&]*\s--test\b/u.test(script)) {
		const reporters = `--test-reporter=spec --test-reporter-destination=stdout --test-reporter=junit --test-reporter-destination=${DEFAULT_JUNIT_PATH}`;
		return { command: `mkdir -p ${JUNIT_DIR} && NODE_OPTIONS="${reporters}" ${command}`, path: DEFAULT_JUNIT_PATH };
	}
	if (/\bvitest\b/u.test(script)) {
		// npm passes arguments to a script only after `--`; the other managers pass them straight through.
		const separator = manager === "npm" ? " --" : "";
		return {
			command: `${command}${separator} --reporter=default --reporter=junit --outputFile.junit=${DEFAULT_JUNIT_PATH}`,
			path: DEFAULT_JUNIT_PATH,
		};
	}
	return undefined;
}

/**
 * The repository's own command inside one setup wrapped to write JUnit (first-run fixes, 30 Oct 2026): what a person
 * reads in a receipt, `npm run test` rather than `mkdir -p .relay/junit && NODE_OPTIONS="…" npm run test`. The
 * inverse of the wrapping above and of pytest's `--junitxml`; any other command is returned as it is.
 */
export function ownCommand(command: string): string {
	const node = /^mkdir -p \S+ && NODE_OPTIONS="[^"]*--test-reporter=junit[^"]*" (.+)$/u.exec(command);
	if (node?.[1]) return node[1];
	const vitest = /^(.+?)(?: --)? --reporter=default --reporter=junit --outputFile\.junit=\S+$/u.exec(command);
	if (vitest?.[1]) return vitest[1];
	const pytest = /^(.+?) --junitxml=\S+$/u.exec(command);
	if (pytest?.[1]) return pytest[1];
	return command;
}

function nodePackageManager(dir: string): { name: string; install: string; lockfile?: string } {
	if (existsSync(join(dir, "pnpm-lock.yaml"))) {
		return { name: "pnpm", install: "pnpm install --frozen-lockfile", lockfile: "pnpm-lock.yaml" };
	}
	if (existsSync(join(dir, "bun.lock")) || existsSync(join(dir, "bun.lockb"))) {
		return { name: "bun", install: "bun install --frozen-lockfile", lockfile: "bun.lock" };
	}
	if (existsSync(join(dir, "yarn.lock"))) {
		const berry = existsSync(join(dir, ".yarnrc.yml"));
		return {
			name: "yarn",
			install: berry ? "yarn install --immutable" : "yarn install --frozen-lockfile",
			lockfile: "yarn.lock",
		};
	}
	if (existsSync(join(dir, "package-lock.json"))) {
		return { name: "npm", install: "npm ci", lockfile: "package-lock.json" };
	}
	return { name: "npm", install: "npm install" };
}

async function nodeRuntime(
	dir: string,
	pkg: Record<string, unknown>,
): Promise<{ runtime: string; source: string } | undefined> {
	for (const file of [".nvmrc", ".node-version"]) {
		const version = (await readText(join(dir, file)))?.trim();
		if (version) return { runtime: `node ${version.replace(/^v/, "")}`, source: file };
	}
	const pinned = await toolVersion(dir, "nodejs", "node");
	if (pinned) return { runtime: `node ${pinned.replace(/^v/, "")}`, source: ".tool-versions" };
	const engines = isRecord(pkg.engines) ? pkg.engines : undefined;
	return typeof engines?.node === "string"
		? { runtime: `node ${engines.node}`, source: "package.json engines" }
		: undefined;
}

/** Requirement files for development and tests, which a test run needs beside requirements.txt. */
const DEV_REQUIREMENTS = /^(?:requirements[-_](?:dev|test|tests|ci)|(?:dev|test)[-_]requirements)\.txt$/u;

async function detectPython(dir: string, files: string[], detection: ProjectDetection): Promise<void> {
	const pyproject = (await readText(join(dir, "pyproject.toml"))) ?? "";
	const pipfile = (await readText(join(dir, "Pipfile"))) ?? "";
	const requirements: Array<[string, string]> = [];
	for (const file of ["requirements.txt", ...files.filter((name) => DEV_REQUIREMENTS.test(name)).sort()]) {
		const text = await readText(join(dir, file));
		if (text) requirements.push([file, text]);
	}
	const setupPy = existsSync(join(dir, "setup.py"));
	// 20 Nov 2026: a project of plain Python files and unittest tests (`test_calc.py`, its README saying "python3 -m
	// unittest") has no manifest; setup found no proof command, ran no tests, and said there were no failing ones.
	const unittest = await unittestOrigin(dir, files);
	// 24 Nov 2026: a customer's `test_calc.py` of plain `def test_add(): assert ...` functions got `python3 -m unittest`,
	// which finds no tests in it, prints "Ran 0 tests ... OK" and exits 0. Setup said main was green and a task was
	// "proven" while two tests failed. Tests written for pytest are run with pytest.
	const pytestStyle = await pytestStyleOrigin(dir, files);
	if (!pyproject && !pipfile && requirements.length === 0 && !setupPy) {
		if (pytestStyle) {
			detection.stack.push("Python");
			add(
				detection,
				"test",
				"python3 -m pytest",
				{ source: "pytest-style tests", origin: pytestStyle, confidence: "medium" },
				{ command: `python3 -m pytest --junitxml=${DEFAULT_JUNIT_PATH}`, path: DEFAULT_JUNIT_PATH },
			);
			detection.testFramework ??= "pytest";
			return;
		}
		if (!unittest) return;
		detection.stack.push("Python");
		add(detection, "test", "python3 -m unittest", { source: "unittest", origin: unittest, confidence: "medium" });
		detection.testFramework ??= "unittest";
		return;
	}

	// The manager is the one whose lockfile is present, in this order; without one, requirements files, then pip. A
	// Pipfile without its lock decides only when nothing else says how to install: pip has always installed a
	// pyproject, a setup.py or a requirements file, and a Pipfile left beside them should not change that.
	let manager: { name: string; setup: string; source: string; origin?: string; locked: boolean; runner: string };
	if (existsSync(join(dir, "uv.lock"))) {
		manager = { name: "uv", setup: "uv sync", source: "uv.lock", locked: true, runner: "uv run " };
	} else if (existsSync(join(dir, "poetry.lock"))) {
		manager = { name: "poetry", setup: "poetry install", source: "poetry.lock", locked: true, runner: "poetry run " };
	} else if (existsSync(join(dir, "pdm.lock"))) {
		manager = { name: "pdm", setup: "pdm install", source: "pdm.lock", locked: true, runner: "pdm run " };
	} else if (
		existsSync(join(dir, "Pipfile.lock")) ||
		(pipfile && requirements.length === 0 && !pyproject && !setupPy)
	) {
		const locked = existsSync(join(dir, "Pipfile.lock"));
		manager = {
			name: "pipenv",
			setup: locked ? "pipenv sync --dev" : "pipenv install --dev",
			source: locked ? "Pipfile.lock" : "Pipfile",
			locked,
			runner: "pipenv run ",
		};
	} else if (requirements.length > 0) {
		manager = {
			name: "pip",
			setup: `python -m pip install ${requirements.map(([file]) => `-r ${file}`).join(" ")}`,
			source: requirements[0]?.[0] ?? "requirements.txt",
			locked: false,
			runner: "python -m ",
		};
	} else {
		manager = {
			name: "pip",
			setup: "python -m pip install -e .",
			// The blueprint's header has always named pyproject.toml here, setup.py or not.
			source: "pyproject.toml",
			origin: pyproject ? "pyproject.toml" : "setup.py",
			locked: false,
			runner: "python -m ",
		};
	}
	detection.stack.push(`Python (${manager.name})`);
	detection.packageManager ??= { name: manager.name, source: manager.origin ?? manager.source };
	add(detection, "setup", manager.setup, {
		source: manager.source,
		origin: manager.origin,
		confidence: manager.locked ? "high" : "medium",
	});
	setRuntime(detection, await pythonRuntime(dir, pyproject, pipfile));
	const runner = manager.runner;

	const setupCfg = (await readText(join(dir, "setup.cfg"))) ?? "";
	const tox = (await readText(join(dir, "tox.ini"))) ?? "";
	const pytest =
		pytestOrigin(dir, pyproject, pipfile, requirements, setupCfg, tox) ??
		(pytestStyle ? { origin: pytestStyle, confidence: "medium" as Confidence } : undefined);
	if (pytest) {
		add(
			detection,
			"test",
			`${runner}pytest`,
			{ source: "pytest", origin: pytest.origin, confidence: pytest.confidence },
			{ command: `${runner}pytest --junitxml=${DEFAULT_JUNIT_PATH}`, path: DEFAULT_JUNIT_PATH },
		);
		detection.testFramework ??= "pytest";
	} else if (unittest) {
		// No pytest anywhere, and tests unittest finds on its own: the standard library's runner, in the project's env.
		add(detection, "test", `${manager.name === "pip" ? "python -m " : `${runner}python -m `}unittest`, {
			source: "unittest",
			origin: unittest,
			confidence: "medium",
		});
		detection.testFramework ??= "unittest";
	}
	const ruff = /\[tool\.ruff/.test(pyproject)
		? "pyproject.toml [tool.ruff]"
		: ["ruff.toml", ".ruff.toml"].find((file) => existsSync(join(dir, file)));
	if (ruff) {
		add(detection, "lint", `${runner}ruff check .`, { source: "ruff config", origin: ruff, confidence: "medium" });
	}
	const mypy = /\[tool\.mypy/.test(pyproject)
		? "pyproject.toml [tool.mypy]"
		: (["mypy.ini", ".mypy.ini"].find((file) => existsSync(join(dir, file))) ??
			(/^\s*\[mypy\]/mu.test(setupCfg) ? "setup.cfg [mypy]" : undefined));
	if (mypy) {
		add(detection, "typecheck", `${runner}mypy .`, { source: "mypy config", origin: mypy, confidence: "medium" });
	}
	const pyright = /\[tool\.pyright\]/.test(pyproject)
		? "pyproject.toml [tool.pyright]"
		: existsSync(join(dir, "pyrightconfig.json"))
			? "pyrightconfig.json"
			: undefined;
	if (pyright) {
		add(detection, "typecheck", `${runner}pyright`, {
			source: "pyright config",
			origin: pyright,
			confidence: "medium",
		});
	}

	// pdm and hatch scripts come after the tools above and fill only their gaps, as a justfile's recipes do. The pytest
	// command above writes JUnit output (D-45), which a script is not asked to do. And the pip install above does not
	// install hatch, so a hatch script ranked first would fail wherever hatch is missing, and verification drops a
	// failing command rather than trying the next one.
	const scripts =
		manager.name === "pdm"
			? { table: "tool.pdm.scripts", run: "pdm run" }
			: manager.name === "pip" && requirements.length === 0
				? { table: "tool.hatch.envs.default.scripts", run: "hatch run" }
				: undefined;
	if (scripts) {
		const names = tomlTableKeys(pyproject, scripts.table);
		for (const [kind, candidates] of [["test", ["test"]], ...SCRIPT_KINDS] as Array<[CommandKind, string[]]>) {
			const name = candidates.find((candidate) => names.has(candidate));
			if (name) {
				add(detection, kind, `${scripts.run} ${name}`, {
					source: `pyproject.toml [${scripts.table}]`,
					origin: `pyproject.toml [${scripts.table}] ${name}`,
					confidence: "high",
				});
			}
		}
	}
}

/**
 * Where `python -m unittest` would find tests with no arguments (its own discovery: `test*.py` files at the top, or in a
 * `tests` or `test` package beside them): the first such file, as the origin; undefined when it would find none.
 */
async function unittestOrigin(dir: string, files: readonly string[]): Promise<string | undefined> {
	const isTest = (name: string) => /^test.*\.py$/u.test(name);
	const top = files.filter(isTest).sort()[0];
	if (top) return top;
	for (const folder of ["tests", "test"]) {
		if (!files.includes(folder)) continue;
		const inside = await readdir(join(dir, folder)).catch(() => [] as string[]);
		const first = inside.filter(isTest).sort()[0];
		if (inside.includes("__init__.py") && first) return `${folder}/${first}`;
	}
	return undefined;
}

/** At most this many test files are read to tell how the tests are written. */
const MAX_STYLE_FILES = 40;

/**
 * The first test file written for pytest (24 Nov 2026): a module-level `def test_...` function or an `import pytest`.
 * unittest finds neither, and a run of it there says "Ran 0 tests" and passes. pytest runs unittest's TestCase classes
 * too, so one such file is enough to choose it. Looks where pytest does by default: `test_*.py` and `*_test.py` at the
 * top, and in a `tests` or `test` folder, package or not. Undefined when no test file is written that way.
 */
async function pytestStyleOrigin(dir: string, files: readonly string[]): Promise<string | undefined> {
	const isTest = (name: string) => /^(?:test_.*|.*_test)\.py$/u.test(name);
	const candidates = files.filter(isTest).sort();
	for (const folder of ["tests", "test"]) {
		if (!files.includes(folder)) continue;
		const inside = await readdir(join(dir, folder)).catch(() => [] as string[]);
		candidates.push(
			...inside
				.filter(isTest)
				.sort()
				.map((name) => `${folder}/${name}`),
		);
	}
	for (const file of candidates.slice(0, MAX_STYLE_FILES)) {
		const text = (await readText(join(dir, file))) ?? "";
		if (
			/^(?:async\s+)?def\s+test\w*\s*\(/mu.test(text) ||
			/^\s*(?:import\s+pytest|from\s+pytest\s+import)\b/mu.test(text)
		) {
			return file;
		}
	}
	return undefined;
}

/** Where pytest is named, from the most telling place to the least: its configuration, a dependency, a folder. */
function pytestOrigin(
	dir: string,
	pyproject: string,
	pipfile: string,
	requirements: Array<[string, string]>,
	setupCfg: string,
	tox: string,
): { origin: string; confidence: Confidence } | undefined {
	const configured = /^\s*\[tool\.pytest/mu.test(pyproject)
		? "pyproject.toml [tool.pytest.ini_options]"
		: existsSync(join(dir, "pytest.ini"))
			? "pytest.ini"
			: /^\s*\[pytest\]/mu.test(tox)
				? "tox.ini [pytest]"
				: /^\s*\[tool:pytest\]/mu.test(setupCfg)
					? "setup.cfg [tool:pytest]"
					: existsSync(join(dir, "conftest.py"))
						? "conftest.py"
						: undefined;
	const dependency = /pytest/.test(pyproject)
		? "pyproject.toml"
		: (requirements.find(([, text]) => /pytest/.test(text))?.[0] ?? (/pytest/.test(pipfile) ? "Pipfile" : undefined));
	const origin = configured ?? dependency;
	if (origin) return { origin, confidence: "medium" };
	const folder = ["tests", "test"].find((name) => existsSync(join(dir, name)));
	return folder ? { origin: `${folder}/ folder`, confidence: "low" } : undefined;
}

async function pythonRuntime(
	dir: string,
	pyproject: string,
	pipfile: string,
): Promise<{ runtime: string; source: string } | undefined> {
	const version = (await readText(join(dir, ".python-version")))?.trim();
	if (version) return { runtime: `python ${version}`, source: ".python-version" };
	const pinned = await toolVersion(dir, "python");
	if (pinned) return { runtime: `python ${pinned}`, source: ".tool-versions" };
	const requires = pyproject.match(/^\s*requires-python\s*=\s*["']([^"']+)["']/mu)?.[1]?.trim();
	if (requires) return { runtime: `python ${requires}`, source: "pyproject.toml requires-python" };
	const pipenv = pipfile.match(/^\s*python_(?:full_)?version\s*=\s*["']([^"']+)["']/mu)?.[1]?.trim();
	return pipenv ? { runtime: `python ${pipenv}`, source: "Pipfile" } : undefined;
}

/**
 * The keys of one TOML table, and the tables nested one level under it: enough to know which scripts a project names,
 * without a TOML parser.
 */
function tomlTableKeys(text: string, table: string): Set<string> {
	const keys = new Set<string>();
	const unquote = (key: string) => key.replace(/^["']|["']$/gu, "");
	let inside = false;
	for (const line of text.split("\n")) {
		// A header holds a dotted name and nothing else, which tells it from a line of an array such as `["a", "b"],`.
		const header = line.match(/^\s*\[{1,2}\s*([\w."':-]+)\s*\]{1,2}\s*(?:#.*)?$/u)?.[1];
		if (header !== undefined) {
			inside = header === table;
			if (header.startsWith(`${table}.`)) {
				keys.add(unquote(header.slice(table.length + 1).split(".")[0] ?? ""));
			}
			continue;
		}
		const key = inside ? line.match(/^\s*("[^"]+"|'[^']+'|[A-Za-z0-9_-]+)\s*[=.]/u)?.[1] : undefined;
		if (key) keys.add(unquote(key));
	}
	return keys;
}

async function detectGo(dir: string, detection: ProjectDetection): Promise<void> {
	const gomod = await readText(join(dir, "go.mod"));
	if (!gomod) return;
	detection.stack.push("Go");
	const version = gomod.match(/^go\s+(\S+)/m)?.[1];
	const pinned = version ? undefined : await toolVersion(dir, "golang", "go");
	setRuntime(
		detection,
		version
			? { runtime: `go ${version}`, source: "go.mod" }
			: pinned
				? { runtime: `go ${pinned}`, source: ".tool-versions" }
				: undefined,
	);
	detection.packageManager ??= { name: "go modules", source: existsSync(join(dir, "go.sum")) ? "go.sum" : "go.mod" };
	detection.testFramework ??= "go test";
	const toolchain = { source: "go.mod", confidence: "high" } as const;
	add(detection, "setup", "go mod download", toolchain);
	add(detection, "test", "go test ./...", toolchain);
	add(detection, "lint", "go vet ./...", toolchain);
	add(detection, "build", "go build ./...", toolchain);
}

async function detectRust(dir: string, detection: ProjectDetection): Promise<void> {
	if (!existsSync(join(dir, "Cargo.toml"))) return;
	detection.stack.push("Rust");
	setRuntime(detection, await rustRuntime(dir));
	detection.packageManager ??= {
		name: "cargo",
		source: existsSync(join(dir, "Cargo.lock")) ? "Cargo.lock" : "Cargo.toml",
	};
	detection.testFramework ??= "cargo test";
	const toolchain = { source: "Cargo.toml", confidence: "high" } as const;
	add(detection, "setup", "cargo fetch", toolchain);
	add(detection, "test", "cargo test", toolchain);
	add(detection, "typecheck", "cargo check --all-targets", toolchain);
	add(detection, "build", "cargo build", toolchain);
}

async function rustRuntime(dir: string): Promise<{ runtime: string; source: string } | undefined> {
	for (const file of ["rust-toolchain.toml", "rust-toolchain"]) {
		const text = await readText(join(dir, file));
		if (!text) continue;
		// The TOML form names a channel; the older plain form is the channel alone.
		const channel =
			text.match(/^\s*channel\s*=\s*["']([^"']+)["']/mu)?.[1] ??
			(text.includes("=") || text.includes("[") ? undefined : text.trim().split("\n")[0]?.trim());
		if (channel) return { runtime: `rust ${channel}`, source: file };
	}
	const pinned = await toolVersion(dir, "rust");
	return pinned ? { runtime: `rust ${pinned}`, source: ".tool-versions" } : undefined;
}

async function detectRuby(dir: string, files: string[], detection: ProjectDetection): Promise<void> {
	const gemfile = await readText(join(dir, "Gemfile"));
	if (!gemfile) return;
	const lockfile = (await readText(join(dir, "Gemfile.lock"))) ?? "";
	detection.stack.push("Ruby (bundler)");
	setRuntime(detection, await rubyRuntime(dir, gemfile));
	const source = lockfile ? "Gemfile.lock" : "Gemfile";
	detection.packageManager ??= { name: "bundler", source };
	add(detection, "setup", "bundle install", { source, confidence: lockfile ? "high" : "medium" });

	const rspec = files.includes(".rspec")
		? ".rspec"
		: /\brspec\b/u.test(gemfile)
			? "Gemfile"
			: /\brspec\b/u.test(lockfile)
				? "Gemfile.lock"
				: undefined;
	const rakefile = (await readText(join(dir, "Rakefile"))) ?? "";
	if (rspec) {
		add(detection, "test", "bundle exec rspec", { source, origin: rspec, confidence: "medium" });
		detection.testFramework ??= "rspec";
	} else if (/\bTestTask\b|\btask\s*\(?\s*(?::test\b|["']test["']|test:)/u.test(rakefile)) {
		add(detection, "test", "bundle exec rake test", { source, origin: "Rakefile test task", confidence: "medium" });
		detection.testFramework ??= "minitest";
	}
	if (files.includes(".rubocop.yml")) {
		add(detection, "lint", "bundle exec rubocop", { source, origin: ".rubocop.yml", confidence: "medium" });
	}
}

async function rubyRuntime(dir: string, gemfile: string): Promise<{ runtime: string; source: string } | undefined> {
	const version = (await readText(join(dir, ".ruby-version")))?.trim();
	if (version) return { runtime: `ruby ${version.replace(/^ruby-/u, "")}`, source: ".ruby-version" };
	const pinned = await toolVersion(dir, "ruby");
	if (pinned) return { runtime: `ruby ${pinned}`, source: ".tool-versions" };
	const declared = gemfile.match(/^\s*ruby\s+["']([^"']+)["']/mu)?.[1]?.trim();
	return declared ? { runtime: `ruby ${declared}`, source: "Gemfile" } : undefined;
}

/** global.json pins the .NET SDK. No commands come from it yet; the runtime is what the sandbox template keys on. */
async function detectDotnet(dir: string, detection: ProjectDetection): Promise<void> {
	const global = await readJson(join(dir, "global.json"));
	const sdk = global && isRecord(global.sdk) ? global.sdk : undefined;
	if (typeof sdk?.version === "string" && sdk.version.trim()) {
		setRuntime(detection, { runtime: `dotnet ${sdk.version.trim()}`, source: "global.json" });
	}
}

/** What a CI command is, by the tools it names. The first pattern that matches decides. */
const CI_PATTERNS: Array<[CommandKind, RegExp]> = [
	[
		"lint",
		/\b(lint|eslint|biome (?:check|lint|ci)|ruff|golangci-lint|clippy|flake8|pylint|rubocop|standardrb|stylelint|shellcheck)\b|\b(?:prettier|black|cargo fmt)\b[^|;&]*\s--check\b/u,
	],
	["typecheck", /\b(typecheck|type-check|tsc\b|mypy|pyright|svelte-check)\b/u],
	["test", /\b(test|tests|pytest|vitest|jest|go test|cargo test|nextest|tox|rspec|mocha|phpunit|unittest)\b/u],
	["build", /\bbuild\b/u],
];

/**
 * A browser suite runs under Relay's profile, from the `test:browser` script `relay test browser init` writes (D-51). A
 * CI step that runs Playwright or Cypress its own way is never a test command, or the blueprint could run it twice.
 */
const BROWSER_SUITE = /\b(?:playwright\s+test|cypress\s+run)\b/u;

/**
 * CI is what the team already runs, but its steps depend on CI-only context, so it is read last (D-64), and only the
 * jobs whose id or name says they check the code (§5.1). A step run from the repository root that runs a command a
 * manifest proposed confirms it, raising its confidence. Any other step can only fill a kind of command the manifests
 * left empty; it is never kept as a second choice beside theirs.
 */
async function detectCi(dir: string, detection: ProjectDetection): Promise<void> {
	const workflowsDir = join(dir, ".github", "workflows");
	if (!existsSync(workflowsDir)) return;
	const manifest = [...detection.candidates];
	const covered = new Set(manifest.map((candidate) => candidate.kind));
	for (const file of (await readdir(workflowsDir)).filter((name) => /\.ya?ml$/.test(name)).sort()) {
		const source = `.github/workflows/${file}`;
		let used = false;
		const fills: Array<{ kind: CommandKind; steps: WorkflowCommand[] }> = [];
		for (const found of readWorkflowCommands((await readText(join(workflowsDir, file))) ?? "") ?? []) {
			// `npm test` run in `web/` runs web's own tests, not the ones the root's package.json names.
			if (found.directory === "." && confirm(manifest, found.run, `${source} job ${found.job}`).length > 0) {
				used = true;
				continue;
			}
			const kind = ciKind(found.run);
			// A command that needs a value only CI has, such as a secret or another step's output, cannot run here.
			if (!kind || covered.has(kind) || found.unresolved || !safeToTry(found.run)) continue;
			// A job's installs run one after another, each needing the ones before, so they fill initialize together.
			const installs =
				kind === "setup"
					? fills.find((fill) => fill.kind === "setup" && fill.steps[0]?.job === found.job)
					: undefined;
			if (installs) {
				installs.steps.push(found);
			} else {
				fills.push({ kind, steps: [found] });
			}
		}
		for (const { kind, steps } of fills) {
			const [first] = steps;
			if (!first) continue;
			add(detection, kind, fromRoot(steps), {
				source,
				origin: `${source} job ${first.job}`,
				confidence: "medium",
				workflow: workflowOrigin(source, steps),
			});
			used = true;
		}
		if (used) {
			detection.ci.push(source);
		}
	}
}

/** The command that runs these steps, one after another, from the repository root. */
function fromRoot(steps: WorkflowCommand[]): string {
	const one = (step: WorkflowCommand) =>
		step.directory === "." ? step.run : `cd ${shellWord(step.directory)} && ${step.run}`;
	const [first] = steps;
	// A `cd` in a chain would move the steps after it too, so each step in a folder runs in a subshell of its own.
	return first && steps.length === 1
		? one(first)
		: steps.map((step) => (step.directory === "." ? step.run : `(${one(step)})`)).join(" && ");
}

function workflowOrigin(file: string, steps: WorkflowCommand[]): WorkflowOrigin {
	const [first] = steps;
	const names = new Set(steps.map((step) => step.step));
	const directories = new Set(steps.map((step) => step.directory));
	const matrixChoice: Record<string, string> = Object.assign({}, ...steps.map((step) => step.matrixChoice));
	return {
		file,
		job: first?.job ?? "",
		...(first?.jobName ? { jobName: first.jobName } : {}),
		...(first?.step && names.size === 1 ? { step: first.step } : {}),
		...(first && first.directory !== "." && directories.size === 1 ? { workingDirectory: first.directory } : {}),
		...(first?.matrix ? { matrix: first.matrix } : {}),
		...(Object.keys(matrixChoice).length > 0 ? { matrixChoice } : {}),
	};
}

function shellWord(word: string): string {
	return /^[\w./@+-]+$/u.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`;
}

/**
 * Programs that set up the machine, not the project: system packages, toolchains, downloads, git and containers. Like
 * the actions that install a runtime, they are never commands; the sandbox's own template provides the machine.
 */
const MACHINE_SETUP = new Set([
	"apt",
	"apt-get",
	"brew",
	"choco",
	"yum",
	"dnf",
	"apk",
	"snap",
	"pacman",
	"zypper",
	"rustup",
	"corepack",
	"curl",
	"wget",
	"nvm",
	"fnm",
	"volta",
	"asdf",
	"mise",
	"pipx",
	"conda",
	"mamba",
	"micromamba",
	"git",
	"gh",
	"docker",
	"docker-compose",
	"podman",
]);

/** Installed on their own with pip, these are tools for CI's machine rather than the project's dependencies. */
const PYTHON_TOOLS = new Set([
	"pip",
	"setuptools",
	"wheel",
	"uv",
	"poetry",
	"pdm",
	"pipenv",
	"hatch",
	"tox",
	"nox",
	"virtualenv",
	"build",
	"twine",
	"pre-commit",
]);

/** One of the tools above, at any version, or a plugin for one, such as `tox-gh-actions` or `poetry-plugin-export`. */
function isPythonTool(requirement: string): boolean {
	const name = requirement.replace(/[[<>=~!;].*$/u, "").toLowerCase();
	return PYTHON_TOOLS.has(name) || /^(?:tox|nox|poetry|pdm|hatch|pre-commit|virtualenv)-/u.test(name);
}

/** The package manager commands that install a project's own dependencies. */
const PROJECT_INSTALLS: readonly (readonly string[])[] = [
	["npm", "ci"],
	["npm", "install"],
	["npm", "i"],
	["pnpm", "install"],
	["pnpm", "i"],
	["yarn", "install"],
	["bun", "install"],
	["bun", "i"],
	["pip", "install"],
	["pip3", "install"],
	["uv", "sync"],
	["uv", "pip", "install"],
	["poetry", "install"],
	["pdm", "install"],
	["pdm", "sync"],
	["pipenv", "install"],
	["pipenv", "sync"],
	["bundle", "install"],
	["go", "mod", "download"],
	["cargo", "fetch"],
	["composer", "install"],
	["dotnet", "restore"],
	["mix", "deps.get"],
];

/** A command written so it cannot fail, `flake8 --exit-zero` or `npm run lint || true`, reports without checking. */
const CANNOT_FAIL = /--exit-zero\b|\|\|\s*(?:true|:|exit\s+0)\s*$/u;

/**
 * What a CI command would be in the blueprint. An install of the project's dependencies is `setup`; a check is named
 * by the tools it runs. A command that sets the machine up, or mixes an install with something no pattern names, is
 * none of them.
 */
function ciKind(command: string): CommandKind | undefined {
	if (CANNOT_FAIL.test(command)) return undefined;
	const checks: string[] = [];
	let installs = false;
	for (const segment of command.split(/\s*(?:&&|\|\||;|\|)\s*/u).filter(Boolean)) {
		const role = segmentRole(programWords(shellWords(segment)));
		if (role === "install") installs = true;
		if (role === "command") checks.push(segment);
	}
	if (checks.length === 0) return installs ? "setup" : undefined;
	const text = checks.join(" && ");
	return BROWSER_SUITE.test(text) ? undefined : CI_PATTERNS.find(([, pattern]) => pattern.test(text))?.[0];
}

// SAFE TO TRY

/**
 * Words that make a command reach beyond the checkout it is tried in: publishing a package, deploying, pushing,
 * uploading or cutting a release. `npm run build && npm publish` runs in a job named build as often as anywhere.
 */
const SIDE_EFFECT_WORDS = new Set(["publish", "deploy", "release", "push", "upload"]);

/** Programs whose work is on another machine: clouds, deployments, registries, coverage services and remote shells. */
const REMOTE_TOOLS = new Set([
	"aws",
	"az",
	"gcloud",
	"gsutil",
	"kubectl",
	"helm",
	"terraform",
	"pulumi",
	"vercel",
	"netlify",
	"firebase",
	"flyctl",
	"fly",
	"heroku",
	"wrangler",
	"serverless",
	"sls",
	"semantic-release",
	"release-it",
	"changeset",
	"twine",
	"vsce",
	"ovsx",
	"codecov",
	"coveralls",
	"sentry-cli",
	"ssh",
	"scp",
	"rsync",
]);

/** Programs that change files or the directory, which may be tried only on paths inside the checkout. */
const PATH_CHANGERS = new Set([
	"cd",
	"pushd",
	"rm",
	"rmdir",
	"mv",
	"cp",
	"ln",
	"chmod",
	"chown",
	"touch",
	"mkdir",
	"tee",
	"truncate",
]);

/** Programs that run the command they are given as a string, which is then judged as a command of its own. */
const SHELLS = new Set(["bash", "sh", "zsh", "dash", "eval"]);

/** A path outside the checkout: absolute (a device such as /dev/null aside), in a home folder, or in a variable. */
const OUTSIDE = /^["']?(?:\/(?!dev\/)|~|\$|\.\.(?:\/|$))/u;

/**
 * Whether a command read from CI may be tried here. Detection runs each command it proposes once, before anyone has
 * read it (D-09), in a checkout on this machine. So a command that also sets CI's machine up, runs as root, fetches
 * something to run, publishes or deploys, or writes outside the checkout is never proposed, even when the part of it
 * that checks the code would be.
 */
function safeToTry(command: string): boolean {
	return unsafeReason(command) === undefined;
}

/**
 * Why a command may not be tried in a checkout on this machine, or undefined when it may: the guard CI commands pass
 * (REPO-02), and every command a model proposes too (REPO-05), since each is run once before anyone has read it.
 */
export function unsafeReason(command: string): string | undefined {
	// A second line is a second command, and a program run inside `$( )`, backquotes or a quoted string still runs.
	if (/[\r\n]/u.test(command)) return "it is more than one line";
	const fetcher = command.match(/(?:^|[\s;&|(`"'])(sudo|doas|curl|wget)\s/u)?.[1];
	if (fetcher) {
		return fetcher === "curl" || fetcher === "wget" ? `it downloads with ${fetcher}` : `it runs as root (${fetcher})`;
	}
	// Output sent to a file outside the checkout, `>> ~/.bashrc` or `> "$GITHUB_ENV"`; `2>&1` sends it nowhere new.
	const targets = [...command.matchAll(/(?<![<>])>>?\s*(?!&)(\S+)/gu)].map((match) => match[1] ?? "");
	const outside = targets.find((target) => OUTSIDE.test(target));
	if (outside !== undefined) return `it writes outside the checkout (> ${outside})`;
	for (const segment of command.split(/\s*(?:&&|\|\||;|\|)\s*/u).filter(Boolean)) {
		const words = programWords(shellWords(segment));
		const [program = "", ...rest] = words;
		const args = rest.filter((word) => !word.startsWith("-"));
		const name = program.split("/").at(-1) ?? program;
		// `./scripts/deploy.sh`, `npm run release`, `make build-and-deploy`; a path such as `tests/test_push.py` is not one.
		// Asked first, so `git push` is refused as a push rather than as a program that sets the machine up.
		const said = [...name.replace(/\.\w+$/u, "").split(/[-_.]/u), ...args.flatMap((arg) => arg.split(/[\s:_-]+/u))];
		const effect = said.find((word) => SIDE_EFFECT_WORDS.has(word));
		if (effect) return `it would ${effect} (${segment})`;
		if (segmentRole(words) === "machine") return `it sets the machine up (${segment})`;
		if (REMOTE_TOOLS.has(name)) return `it works on another machine (${name})`;
		// `cd` alone goes home.
		if (name === "cd" && args.length === 0) return "it leaves the checkout (cd)";
		if (PATH_CHANGERS.has(name) && args.some((arg) => OUTSIDE.test(arg))) {
			return `it works outside the checkout (${segment})`;
		}
		const inner = SHELLS.has(name) && args.length > 0 ? unsafeReason(args.join(" ")) : undefined;
		if (inner) return inner;
	}
	return undefined;
}

/** A command written so it cannot fail, `flake8 --exit-zero` or `npm run lint || true`: as a gate it would check nothing. */
export function cannotFail(command: string): boolean {
	return CANNOT_FAIL.test(command);
}

/**
 * Each command of a line, `&&`, `||`, `;` and `|` apart, as the words of the program it runs: environment assignments,
 * `sudo` and wrappers such as `npx` left out. What REPO-05 reads the files a proposed command names from.
 */
export function commandWords(command: string): string[][] {
	return command
		.split(/\s*(?:&&|\|\||;|\|)\s*/u)
		.filter(Boolean)
		.map((segment) => programWords(shellWords(segment)));
}

/** Each command of a line as the shell's words, wrappers such as `npx` kept: what REPO-05 reads downloads from. */
export function shellSegments(command: string): string[][] {
	return command
		.split(/\s*(?:&&|\|\||;|\|)\s*/u)
		.filter(Boolean)
		.map((segment) => shellWords(segment));
}

/**
 * A command's words as the shell splits them: quotes keep a word whole and are then dropped, and the parentheses or
 * braces of a group around it are dropped too, so `(cd ../other` names `cd` and `"npm publish"` names both words.
 */
function shellWords(segment: string): string[] {
	return [...segment.matchAll(/(?:[^\s"']+|"[^"]*"|'[^']*')+/gu)]
		.map((match) => match[0].replace(/["']/gu, "").replace(/^[({]+|[)}]+$/gu, ""))
		.filter(Boolean);
}

function segmentRole(words: string[]): "machine" | "install" | "command" {
	const [program = "", ...rest] = words;
	const args = rest.filter((word) => !word.startsWith("-"));
	const [verb = ""] = args;
	if (MACHINE_SETUP.has(program)) return "machine";
	// Tools installed for the machine: a global package, a Go or Cargo binary, a gem such as bundler, Playwright's browsers.
	if (["npm", "pnpm", "yarn", "bun"].includes(program) && (rest.includes("-g") || rest.includes("--global"))) {
		return "machine";
	}
	if ((program === "yarn" && verb === "global") || (program === "dotnet" && verb === "tool")) return "machine";
	if (["go", "cargo", "gem"].includes(program) && ["install", "get", "binstall"].includes(verb)) return "machine";
	if (["playwright", "cypress"].includes(program) && verb === "install") return "machine";
	const pip = program === "pip" || program === "pip3" ? args : program === "uv" && verb === "pip" ? args.slice(1) : [];
	// `pip install --user` installs into the home folder, for every project on the machine.
	if (pip[0] === "install" && (rest.includes("--user") || pip.slice(1).every(isPythonTool))) {
		return "machine";
	}
	// `yarn` alone installs.
	if (program === "yarn" && args.length === 0) return "install";
	const called = [program, ...args];
	return PROJECT_INSTALLS.some((prefix) => prefix.every((word, index) => called[index] === word))
		? "install"
		: "command";
}

/** The command's words from the program it runs: environment assignments, `sudo` and wrappers such as `npx` left out. */
export function programWords(command: string[]): string[] {
	let words = command;
	for (;;) {
		const wrapper = WRAPPERS.find((prefix) => prefix.every((word, index) => words[index] === word));
		if (words.length > 1 && /^[A-Za-z_][A-Za-z0-9_]*=/u.test(words[0] ?? "")) {
			words = words.slice(1);
		} else if (words[0] === "sudo") {
			words = words.slice(1);
			while ((words[0] ?? "").startsWith("-")) words = words.slice(1);
		} else if (wrapper && words.length > wrapper.length) {
			words = words.slice(wrapper.length);
		} else {
			return words;
		}
	}
}

const RAISED: Record<Confidence, Confidence> = { low: "medium", medium: "high", high: "high" };

/**
 * Marks the manifest's commands that a CI line runs, once per job, and returns them. A CI step may narrow a command
 * with arguments of its own, `pytest tests` for `pytest` or `rubocop -f github` for `rubocop`, and still runs it. An
 * install must match exactly: `pip install flake8` does not install what `pip install -e .` does.
 */
function confirm(candidates: DetectedCommand[], line: string, origin: string): DetectedCommand[] {
	// An expression only CI can fill in, such as a shard number, says nothing about which command runs.
	const steps = line
		.replace(/\$\{\{[^}]*\}\}/gu, "")
		.split(/\s*(?:&&|;)\s*/u)
		.map(invocation);
	const matched = candidates.filter((candidate) => {
		const wanted = invocation(candidate.command);
		return steps.some(
			(step) =>
				(candidate.kind === "setup" ? step.length === wanted.length : step.length >= wanted.length) &&
				wanted.every((word, index) => word === step[index]),
		);
	});
	for (const candidate of matched) {
		if (candidate.confirmedBy?.includes(origin)) continue;
		if (!candidate.confirmedBy) {
			candidate.confidence = RAISED[candidate.confidence];
		}
		candidate.confirmedBy = [...(candidate.confirmedBy ?? []), origin];
	}
	return matched;
}

/** Runners that call a tool from the project's environment: `uv run pytest` runs the same pytest as `pytest`. */
const WRAPPERS: readonly (readonly string[])[] = [
	["uv", "run"],
	["poetry", "run"],
	["pipenv", "run"],
	["python", "-m"],
	["python3", "-m"],
	["bundle", "exec"],
	["pnpm", "exec"],
	["npx"],
	["bunx"],
];

/**
 * Script names pnpm and yarn run without `run`, besides any name with a colon, such as `test:browser`, which no
 * command of theirs has. npm does that only for `test`, and `bun test` is bun's own runner.
 */
const SHORTHAND_SCRIPTS = new Set(["test", "lint", "build", "typecheck", "type-check", "check-types", "tsc"]);

/**
 * The words that say which tool or script a command runs, so a CI step can be matched with a manifest's command.
 * Flags, paths and whatever follows `--` narrow a run without changing what it runs, so they are left out.
 */
function invocation(command: string): string[] {
	let words = command.trim().split(/\s+/u).filter(Boolean);
	while (words.length > 1 && /^[A-Za-z_][A-Za-z0-9_]*=/u.test(words[0] ?? "")) {
		words = words.slice(1);
	}
	const wrapper = WRAPPERS.find((prefix) => prefix.every((word, index) => words[index] === word));
	if (wrapper && words.length > wrapper.length) {
		words = words.slice(wrapper.length);
	}
	const end = words.indexOf("--");
	words = (end === -1 ? words : words.slice(0, end)).filter(
		(word, index) => index === 0 || !(word.startsWith("-") || word === "." || word.includes("/")),
	);
	// A binstub runs the same tool: `bin/rubocop` is `bundle exec rubocop`, `node_modules/.bin/eslint` is `npx eslint`.
	const stub = words[0]?.match(/^(?:\.\/)?(?:bin|node_modules\/\.bin)\/([\w.-]+)$/u)?.[1];
	if (stub) {
		words = [stub, ...words.slice(1)];
	}
	const [program, first] = words;
	// `yarn` alone installs, and `i` is `install` to npm, pnpm and bun.
	if (program === "yarn" && words.length === 1) {
		return ["yarn", "install"];
	}
	if ((program === "npm" || program === "pnpm" || program === "bun") && first === "i") {
		return [program, "install", ...words.slice(2)];
	}
	if (program === "npm" && (first === "test" || first === "t" || first === "tst")) {
		return ["npm", "run", "test", ...words.slice(2)];
	}
	if (program === "npm" && first === "run-script") {
		return ["npm", "run", ...words.slice(2)];
	}
	if ((program === "pnpm" || program === "yarn") && first && (SHORTHAND_SCRIPTS.has(first) || first.includes(":"))) {
		return [program, "run", ...words.slice(1)];
	}
	return words;
}

/**
 * Services from every compose file at the root: the base files first, then their variants (`compose.override.yaml`,
 * `docker-compose.test.yml`). A service two files declare is listed once, under the first. Variants for a deployment
 * (`docker-compose.prod.yml`) are left out: they describe servers, such as a proxy or a certificate renewer, and not
 * what the tests need.
 */
async function detectServices(dir: string, files: string[]): Promise<DetectedService[]> {
	const base = ["compose.yaml", "compose.yml", "docker-compose.yaml", "docker-compose.yml"];
	const variants = files
		.filter((name) => /^(?:docker-)?compose\..+\.ya?ml$/u.test(name))
		.filter((name) => !/[.-](?:prod|production|staging)(?=[.-])/u.test(name))
		.sort();
	const services = new Map<string, DetectedService>();
	for (const file of [...base.filter((name) => files.includes(name)), ...variants]) {
		const text = await readText(join(dir, file));
		if (!text) continue;
		let compose: unknown;
		try {
			compose = parseYaml(text);
		} catch {
			continue;
		}
		if (isRecord(compose) && isRecord(compose.services)) {
			for (const name of Object.keys(compose.services)) {
				// A name compose would not take is not one relay puts into a command either.
				if (!services.has(name) && /^[A-Za-z0-9][A-Za-z0-9_.-]*$/u.test(name)) services.set(name, { name, file });
			}
		}
	}
	return [...services.values()];
}

/**
 * The files detection reads a repository's commands from, root first: its manifests, task runners and runtime pins, then
 * its GitHub Actions workflows. A detector that reads a new file names it here too, so the model pass (REPO-05) is shown
 * what detection saw. Compose files and `.env.example` are left out: they name services and secrets, not commands.
 */
const DETECTION_FILES: readonly string[] = [
	"Makefile",
	"package.json",
	"pnpm-workspace.yaml",
	".nvmrc",
	".node-version",
	".tool-versions",
	"pyproject.toml",
	"Pipfile",
	"requirements.txt",
	"setup.cfg",
	"tox.ini",
	".python-version",
	"go.mod",
	"Cargo.toml",
	"rust-toolchain.toml",
	"rust-toolchain",
	"Gemfile",
	".ruby-version",
	"Rakefile",
	".rubocop.yml",
	"global.json",
	"justfile",
	"Justfile",
	".justfile",
	"JUSTFILE",
	...TASKFILES,
];

/** The files in `dir`, from its root, that detection reads, in the order it reads them (REPO-05). */
export async function detectionFiles(dir: string): Promise<string[]> {
	const files = await readdir(dir).catch(() => [] as string[]);
	const found = DETECTION_FILES.filter((name) => files.includes(name));
	// The requirement files for development and tests sit beside requirements.txt, where pip reads them.
	const at = found.indexOf("requirements.txt");
	const requirements = files.filter((name) => DEV_REQUIREMENTS.test(name)).sort();
	found.splice(at < 0 ? found.length : at + 1, 0, ...requirements);
	const workflows = await readdir(join(dir, ".github", "workflows")).catch(() => [] as string[]);
	return [
		...found,
		...workflows
			.filter((name) => /\.ya?ml$/u.test(name))
			.sort()
			.map((name) => `.github/workflows/${name}`),
	];
}

async function detectSecrets(dir: string): Promise<string[]> {
	for (const file of [".env.example", ".env.sample", ".env.template", "example.env"]) {
		const text = await readText(join(dir, file));
		if (text) {
			return [...text.matchAll(/^\s*(?:export\s+)?([A-Z][A-Z0-9_]*)\s*=/gm)].map((match) => match[1]);
		}
	}
	return [];
}

async function readText(path: string): Promise<string | undefined> {
	try {
		return await readFile(path, "utf8");
	} catch {
		return undefined;
	}
}

async function readJson(path: string): Promise<Record<string, unknown> | undefined> {
	const text = await readText(path);
	if (!text) return undefined;
	try {
		const value: unknown = JSON.parse(text);
		return isRecord(value) ? value : undefined;
	} catch {
		return undefined;
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
