import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { isMap, isSeq, parse, parseDocument, stringify } from "yaml";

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

/** How to prepare and verify one repository (D-09). */
export interface Blueprint {
	runtime?: string;
	/** Runs once in each new task worktree, before anything else. */
	initialize: string[];
	/** Runs before every attempt, and in every clean checkout after `initialize`. */
	maintenance: string[];
	/** The gates, run in this order: test, then lint, then build. */
	test: string[];
	lint: string[];
	build: string[];
	/** Services the project expects. Named for the agent; nothing starts them. */
	services: string[];
	/** Environment variable names the commands need. Values never go in this file. */
	secrets: string[];
	/** Where every command runs, relative to the repository root. */
	workingDirectory?: string;
	scope: BlueprintScope;
	/** The JUnit output of a gate command: a file, or a folder of files, relative to the working directory (D-45). */
	junit: Record<string, string>;
}

/** A detected command that failed when it was tried, and so was left out of the file. */
export interface OmittedCommand {
	field: "initialize" | "test" | "lint" | "build";
	command: string;
	reason: string;
}

const COMMAND_FIELDS = ["initialize", "maintenance", "test", "lint", "build"] as const;
const KNOWN_FIELDS = new Set<string>([
	"runtime",
	...COMMAND_FIELDS,
	"services",
	"secrets",
	"working_directory",
	"scope",
	"junit",
]);

/** The commands a task must pass, in order. */
export function gateCommands(blueprint: Blueprint): string[] {
	return [...blueprint.test, ...blueprint.lint, ...blueprint.build];
}

export async function loadBlueprint(repoPath: string): Promise<Blueprint | undefined> {
	let text: string;
	try {
		text = await readFile(join(repoPath, BLUEPRINT_PATH), "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			return undefined;
		}
		throw error;
	}
	return parseBlueprint(text);
}

export function parseBlueprint(text: string, source = BLUEPRINT_PATH): Blueprint {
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
	for (const key of Object.keys(record)) {
		if (!KNOWN_FIELDS.has(key)) {
			problems.push(`unknown field "${key}"`);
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

	const workingDirectory = optionalString("working_directory");
	if (workingDirectory && (isAbsolute(workingDirectory) || workingDirectory.split(/[\\/]/u).includes(".."))) {
		problems.push(`"working_directory" must be a path inside the repository`);
	}

	let scope: BlueprintScope = { allow: [...DEFAULT_SCOPE_ALLOW], deny: [...DEFAULT_SCOPE_DENY] };
	const rawScope = record.scope;
	if (rawScope !== undefined && rawScope !== null) {
		if (isRecord(rawScope)) {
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
			problems.push(`"junit" must be a mapping from a gate command to the JUnit file or folder it writes`);
		}
	}

	const blueprint: Blueprint = {
		initialize: strings("initialize"),
		maintenance: strings("maintenance"),
		test: strings("test"),
		lint: strings("lint"),
		build: strings("build"),
		services: strings("services"),
		secrets: strings("secrets"),
		scope,
		junit,
	};
	const runtime = optionalString("runtime");
	if (runtime) {
		blueprint.runtime = runtime;
	}
	if (workingDirectory) {
		blueprint.workingDirectory = workingDirectory;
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
	return blueprint;
}

/** The file as relay writes it: every field present, and a comment for each detected command that was left out. */
export function renderBlueprint(
	blueprint: Blueprint,
	notes: { detectedOn?: string; sources?: string[]; omitted?: OmittedCommand[] } = {},
): string {
	const header = [
		"# How relay prepares and verifies this repository.",
		"# relay queue runs test, then lint, then build on each task's final commit, in a fresh sandbox or a clean checkout.",
		"# Edit freely. Secret values never belong here; list only their names.",
	];
	if (notes.detectedOn) {
		const from = notes.sources && notes.sources.length > 0 ? ` from ${notes.sources.join(", ")}` : "";
		header.push(`# Detected on ${notes.detectedOn}${from}. Each command below ran once and exited 0.`);
	}
	for (const omitted of notes.omitted ?? []) {
		header.push(`# Left out of ${omitted.field}: \`${omitted.command}\` ${omitted.reason}`);
	}
	const document: Record<string, unknown> = {};
	if (blueprint.runtime) {
		document.runtime = blueprint.runtime;
	}
	for (const field of COMMAND_FIELDS) {
		document[field] = blueprint[field];
	}
	document.services = blueprint.services;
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
 * comments included, as it was. The text comes back unchanged when the command is already a test command.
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

export async function writeBlueprint(repoPath: string, text: string): Promise<string> {
	const path = join(repoPath, BLUEPRINT_PATH);
	await mkdir(dirname(path), { recursive: true });
	await writeFile(path, text);
	return path;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
