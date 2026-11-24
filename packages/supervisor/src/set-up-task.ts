/**
 * A NEW PROJECT'S FIRST STEP (D-84): the set-up task.
 *
 * The queue verifies every task with the project's own test, lint and build commands (D-09), and a project with nothing
 * in it has none, so no task of its plan could run. Its plan therefore starts with one task Relay writes itself: choose
 * a simple stack for what the person described, create the project's files, and add a test command with a test that
 * passes. That task is the only one that runs without the project's own checks.
 *
 * ── ITS OWN CHECK ──
 *
 * Relay's setup runs again, on the task's commit: the same detection that sets every repository up (`detectBlueprint`),
 * which reads the project's files for its commands and tries each in a clean checkout of the commit. The task is
 * verified when a test command passes there, with at least one test passing when the command says how many ran. What
 * setup kept is the project's checks from then on, kept on the task (`setUpChecks`).
 *
 * ── THE TASKS AFTER IT ──
 *
 * They build on it, so each starts from a branch that has the project, and each is checked with the commands setup
 * found there, as every task is checked with its repository's commands (`withSetUpChecks`). The base branch has none of
 * it until a person merges the branch, so a task that does not build on the set-up task has no check, as before.
 *
 * ── WHEN IT FAILS TWICE ──
 *
 * It is parked with one plain sentence (`SET_UP_PARKED_REASON`), and the tasks built on it wait for it rather than being
 * parked or moved onto the empty base (store.ts): a person sends it back, and the plan goes on from there.
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { detectBlueprint } from "./blueprint-detect.js";
import { LOCAL_CHECKS } from "./checks.js";
import { describeDetection } from "./detect.js";
import { hasOwnGate } from "./fix-command.js";
import type { TaskProfile } from "./route.js";
import { formatSetupStep, type SetupStep } from "./setup.js";
import { upstreamsOf } from "./store.js";
import type { QueueCommands } from "./supervisor.js";
import type { GateResult, QueueFile, SetUpChecks, Task } from "./types.js";

const execFileAsync = promisify(execFile);

/** The set-up task's title: what the person reads on the plan and on Home. */
export const SET_UP_TITLE = "Set up the project so I can test every change";

/** What the set-up task's agent is asked to do. The request it serves is the plan's, which the agent also reads. */
export const SET_UP_BRIEF = [
	"Set this new project up so Relay can test every change to it, for the idea in the request. Do only the set-up and a first small working piece of the idea: the later tasks of the plan build the rest, on top of what you make.",
	"",
	"1. Choose the simplest stack that fits what the person described, from this list, unless the request names a language or framework:",
	"   - A small website (a page, a landing page, a booking or menu page, a portfolio): HTML, CSS and plain JavaScript files that open in a browser, with no build step. Keep the page's logic in JavaScript modules, so it can be tested without a browser.",
	"   - An app that runs in a browser (screens, a form, data it keeps): the same, with its logic and the data it saves in JavaScript modules.",
	"   - A script, or a tool run from the command line: a Node.js script.",
	"   Node.js 22 or newer is always on this computer, because Relay runs on it, and its built-in test runner (`node --test`) needs no packages. Use another language or framework only when the request names one, or the idea needs something only it does, and then use its standard test runner.",
	"2. Create the project's files: a README.md that says in two or three plain sentences what the project is and how to open or run it, a .gitignore, and the first small working piece of the idea (for a website, its first page).",
	'3. Add a test command that runs and passes, with at least one real test of that first piece. Put it where Relay\'s setup finds it: the "test" script of package.json (for Node.js: "type": "module" and "test": "node --test"). Run it yourself before you stop.',
	"4. Prefer no packages from the internet. Add one only when the idea cannot be done well without it; then list it in package.json, commit its lockfile, and say plainly in the README which packages the project uses and why.",
	"5. Add a lint or build command only when the stack needs one. Do not write .relay/blueprint.yaml: Relay keeps it.",
	"",
	"Commit your work. It is accepted once Relay's setup, run on your commit in a clean checkout, finds a test command that passes with at least one test.",
].join("\n");

export const SET_UP_DONE_CRITERIA: readonly string[] = [
	"The project has a test command, the test script of package.json or its stack's own, that runs and passes in a clean checkout",
	"At least one test checks the first piece of the idea",
	"README.md says what the project is and how to open or run it",
];

