/**
 * Setting a repository up (REPO-03): each command tried once in a clean checkout, one timed line per command as it
 * completes, the ten-minute guard, and what this machine has verified.
 *
 * The same lines go to the queue log, the terminal and the panel, so they are all written here. What has been verified
 * is kept beside the queue (D-25), not in the blueprint: the file is shared by committing it, and a command that passed
 * on one machine has not passed on the next.
 */

import { mkdir, readFile, realpath, rename, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { type Blueprint, type DeferredCommand, SETUP_FIELDS, type SetupField } from "./blueprint.js";
import { junitXmlFiles } from "./checks.js";
import { failingTestNames, runTestCounts } from "./failing-tests.js";
import { type CommandOptions, commandSucceeded, type GateRun, runCommand } from "./gates.js";
import { type LintFindings, type LintPaths, parseLintFindings, repoPath } from "./lint-findings.js";
import { parseJUnit, type TestRecord, type TestTotals, totalsOf } from "./report/junit.js";
import type { ServicesOutcome } from "./services.js";

/**
 * How long setup may take before it puts build off (LOGIN_PLAN §2 F3). Install, the tests and lint always run: without
 * install and the tests no task could be verified, and lint is quick next to a build. The services the tests need are
 * started with them (REPO-08), so they are never put off on their own.
 */
export const SETUP_GUARD_MS = 10 * 60 * 1000;

/** Where a queue keeps what setup verified, beside `queue.json` (D-25). */
export const SETUP_RECORD_FILE = "setup.json";

const MAX_STEP_OUTPUT = 4000;
const FIELD_WIDTH = Math.max(...SETUP_FIELDS.map((field) => field.length));

/**
 * How many failing tests a command's record keeps (REPO-11): enough to brief a first task with their names, and not a
 * whole broken suite in a file beside the queue. The counts from JUnit still say how many failed in all.
 */
export const MAX_FAILING_TESTS = 20;
const MAX_MESSAGE_CHARS = 200;

/** A test that failed when setup ran the command, from its JUnit output (D-45). */
export interface FailingTest {
	suite: string;
	name: string;
	/**
	 * The test's file, relative to the repository root, when the runner named it: in a `file` attribute, a suite named
	 * by its path (Vitest), or the first frame of its stack inside the checkout (Node's runner names none otherwise).
	 */
	file?: string;
	message?: string;
}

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
	/** The tests that failed, from that output, at most MAX_FAILING_TESTS of them (REPO-11). */
	failing?: FailingTest[];
	/** What a lint command that did not pass reported: its errors, and the files they are in (REPO-11). */
	lint?: LintFindings;
	/** The end of the output of a command that did not pass. */
	output?: string;
	/** `model` for a command the model proposed rather than one the repository's files name (REPO-05). */
	origin?: CommandOrigin;
	/** Why the model proposed it, in its words: one line. */
	because?: string;
	/** The command that failed, which the model proposed this one in place of. */
	fixes?: string;
}

/**
 * Where a command came from, when it was not from the repository's files or a person: `model`, a command the model
 * proposed and setup guarded and tried like any other (REPO-05).
 */
