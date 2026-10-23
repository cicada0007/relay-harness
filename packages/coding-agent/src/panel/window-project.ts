/**
 * Relay sets itself up, and the first plan (D-83), for the Relay window.
 *
 * SETUP does only what Relay does today, each step through the code that already does it:
 * - a home for the project: a new folder saved with git (`~/Relay/<name>`), a public GitHub repository cloned the way
 *   `relay init --repo` clones one (the panel's clone job), or a git repository already on this computer;
 * - every version saved: git, and a branch per task, as the queue always works;
 * - a memory: what the person is building and their About you answers, in the project's instructions file
 *   (`core/self/memory-file.ts`), committed in a new project and left uncommitted in one that was already there (D-09);
 * - checks: the panel's own setup job (`RepoJobs`), which works out how to install, test, lint and build the project
 *   and writes its blueprint, as Add a repository does;
 * - a spending limit: the first run's cap, $25 a task and $100 a day unless the person set one (`proposedSpendCap`,
 *   written as the terminal writes it).
 * It does not pick skills or connect apps: Relay cannot do either for a project yet, so the screen does not say it does.
 *
 * THE PLAN is the queue's own (`relay queue plan`, run by the panel's plan job) on the person's words. Its tasks are
 * shown with a time only where this computer has finished enough tasks of the same size to say one.
 */

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
	clonePathFor,
	defaultBaseBranch,
	foundChecksOf,
	gateCommands,
	isSetUpTask,
	loadBlueprintWithWarnings,
	type PlanRecord,
	type QueueFile,
	readCloneSource,
	resolveRepoIdentity,
	setUpTaskOf,
	slugify,
	type Task,
	type TaskSize,
} from "@relay/supervisor";
import { reposHome } from "../cli/repository-step.js";
import { freshSetupEnabled, isFreshProject } from "../core/queue/fresh-setup.js";
import { readOrgPolicy, writeSpendCeilings } from "../core/queue/policy.js";
import { cachedPlan } from "../core/relay-account/plan.js";
import { ABOUT_YOU_SOURCES, type AboutYouRecord, readAboutYou, writeAboutYou } from "../core/self/about-you.js";
import { instructionsFile, writeMemory } from "../core/self/memory-file.js";
import { typedCommand } from "../core/self/typed-command.js";
import { describeSpendCap, proposedSpendCap } from "../modes/interactive/onboarding-steps.js";
import type { WindowPlanTask, WindowPlanView, WindowSetupLine, WindowSetupView } from "./api-types.js";
import type { CliJobs } from "./cli-jobs.js";
import type { RepoJobs } from "./repos.js";
import { expandPath } from "./repos.js";
import type { PanelState } from "./state.js";
import { tildePath } from "./state.js";

const run = promisify(execFile);
const POLL_MS = 250;
/** How many finished tasks of a size this computer needs before the plan says how long one takes. */
const MIN_TIMED_TASKS = 3;

export interface WindowSetupPorts {
	agentDir: string;
	cliJobs: CliJobs;
	repoJobs: RepoJobs;
	/** Where a fresh project's folder goes: `~/Relay` unless a test says otherwise. */
	projectsDir?: string;
	now?: () => number;
}

/** Where fresh projects go. */
export function defaultProjectsDir(): string {
	return join(homedir(), "Relay");
}

export class WindowSetup {
	private view: WindowSetupView | undefined;

	constructor(private readonly ports: WindowSetupPorts) {}

	/** What setup will do, from the About you answers, or how far the running one has got. */
	async current(): Promise<WindowSetupView> {
		if (this.view) return copy(this.view);
		const record = await readAboutYou(this.ports.agentDir);
		const lines = await this.planned(record);
		// Set up by an earlier `relay`: the project is there, so the window goes on from it.
		if (record.project && existsSync(record.project.path)) {
			const identity = await resolveRepoIdentity(record.project.path).catch(() => undefined);
			if (identity) {
				return { phase: "done", lines, path: identity.path, queueKey: `${identity.owner}/${identity.name}` };
			}
		}
		return { phase: "ready", lines };
	}

	async start(): Promise<WindowSetupView> {
		if (this.view?.phase === "working") return copy(this.view);
		const record = await readAboutYou(this.ports.agentDir);
		if (!record.idea || !record.have) {
			throw new Error("Tell Relay your idea first, and whether you have any of it already.");
		}
		const view: WindowSetupView = { phase: "working", lines: await this.planned(record) };
		this.view = view;
		void this.work(view, record).catch((error: unknown) => {
			view.phase = "failed";
			view.message = error instanceof Error ? error.message : String(error);
			for (const line of view.lines) if (line.state === "working") line.state = "failed";
		});
		return copy(view);
	}