/** Several new files in one language, with no tests yet: what the suitability table reads (D-46). */
export const SET_UP_PROFILE: TaskProfile = {
	size: "S",
	risk: "low",
	kind: "code",
	crossFile: true,
	singleLanguage: true,
	testsExist: false,
};

/** Why a set-up task was parked, whatever stopped it: one plain sentence, for everyone who reads it (D-84). */
export const SET_UP_PARKED_REASON = "Relay couldn't set the project up so it can test every change";

/** The first line of a set-up attempt that left no test command passing: what a person reads first. */
const NO_TEST_COMMAND =
	"After this attempt the project has no test command that runs and passes, so Relay cannot check the work that comes after it.";

const HOW_TO_PASS =
	'Add a "test" script to package.json that runs the tests ("test": "node --test" for Node.js), with at least one test that passes, and run it yourself before you stop. Relay finds the test command there.';

/**
 * Files a project can hold and still have nothing to build or test: the instructions file that holds Relay's memory,
 * and what a new repository starts with.
 */
const EMPTY_PROJECT_FILES: ReadonlySet<string> = new Set([
	"AGENTS.md",
	"CLAUDE.md",
	"README",
	"README.md",
	"README.txt",
	"LICENSE",
	"LICENSE.md",
	"LICENSE.txt",
	".gitignore",
	".gitattributes",
]);

/** Whether a tracked path is one an empty project can have: one of those files, or Relay's own under `.relay/`. */
export function isEmptyProjectFile(path: string): boolean {
	return EMPTY_PROJECT_FILES.has(path) || path.startsWith(".relay/");
}

/**
 * A NEW PROJECT: one whose base branch tracks nothing to build or test yet, only `isEmptyProjectFile`'s files. A base git
 * cannot read is not one: nothing is said to be empty that was not seen to be.
 */
export async function isEmptyProject(repo: string, base: string): Promise<boolean> {
	try {
		const { stdout } = await execFileAsync("git", ["ls-tree", "-r", "-z", "--name-only", base, "--"], {
			cwd: repo,
			maxBuffer: 64 * 1024 * 1024,
			env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
		});
		return stdout
			.split("\0")
			.filter(Boolean)
			.every((path) => isEmptyProjectFile(path));
	} catch {
		return false;
	}
}

/** Whether the task is a new project's set-up task (D-84). A queue file may be edited by hand, so only `true` counts. */
export function isSetUpTask(task: Pick<Task, "setsUp">): boolean {
	return task.setsUp === true;
}

/** The queue's set-up task that still counts: its newest one a person did not take off the queue. */
export function setUpTaskOf(queue: Pick<QueueFile, "tasks">): Task | undefined {
	return queue.tasks
		.filter((task) => isSetUpTask(task) && task.status !== "removed")
		.sort((left, right) => right.seq - left.seq)[0];
}

/** What Relay's setup found on a verified set-up task's commit, when the task is one and they can be read. */
export function foundChecksOf(task: Pick<Task, "setsUp" | "status" | "setUpChecks">): SetUpChecks | undefined {
	return isSetUpTask(task) && task.status === "verified" ? checksOf(task.setUpChecks) : undefined;
}

/**
 * The checks a task inherits from the set-up task it builds on, directly or through the tasks between: those Relay's
 * setup found on the set-up task's verified commit. Undefined when no task it builds on is a verified set-up task. A
 * task that builds on several (D-97) is followed down each of them, nearest first.
 */
export function setUpChecksFor(
	queue: Pick<QueueFile, "tasks">,
	task: Pick<Task, "id" | "dependsOn">,
): SetUpChecks | undefined {
	const setUp = setUpTaskUnder(queue, task);
	return setUp ? foundChecksOf(setUp) : undefined;
}

/** Whether the task builds on a set-up task, directly or through the tasks between, whatever that task's state. */
export function buildsOnSetUp(queue: Pick<QueueFile, "tasks">, task: Pick<Task, "id" | "dependsOn">): boolean {
	return setUpTaskUnder(queue, task) !== undefined;
}

