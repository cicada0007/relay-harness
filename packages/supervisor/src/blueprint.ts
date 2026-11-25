import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { isMap, isScalar, isSeq, parse, parseDocument, stringify } from "yaml";
import { type MissingTool, readMissingTool } from "./missing-tool.js";

/** Where a repository describes how relay prepares and verifies it, relative to the repository root. */
export const BLUEPRINT_PATH = ".relay/blueprint.yaml";

/** Where detected test commands write their JUnit output, relative to the working directory. Never committed (D-45). */
export const JUNIT_DIR = ".relay/junit";

export const DEFAULT_JUNIT_PATH = `${JUNIT_DIR}/test.xml`;

/** Where Relay's browser profile writes its JUnit output (D-51). */
export const BROWSER_JUNIT_PATH = `${JUNIT_DIR}/browser.xml`;

export const DEFAULT_SCOPE_ALLOW: readonly string[] = ["**"];

/** What no task may change unless the blueprint says otherwise (D-10). */
export const DEFAULT_SCOPE_DENY: readonly string[] = [
	".git/**",
	BLUEPRINT_PATH,
	"**/.env",
	"**/.env.*",
	"**/*.pem",
	"**/*.key",
];

export interface BlueprintScope {
	allow: string[];
	deny: string[];
}

/**
 * The blueprint schema version this relay reads and writes (D-64). A file with a newer version still loads: this relay
 * reads the fields it knows and names the version in its one warning.
 *
 * A RULE FOR EVERY VERSION AFTER 1: keep each field's meaning and type, and add a field rather than change one. An
 * older relay reads a newer file by the fields it knows, so a field whose meaning changed would be read the old way.
 */
export const BLUEPRINT_VERSION = 1;

/**
 * The package managers a blueprint may name (D-64). The name is for display and for the install command a blueprint
 * with no `initialize` field falls back to; it never changes a gate.
 */
export const PACKAGE_MANAGERS = [
	"npm",
	"pnpm",
	"yarn",
	"bun",
	"uv",
	"poetry",
	"pdm",
	"pipenv",
	"pip",
	"cargo",
	"go",
	"bundler",
] as const;

export type PackageManager = (typeof PACKAGE_MANAGERS)[number];

/**
 * The install command each package manager falls back to when the blueprint names it and has no `initialize` field.
 * None of them needs a lockfile, since the file does not say whether there is one. pip has none: whether it installs
 * the project or a requirements file is the repository's choice, not the manager's.
 */
const DEFAULT_INSTALLS: Readonly<Record<PackageManager, string | undefined>> = {
	npm: "npm install",
	pnpm: "pnpm install",
	yarn: "yarn install",
	bun: "bun install",
	uv: "uv sync",
	poetry: "poetry install",
	pdm: "pdm install",
	pipenv: "pipenv install --dev",
	pip: undefined,
	cargo: "cargo fetch",
	go: "go mod download",
	bundler: "bundle install",
};

/** The install command a blueprint naming `manager` and no `initialize` falls back to, when there is one. */
export function defaultInstallCommand(manager: PackageManager): string | undefined {
	return DEFAULT_INSTALLS[manager];
}

/**
 * How to start one service the tests need, and bring it down after (REPO-08). Setup, Verify now and each task attempt's
 * gates start the blueprint's services just before the test commands and bring them down after (services.ts).
 */
export interface BlueprintService {
	/** The service's name: compose's name for it, or a person's label for a command they wrote. */
	name: string;
	/**
	 * The command that starts it, from the checkout's root: `docker compose -f <file> up -d <name>` unless the file says
	 * otherwise. A start command runs like any other command in the file, since it comes from the same file.
	 */
	start: string;
	/**
	 * The command that brings it down, which a start command that is not `docker compose ... up` must have: relay cannot
	 * tell what else a command of a person's started. A compose start needs none, since relay brings its own compose
	 * project down (services.ts).
	 */
	stop?: string;
}

/** Compose's rule for a service's name: only such a word is read as one from a start command. */
const SERVICE_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/u;

/** A command that starts services with Docker Compose, v2's `docker compose` or v1's `docker-compose`, with `up`. */
const COMPOSE_UP = /^(?:docker\s+compose|docker-compose)\s(?:.*\s)?up(?:\s|$)/u;

/**
 * Anything that names the compose project itself. Relay names it (services.ts), so what it starts is its own and comes
 * down after; a start that named the project could reach, and then bring down, the developer's own containers.
 */
const NAMES_PROJECT = /(?:^|\s)(?:-p|--project-name)(?:[\s=]|$)|COMPOSE_PROJECT_NAME/u;

/** The command that starts a compose service, from the file it is declared in when there is one. */
export function composeStartCommand(name: string, file?: string): string {
	return `docker compose${file ? ` -f ${shellWord(file)}` : ""} up -d ${name}`;
}

/** Whether a start command is Docker Compose's `up`, which relay can bring down without being told how. */
export function isComposeStart(command: string): boolean {
	return COMPOSE_UP.test(command.trim());
}

/** The names of the services a compose `up` starts, as far as its words say: those after `up` that are not flags. */
function composeServiceNames(command: string): string[] {
	const words = command.trim().split(/\s+/u);
	const up = words.indexOf("up");
	return up < 0 ? [] : words.slice(up + 1).filter((word) => !word.startsWith("-") && SERVICE_NAME.test(word));
}

