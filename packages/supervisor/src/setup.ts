/**
 * Setting a repository up (REPO-03): each command tried once in a clean checkout, one timed line per command as it
 * completes, the ten-minute guard, and what this machine has verified.
 *
 * The same lines go to the queue log, the terminal and the panel, so they are all written here. What has been verified
 * is kept beside the queue (D-25), not in the blueprint: the file is shared by committing it, and a command that passed
 * on one machine has not passed on the next.
 */

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type Blueprint, type DeferredCommand, SETUP_FIELDS, type SetupField } from "./blueprint.js";
import { junitXmlFiles } from "./checks.js";
import { type CommandOptions, commandSucceeded, type GateRun, runCommand } from "./gates.js";
import { parseJUnit, type TestRecord, type TestTotals, totalsOf } from "./report/junit.js";

/**
 * How long setup may take before it puts build off (LOGIN_PLAN §2 F3). Install, the tests and lint always run: without
 * install and the tests no task could be verified, and lint is quick next to a build. Services are only named in the
 * blueprint and nothing starts them (D-09), so there is nothing of theirs to put off.
 */
export const SETUP_GUARD_MS = 10 * 60 * 1000;

/** Where a queue keeps what setup verified, beside `queue.json` (D-25). */
export const SETUP_RECORD_FILE = "setup.json";

const MAX_STEP_OUTPUT = 4000;
const FIELD_WIDTH = Math.max(...SETUP_FIELDS.map((field) => field.length));

/**
 * One command setup ran, and how it went. Its field is a setup field, except in "Verify now", which also runs
 * `maintenance` and prints its line the same way.
 */
export interface SetupStep<Field extends string = SetupField> {
	field: Field;
	command: string;
	outcome: "passed" | "failed" | "timed out";
	exitCode: number | null;
	durationMs: number;
	/** Counts from the JUnit output the command wrote, when it wrote any (D-45). */
	tests?: TestTotals;
	/** The end of the output of a command that did not pass. */
	output?: string;
}

export interface SetupRun<Field extends string = SetupField> {
	step: SetupStep<Field>;
	run: GateRun;
	/** The JUnit file, or a folder with XML in it, appeared where the command was asked to write it. */
	junitWritten: boolean;
}

/**
 * Runs one setup command in `cwd` and reads the JUnit output it was asked for. The checkout is clean, so any file at
 * `junitPath` afterwards is this run's.
 */
export async function runSetupStep<Field extends string = SetupField>(
	field: Field,
	command: string,
	cwd: string,
	options: CommandOptions & { junitPath?: string },
): Promise<SetupRun<Field>> {
	const { junitPath, ...commandOptions } = options;
	const run = await runCommand(command, cwd, commandOptions);
	const files = junitPath ? await junitXmlFiles(join(cwd, junitPath)) : [];
	const records: TestRecord[] = [];
	for (const file of files) {
		records.push(...parseJUnit(await readFile(file, "utf8").catch(() => "")));
	}
	const passed = commandSucceeded(run);
	const step: SetupStep<Field> = {
		field,
		command,
		outcome: run.timedOut ? "timed out" : passed ? "passed" : "failed",
		exitCode: run.exitCode,
		durationMs: run.durationMs,
		...(files.length > 0 ? { tests: totalsOf(records) } : {}),
		...(passed ? {} : { output: run.output.slice(-MAX_STEP_OUTPUT) }),
	};
	return { step, run, junitWritten: files.length > 0 };
}

/**
 * The line a command's result reads as, everywhere setup is shown:
 * `✓ test         npm test   42 passed, 0 failed   18.3 s`, or `✗ lint         npm run lint   exit 1   2.1 s`.
 */
export function formatSetupStep(step: SetupStep<string>): string {
	return setupLine(
		step.outcome === "passed" ? "✓" : "✗",
		step.field,
		step.command,
		describeOutcome(step),
		formatSetupDuration(step.durationMs),
	);
}

/** The line of a command the guard put off: `· build        npm run build   not yet verified`. */
export function formatDeferred(command: DeferredCommand): string {
	return setupLine("·", command.field, command.command, "not yet verified");
}

/** What a result comes to, without the command or its time: `42 passed, 0 failed`, `ok`, `exit 1`, `timed out`. */
export function describeOutcome(step: SetupStep<string>): string {
	const counts = step.tests ? testCounts(step.tests) : undefined;
	if (step.outcome === "passed") {
		return counts ?? "ok";
	}
	const how =
		step.outcome === "timed out" ? "timed out" : step.exitCode === null ? "no exit code" : `exit ${step.exitCode}`;
	return counts ? `${how}, ${counts}` : how;
}