/** The first set-up task found below a task, walking what it builds on breadth first, each task once. */
function setUpTaskUnder(queue: Pick<QueueFile, "tasks">, task: Pick<Task, "id" | "dependsOn">): Task | undefined {
	const seen = new Set<string>([task.id]);
	const next = upstreamsOf(task);
	while (next.length > 0) {
		const id = next.shift() as string;
		if (seen.has(id)) continue;
		seen.add(id);
		const upstream = queue.tasks.find((candidate) => candidate.id === id);
		if (!upstream) continue;
		if (isSetUpTask(upstream)) return upstream;
		next.push(...upstreamsOf(upstream));
	}
	return undefined;
}

/** A new project's set-up task, while its switch is on (D-84). */
export interface SetUpOptions {
	/**
	 * The project has nothing to build or test on its base (`isEmptyProject`) and no gate is verified here, so its set-up
	 * task may run without one. False, a set-up task waits for a check like any other.
	 */
	fresh: boolean;
}

/**
 * Whether a run with no gate may take the task (REPO-12, D-84): it was chosen to fix a failing setup command, which is
 * its own gate; it is a fresh project's set-up task, checked by Relay's setup on its commit; or it builds on a verified
 * set-up task, and is checked with what setup found there.
 */
export function bringsChecks(task: Task, queue: Pick<QueueFile, "tasks">, setUp: SetUpOptions | undefined): boolean {
	if (hasOwnGate(task)) return true;
	if (!setUp) return false;
	if (isSetUpTask(task)) return setUp.fresh;
	return setUpChecksFor(queue, task) !== undefined;
}

/**
 * The commands a task built on a set-up task is checked with: the queue's own, then what setup found on the set-up
 * task's commit. A command already among the queue's is not run twice.
 */
export function withSetUpChecks(commands: QueueCommands, checks: SetUpChecks | undefined): QueueCommands {
	if (!checks) return commands;
	const add = (have: readonly string[], more: readonly string[]) => [
		...have,
		...more.filter((command, index) => !have.includes(command) && more.indexOf(command) === index),
	];
	return {
		...commands,
		initialize: add(commands.initialize, checks.initialize),
		maintenance: add(commands.maintenance, checks.maintenance),
		gates: add(commands.gates, [...checks.test, ...checks.lint, ...checks.build]),
		tests: add(commands.tests ?? [], checks.test),
		junit: { ...checks.junit, ...(commands.junit ?? {}) },
		...(commands.workingDirectory || checks.workingDirectory
			? { workingDirectory: commands.workingDirectory ?? checks.workingDirectory }
			: {}),
	};
}

/** What the set-up task's own check found (D-84). */
export interface SetUpCheck {
	/** Each command setup ran on the commit, as gate runs. */
	gates: GateResult[];
	/** Why the task is not verified, when it is not: its first line in plain words, then what setup found. */
	failure?: string;
	failingCommand?: string;
	/** The project's checks from now on, when it is verified. */
	checks?: SetUpChecks;
	/** Setup's own lines for what it ran. */
	steps: SetupStep[];
}

/**
 * The set-up task's own check: Relay's setup, run on its commit in a clean checkout (`detectBlueprint`), with no model
 * pass, so what it finds is what the project's own files say. Never throws for a setup that could not run: that is a
 * check that did not pass. A stopped run is rethrown.
 */
export async function checkSetUp(input: {
	repo: string;
	head: string;
	/** Where setup's throwaway checkout goes. */
	scratchDir: string;
	timeoutMs: number;
	signal?: AbortSignal;
	env?: Record<string, string>;
	log?: (line: string) => void;
}): Promise<SetUpCheck> {
	try {
		const found = await detectBlueprint({
			repo: input.repo,
			baseBranch: input.head,
			scratchDir: input.scratchDir,
			timeoutMs: input.timeoutMs,
			...(input.signal ? { signal: input.signal } : {}),
			...(input.env ? { env: input.env } : {}),
			...(input.log ? { log: input.log } : {}),
		});
		return setUpOutcome({
			head: input.head,
			steps: found.steps,
			// Only what passed: a test command kept though it fails (D-121) does not set a project up.
			kept: {
				...found.blueprint,
				test: found.blueprint.test.filter(
					(command) => !found.failingOnBase.some((entry) => entry.command === command),
				),
			},
			detected: describeDetection(found.detection),
		});
	} catch (error) {
		input.signal?.throwIfAborted();
		return {
			gates: [],
			steps: [],
			failure: `${NO_TEST_COMMAND}\n\nRelay's setup could not run on commit ${input.head.slice(0, 12)}: ${error instanceof Error ? error.message : String(error)}\n\n${HOW_TO_PASS}`,
		};
	}
}