export type CommandOrigin = "model";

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
	options: CommandOptions & {
		junitPath?: string;
		/** The checkout's root, when the command runs in a folder under it: what the files it names are relative to. */
		root?: string;
	},
): Promise<SetupRun<Field>> {
	const { junitPath, root, ...commandOptions } = options;
	const run = await runCommand(command, cwd, commandOptions);
	const files = junitPath ? await junitXmlFiles(join(cwd, junitPath)) : [];
	const records: TestRecord[] = [];
	for (const file of files) {
		records.push(...parseJUnit(await readFile(file, "utf8").catch(() => ""), { locations: true }));
	}
	const passed = commandSucceeded(run);
	// REPO-11: what failed is kept for a first task, named by paths in the repository rather than in this checkout,
	// which is gone once setup is done.
	const paths = passed ? undefined : await checkoutPaths(cwd, root ?? cwd);
	const failing = paths ? failingTests(records, paths) : [];
	const lint = paths && field === "lint" ? parseLintFindings(run.output, paths) : undefined;
	const step: SetupStep<Field> = {
		field,
		command,
		outcome: run.timedOut ? "timed out" : passed ? "passed" : "failed",
		exitCode: run.exitCode,
		durationMs: run.durationMs,
		...(files.length > 0 ? { tests: totalsOf(records) } : {}),
		...(failing.length > 0 ? { failing } : {}),
		...(lint ? { lint } : {}),
		...(passed ? {} : { output: run.output.slice(-MAX_STEP_OUTPUT) }),
	};
	return { step, run, junitWritten: files.length > 0 };
}

async function checkoutPaths(cwd: string, root: string): Promise<LintPaths> {
	const real = await realpath(root).catch(() => root);
	return { cwd, roots: real === root ? [root] : [root, real] };
}

/** The failing tests among `records`, at most MAX_FAILING_TESTS, each with its file when the runner says which. */
export function failingTests(records: readonly TestRecord[], paths: LintPaths): FailingTest[] {
	return records
		.filter((record) => record.status === "fail" || record.status === "error")
		.slice(0, MAX_FAILING_TESTS)
		.map((record) => {
			const file = testFile(record, paths);
			return {
				suite: record.suite,
				name: record.name,
				...(file ? { file } : {}),
				...(record.message ? { message: record.message.slice(0, MAX_MESSAGE_CHARS) } : {}),
			};
		});
}