export function testCounts(totals: TestTotals): string {
	const passed = totals.tests - totals.failed - totals.skipped;
	return `${passed} passed, ${totals.failed} failed${totals.skipped > 0 ? `, ${totals.skipped} skipped` : ""}`;
}

/** `2.1 s` under a minute, then `3 min 4 s`: short, and in the units a person reads a wait in (LOGIN_PLAN §9). */
export function formatSetupDuration(ms: number): string {
	// Rounded first, so 59.96 s reads as `1 min`, not `60.0 s`.
	const tenths = Math.round(Math.max(0, ms) / 100);
	if (tenths < 600) {
		return `${(tenths / 10).toFixed(1)} s`;
	}
	const seconds = Math.round(ms / 1000);
	const rest = seconds % 60;
	return `${Math.floor(seconds / 60)} min${rest > 0 ? ` ${rest} s` : ""}`;
}

function setupLine(mark: string, field: string, command: string, ...rest: string[]): string {
	return [`${mark} ${field.padEnd(FIELD_WIDTH)}`, command, ...rest].join("   ");
}

export interface SetupProjection {
	elapsedMs: number;
	/** What each command still to run is taken to need: the average of the runs so far. */
	perCommandMs: number;
	projectedMs: number;
}

/**
 * The whole of setup, projected from what it has seen so far: the time it has taken, plus each command still to run at
 * the average of the runs before it. Nothing about a command is known before it runs, so the runs so far are the best
 * guide there is, and a slow install makes the guess slower, which is the side to err on.
 */
export function projectSetup(elapsedMs: number, runs: number, remaining: number): SetupProjection {
	const perCommandMs = runs > 0 ? elapsedMs / runs : elapsedMs;
	return { elapsedMs, perCommandMs, projectedMs: elapsedMs + perCommandMs * remaining };
}

/** A command this machine has verified: by running it, or because the blueprint named it before there was a record. */
export interface VerifiedCommand {
	field: SetupField;
	command: string;
	at: string;
	how: "passed" | "found";
}

/** A command that failed when setup tried it, with its failing tests when it wrote JUnit output (D-64). */
export interface UnverifiedCommand extends DeferredCommand {
	at: string;
	tests?: TestTotals;
}

/** What setup verified on this machine, beside the queue (D-25). */
export interface SetupRecord {
	/** When the record last changed. It is written after the blueprint, so a blueprint changed later is newer. */
	updatedAt: string;
	/** The branch and commit setup last ran commands on. */
	base?: string;
	commit?: string;
	/** The relay version that ran them. */
	relay?: string;
	/** Whether the main checkout had uncommitted changes when setup began (LOGIN_BUILD §4.1). */
	workingTree?: WorkingTreeState;
	verified: VerifiedCommand[];
	/** Put off by the guard. Not gates until they pass. */
	notYetVerified: DeferredCommand[];
	/** Failed when tried. Never gates (D-09); kept with their failing tests, as D-64 records them. */
	unverified: UnverifiedCommand[];
	/** The latest line of each command tried, without its output. */
	steps: SetupStep[];
}

export interface WorkingTreeState {
	clean: boolean;
	/** Paths `git status` lists: staged, unstaged and untracked. */
	changes: number;
}

export function emptySetupRecord(at = new Date().toISOString()): SetupRecord {
	return { updatedAt: at, verified: [], notYetVerified: [], unverified: [], steps: [] };
}

/**
 * The record for a blueprint this machine found rather than wrote: a hand-written file, a teammate's, or one an earlier
 * relay detected. Its commands are taken as verified, as they always were (D-09), so upgrading changes nothing; only a
 * command changed after this is tried before it becomes a gate.
 */
export function recordFoundBlueprint(blueprint: Blueprint, at = new Date().toISOString()): SetupRecord {
	return {
		...emptySetupRecord(at),
		verified: SETUP_FIELDS.flatMap((field) =>
			blueprint[field].map((command) => ({ field, command, at, how: "found" as const })),
		),
	};
}