/** A path as one word of shell: as it is when it needs no quoting, in single quotes when it does. */
function shellWord(text: string): string {
	return /^[\w./-]+$/u.test(text) ? text : `'${text.replaceAll("'", `'\\''`)}'`;
}

/**
 * Where a repository's checks run instead of this machine or a Relay sandbox (D-69): a host reached with the person's own
 * `ssh`, a command of theirs that runs them its own way, or a workflow of theirs on GitHub Actions (D-70), named by its
 * file in `.github/workflows/`. `timeoutMs` caps the whole check.
 */
export type BlueprintRunner =
	| { kind: "ssh"; host: string; workdir?: string; timeoutMs?: number }
	| { kind: "command"; command: string; timeoutMs?: number }
	| { kind: "github_actions"; workflow: string; timeoutMs?: number };

/** Where the ssh runner unpacks each check on the host, when the blueprint names no `workdir` (D-69). */
export const DEFAULT_RUNNER_WORKDIR = "~/.relay-checks";

/** How to prepare and verify one repository (D-09). */
export interface Blueprint {
	/** The schema version the file says it is written in, when it says (D-64). */
	version?: number;
	runtime?: string;
	/** The package manager, for display and the install fallback only (D-64). */
	packageManager?: PackageManager;
	/**
	 * True when `initialize` is not in the file and was filled from `package_manager`. Such a command has never run on
	 * this machine, so it is tried once before any task, even in a blueprint taken as it was found (D-09).
	 */
	initializeFromPackageManager?: boolean;
	/** Runs once in each new task worktree, before anything else. */
	initialize: string[];
	/** Runs before every attempt, and in every clean checkout after `initialize`. */
	maintenance: string[];
	/** The gates, run in this order: test, then lint, then build. */
	test: string[];
	lint: string[];
	build: string[];
	/**
	 * The repository's browser test commands, such as Playwright's or Cypress's (D-64). Recorded and shown, never run on
	 * their own: a browser suite is a gate only when it is also listed under `test`.
	 */
	browserTests: string[];
	/**
	 * The services the test commands need, each with its start command (REPO-08). They are up while the test commands run
	 * in setup, Verify now and a task attempt's gates, and down after; without Docker, the test commands are not verified
	 * on that machine.
	 */
	services: BlueprintService[];
	/**
	 * Services the file lists the old way, without a start command: a bare name, `postgres (compose.yaml)`, a line of
	 * text. Listed, never started, and they change nothing about the gates (REPO-08). Absent when there are none.
	 */
	listedServices?: string[];
	/** Environment variable names the commands need. Values never go in this file. */
	secrets: string[];
	/** Where every command runs, relative to the repository root. */
	workingDirectory?: string;
	scope: BlueprintScope;
	/** The JUnit output of a gate command: a file, or a folder of files, relative to the working directory (D-45). */
	junit: Record<string, string>;
	/**
	 * E6 (D-100's amendment of 30 Oct 2026): system packages the runnable snapshot installs before the setup, each an
	 * apt-get package name, or a Playwright browser (`webkit`, `chromium`, `firefox`), which the snapshot installs with
	 * its system libraries. Written by `relay snapshot --add <pkg>`. Absent when the file lists none.
	 */
	systemPackages?: string[];
	/**
	 * E6 (D-99's amendment of 30 Oct 2026): tests that fail on main and a task is allowed to leave failing, each a test's
	 * name as its runner prints it, or a part of it. A gate whose every failed test is one of these passes, and the
	 * proof of every pull request that relies on them lists them. Written by `relay snapshot --allow-failing`. Absent
	 * when the file lists none.
	 */
	allowedFailures?: string[];
	/**
	 * The person's own runner for the checks (D-69). Read from the main checkout's file at the start of a run, as every
	 * other field is, never from a task's commit.
	 */
	runner?: BlueprintRunner;
}

/** A blueprint as read, and what reading it passed over (D-64). */
export interface ParsedBlueprint {
	blueprint: Blueprint;
	/**
	 * At most two, for the caller to log where people will see it: one naming a version newer than this relay reads,
	 * the fields this version does not know by name, and a package manager it does not know; and one about a `runner`
	 * block it could not use as written (D-69).
	 */
	warnings: string[];
}

/** The fields setup tries, in the order it tries them. `maintenance` is never tried: detection proposes none. */
export const SETUP_FIELDS = ["initialize", "test", "lint", "build"] as const;

export type SetupField = (typeof SETUP_FIELDS)[number];

/** A detected command that failed when it was tried, and so was left out of the file. */
export interface OmittedCommand {
	field: SetupField;
	command: string;
	reason: string;
}

/**
 * A detected command setup put off rather than tried: the ten-minute guard's (LOGIN_PLAN §2 F3). It is not in the file
 * until it passes, so the file's promise that each command in it ran and exited 0 still holds.
 */
export interface DeferredCommand {
	field: SetupField;
	command: string;
	reason: string;
	/**
	 * Put off because it needs the blueprint's services and they could not be up here (REPO-08): Docker did not answer,
	 * or a service did not start. Its line says `needs services: not verified here`.
	 */
	needsServices?: boolean;
	/**
	 * Waits for a tool that is not on this machine (spec §2 rule 8, 25 Nov 2026): "pytest isn't installed here". Not a
	 * failing command, so it is tried again first by every run until it passes, and no model is asked to replace it.
	 */
	missing?: { tool: string; next?: string };
}

/**
 * A command no file of the repository names, which the model proposed and setup kept because it passed (REPO-05): for a
 * field detection left empty, or in place of a command that failed (`fixes`).
 */
export interface ProposedCommand {
	field: SetupField;
	command: string;
	/** Why the model proposed it, in its words: one line. */
	because: string;
	/** The command that failed, which this one was proposed in place of. */
	fixes?: string;
}

const COMMAND_FIELDS = ["initialize", "maintenance", "test", "lint", "build"] as const;
const KNOWN_FIELDS = new Set<string>([
	"version",
	"runtime",
	"package_manager",
	...COMMAND_FIELDS,
	"browser_tests",
	"services",
	"secrets",
	"working_directory",
	"scope",
	"junit",
	"runner",
	// E6: named far from every field above, as the rule below asks.
	"system_packages",
	"allowed_failures",
]);

/**
 * Fields passed over with a warning like any unknown one, and never taken for a misspelling of a field this version
 * knows. `verified` is the spec's record of what passed, which lives beside the queue on each machine instead (D-25,
 * REPO-03): a command that passed on one machine has not passed on the next.
 *
 * A RULE FOR EVERY FIELD ADDED LATER: its name must not be within the edit distance `resembles` allows of a field in
 * KNOWN_FIELDS, or a relay that predates it will refuse the file as a misspelling. Name new fields distinctly.
 */
const NEWER_FIELDS = new Set<string>(["verified"]);

const SCOPE_FIELDS = new Set<string>(["allow", "deny"]);

/** The fields of `runner` (D-69). Exactly one of the first three names the runner. */
const RUNNER_KINDS = ["ssh", "command", "github_actions"] as const;
const RUNNER_FIELDS = new Set<string>([...RUNNER_KINDS, "workdir", "timeout"]);

/** The fields of a service written as a mapping (REPO-08). */
const SERVICE_FIELDS = new Set<string>(["name", "start", "stop"]);

/**
 * The known field an unknown one is most likely a misspelling of, or undefined when it resembles none: the same word in
 * another case, or one edit away for a name of five letters or fewer and two edits for a longer one. Short names get
 * the tighter bound because two edits turn most four-letter words into most others.
 */
function resembles(name: string, known: ReadonlySet<string>): string | undefined {
	const lower = name.toLowerCase();
	const limit = name.length <= 5 ? 1 : 2;
	let best: { field: string; distance: number } | undefined;
	for (const field of known) {
		const distance = lower === field ? 0 : editDistance(lower, field);
		if (distance <= limit && (best === undefined || distance < best.distance)) {
			best = { field, distance };
		}
	}
	return best?.field;
}

/**
 * The fewest single-character insertions, deletions, substitutions and swaps of two neighbouring characters from one
 * to the other (optimal string alignment). The swap counts as one edit on purpose: `lnit` is the commonest kind of
 * typo there is, and plain Levenshtein would call it two.
 */
function editDistance(left: string, right: string): number {
	const rows: number[][] = [];
	for (let i = 0; i <= left.length; i++) {
		const row: number[] = [];
		for (let j = 0; j <= right.length; j++) {
			if (i === 0 || j === 0) {
				row.push(i + j);
				continue;
			}
			const above = rows[i - 1]!;
			let best = Math.min(above[j]! + 1, row[j - 1]! + 1, above[j - 1]! + (left[i - 1] === right[j - 1] ? 0 : 1));
			if (i > 1 && j > 1 && left[i - 1] === right[j - 2] && left[i - 2] === right[j - 1]) {
				best = Math.min(best, rows[i - 2]![j - 2]! + 1);
			}
			row.push(best);
		}
		rows.push(row);
	}
	return rows[left.length]![right.length]!;
}

/** The commands a task must pass, in order. */
export function gateCommands(blueprint: Blueprint): string[] {
	return [...blueprint.test, ...blueprint.lint, ...blueprint.build];
}

export async function loadBlueprint(repoPath: string): Promise<Blueprint | undefined> {
	return (await loadBlueprintWithWarnings(repoPath))?.blueprint;
}

/** The repository's blueprint and the warning about fields it passed over, or undefined when there is no file. */
export async function loadBlueprintWithWarnings(repoPath: string): Promise<ParsedBlueprint | undefined> {
	let text: string;
	try {
		text = await readFile(join(repoPath, BLUEPRINT_PATH), "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			return undefined;
		}
		throw error;
	}
	return parseBlueprintWithWarnings(text);
}

export function parseBlueprint(text: string, source = BLUEPRINT_PATH): Blueprint {
	return parseBlueprintWithWarnings(text, source).blueprint;
}

/**
 * Reads a blueprint. A field this version does not know is passed over and named in a warning, not refused, so a
 * teammate on an older relay can still load a file a newer one wrote, and a new field can ship without breaking them
 * (D-64). Every known field is checked as strictly as before, and each problem with one is named at once.
 */
export function parseBlueprintWithWarnings(text: string, source = BLUEPRINT_PATH): ParsedBlueprint {
	let value: unknown;
	try {
		value = parse(text);
	} catch (error) {
		throw new Error(`${source} is not valid YAML: ${error instanceof Error ? error.message : String(error)}`);
	}
	if (value === null || value === undefined) {
		value = {};
	}
	if (!isRecord(value)) {
		throw new Error(`${source} must be a mapping of fields.`);
	}
	const record = value;
	const problems: string[] = [];
	const ignored: string[] = [];
	/* A MISSPELT FIELD IS STILL REFUSED. Passing over unknown fields is what lets a newer relay add one, but a
	   misspelling passed over is a gate that silently stops running: `tests:` next to a real `lint:` would verify
	   every task without its tests. So an unknown field one or two edits from a field this version knows is an
	   error that names the field it resembles, and only a field that resembles nothing is passed over. */
	for (const key of Object.keys(record)) {
		if (KNOWN_FIELDS.has(key)) {
			continue;
		}
		const near = NEWER_FIELDS.has(key) ? undefined : resembles(key, KNOWN_FIELDS);
		if (near === undefined) {
			ignored.push(key);
		} else {
			problems.push(`"${key}" is not a field, and looks like a misspelling of "${near}"`);
		}
	}
	const strings = (field: string, label = `"${field}"`, raw: unknown = record[field]): string[] => {
		if (raw === undefined || raw === null) {
			return [];
		}
		if (typeof raw === "string") {
			return raw.trim() ? [raw.trim()] : [];
		}
		if (Array.isArray(raw) && raw.every((item) => typeof item === "string")) {
			return raw.map((item) => item.trim()).filter(Boolean);
		}
		problems.push(`${label} must be a string or a list of strings`);
		return [];
	};
	const optionalString = (field: string): string | undefined => {
		const raw = record[field];
		if (raw === undefined || raw === null) {
			return undefined;
		}
		if (typeof raw !== "string") {
			problems.push(`"${field}" must be a string`);
			return undefined;
		}
		return raw.trim() || undefined;
	};

	/* THE SCHEMA VERSION NEVER REFUSES A FILE (D-64). A newer version is read by the fields this relay knows and named
	   in the warning, so a teammate on an older relay keeps working; only a value that is no version at all is
	   refused, as a known field with the wrong type always is. */
	let version: number | undefined;
	const rawVersion = record.version;
	if (rawVersion !== undefined && rawVersion !== null) {
		if (typeof rawVersion === "number" && Number.isInteger(rawVersion) && rawVersion >= 1) {
			version = rawVersion;
		} else {
			problems.push(`"version" must be a whole number, 1 or more`);
		}
	}

	/* An unknown package manager is passed over, not refused: it only ever names what installs the dependencies, so
	   passing it over drops no gate, and a newer relay may know managers this one does not. */
	let packageManager: PackageManager | undefined;
	let unknownManager: string | undefined;
	const manager = optionalString("package_manager");
	if (manager !== undefined) {
		const known = PACKAGE_MANAGERS.find((name) => name === manager.toLowerCase());
		if (known) {
			packageManager = known;
		} else {
			unknownManager = manager;
		}
	}

	const workingDirectory = optionalString("working_directory");
	if (workingDirectory && (isAbsolute(workingDirectory) || workingDirectory.split(/[\\/]/u).includes(".."))) {
		problems.push(`"working_directory" must be a path inside the repository`);
	}

	let scope: BlueprintScope = { allow: [...DEFAULT_SCOPE_ALLOW], deny: [...DEFAULT_SCOPE_DENY] };
	const rawScope = record.scope;
	if (rawScope !== undefined && rawScope !== null) {
		if (isRecord(rawScope)) {
			// "scope" has only ever read "allow" and "deny" and passed over any other key without a word. Its other keys
			// are open in the same way as the file's own fields, so they are named in the same warning.
			for (const key of Object.keys(rawScope)) {
				if (key === "allow" || key === "deny") {
					continue;
				}
				// The same rule one level down: `alow:` would otherwise widen the scope to the default without a word.
				const near = resembles(key, SCOPE_FIELDS);
				if (near === undefined) {
					ignored.push(`scope.${key}`);
				} else {
					problems.push(`"scope.${key}" is not a field, and looks like a misspelling of "scope.${near}"`);
				}
			}
			scope = {
				allow:
					rawScope.allow === undefined
						? [...DEFAULT_SCOPE_ALLOW]
						: strings("allow", `"scope.allow"`, rawScope.allow),
				deny:
					rawScope.deny === undefined ? [...DEFAULT_SCOPE_DENY] : strings("deny", `"scope.deny"`, rawScope.deny),
			};
		} else {
			problems.push(`"scope" must be a mapping with "allow" and "deny" lists`);
		}
	}

	// Each key of "junit" is a gate command, not a field name, so it has no unknown keys to pass over. A key that is not
	// a test, lint or build command is still refused, as it was before D-64.
	const junit: Record<string, string> = {};
	const rawJunit = record.junit;
	if (rawJunit !== undefined && rawJunit !== null) {
		if (isRecord(rawJunit)) {
			for (const [command, rawPath] of Object.entries(rawJunit)) {
				const path = typeof rawPath === "string" ? rawPath.trim() : "";
				if (!path) {
					problems.push(`"junit" must map each command to a file or folder path`);
				} else if (isAbsolute(path) || path.split(/[\\/]/u).includes("..")) {
					problems.push(`"junit" paths must be inside the repository`);
				} else {
					junit[command.trim()] = path;
				}
			}
		} else {
			problems.push(`"junit" must be a mapping from a check command to the JUnit file or folder it writes`);
		}
	}

	const services = readServices(record.services, problems, ignored);
	const runner = readRunner(record.runner, ignored);

	const blueprint: Blueprint = {
		initialize: strings("initialize"),
		maintenance: strings("maintenance"),
		test: strings("test"),
		lint: strings("lint"),
		build: strings("build"),
		browserTests: strings("browser_tests"),
		services: services.services,
		...(services.listed.length > 0 ? { listedServices: services.listed } : {}),
		secrets: strings("secrets"),
		scope,
		junit,
	};
	if (version !== undefined) {
		blueprint.version = version;
	}
	const systemPackages = strings("system_packages");
	if (systemPackages.length > 0) {
		blueprint.systemPackages = [...new Set(systemPackages)];
	}
	const allowedFailures = strings("allowed_failures");
	if (allowedFailures.length > 0) {
		blueprint.allowedFailures = [...new Set(allowedFailures)];
	}
	const runtime = optionalString("runtime");
	if (runtime) {
		blueprint.runtime = runtime;
	}
	if (packageManager) {
		blueprint.packageManager = packageManager;
		// Only when the file does not say at all: `initialize: []` says there is nothing to install.
		const install = defaultInstallCommand(packageManager);
		if (!("initialize" in record) && install) {
			blueprint.initialize = [install];
			blueprint.initializeFromPackageManager = true;
		}
	}
	if (workingDirectory) {
		blueprint.workingDirectory = workingDirectory;
	}
	if (runner.runner) {
		blueprint.runner = runner.runner;
	}
	const gates = new Set(gateCommands(blueprint));
	for (const command of Object.keys(junit)) {
		if (!gates.has(command)) {
			problems.push(`"junit" names \`${command}\`, which is not a test, lint or build command`);
		}
	}
	if (problems.length > 0) {
		throw new Error(`${source}: ${problems.join("; ")}.`);
	}
	const warning = passedOverWarning(source, {
		ignored,
		...(version !== undefined && version > BLUEPRINT_VERSION ? { newerVersion: version } : {}),
		...(unknownManager ? { unknownManager } : {}),
	});
	const runnerWarning =
		runner.notes.length > 0
			? `${source}: ${runner.notes.join("; ")}${runner.runner ? "" : ", so the checks run as if there were no runner"}.`
			: undefined;
	return { blueprint, warnings: [...(warning ? [warning] : []), ...(runnerWarning ? [runnerWarning] : [])] };
}