// An absolute path with an extension, as a stack frame prints one: `(/repo/test/checks.js:10:10)`.
const ABSOLUTE_PATH = /(?:^|[\s("'`])(\/(?:[^\s:()"'`]+\/)*[^\s:()"'`/]+\.[A-Za-z0-9]{1,8})(?=[:)"'`\s]|$)/gmu;

/**
 * Where a failing test lives, relative to the repository root: the runner's `file` attribute, then a suite named by a
 * path (Vitest names suites by file), then the first path in its failure's text that is inside the checkout and not in
 * a dependency (Node's runner gives only a stack). Only an absolute path in that text is taken: a relative one in a
 * message may be anything.
 */
function testFile(record: TestRecord, paths: LintPaths): string | undefined {
	const attribute = record.file ? repoPath(record.file, paths) : undefined;
	if (attribute) return attribute;
	if (/[\\/]/u.test(record.suite) || /\.[A-Za-z]{1,4}$/u.test(record.suite)) {
		const suite = repoPath(record.suite, paths);
		if (suite) return suite;
	}
	for (const [, found] of (record.detail ?? "").matchAll(ABSOLUTE_PATH)) {
		const file = found && isAbsolute(found) ? repoPath(found, paths) : undefined;
		if (file) return file;
	}
	return undefined;
}

/**
 * The line a command's result reads as, everywhere setup is shown:
 * `✓ test         npm test   42 passed, 0 failed   18.3 s`, or `✗ lint         npm run lint   exit 1   2.1 s`. A command
 * the model proposed says so after it, `(proposed)` or `(proposed fix)`, since no file of the repository names it.
 */
export function formatSetupStep(step: SetupStep<string>): string {
	return setupLine(
		step.outcome === "passed" ? "✓" : "✗",
		step.field,
		step.command,
		...(step.origin === "model" ? [step.fixes === undefined ? "(proposed)" : "(proposed fix)"] : []),
		describeOutcome(step),
		formatSetupDuration(step.durationMs),
	);
}

/**
 * The line of a command the guard put off, `· build        npm run build   not yet verified`, or of a test command
 * whose services could not be up here (REPO-08): `· test         npm test   needs services: not verified here`.
 */
export function formatDeferred(command: DeferredCommand): string {
	return setupLine(
		"·",
		command.field,
		command.command,
		command.needsServices
			? "needs services: not verified here"
			: command.missing
				? `${command.missing.tool} isn't installed here`
				: "not yet verified",
	);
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

/** A timed line in setup's columns, for what is not a command's result: the services' lines (REPO-08). */
export function formatSetupLine(mark: string, field: string, command: string, ...rest: string[]): string {
	return setupLine(mark, field, command, ...rest);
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
	/** `model` when the model proposed it (REPO-05). */
	origin?: CommandOrigin;
}

/** A command that failed when setup tried it, with its failing tests when it wrote JUnit output (D-64). */
export interface UnverifiedCommand extends DeferredCommand {
	at: string;
	tests?: TestTotals;
	/** Which tests failed, for a first task that fixes them (REPO-11). */
	failing?: FailingTest[];
	/** What a failing lint command reported, for a first task that fixes it (REPO-11). */
	lint?: LintFindings;
	/** `model` when the model proposed it (REPO-05), so its failure is not read as the repository's. */
	origin?: CommandOrigin;
	/** The task branch it passed on, once the task chosen to fix it was verified (REPO-06). Still not a gate. */
	passedOn?: BranchPass;
	/**
	 * D-121: a test command that ran on the base and failed tests there, as opposed to one that could not run at all.
	 * While no command passes on the base, it is the check of every task (`verifiedBlueprint`).
	 */
	failsOnBase?: FailsOnBase;
}

/**
 * A TEST COMMAND THAT RUNS, AND FAILS ON THE BASE (D-121).
 *
 * Setup tried it in a clean checkout of the base and it ran the tests, and some failed: main is red. That is not the
 * command's fault, so it is not dropped. While no test, lint or build command passes on the base, it is the check of
 * every task, and a task is proven only when it passes after the change: a task that fixes the red tests is proven
 * when they go green, and one that leaves them red is not. A command that could not run at all (not found, timed out,
 * no test result in its output) is no such command, and is still kept out of the gates (D-09).
 */
export interface FailsOnBase {
	at: string;
	/** The commit of the base it failed on. It is tried again only once the base has moved past it. */
	commit?: string;
}

/** A unittest run's summary line when tests failed or errored: `FAILED (failures=1)`, `FAILED (errors=2, skipped=1)`. */
const UNITTEST_FAILED = /^FAILED \((?:failures|errors)=\d+/mu;

/**
 * Whether a test step that did not pass ran the tests and some failed (D-121), rather than not running at all. It must
 * have exited with a code other than the shell's "cannot run" (126) and "not found" (127), and say tests failed: in its
 * JUnit output, or in its output the way the common runners print a failed test or their summary.
 */
export function failedTestsOnBase(step: SetupStep<string>): boolean {
	if (step.field !== "test" || step.outcome !== "failed" || step.exitCode === null) return false;
	if (step.exitCode === 0 || step.exitCode === 126 || step.exitCode === 127) return false;
	if ((step.tests?.failed ?? 0) > 0 || (step.failing?.length ?? 0) > 0) return true;
	const output = step.output ?? "";
	return (
		UNITTEST_FAILED.test(output) || failingTestNames(output) !== undefined || (runTestCounts(output)?.failed ?? 0) > 0
	);
}

/** The failing-on-base mark an unverified entry holds, when it holds one that can be read: the record may be edited. */
export function failsOnBaseOf(entry: UnverifiedCommand | undefined): FailsOnBase | undefined {
	const mark: unknown = entry?.failsOnBase;
	if (typeof mark !== "object" || mark === null) return undefined;
	const { at, commit } = mark as Record<string, unknown>;
	return typeof at === "string" && (commit === undefined || typeof commit === "string")
		? (mark as FailsOnBase)
		: undefined;
}

/** Whether the record says `command` ran on the base and failed tests there, the last time it was tried (D-121). */
export function failsOnBase(record: SetupRecord, field: SetupField, command: string): boolean {
	return (
		field === "test" &&
		!isVerified(record, field, command) &&
		failsOnBaseOf(record.unverified.find((entry) => entry.field === field && entry.command === command)) !== undefined
	);
}

/**
 * The answer to the one offer to commit the blueprint, made at the end of a setup that wrote it (REPO-07). Kept so the
 * offer is never made again, in the terminal or in the panel, whichever it was answered in.
 */
export interface CommitOffer {
	at: string;
	answer: "yes" | "no";
	/** The commit made, when the answer was yes and the commit went through. */
	commit?: string;
}

/**
 * WHERE A FAILING COMMAND'S FIX PASSED (REPO-06).
 *
 * When a task chosen to fix a failing setup command is verified, the run tries the command once on the task's branch,
 * and a pass is kept here. It is not a pass on the base, so the command is still no gate: tasks start from the base,
 * where it still fails until the branch is merged. The pre-task check of each later run tries it on the base instead,
 * and it becomes a gate the first time it passes there.
 */
export interface BranchPass {
	/** The task that fixed it. */
	task: string;
	branch: string;
	/** The commit of the branch it passed on. */
	commit: string;
	at: string;
	/** Its test counts there, when it wrote JUnit output. */
	tests?: TestTotals;
	/**
	 * A commit of the base it is known not to pass on: the one the task's branch left, then each one a pre-task check
	 * tried it on and saw it fail. Trying it again there would only fail again, so it is tried once the base has moved.
	 */
	baseCommit?: string;
}

/**
 * The last time every command of the blueprint was run in order, by the panel's Verify now or by `relay blueprint
 * verify` (REPO-07). Kept so the result outlives the panel, which holds a verification for an hour.
 */
export interface VerificationRecord {
	startedAt: string;
	finishedAt: string;
	base: string;
	/** The commit of the base the commands ran on. */
	commit?: string;
	passed: boolean;
	/** Why it did not pass. */
	message?: string;
	/** Each command's line, in the order they ran, `maintenance` included, without their output. */
	steps: SetupStep<string>[];
}

/**
 * The services setup brought up for the test commands, the last time it ran any that need them (REPO-08). Kept so
 * what verified a test command can be told apart: with its services up, or not tried because they could not be.
 */
export interface ServicesRecord extends ServicesOutcome {
	at: string;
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
	/** The answer to the offer to commit the blueprint, once it has one. */
	commitOffer?: CommitOffer;
	lastVerify?: VerificationRecord;
	/** The services the test commands last ran with in setup (REPO-08). */
	services?: ServicesRecord;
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
			// An install filled from `package_manager` is not in the file, so nobody wrote or ran it: it is tried first.
			field === "initialize" && blueprint.initializeFromPackageManager
				? []
				: blueprint[field].map((command) => ({ field, command, at, how: "found" as const })),
		),
	};
}

/**
 * The record with each step applied: a pass is verified, a failure unverified, and neither is put off any more. A
 * command the model proposed keeps `origin: "model"` when it is tried again later, by then from the blueprint (REPO-05).
 * `commit` is the commit of the base the steps ran on.
 *
 * A failure keeps the branch its fix passed on (REPO-06): the branch may just not be merged yet, and the command is to
 * be tried again once the base moves past `commit`. A pass needs it no more: the command is a gate.
 */
export function applySetupSteps(
	record: SetupRecord,
	steps: readonly SetupStep[],
	at: string,
	commit?: string,
): SetupRecord {
	const same = (step: SetupStep) => (entry: { field: SetupField; command: string }) =>
		entry.field === step.field && entry.command === step.command;
	let next: SetupRecord = { ...record, updatedAt: at };
	for (const step of steps) {
		const other = (entry: { field: SetupField; command: string }) => !same(step)(entry);
		const origin =
			step.origin ??
			[...next.verified, ...next.unverified, ...next.steps].find((entry) => same(step)(entry) && entry.origin)
				?.origin;
		const from = origin ? { origin } : {};
		const pass = branchPassOf(next.unverified.find(same(step)));
		next = {
			...next,
			verified: [
				...next.verified.filter(other),
				...(step.outcome === "passed"
					? [{ field: step.field, command: step.command, at, how: "passed" as const, ...from }]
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
								...(step.failing ? { failing: step.failing } : {}),
								...(step.lint ? { lint: step.lint } : {}),
								...from,
								...(pass ? { passedOn: commit ? { ...pass, baseCommit: commit } : pass } : {}),
								...(failedTestsOnBase(step) ? { failsOnBase: { at, ...(commit ? { commit } : {}) } } : {}),
							},
						]),
			],
			steps: [...next.steps.filter(other), { ...withoutOutput(step), ...from }],
		};
	}
	return next;
}