/** The record with each step applied: a pass is verified, a failure unverified, and neither is put off any more. */
export function applySetupSteps(record: SetupRecord, steps: readonly SetupStep[], at: string): SetupRecord {
	const same = (step: SetupStep) => (entry: { field: SetupField; command: string }) =>
		entry.field === step.field && entry.command === step.command;
	let next: SetupRecord = { ...record, updatedAt: at };
	for (const step of steps) {
		const other = (entry: { field: SetupField; command: string }) => !same(step)(entry);
		next = {
			...next,
			verified: [
				...next.verified.filter(other),
				...(step.outcome === "passed"
					? [{ field: step.field, command: step.command, at, how: "passed" as const }]
					: []),
			],
			notYetVerified: next.notYetVerified.filter(other),
			unverified: [
				...next.unverified.filter(other),
				...(step.outcome === "passed"
					? []
					: [
							{
								field: step.field,
								command: step.command,
								reason: describeOutcome(step),
								at,
								...(step.tests ? { tests: step.tests } : {}),
							},
						]),
			],
			steps: [...next.steps.filter(other), withoutOutput(step)],
		};
	}
	return next;
}

function withoutOutput(step: SetupStep): SetupStep {
	const { output: _output, ...kept } = step;
	return kept;
}

export function isVerified(record: SetupRecord, field: SetupField, command: string): boolean {
	return record.verified.some((entry) => entry.field === field && entry.command === command);
}

/**
 * The commands this machine has not verified yet, in the order setup tries them: those in the blueprint that are new or
 * changed since setup, then those the guard put off.
 */
export function pendingSetupCommands(
	blueprint: Blueprint,
	record: SetupRecord,
): Array<{ field: SetupField; command: string }> {
	const pending: Array<{ field: SetupField; command: string }> = [];
	for (const field of SETUP_FIELDS) {
		for (const command of blueprint[field]) {
			if (!isVerified(record, field, command)) {
				pending.push({ field, command });
			}
		}
		for (const deferred of record.notYetVerified) {
			if (deferred.field === field && !blueprint[field].includes(deferred.command)) {
				pending.push({ field, command: deferred.command });
			}
		}
	}
	return pending;
}

/**
 * The blueprint with only the commands this machine has verified, which is what a run may use: a command that is not
 * verified is never a gate, so the queue's rule that it needs a gate that passes still holds (D-09).
 */
export function verifiedBlueprint(blueprint: Blueprint, record: SetupRecord): Blueprint {
	const keep = (field: SetupField) => blueprint[field].filter((command) => isVerified(record, field, command));
	const kept: Blueprint = {
		...blueprint,
		initialize: keep("initialize"),
		test: keep("test"),
		lint: keep("lint"),
		build: keep("build"),
	};
	const gates = new Set([...kept.test, ...kept.lint, ...kept.build]);
	kept.junit = Object.fromEntries(Object.entries(blueprint.junit).filter(([command]) => gates.has(command)));
	return kept;
}

export function setupRecordPath(queueDir: string): string {
	return join(queueDir, SETUP_RECORD_FILE);
}

/** The queue's setup record, or undefined when setup has not run here or the file cannot be read. */
export async function readSetupRecord(queueDir: string): Promise<SetupRecord | undefined> {
	let value: unknown;
	try {
		value = JSON.parse(await readFile(setupRecordPath(queueDir), "utf8"));
	} catch {
		return undefined;
	}
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		return undefined;
	}
	const record = value as Partial<SetupRecord>;
	const list = <T>(items: T[] | undefined): T[] => (Array.isArray(items) ? items : []);
	return {
		...record,
		updatedAt: typeof record.updatedAt === "string" ? record.updatedAt : new Date(0).toISOString(),
		verified: list(record.verified),
		notYetVerified: list(record.notYetVerified),
		unverified: list(record.unverified),
		steps: list(record.steps),
	};
}

export async function writeSetupRecord(queueDir: string, record: SetupRecord): Promise<string> {
	const file = setupRecordPath(queueDir);
	await mkdir(queueDir, { recursive: true });
	const temp = `${file}.${process.pid}.tmp`;
	await writeFile(temp, `${JSON.stringify(record, null, 2)}\n`);
	await rename(temp, file);
	return file;
}

/**
 * One line naming what a blueprint holds, for the line that says it was saved:
 * `runtime node 22; initialize \`npm ci\`; test \`npm test\`; secret names DATABASE_URL`.
 */
export function describeBlueprintContents(blueprint: Blueprint): string {
	const parts: string[] = [];
	if (blueprint.runtime) {
		parts.push(`runtime ${blueprint.runtime}`);
	}
	for (const field of SETUP_FIELDS) {
		if (blueprint[field].length > 0) {
			parts.push(`${field} ${blueprint[field].map((command) => `\`${command}\``).join(", ")}`);
		}
	}
	if (blueprint.services.length > 0) {
		parts.push(`services ${blueprint.services.join(", ")}`);
	}
	if (blueprint.secrets.length > 0) {
		parts.push(`secret names ${blueprint.secrets.join(", ")}`);
	}
	return parts.length > 0 ? parts.join("; ") : "no commands";
}
