import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import {
	type Blueprint,
	BROWSER_JUNIT_PATH,
	DEFAULT_JUNIT_PATH,
	DEFAULT_SCOPE_ALLOW,
	DEFAULT_SCOPE_DENY,
	JUNIT_DIR,
} from "./blueprint.js";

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

export interface DetectedCommand {
	kind: CommandKind;
	command: string;
	/** Where the command came from, so a reader can judge it. */
	source: string;
	/** The same command asked to write JUnit output as well, and where that goes (D-45). */
	junit?: { command: string; path: string };
}

export interface ProjectDetection {
	stack: string[];
	runtime?: string;
	/** Candidates in priority order; the first of each kind is the default. */
	candidates: DetectedCommand[];
	services: string[];
	secrets: string[];
	notes: string[];
}

/** Reads the project's own files to propose how to set it up and verify it. Never runs anything. */
export async function detectProject(dir: string): Promise<ProjectDetection> {
	const detection: ProjectDetection = { stack: [], candidates: [], services: [], secrets: [], notes: [] };
	await detectMakefile(dir, detection);
	await detectNode(dir, detection);
	await detectPython(dir, detection);
	await detectGo(dir, detection);
	await detectRust(dir, detection);
	await detectCi(dir, detection);
	detection.services = await detectServices(dir);
	detection.secrets = await detectSecrets(dir);
	return detection;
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
	return {
		...(detection.runtime ? { runtime: detection.runtime } : {}),
		initialize: commands("setup"),
		maintenance: [],
		test: commands("test", "browser"),
		lint: commands("lint", "typecheck"),
		build: commands("build"),
		services: [...detection.services],
		secrets: [...detection.secrets],
		scope: { allow: [...DEFAULT_SCOPE_ALLOW], deny: [...DEFAULT_SCOPE_DENY] },
		junit,
	};
}

/** The files the default commands came from, in the order they were chosen. */
export function detectionSources(detection: ProjectDetection): string[] {
	return [
		...new Set(Object.values(defaultCommands(detection)).flatMap((command) => (command ? [command.source] : []))),
	];
}

function add(
	detection: ProjectDetection,
	kind: CommandKind,
	command: string,
	source: string,
	junit?: DetectedCommand["junit"],
): void {
	if (!detection.candidates.some((candidate) => candidate.kind === kind && candidate.command === command)) {
		detection.candidates.push({ kind, command, source, ...(junit ? { junit } : {}) });
	}
}

async function detectMakefile(dir: string, detection: ProjectDetection): Promise<void> {
	const makefile = await readText(join(dir, "Makefile"));
	if (!makefile) return;
	const targets = new Set([...makefile.matchAll(/^([A-Za-z0-9_.-]+)\s*:(?!=)/gm)].map((match) => match[1]));
	const map: Array<[CommandKind, string[]]> = [
		["setup", ["install", "setup", "deps", "bootstrap"]],
		["test", ["test", "tests", "check"]],
		["lint", ["lint"]],
		["typecheck", ["typecheck", "type-check"]],
		["build", ["build"]],
	];
	for (const [kind, names] of map) {
		const target = names.find((name) => targets.has(name));
		if (target) add(detection, kind, `make ${target}`, "Makefile");
	}
}