/** The branch pass an unverified entry holds, when it holds one that can be read: the record may be edited by hand. */
export function branchPassOf(entry: UnverifiedCommand | undefined): BranchPass | undefined {
	const pass: unknown = entry?.passedOn;
	if (typeof pass !== "object" || pass === null) return undefined;
	const { task, branch, commit, at } = pass as Record<string, unknown>;
	return typeof task === "string" && typeof branch === "string" && typeof commit === "string" && typeof at === "string"
		? (pass as BranchPass)
		: undefined;
}

/**
 * The record with `pass` kept on the command's unverified entry (REPO-06), or undefined when it has none: a command
 * that is verified already needs no pass, and one setup no longer lists as failing — replaced by an edit, or a record
 * written again since — must not come back through a pass on a branch.
 */
export function recordBranchPass(
	record: SetupRecord,
	command: { field: SetupField; command: string },
	pass: BranchPass,
): SetupRecord | undefined {
	const index = record.unverified.findIndex(
		(entry) => entry.field === command.field && entry.command === command.command,
	);
	const entry = record.unverified[index];
	if (!entry || isVerified(record, command.field, command.command)) {
		return undefined;
	}
	const unverified = [...record.unverified];
	unverified[index] = { ...entry, passedOn: pass };
	return { ...record, updatedAt: pass.at, unverified };
}