/**
 * THE `runner` FIELD (D-69). Nothing about it ever stops a run: a block that cannot be used as written is passed over
 * with one warning, and the checks run where they would without it. Its unknown keys join the file's other passed-over
 * fields. A value that is wrong but not needed to use the runner, such as a malformed `timeout`, is named and left out.
 */
function readRunner(raw: unknown, ignored: string[]): { runner?: BlueprintRunner; notes: string[] } {
	const notes: string[] = [];
	if (raw === undefined || raw === null) {
		return { notes };
	}
	if (!isRecord(raw)) {
		return { notes: [`"runner" must be a mapping with one of "ssh", "command" or "github_actions"`] };
	}
	for (const key of Object.keys(raw)) {
		if (!RUNNER_FIELDS.has(key)) {
			ignored.push(`runner.${key}`);
		}
	}
	const named = RUNNER_KINDS.filter((kind) => kind in raw);
	const kind = named.length === 1 ? named[0] : undefined;
	if (kind === undefined) {
		return {
			notes: [
				named.length === 0
					? `"runner" needs one of "ssh", "command" or "github_actions"`
					: `"runner" names ${named.map((kind) => `"${kind}"`).join(" and ")}, and takes exactly one`,
			],
		};
	}
	let timeoutMs: number | undefined;
	if (raw.timeout !== undefined && raw.timeout !== null) {
		timeoutMs = typeof raw.timeout === "string" ? durationMs(raw.timeout) : undefined;
		if (timeoutMs === undefined) {
			notes.push(`"runner.timeout" must be a duration such as 90s, 30m or 2h, and the usual check timeout applies`);
		}
	}
	const timeout = timeoutMs === undefined ? {} : { timeoutMs };
	if (kind !== "ssh" && raw.workdir !== undefined) {
		notes.push(`"runner.workdir" is for "ssh" only, and is ignored`);
	}
	if (kind === "github_actions") {
		const workflow = typeof raw.github_actions === "string" ? workflowFile(raw.github_actions) : undefined;
		if (!workflow) {
			return {
				notes: [
					...notes,
					`"runner.github_actions" must name a workflow file in .github/workflows/, such as relay-checks.yml`,
				],
			};
		}
		return { runner: { kind, workflow, ...timeout }, notes };
	}
	if (kind === "command") {
		const command = typeof raw.command === "string" ? raw.command.trim() : "";
		if (!command) {
			return { notes: [...notes, `"runner.command" must be the command that runs the checks`] };
		}
		return { runner: { kind, command, ...timeout }, notes };
	}
	const host = typeof raw.ssh === "string" ? raw.ssh.trim() : "";
	if (!host || /\s/u.test(host) || host.startsWith("-")) {
		return {
			notes: [...notes, `"runner.ssh" must be one host as ssh takes it: an alias from ~/.ssh/config, or user@host`],
		};
	}
	let workdir: string | undefined;
	if (raw.workdir !== undefined && raw.workdir !== null) {
		workdir = typeof raw.workdir === "string" ? raw.workdir.trim() : "";
		if (!workdir || /[\n\r\0]/u.test(workdir)) {
			notes.push(`"runner.workdir" must be one folder on the host, and ${DEFAULT_RUNNER_WORKDIR} is used`);
			workdir = undefined;
		}
	}
	return { runner: { kind, host, ...(workdir ? { workdir } : {}), ...timeout }, notes };
}