	private async planned(record: AboutYouRecord): Promise<WindowSetupLine[]> {
		const cap = proposedSpendCap(await readOrgPolicy(this.ports.agentDir));
		const have = record.have?.value ?? "fresh";
		const home =
			have === "fresh"
				? `a private project on this computer, in ${tildePath(freshFolder(this.projectsDir(), record))}`
				: have === "github"
					? `your repository ${record.have?.github ?? ""}, copied to this computer`
					: `your folder ${tildePath(expandPath(record.have?.folder ?? ""))}`;
		const memoryFile =
			have === "folder" && record.have?.folder ? instructionsFile(expandPath(record.have.folder)).name : "AGENTS.md";
		return [
			{ id: "home", title: "A home for it", detail: home, state: "planned" },
			{
				id: "versions",
				title: "Every version saved",
				detail: "each change on its own branch, so you can go back to any step; nothing is lost",
				state: "planned",
			},
			{
				id: "memory",
				title: "A memory",
				detail: `what you're building, and how you like things, in ${memoryFile}, which Relay reads every time`,
				state: "planned",
			},
			{
				id: "checks",
				title: "Checks",
				detail: "Relay finds how to test it, and checks every change before it counts",
				state: "planned",
			},
			{
				id: "limit",
				title: "A spending limit",
				detail: `at most ${describeSpendCap(cap).replace(" per task", " a task").replace(" per day", " a day")}, and you see what each step cost`,
				state: "planned",
			},
		];
	}

	private projectsDir(): string {
		return this.ports.projectsDir ?? defaultProjectsDir();
	}

	private async work(view: WindowSetupView, record: AboutYouRecord): Promise<void> {
		const line = (id: WindowSetupLine["id"]) => {
			const found = view.lines.find((each) => each.id === id);
			if (!found) throw new Error(`No setup line ${id}.`);
			return found;
		};
		const now = (this.ports.now ?? Date.now)();

		// A home for it.
		line("home").state = "working";
		const fresh = record.have?.value === "fresh";
		const path = fresh
			? await this.createFresh(record, now)
			: record.have?.value === "github"
				? await this.clone(record.have.github ?? "")
				: await this.existingFolder(record.have?.folder ?? "");
		view.path = path;
		line("home").state = "done";
		line("home").detail = fresh ? `a private project on this computer, in ${tildePath(path)}` : tildePath(path);

		// Every version saved: git, which the folder now has.
		line("versions").state = "done";
		if (fresh) line("versions").detail = "the first version is saved; each change gets its own branch";

		// A memory.
		line("memory").state = "working";
		const named = { ...record, project: { path, source: ABOUT_YOU_SOURCES.setup, at: now } };
		if (!fresh) {
			const written = await writeMemory(path, named, now);
			line("memory").detail =
				`what you're building, and how you like things, in ${written.name}. Relay doesn't save it as a version for you: your project is yours`;
		} else {
			line("memory").detail =
				"what you're building, and how you like things, in AGENTS.md, saved with the first version";
		}
		line("memory").state = "done";
		await writeAboutYou(this.ports.agentDir, named);

		// A spending limit: the first run's cap where none is set, as the terminal's first run writes it.
		line("limit").state = "working";
		const policy = await readOrgPolicy(this.ports.agentDir);
		const cap = proposedSpendCap(policy);
		if (policy.maxUsdPerTask !== cap.perTaskUsd || policy.maxUsdPerDay !== cap.perDayUsd) {
			await writeSpendCeilings({ maxUsdPerTask: cap.perTaskUsd, maxUsdPerDay: cap.perDayUsd }, this.ports.agentDir);
		}
		line("limit").state = "done";

		// Checks: the panel's own setup job.
		line("checks").state = "working";
		const job = this.ports.repoJobs.start(path);
		view.checksJob = job.id;
		for (;;) {
			const current = this.ports.repoJobs.current(job.id);
			if (!current || current.phase !== "working") {
				if (current?.queueKey) view.queueKey = current.queueKey;
				const blueprint = (await loadBlueprintWithWarnings(path).catch(() => undefined))?.blueprint;
				const gates = blueprint ? gateCommands(blueprint).map(typedCommand) : [];
				if (gates.length === 0 && freshSetupEnabled() && (await isFreshProject(path, await baseOf(path)))) {
					// D-84: nothing to test in a new project yet, so the plan's first step makes it testable.
					line("checks").state = "planned";
					line("checks").detail =
						"the first step of the plan: Relay sets the project up so it can test every change, then checks each one";
					break;
				}
				if (gates.length === 0) {
					// Setup's own words for this are for someone who edits a blueprint; these are for everyone.
					line("checks").state = "failed";
					line("checks").detail =
						"none yet: Relay found nothing to test this project with, so it can't check a change yet";
					break;
				}
				if (!current || current.phase === "failed") {
					line("checks").state = "failed";
					line("checks").detail = current?.message ?? "Relay could not work out how to test it.";
					break;
				}
				line("checks").state = "done";
				line("checks").detail = `every change is checked with ${gates.join(", then ")} before it counts`;
				break;
			}
			if (current.queueKey) view.queueKey = current.queueKey;
			await new Promise((resolve) => setTimeout(resolve, POLL_MS));
		}
		view.phase = "done";
	}