/**
 * What setup's run on the commit comes to: verified when a test command it kept passed, with at least one test passing
 * when its output counted them. Exported for the tests, which give it what setup found.
 */
export function setUpOutcome(input: {
	head: string;
	steps: readonly SetupStep[];
	/** The commands setup kept, which all passed: a blueprint's fields. */
	kept: Pick<SetUpChecks, "initialize" | "maintenance" | "test" | "lint" | "build" | "junit" | "workingDirectory">;
	/** What setup read in the project's files, in its own words. */
	detected: string;
}): SetUpCheck {
	const { head, steps, kept } = input;
	const gates: GateResult[] = steps.map((step) => ({
		command: step.command,
		exitCode: step.exitCode,
		timedOut: step.outcome === "timed out",
		durationMs: step.durationMs,
		where: LOCAL_CHECKS,
		test: step.field === "test",
		// A step that exited 0 and still failed ran no tests (`commandSucceeded`, 24 Nov 2026).
		...(step.outcome === "failed" && step.exitCode === 0 ? { noTests: true as const } : {}),
	}));
	const passedTests = steps.filter(
		(step) => step.field === "test" && step.outcome === "passed" && kept.test.includes(step.command),
	);
	const counted = passedTests.filter((step) => step.tests !== undefined);
	const passingCount = counted.reduce(
		(total, step) =>
			total + Math.max(0, (step.tests?.tests ?? 0) - (step.tests?.failed ?? 0) - (step.tests?.skipped ?? 0)),
		0,
	);
	// A command that counted its tests and found none passing ran nothing worth checking a change with.
	const noneRan = passedTests.length > 0 && counted.length === passedTests.length && passingCount === 0;
	if (passedTests.length === 0 || noneRan) {
		const failed = steps.find((step) => step.field === "test" && step.outcome !== "passed");
		const lines = steps.map((step) => formatSetupStep(step));
		const found = [
			`Relay's setup ran on commit ${head.slice(0, 12)} and read: ${input.detected}.`,
			lines.length > 0 ? lines.join("\n") : "It found no command to try.",
			noneRan ? "The test command passed, but no test in it passed: it ran none." : "",
		].filter(Boolean);
		return {
			gates,
			steps: [...steps],
			failure: `${NO_TEST_COMMAND}\n\n${found.join("\n")}\n\n${HOW_TO_PASS}`,
			...(failed ? { failingCommand: failed.command } : {}),
		};
	}
	return {
		gates,
		steps: [...steps],
		checks: {
			commit: head,
			initialize: [...kept.initialize],
			maintenance: [...kept.maintenance],
			test: [...kept.test],
			lint: [...kept.lint],
			build: [...kept.build],
			junit: { ...kept.junit },
			...(kept.workingDirectory ? { workingDirectory: kept.workingDirectory } : {}),
		},
	};
}

/** The checks a task holds, when they can be read: a queue file may be old or edited by hand. */
function checksOf(value: unknown): SetUpChecks | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const record = value as Record<string, unknown>;
	const list = (key: string): string[] | undefined => {
		const items = record[key];
		return Array.isArray(items) && items.every((item) => typeof item === "string") ? [...items] : undefined;
	};
	const [initialize, maintenance, test, lint, build] = ["initialize", "maintenance", "test", "lint", "build"].map(
		list,
	);
	if (!initialize || !maintenance || !test || !lint || !build || test.length === 0) return undefined;
	const junit =
		typeof record.junit === "object" && record.junit !== null
			? Object.fromEntries(
					Object.entries(record.junit as Record<string, unknown>).filter(
						(entry): entry is [string, string] => typeof entry[1] === "string",
					),
				)
			: {};
	return {
		commit: typeof record.commit === "string" ? record.commit : "",
		initialize,
		maintenance,
		test,
		lint,
		build,
		junit,
		...(typeof record.workingDirectory === "string" && record.workingDirectory
			? { workingDirectory: record.workingDirectory }
			: {}),
	};
}