/** A workflow's file name, from `relay-checks.yml` or `.github/workflows/relay-checks.yml`, or undefined. */
function workflowFile(text: string): string | undefined {
	const name = text.trim().replace(/^\.github\/workflows\//u, "");
	return /^[\w.-]+\.ya?ml$/u.test(name) && !name.startsWith(".") ? name : undefined;
}

/** `90s`, `30m` or `2h` in milliseconds, or undefined for anything else. */
function durationMs(text: string): number | undefined {
	const match = text.trim().match(/^(\d+)\s*(s|m|h)$/u);
	const amount = Number(match?.[1]);
	if (!match || !Number.isSafeInteger(amount) || amount <= 0) {
		return undefined;
	}
	return amount * (match[2] === "h" ? 3_600_000 : match[2] === "m" ? 60_000 : 1_000);
}

/**
 * THE `services` FIELD, IN BOTH ITS FORMS (REPO-08).
 *
 * ONLY AN EXPLICIT ENTRY STARTS ANYTHING: a mapping with a `start` command, `{ name, start, stop }`, which is how
 * detection writes one now and how a person writes one by hand.
 *
 * Every other entry is how the field was written before relay started services, when it only named them: a bare name,
 * `postgres (docker-compose.yml)` as detection wrote it, a `docker compose ... up` line as the spec's example has it, a
 * note, or a mapping with a name and no `start`. Such an entry is LISTED, NEVER STARTED, and its file's test commands
 * run as they always did, with no service handling: upgrading relay starts nobody's containers and changes nobody's
 * gates (D-09). Setup and `relay blueprint verify` say once how to have them started (`listedServicesLine`).
 *
 * A field of a mapping that looks like a misspelling of `name`, `start` or `stop` is refused, as at the top level.
 */
function readServices(
	raw: unknown,
	problems: string[],
	ignored: string[],
): { services: BlueprintService[]; listed: string[] } {
	const services: BlueprintService[] = [];
	const listed: string[] = [];
	if (raw === undefined || raw === null) {
		return { services, listed };
	}
	if (typeof raw !== "string" && !Array.isArray(raw)) {
		problems.push(`"services" must be a list of mappings with "name" and "start", or of service names`);
		return { services, listed };
	}
	const entries: unknown[] = typeof raw === "string" ? [raw] : raw;
	entries.forEach((entry, index) => {
		const label = `"services" entry ${index + 1}`;
		if (typeof entry === "string") {
			const text = entry.trim();
			if (text) listed.push(text);
			return;
		}
		if (!isRecord(entry)) {
			problems.push(`${label} must be a mapping with "name" and "start", or a service's name`);
			return;
		}
		for (const key of Object.keys(entry)) {
			if (SERVICE_FIELDS.has(key)) continue;
			const near = resembles(key, SERVICE_FIELDS);
			if (near === undefined) {
				if (!ignored.includes(`services.${key}`)) ignored.push(`services.${key}`);
			} else {
				problems.push(`"services.${key}" is not a field, and looks like a misspelling of "services.${near}"`);
			}
		}
		const text = (field: string): string | undefined => {
			const value = entry[field];
			if (value === undefined || value === null) return undefined;
			if (typeof value !== "string") {
				problems.push(`${label}: "${field}" must be a string`);
				return undefined;
			}
			return value.trim() || undefined;
		};
		const name = text("name");
		const start = text("start");
		const stop = text("stop");
		if (!start) {
			// Named, not started: nothing says how.
			if (name) listed.push(name);
			else problems.push(`${label} needs a "name" and a "start" command`);
			return;
		}
		const service = checkedService(label, {
			name: name ?? (composeServiceNames(start).join(" ") || start),
			start,
			...(stop ? { stop } : {}),
		});
		if (typeof service === "string") problems.push(service);
		else services.push(service);
	});
	return { services, listed };
}

/** The line setup and `relay blueprint verify` say once for a blueprint that lists services the old way (REPO-08). */
export const LISTED_SERVICES_LINE =
	"services are listed but not started; write them as `{name, start}` (or run setup again) to have relay start them before tests";

/** `LISTED_SERVICES_LINE`, naming the entries, when the blueprint lists services the old way; otherwise undefined. */
export function listedServicesLine(blueprint: Blueprint): string | undefined {
	const listed = blueprint.listedServices ?? [];
	return listed.length > 0 ? `${LISTED_SERVICES_LINE} (${listed.join(", ")})` : undefined;
}

/**
 * A service whose start command a person wrote, or the problem with it. It runs as any command in the file does; what
 * is checked is that relay can bring it down after, so nothing it starts is left running.
 */
function checkedService(label: string, service: BlueprintService): BlueprintService | string {
	for (const [field, command] of [
		["start", service.start],
		["stop", service.stop],
	] as const) {
		if (command !== undefined && /[\n\r\0]/u.test(command)) {
			return `${label}: "${field}" must be one line of shell`;
		}
	}
	if (NAMES_PROJECT.test(service.start)) {
		return `${label}: the start command names the compose project, which relay names itself so that what it starts is its own and comes down after; leave out -p and COMPOSE_PROJECT_NAME`;
	}
	if (!isComposeStart(service.start) && service.stop === undefined) {
		return `${label}: a start command that is not \`docker compose ... up\` needs a "stop" command, so relay can bring the service down after`;
	}
	return service;
}

/**
 * The one warning naming everything reading passed over: a version newer than this relay reads, the fields it does not
 * know, and a package manager it does not know. A misspelling of a known field never reaches it, since that is refused;
 * one of a field this version has never heard of can, which is why it still says to check the spelling.
 */
function passedOverWarning(
	source: string,
	found: { ignored: readonly string[]; newerVersion?: number; unknownManager?: string },
): string | undefined {
	const names = found.ignored.map((name) => `"${name}"`).join(", ");
	const [fields, them, their] = found.ignored.length === 1 ? ["field", "it", "its"] : ["fields", "them", "their"];
	const parts: string[] = [];
	if (found.newerVersion !== undefined) {
		parts.push(
			`${source} is version ${found.newerVersion}, and this relay reads version ${BLUEPRINT_VERSION}: it loaded the fields it knows${found.ignored.length > 0 ? ` and ignored the unknown ${fields} ${names}` : ""}. Update relay to read the file as it was written.`,
		);
	} else if (found.ignored.length > 0) {
		parts.push(
			`${source}: ignored the unknown ${fields} ${names}. ` +
				`A newer relay may have written ${them}; if not, check ${their} spelling.`,
		);
	}
	if (found.unknownManager !== undefined) {
		const lead = parts.length > 0 ? "It also ignored" : `${source}: ignored`;
		parts.push(
			`${lead} "package_manager: ${found.unknownManager}", a package manager this relay does not know; it knows ${PACKAGE_MANAGERS.join(", ")}.`,
		);
	}
	return parts.length > 0 ? parts.join(" ") : undefined;
}

/**
 * The file as relay writes it: every field present, and a comment for each detected command that was left out. It only
 * ever writes a new file. An existing one is edited in place (`addTestGate`), which keeps the fields this version does
 * not know (D-64).
 */
export function renderBlueprint(
	blueprint: Blueprint,
	notes: {
		detectedOn?: string;
		sources?: string[];
		omitted?: OmittedCommand[];
		deferred?: DeferredCommand[];
		proposed?: ProposedCommand[];
		/** D-121: test commands kept though they fail tests on the base, because no other command passes there. */
		failingOnBase?: OmittedCommand[];
	} = {},
): string {
	const header = [
		"# How relay prepares and verifies this repository.",
		"# relay queue runs test, then lint, then build on each task's final commit, in a fresh sandbox or a clean checkout.",
		"# Edit freely. Secret values never belong here; list only their names.",
	];
	if (notes.detectedOn) {
		const from = notes.sources && notes.sources.length > 0 ? ` from ${notes.sources.join(", ")}` : "";
		// browser_tests are recorded, not run, so the promise is made only of the commands that were.
		const ran = blueprint.browserTests.length > 0 ? "Each command below except browser_tests" : "Each command below";
		const failing = notes.failingOnBase ?? [];
		header.push(
			failing.length > 0
				? `# Detected on ${notes.detectedOn}${from}. ${ran} ran once, and each exited 0 except the ${failing.length === 1 ? "test command" : "test commands"} noted as failing already.`
				: `# Detected on ${notes.detectedOn}${from}. ${ran} ran once and exited 0.`,
		);
	}
	if (blueprint.browserTests.length > 0) {
		header.push(
			"# browser_tests are recorded, not run: a browser suite is a gate only when it is also listed under test.",
		);
	}
	if (blueprint.services.length > 0) {
		header.push(
			"# services start before the test commands, in a compose project relay names itself, and come down after.",
		);
	}
	for (const omitted of notes.omitted ?? []) {
		header.push(`${leftOutNote(omitted.field, omitted.command)} ${omitted.reason}`);
	}
	for (const failing of notes.failingOnBase ?? []) {
		header.push(`${failingNote(failing.field, failing.command)} ${failing.reason} ${FAILING_KEPT}`);
	}
	// A reader of the file can tell which commands no file named, and why the model thought them right.
	for (const proposed of notes.proposed ?? []) {
		const because = proposed.because.replace(/\s+/gu, " ").trim().slice(0, 200);
		header.push(
			`# Proposed by the model${proposed.fixes === undefined ? ", as no file named one" : ` in place of \`${proposed.fixes}\`, which failed`}: ${proposed.field} \`${proposed.command}\`${because ? `, because ${because.replace(/\.$/u, "")}` : ""}.`,
		);
	}
	for (const deferred of notes.deferred ?? []) {
		header.push(waitingNote(deferred.field, deferred.command, deferred.reason));
	}
	// Written in this relay's schema, whatever a blueprint it was given says, since this relay is what wrote it.
	const document: Record<string, unknown> = { version: BLUEPRINT_VERSION };
	if (blueprint.runtime) {
		document.runtime = blueprint.runtime;
	}
	if (blueprint.packageManager) {
		document.package_manager = blueprint.packageManager;
	}
	for (const field of COMMAND_FIELDS) {
		document[field] = blueprint[field];
	}
	if (blueprint.browserTests.length > 0) {
		document.browser_tests = blueprint.browserTests;
	}
	// Each with its start command written out, so a reader sees what runs, and can change it (REPO-08). What was only
	// listed stays listed, as it was written.
	document.services = [
		...blueprint.services.map((service) => ({
			name: service.name,
			start: service.start,
			...(service.stop ? { stop: service.stop } : {}),
		})),
		...(blueprint.listedServices ?? []),
	];
	document.secrets = blueprint.secrets;
	if (blueprint.workingDirectory) {
		document.working_directory = blueprint.workingDirectory;
	}
	document.scope = blueprint.scope;
	if (Object.keys(blueprint.junit).length > 0) {
		document.junit = blueprint.junit;
	}
	return `${header.join("\n")}\n${stringify(document)}`;
}