async function detectNode(dir: string, detection: ProjectDetection): Promise<void> {
	const pkg = await readJson(join(dir, "package.json"));
	if (!pkg) return;
	const manager = nodePackageManager(dir);
	detection.stack.push(`Node (${manager.name})`);
	detection.runtime ??= await nodeRuntime(dir, pkg);
	add(detection, "setup", manager.install, manager.lockfile ?? "package.json");

	const scripts = isRecord(pkg.scripts) ? pkg.scripts : {};
	const script = (name: string) => (typeof scripts[name] === "string" ? name : undefined);
	const test = script("test");
	if (test && !/no test specified/.test(String(scripts.test))) {
		const command = `${manager.name} run test`;
		add(detection, "test", command, "package.json scripts", nodeJunit(manager.name, String(scripts.test), command));
	}
	// D-51: a browser suite set up by `relay test browser init` writes its own JUnit file.
	if (script("test:browser") && PLAYWRIGHT_CONFIGS.some((name) => existsSync(join(dir, name)))) {
		const command = `${manager.name} run test:browser`;
		add(detection, "browser", command, "package.json scripts", { command, path: BROWSER_JUNIT_PATH });
	}
	for (const [kind, names] of [
		["lint", ["lint"]],
		["typecheck", ["typecheck", "type-check", "check-types", "tsc"]],
		["build", ["build"]],
	] as Array<[CommandKind, string[]]>) {
		const name = names.map(script).find(Boolean);
		if (name) add(detection, kind, `${manager.name} run ${name}`, "package.json scripts");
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

async function nodeRuntime(dir: string, pkg: Record<string, unknown>): Promise<string | undefined> {
	for (const file of [".nvmrc", ".node-version"]) {
		const version = (await readText(join(dir, file)))?.trim();
		if (version) return `node ${version.replace(/^v/, "")}`;
	}
	const engines = isRecord(pkg.engines) ? pkg.engines : undefined;
	return typeof engines?.node === "string" ? `node ${engines.node}` : undefined;
}

async function detectPython(dir: string, detection: ProjectDetection): Promise<void> {
	const pyproject = (await readText(join(dir, "pyproject.toml"))) ?? "";
	const requirements = (await readText(join(dir, "requirements.txt"))) ?? "";
	const devRequirements = (await readText(join(dir, "requirements-dev.txt"))) ?? "";
	if (!pyproject && !requirements && !existsSync(join(dir, "setup.py"))) return;

	let runner = "";
	if (existsSync(join(dir, "uv.lock"))) {
		detection.stack.push("Python (uv)");
		add(detection, "setup", "uv sync", "uv.lock");
		runner = "uv run ";
	} else if (existsSync(join(dir, "poetry.lock"))) {
		detection.stack.push("Python (poetry)");
		add(detection, "setup", "poetry install", "poetry.lock");
		runner = "poetry run ";
	} else if (requirements) {
		detection.stack.push("Python (pip)");
		const dev = devRequirements ? " -r requirements-dev.txt" : "";
		add(detection, "setup", `python -m pip install -r requirements.txt${dev}`, "requirements.txt");
		runner = "python -m ";
	} else {
		detection.stack.push("Python (pip)");
		add(detection, "setup", "python -m pip install -e .", "pyproject.toml");
		runner = "python -m ";
	}
	const version = (await readText(join(dir, ".python-version")))?.trim();
	detection.runtime ??= version ? `python ${version}` : undefined;

	const everything = `${pyproject}\n${requirements}\n${devRequirements}`;
	if (/pytest/.test(everything) || existsSync(join(dir, "tests")) || existsSync(join(dir, "test"))) {
		add(detection, "test", `${runner}pytest`, "pytest", {
			command: `${runner}pytest --junitxml=${DEFAULT_JUNIT_PATH}`,
			path: DEFAULT_JUNIT_PATH,
		});
	}
	if (/\[tool\.ruff/.test(pyproject) || existsSync(join(dir, "ruff.toml")) || existsSync(join(dir, ".ruff.toml"))) {
		add(detection, "lint", `${runner}ruff check .`, "ruff config");
	}
	if (/\[tool\.mypy/.test(pyproject) || existsSync(join(dir, "mypy.ini"))) {
		add(detection, "typecheck", `${runner}mypy .`, "mypy config");
	}
}

async function detectGo(dir: string, detection: ProjectDetection): Promise<void> {
	const gomod = await readText(join(dir, "go.mod"));
	if (!gomod) return;
	detection.stack.push("Go");
	const version = gomod.match(/^go\s+(\S+)/m)?.[1];
	detection.runtime ??= version ? `go ${version}` : undefined;
	add(detection, "setup", "go mod download", "go.mod");
	add(detection, "test", "go test ./...", "go.mod");
	add(detection, "lint", "go vet ./...", "go.mod");
	add(detection, "build", "go build ./...", "go.mod");
}

async function detectRust(dir: string, detection: ProjectDetection): Promise<void> {
	if (!existsSync(join(dir, "Cargo.toml"))) return;
	detection.stack.push("Rust");
	add(detection, "setup", "cargo fetch", "Cargo.toml");
	add(detection, "test", "cargo test", "Cargo.toml");
	add(detection, "typecheck", "cargo check --all-targets", "Cargo.toml");
	add(detection, "build", "cargo build", "Cargo.toml");
}

const CI_PATTERNS: Array<[CommandKind, RegExp]> = [
	["lint", /\b(lint|eslint|biome check|ruff|golangci-lint|clippy|flake8)\b/],
	["typecheck", /\b(typecheck|type-check|tsc\b|mypy|pyright)\b/],
	["test", /\b(test|tests|pytest|vitest|jest|go test|cargo test)\b/],
	["build", /\bbuild\b/],
];

/** CI is what the team already runs, but its steps depend on CI-only context, so its commands rank last. */
async function detectCi(dir: string, detection: ProjectDetection): Promise<void> {
	const workflowsDir = join(dir, ".github", "workflows");
	if (!existsSync(workflowsDir)) return;
	for (const file of (await readdir(workflowsDir)).filter((name) => /\.ya?ml$/.test(name)).sort()) {
		let workflow: unknown;
		try {
			workflow = parseYaml((await readText(join(workflowsDir, file))) ?? "");
		} catch {
			continue;
		}
		const jobs = isRecord(workflow) && isRecord(workflow.jobs) ? Object.values(workflow.jobs) : [];
		for (const job of jobs) {
			const steps = isRecord(job) && Array.isArray(job.steps) ? job.steps : [];
			for (const step of steps) {
				if (!isRecord(step) || typeof step.run !== "string") continue;
				for (const line of step.run.split("\n").map((part) => part.trim())) {
					if (!line || line.includes("${{") || /^(echo|cd|export|if|fi|then|else)\b/.test(line)) continue;
					const kind = CI_PATTERNS.find(([, pattern]) => pattern.test(line))?.[0];
					if (kind) add(detection, kind, line, `.github/workflows/${file}`);
				}
			}
		}
	}
}

async function detectServices(dir: string): Promise<string[]> {
	for (const file of ["compose.yaml", "compose.yml", "docker-compose.yaml", "docker-compose.yml"]) {
		const text = await readText(join(dir, file));
		if (!text) continue;
		try {
			const compose: unknown = parseYaml(text);
			if (isRecord(compose) && isRecord(compose.services)) {
				return Object.keys(compose.services).map((name) => `${name} (${file})`);
			}
		} catch {
			return [];
		}
	}
	return [];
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