/** A command that passed on a task's branch and is waiting to pass on the base (REPO-06). */
export interface AwaitingMerge {
	field: SetupField;
	command: string;
	pass: BranchPass;
}

/**
 * The commands that passed on a task's branch, to try on the base before any task (REPO-06): each one the base has
 * moved past the last commit it failed on. `baseCommit` is the base's commit now; without it, each is tried.
 */
export function commandsAwaitingMerge(record: SetupRecord, baseCommit: string | undefined): AwaitingMerge[] {
	return record.unverified.flatMap((entry) => {
		const pass = branchPassOf(entry);
		if (!pass || isVerified(record, entry.field, entry.command)) return [];
		if (baseCommit !== undefined && pass.baseCommit === baseCommit) return [];
		return [{ field: entry.field, command: entry.command, pass }];
	});
}

/** A step as the record keeps it: its line. What it found is kept once, on the command it found it for. */
function withoutOutput(step: SetupStep): SetupStep {
	const { output: _output, failing: _failing, lint: _lint, ...kept } = step;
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
	// D-121: with no command that passes on the base, a test command that runs there and fails tests is every task's check.
	if (kept.test.length + kept.lint.length + kept.build.length === 0) {
		kept.test = failingOnBaseGates(blueprint, record);
	}
	const gates = new Set([...kept.test, ...kept.lint, ...kept.build]);
	kept.junit = Object.fromEntries(Object.entries(blueprint.junit).filter(([command]) => gates.has(command)));
	return kept;
}

/**
 * The test commands in the file that run on the base and fail tests there, and that are the checks of every task because
 * no command passes on the base (D-121). Empty when one does: then they are not gates, as any failing command is not.
 */