/**
 * The blueprint's text with `command` added as its last test command and its JUnit output named, and everything else,
 * comments and fields this version does not know included, as it was. The text comes back unchanged when the command
 * is already a test command.
 */
export function addTestGate(text: string, command: string, junitPath: string): string {
	const current = parseBlueprint(text);
	if (current.test.includes(command)) {
		return text;
	}
	const document = parseDocument(text);
	const test = document.get("test", true);
	if (isSeq(test)) {
		test.add(document.createNode(command));
	} else {
		document.set("test", document.createNode([...current.test, command]));
	}
	const junit = document.get("junit", true);
	if (isMap(junit)) {
		junit.set(document.createNode(command), document.createNode(junitPath));
	} else {
		document.set("junit", document.createNode({ ...current.junit, [command]: junitPath }));
	}
	const updated = String(document);
	parseBlueprint(updated);
	return updated;
}

/**
 * The blueprint's text with `command` under `field`, once setup has seen it pass (REPO-03): in place of `previous` when
 * the field has it, otherwise last. Everything else stays as it was, comments and fields this version does not know
 * included, except the header's note that `command` or `previous` was left out or put off, which no longer holds.
 *
 * `previous`'s JUnit output is dropped, because the command that replaces it may not write that file; `junitPath`
 * names the output of `command` when it wrote some.
 */
