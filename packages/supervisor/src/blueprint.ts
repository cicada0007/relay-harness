import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { isMap, isScalar, isSeq, parse, parseDocument, stringify } from "yaml";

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

/** A blueprint as read, and what reading it passed over (D-64). */
export interface ParsedBlueprint {
	blueprint: Blueprint;
	/** At most one: the fields this version does not know, by name, for the caller to log where people will see it. */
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
	"runtime",
	...COMMAND_FIELDS,
	"services",
	"secrets",
	"working_directory",
	"scope",
	"junit",
]);

/**
 * The fields D-64 says a newer relay will write. They are passed over with a warning like any unknown field, and are
 * never taken for a misspelling of a field this version knows.
 *
 * A RULE FOR EVERY FIELD ADDED LATER: its name must not be within the edit distance `resembles` allows of a field in
 * KNOWN_FIELDS, or a relay that predates it will refuse the file as a misspelling. Name new fields distinctly.
 */
const NEWER_FIELDS = new Set<string>(["version", "package_manager", "browser_tests", "verified"]);

const SCOPE_FIELDS = new Set<string>(["allow", "deny"]);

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
	return { blueprint, warnings: ignored.length > 0 ? [ignoredWarning(source, ignored)] : [] };
}

/**
 * The one warning naming every field passed over. A misspelling of a known field never reaches it, since that is
 * refused; one of a field this version has never heard of can, which is why it still says to check the spelling.
 */
function ignoredWarning(source: string, ignored: readonly string[]): string {
	const names = ignored.map((name) => `"${name}"`).join(", ");
	const [fields, them, their] = ignored.length === 1 ? ["field", "it", "its"] : ["fields", "them", "their"];
	return (
		`${source}: ignored the unknown ${fields} ${names}. ` +
		`A newer relay may have written ${them}; if not, check ${their} spelling.`
	);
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
	} = {},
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
		header.push(`${leftOutNote(omitted.field, omitted.command)} ${omitted.reason}`);
	}
	// A reader of the file can tell which commands no file named, and why the model thought them right.
	for (const proposed of notes.proposed ?? []) {
		const because = proposed.because.replace(/\s+/gu, " ").trim().slice(0, 200);
		header.push(
			`# Proposed by the model${proposed.fixes === undefined ? ", as no file named one" : ` in place of \`${proposed.fixes}\`, which failed`}: ${proposed.field} \`${proposed.command}\`${because ? `, because ${because.replace(/\.$/u, "")}` : ""}.`,
		);
	}
	for (const deferred of notes.deferred ?? []) {
		header.push(
			`${deferredNote(deferred.field, deferred.command)}: ${deferred.reason}. The next relay queue run tries it first and adds it below if it passes; until then it is not a gate.`,
		);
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
			(entry) => line.startsWith(leftOutNote(field, entry)) || line.startsWith(deferredNote(field, entry)),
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

/** The start of the header line that says a detected command was left out, which `setBlueprintCommand` clears. */
function leftOutNote(field: SetupField, command: string): string {
	return `# Left out of ${field}: \`${command}\``;
}

/** The start of the header line that says the ten-minute guard put a command off. */
function deferredNote(field: SetupField, command: string): string {
	return `# Not yet verified: ${field} \`${command}\``;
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