	/** A new folder saved with git, its memory in the first version. */
	private async createFresh(record: AboutYouRecord, now: number): Promise<string> {
		const path = freshFolder(this.projectsDir(), record);
		await mkdir(path, { recursive: true });
		await git(path, ["init", "-q", "-b", "main"]);
		const written = await writeMemory(
			path,
			{ ...record, project: { path, source: ABOUT_YOU_SOURCES.setup, at: now } },
			now,
		);
		await git(path, ["add", "--", written.name]);
		await commit(path, `Start ${record.name?.value ?? "the project"}`);
		return path;
	}

	/** A public GitHub repository, cloned by the panel's own clone job (`relay init --repo <owner/name> --yes`). */
	private async clone(input: string): Promise<string> {
		const source = readCloneSource(input);
		const path = clonePathFor(reposHome(this.ports.agentDir), source);
		await mkdir(this.ports.agentDir, { recursive: true });
		const job = this.ports.cliJobs.cloneRepository(source.fullName, this.ports.agentDir);
		for (;;) {
			const current = this.ports.cliJobs.current(job.id);
			if (!current || current.phase === "failed") {
				const last = current?.lines.at(-1);
				throw new Error(`${source.fullName} could not be copied to this computer${last ? `: ${last}` : "."}`);
			}
			if (current.phase === "done") break;
			await new Promise((resolve) => setTimeout(resolve, POLL_MS));
		}
		return path;
	}

	/** A folder on this computer that git already saves; a plain folder is not turned into one. */
	private async existingFolder(input: string): Promise<string> {
		const path = expandPath(input);
		if (!existsSync(path)) throw new Error(`There is no folder ${tildePath(path)} on this computer.`);
		try {
			return (await resolveRepoIdentity(path)).path;
		} catch {
			throw new Error(
				`${tildePath(path)} isn't saved with git yet, and Relay only works in a folder that is. Start fresh instead, and Relay makes one.`,
			);
		}
	}
}

/** `~/Relay/a-booking-page-for-your-yoga-classes`, or with `-2` and so on when that folder is taken. */
export function freshFolder(projectsDir: string, record: AboutYouRecord): string {
	const base = slugify(record.name?.value ?? record.idea?.words ?? "") || "my-project";
	if (record.project && record.project.path.startsWith(join(projectsDir, base))) return record.project.path;
	for (let suffix = 1; ; suffix++) {
		const path = join(projectsDir, suffix === 1 ? base : `${base}-${suffix}`);
		if (!existsSync(path)) return path;
	}
}

/** The branch a project's tasks start from, as its queue takes it (`relay queue`'s own rule). */
function baseOf(path: string): Promise<string> {
	return defaultBaseBranch(path).catch(() => "HEAD");
}