export function setBlueprintCommand(
	text: string,
	field: SetupField,
	command: string,
	options: { previous?: string; junitPath?: string } = {},
): string {
	const current = parseBlueprint(text);
	const previous = options.previous === command ? undefined : options.previous;
	const list = current[field];
	const at = previous === undefined ? -1 : list.indexOf(previous);
	const next = list.includes(command)
		? list.filter((entry) => entry !== previous)
		: at >= 0
			? list.map((entry, index) => (index === at ? command : entry))
			: [...list, command];
	const settled = [command, ...(previous === undefined ? [] : [previous])];
	const staleNote = (line: string) =>
		settled.some(
			(entry) =>
				line.startsWith(leftOutNote(field, entry)) ||
				line.startsWith(deferredNote(field, entry)) ||
				line.startsWith(failingNote(field, entry)),
		);
	const unchanged =
		next.length === list.length &&
		next.every((entry, index) => entry === list[index]) &&
		(previous === undefined || current.junit[previous] === undefined) &&
		(options.junitPath === undefined || current.junit[command] === options.junitPath) &&
		!text.split("\n").some(staleNote);
	if (unchanged) {
		// Rendering the document again could change its quoting or spacing, and nothing asked for that.
		return text;
	}
	const document = parseDocument(text);
	const node = document.get(field, true);
	// Edited through the list itself where it can be, so comments on the other commands stay where they were. The item
	// is found by its text, since the parsed list drops blank entries and the node's indexes would not line up.
	const item =
		isSeq(node) && at >= 0
			? node.items.findIndex((entry) => isScalar(entry) && String(entry.value).trim() === previous)
			: -1;
	if (isSeq(node) && !list.includes(command) && item >= 0) {
		node.set(item, document.createNode(command));
	} else if (isSeq(node) && !list.includes(command) && at < 0) {
		if (node.flow && node.items.length === 0) {
			// relay writes an empty field as `[]`; a command added to it reads as the other fields' lists do.
			node.flow = false;
		}
		node.add(document.createNode(command));
	} else if (next.length !== list.length || next.some((entry, index) => entry !== list[index])) {
		// A scalar, a missing field, or a list whose entry could not be found as written: the whole list is set.
		document.set(field, document.createNode(next));
	}
	const junit = document.get("junit", true);
	if (previous !== undefined && isMap(junit)) {
		junit.delete(previous);
	}
	if (options.junitPath) {
		if (isMap(junit)) {
			junit.set(document.createNode(command), document.createNode(options.junitPath));
		} else {
			const kept = Object.fromEntries(Object.entries(current.junit).filter(([key]) => key !== previous));
			document.set("junit", document.createNode({ ...kept, [command]: options.junitPath }));
		}
	}
	const updated = String(document)
		.split("\n")
		.filter((line) => !staleNote(line))
		.join("\n");
	parseBlueprint(updated);
	return updated;
}