export function failingOnBaseGates(blueprint: Blueprint, record: SetupRecord): string[] {
	const passing = (["test", "lint", "build"] as const).some((field) =>
		blueprint[field].some((command) => isVerified(record, field, command)),
	);
	return passing ? [] : blueprint.test.filter((command) => failsOnBase(record, "test", command));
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
	const { commitOffer, lastVerify, services, ...record } = value as Partial<SetupRecord>;
	const list = <T>(items: T[] | undefined): T[] => (Array.isArray(items) ? items : []);
	return {
		...record,
		updatedAt: typeof record.updatedAt === "string" ? record.updatedAt : new Date(0).toISOString(),
		verified: list(record.verified),
		notYetVerified: list(record.notYetVerified),
		unverified: list(record.unverified),
		steps: list(record.steps),
		// Each is left out when it is not what this version writes, so a damaged one reads as never made.
		...(isObject(commitOffer) && (commitOffer.answer === "yes" || commitOffer.answer === "no")
			? { commitOffer }
			: {}),
		...(isObject(lastVerify) && typeof lastVerify.passed === "boolean" && Array.isArray(lastVerify.steps)
			? { lastVerify }
			: {}),
		...(isObject(services) && typeof services.docker === "boolean" && Array.isArray(services.up) ? { services } : {}),
	};
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function writeSetupRecord(queueDir: string, record: SetupRecord): Promise<string> {
	const file = setupRecordPath(queueDir);
	await mkdir(queueDir, { recursive: true });
	const temp = `${file}.${process.pid}.tmp`;
	await writeFile(temp, `${JSON.stringify(record, null, 2)}\n`);
	await rename(temp, file);
	return file;
}

/** The record changes this process has in hand, per queue, so each is read after the one before it is written. */
const recordChanges = new Map<string, Promise<unknown>>();

/**
 * Reads the record, changes it and writes it back, one change at a time within this process: a run working tasks side
 * by side can verify two at once (REPO-06). `change` returns undefined to leave the record as it is. Resolves with the
 * record written, or undefined when there is no record to change or nothing changed.
 */
export function updateSetupRecord(
	queueDir: string,
	change: (record: SetupRecord) => SetupRecord | undefined,
): Promise<SetupRecord | undefined> {
	const before = recordChanges.get(queueDir) ?? Promise.resolve();
	const next = before
		.catch(() => undefined)
		.then(async () => {
			const record = await readSetupRecord(queueDir);
			const changed = record ? change(record) : undefined;
			if (changed) {
				await writeSetupRecord(queueDir, changed);
			}
			return changed;
		});
	recordChanges.set(queueDir, next);
	const forget = () => {
		if (recordChanges.get(queueDir) === next) recordChanges.delete(queueDir);
	};
	next.then(forget, forget);
	return next;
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
	if (blueprint.packageManager) {
		parts.push(`package manager ${blueprint.packageManager}`);
	}
	for (const field of SETUP_FIELDS) {
		if (blueprint[field].length > 0) {
			parts.push(`${field} ${blueprint[field].map((command) => `\`${command}\``).join(", ")}`);
		}
	}
	if (blueprint.browserTests.length > 0) {
		// Said with the reason they are listed apart, so nobody reads them as gates.
		parts.push(
			`browser tests ${blueprint.browserTests.map((command) => `\`${command}\``).join(", ")} (a check only under test)`,
		);
	}
	if (blueprint.services.length > 0) {
		parts.push(`services ${blueprint.services.map((service) => service.name).join(", ")}`);
	}
	if (blueprint.listedServices && blueprint.listedServices.length > 0) {
		// Said with why, so nobody takes them for services relay starts (REPO-08).
		parts.push(`services listed, not started: ${blueprint.listedServices.join(", ")}`);
	}
	if (blueprint.secrets.length > 0) {
		parts.push(`secret names ${blueprint.secrets.join(", ")}`);
	}
	return parts.length > 0 ? parts.join("; ") : "no commands";
}