async function git(cwd: string, args: string[]): Promise<string> {
	const { stdout } = await run("git", args, { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
	return stdout;
}

/** A commit with the person's own git name, or Relay's when git has none set on this computer. */
async function commit(cwd: string, message: string): Promise<void> {
	const named = await git(cwd, ["config", "user.email"]).then(
		(email) => email.trim() !== "",
		() => false,
	);
	await git(cwd, [
		...(named ? [] : ["-c", "user.name=Relay", "-c", "user.email=relay@localhost"]),
		"-c",
		"commit.gpgsign=false",
		"commit",
		"-q",
		"-m",
		message,
	]);
}

function copy(view: WindowSetupView): WindowSetupView {
	return { ...view, lines: view.lines.map((line) => ({ ...line })) };
}

// ── The first plan ──

/**
 * The newest plan in the queue made after `since`, its tasks in plain words with a time where this computer can say
 * one, the checks a run holds each change to, and whether a run can start.
 */
export async function readWindowPlan(
	state: PanelState,
	agentDir: string,
	queueKey: string,
	since: number,
): Promise<WindowPlanView> {
	const file = await state.readQueueFile(queueKey);
	const dir = state.queueDir(queueKey);
	if (!file || !dir) throw new Error(`There is no queue ${queueKey} on this computer.`);
	const record = await newestPlan(dir, since);
	const byId = new Map(file.tasks.map((task) => [task.id, task]));
	const times = await sizeTimes(state);
	const planned = (record?.taskIds ?? [])
		.map((id) => byId.get(id))
		.filter((task): task is Task => task !== undefined && task.status !== "removed");
	// D-84: a new project's plan starts with Relay's set-up task, its own or one the queue had, which its tasks build on.
	const setUp = planned.find((task) => isSetUpTask(task)) ?? setUpBuiltOn(file, planned);
	const shown = setUp && !planned.includes(setUp) && setUp.status !== "verified" ? [setUp, ...planned] : planned;
	const tasks: WindowPlanTask[] = shown.map((task) => ({
		id: task.id,
		title: task.title,
		status: task.status,
		...timeOf(task.profile?.size, times),
		...(isSetUpTask(task) ? { setsUp: true } : {}),
	}));
	const blueprint = (await loadBlueprintWithWarnings(file.repo.path).catch(() => undefined))?.blueprint;
	const found = setUp ? foundChecksOf(setUp) : undefined;
	const checks = (
		blueprint && gateCommands(blueprint).length > 0
			? gateCommands(blueprint)
			: found
				? [...found.test, ...found.lint, ...found.build]
				: []
	).map(typedCommand);
	return {
		queueKey,
		...(record ? { planId: record.id, decider: record.decider, at: record.createdAt } : {}),
		tasks,
		attached: !cachedPlan(agentDir).plan.limits.unattended,
		checks,
		...(setUp ? { setUp: { id: setUp.id, status: setUp.status } } : {}),
		...(checks.length > 0
			? {}
			: setUp?.status === "parked"
				? { cannotRun: "I couldn't set the project up so I can test every change. Try it again from Home." }
				: setUp
					? {}
					: {
							cannotRun:
								"Relay checks every change before it counts, with the project's own tests. This project has none yet, so Relay can't start on the plan by itself yet.",
						}),
	};
}

/** The queue's set-up task that a task of the plan builds on, directly or through others (D-84). */
function setUpBuiltOn(file: QueueFile, planned: readonly Task[]): Task | undefined {
	const setUp = setUpTaskOf(file);
	if (!setUp) return undefined;
	const byId = new Map(file.tasks.map((task) => [task.id, task]));
	const buildsOn = (task: Task): boolean => {
		const seen = new Set<string>();
		for (let id = task.dependsOn; id !== undefined && !seen.has(id); id = byId.get(id)?.dependsOn) {
			if (id === setUp.id) return true;
			seen.add(id);
		}
		return false;
	};
	return planned.some(buildsOn) ? setUp : undefined;
}

async function newestPlan(queueDir: string, since: number): Promise<PlanRecord | undefined> {
	const names = await readdir(join(queueDir, "plans")).catch(() => [] as string[]);
	let newest: PlanRecord | undefined;
	for (const name of names) {
		if (!name.endsWith(".json")) continue;
		try {
			const record = JSON.parse(await readFile(join(queueDir, "plans", name), "utf8")) as PlanRecord;
			if (typeof record.createdAt !== "number" || record.createdAt < since) continue;
			if (!newest || record.createdAt > newest.createdAt) newest = record;
		} catch {
			// A plan that cannot be read is not the one just made.
		}
	}
	return newest;
}

/** How long this computer's verified tasks of each size took, from their attempts' own records. */
async function sizeTimes(state: PanelState): Promise<Map<TaskSize, number[]>> {
	const times = new Map<TaskSize, number[]>();
	for (const queue of await state.queues()) {
		const file = await state.readQueueFile(queue.key).catch(() => undefined);
		for (const task of file?.tasks ?? []) {
			const size = task.profile?.size;
			if (task.status !== "verified" || !size || task.history.length === 0) continue;
			const ms = task.history.reduce((sum, attempt) => sum + Math.max(0, attempt.finishedAt - attempt.startedAt), 0);
			times.set(size, [...(times.get(size) ?? []), ms]);
		}
	}
	return times;
}

const SIZE_WORDS: Record<TaskSize, string> = { S: "a small step", M: "a medium step", L: "a big step" };

function timeOf(size: TaskSize | undefined, times: Map<TaskSize, number[]>): { time: string; timeSource: string } {
	if (!size) return { time: "", timeSource: "the planner did not size it" };
	const done = [...(times.get(size) ?? [])].sort((left, right) => left - right);
	if (done.length < MIN_TIMED_TASKS) {
		return {
			time: SIZE_WORDS[size],
			timeSource: `the planner's size; this computer has finished ${done.length} ${done.length === 1 ? "task" : "tasks"} that size, too few to say how long one takes`,
		};
	}
	const middle = done[Math.floor(done.length / 2)] ?? 0;
	const minutes = Math.max(1, Math.round(middle / 60_000 / 5) * 5 || Math.round(middle / 60_000));
	return {
		time: `about ${minutes} min`,
		timeSource: `the middle of the ${done.length} tasks this size Relay finished on this computer`,
	};
}