/**
 * The blueprint's text with the note that the ten-minute guard put `command` off turned into a note that it was left
 * out, once it has failed when tried (REPO-03). The note promised the next run would try it; after a failure nothing
 * does, until a person puts it, fixed, in the file. Text without that note comes back unchanged.
 */
export function noteBlueprintCommandLeftOut(text: string, field: SetupField, command: string, reason: string): string {
	const deferred = deferredNote(field, command);
	return text
		.split("\n")
		.map((line) => (line.startsWith(deferred) ? `${leftOutNote(field, command)} ${reason}` : line))
		.join("\n");
}

/**
 * The blueprint's text with the note that `command` was left out turned into the note that it waits (25 Nov 2026): its
 * tool is not installed, and the next run tries it first, as setup now writes for such a command. Text without that
 * note comes back unchanged.
 */
export function noteBlueprintCommandWaiting(text: string, field: SetupField, command: string, reason: string): string {
	const left = leftOutNote(field, command);
	return text
		.split("\n")
		.map((line) => (line.startsWith(left) ? waitingNote(field, command, reason) : line))
		.join("\n");
}

/** The header line of a command setup put off, or that waits for its tool: the next run tries it first. */
function waitingNote(field: SetupField, command: string, reason: string): string {
	return `${deferredNote(field, command)}: ${reason}. The next relay queue run tries it first and adds it below if it passes; until then it is not a gate.`;
}

/**
 * The commands a blueprint left out only because their tool was not installed (25 Nov 2026): "# Left out of test:
 * `python3 -m pytest` exited 1 in a clean checkout of main (… No module named pytest)." An earlier Relay wrote these,
 * and told the person to edit the file. Setup now keeps such a command waiting for its tool instead, and the next run
 * tries it first, so a repository set up before then is read for them and gets the same.
 */
export function leftOutForMissingTool(
	text: string,
): Array<{ field: SetupField; command: string; missing: MissingTool }> {
	const found: Array<{ field: SetupField; command: string; missing: MissingTool }> = [];
	for (const line of text.split("\n")) {
		const match = /^# Left out of (initialize|test|lint|build): `(.+?)` (.*)$/u.exec(line);
		if (!match) continue;
		const field = match[1] as SetupField;
		const command = match[2] ?? "";
		const reason = match[3] ?? "";
		const exit = /\bexit(?:ed)? (\d+)/u.exec(reason)?.[1];
		// The command's last line of output is what the note kept, in brackets at its end.
		const output = /\((.*)\)\.?\s*$/u.exec(reason)?.[1] ?? reason;
		const missing =
			field === "initialize"
				? undefined
				: readMissingTool(command, { exitCode: exit === undefined ? 1 : Number(exit), output: `${output}\n` });
		if (missing) found.push({ field, command, missing });
	}
	return found;
}

/**
 * The blueprint's text with the note that `command` was left out, or put off, turned into the note that it is kept
 * though it fails tests on the base (D-121): it ran there, so it is in the file and is a check while no other passes.
 * Text without either note comes back unchanged.
 */
export function noteBlueprintCommandFailing(text: string, field: SetupField, command: string, reason: string): string {
	const left = leftOutNote(field, command);
	const deferred = deferredNote(field, command);
	return text
		.split("\n")
		.map((line) =>
			line.startsWith(left) || line.startsWith(deferred)
				? `${failingNote(field, command)} ${reason} ${FAILING_KEPT}`
				: line,
		)
		.join("\n");
}

/**
 * The blueprint's text with `command` kept as a check though its tests fail on the base (D-121): its note says so, and
 * it is in `field`'s list. One a run tried from outside the file (a command that waited for its tool, 25 Nov 2026) is
 * added to the list, as detection adds one, rather than only noted.
 */
export function keepBlueprintCommandFailing(text: string, field: SetupField, command: string, reason: string): string {
	if (parseBlueprint(text)[field].includes(command)) {
		return noteBlueprintCommandFailing(text, field, command, reason);
	}
	// Adding it drops every note about it, so its note goes back with the others at the top, after.
	const added = setBlueprintCommand(text, field, command);
	return `${failingNote(field, command)} ${reason} ${FAILING_KEPT}\n${added}`;
}

/** What the note on a command kept though it fails on the base says it is for (D-121). */
const FAILING_KEPT =
	"It is kept as the check: while no other command passes here, a task is done only when it passes after the change.";

/** The start of the header line that says a test command fails tests on the base and is kept (D-121). */
function failingNote(field: SetupField, command: string): string {
	return `# Failing already: ${field} \`${command}\``;
}

/** The start of the header line that says a detected command was left out, which `setBlueprintCommand` clears. */
function leftOutNote(field: SetupField, command: string): string {
	return `# Left out of ${field}: \`${command}\``;
}

/** The start of the header line that says the ten-minute guard put a command off. */
function deferredNote(field: SetupField, command: string): string {
	return `# Not yet verified: ${field} \`${command}\``;
}

/** The blueprint's two lists `relay snapshot` adds to (E6). */
export type BlueprintListField = "system_packages" | "allowed_failures";

/**
 * The blueprint's text with `values` added to the end of `field`'s list, each once, and everything else, comments and
 * fields this version does not know included, as it was (E6: `relay snapshot --add`, `--allow-failing`). The text
 * comes back unchanged when every value is already there.
 */
export function addBlueprintEntries(text: string, field: BlueprintListField, values: readonly string[]): string {
	const current = parseBlueprint(text);
	const have = (field === "system_packages" ? current.systemPackages : current.allowedFailures) ?? [];
	const fresh = [...new Set(values.map((value) => value.trim()).filter(Boolean))].filter(
		(value) => !have.includes(value),
	);
	if (fresh.length === 0) {
		return text;
	}
	const document = parseDocument(text);
	const node = document.get(field, true);
	if (isSeq(node)) {
		if (node.flow) {
			node.flow = false;
		}
		for (const value of fresh) {
			node.add(document.createNode(value));
		}
	} else {
		document.set(field, document.createNode([...have, ...fresh]));
	}
	const updated = String(document);
	parseBlueprint(updated);
	return updated;
}

export async function writeBlueprint(repoPath: string, text: string): Promise<string> {
	const path = join(repoPath, BLUEPRINT_PATH);
	await mkdir(dirname(path), { recursive: true });
	await writeFile(path, text);
	return path;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
