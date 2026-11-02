/**
 * WHEN A WORKFLOW FIRES BY ITSELF (D-97), through the cron-jobs machinery schedules already use.
 *
 * A workflow on a `schedule`, and one on an `issue-label` (which looks for new issues on its `poll` schedule), is a job
 * in an `AgentCronJobStore` of its own, `<agentDir>/workflows/schedules.json`: the same store, the same schedule
 * grammar (`parseAgentCronSchedule`), the same claims, fires and recovery as `relay schedule`'s jobs. Its job's prompt
 * is the workflow's name, its folder the repository's, and its lane the workflow's own. A manual workflow has no job.
 *
 * The jobs follow the files: `syncWorkflowSchedules` adds a job for each workflow that fires by itself, cancels the
 * jobs of workflows that no longer do or whose schedule changed, and is run by every `relay workflow` command, by
 * `/workflow`, by the panel and by a kept change. A fire reads the file again, so a run always does what the file says
 * now; one fired for a schedule the file no longer has does nothing and says so.
 *
 * Relay's background service runs the scheduler (`startWorkflowSchedules`) while the switch is on in its process. A
 * fire starts `relay workflow run <name> --fired-by <trigger>` in the repository, detached, and nothing else: that
 * process plans the run and starts the queue under the same plan gate as any unattended run (D-63).
 */

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createCliSubprocessLaunchSpec } from "../../cli/subprocess-launch.js";
import { type AgentCronJob, AgentCronJobStore, AgentCronScheduler } from "../cron-jobs.js";
import { type LoadedWorkflow, triggerSchedule } from "./format.js";
import { workflowsEnabled } from "./switch.js";

const LANE_PREFIX = "workflow:";
/** How often the scheduler looks for jobs a command added since it last planned its next fire. */
const RESCAN_MS = 60_000;

export function workflowSchedulesFile(agentDir: string): string {
	return join(agentDir, "workflows", "schedules.json");
}

export function workflowScheduleStore(agentDir: string): AgentCronJobStore {
	mkdirSync(join(agentDir, "workflows"), { recursive: true });
	return new AgentCronJobStore(workflowSchedulesFile(agentDir));
}

function laneOf(repo: string, name: string): string {
	return `${LANE_PREFIX}${resolve(repo)}#${name}`;
}

/** The active job of each workflow of the repository that has one, by name. */
export function workflowJobs(store: AgentCronJobStore, repo: string): Map<string, AgentCronJob> {
	const jobs = new Map<string, AgentCronJob>();
	const folder = resolve(repo);
	for (const job of store.list()) {
		if (job.status !== "active" || job.cwd !== folder || !job.activeSessionId.startsWith(LANE_PREFIX)) continue;
		jobs.set(job.prompt, job);
	}
	return jobs;
}

export interface ScheduleSync {
	/** The job of every workflow that fires by itself, by name, after the sync. */
	jobs: Map<string, AgentCronJob>;
	added: string[];
	cancelled: string[];
}

/** Makes the repository's jobs what its workflow files say. Broken files keep their jobs until they are fixed or gone. */
export function syncWorkflowSchedules(input: {
	agentDir: string;
	repo: string;
	workflows: readonly LoadedWorkflow[];
	/** Workflows whose files are there but cannot be read: their jobs are left as they are. */
	keep?: readonly string[];
	now?: Date;
}): ScheduleSync {
	const store = workflowScheduleStore(input.agentDir);
	const existing = workflowJobs(store, input.repo);
	const wanted = new Map<string, { workflow: LoadedWorkflow; schedule: string; kind: string }>();
	for (const loaded of input.workflows) {
		const schedule = triggerSchedule(loaded.workflow.trigger);
		if (schedule !== undefined) {
			wanted.set(loaded.workflow.name, { workflow: loaded, schedule, kind: kindOf(loaded.workflow.trigger.kind) });
		}
	}
	const added: string[] = [];
	const cancelled: string[] = [];
	const now = input.now ?? new Date();
	for (const [name, job] of existing) {
		const want = wanted.get(name);
		const same = want && want.schedule === job.schedule.expression && want.kind === job.sessionId;
		if (same || input.keep?.includes(name)) continue;
		store.cancel(job.id, now);
		existing.delete(name);
		cancelled.push(name);
	}
	for (const [name, { workflow, schedule, kind }] of wanted) {
		if (existing.has(name)) continue;
		const job = store.create({
			activeSessionId: laneOf(input.repo, name),
			sessionId: kind,
			sessionFile: join(resolve(input.repo), workflow.file),
			cwd: resolve(input.repo),
			label: `Workflow ${name}`,
			prompt: name,
			scheduleText: schedule,
			now,
		});
		existing.set(name, job);
		added.push(name);
	}
	return { jobs: existing, added, cancelled };
}

/** A job's trigger, kept as its session id: in this store a job has no session, and the lane is the workflow's. */
function kindOf(kind: string): string {
	return `workflow:${kind}`;
}

/** The trigger a job fires as: an issue-label workflow's job polls for issues, every other one is a schedule. */
function firedBy(job: AgentCronJob): "schedule" | "issue-label" {
	return job.sessionId === kindOf("issue-label") ? "issue-label" : "schedule";
}

export interface WorkflowFire {
	repo: string;
	name: string;
	firedBy: "schedule" | "issue-label";
}

/** Starts `relay workflow run <name> --fired-by <trigger>` in the repository, detached, its output in the fires log. */
export function spawnWorkflowFire(agentDir: string, fire: WorkflowFire): number | undefined {
	mkdirSync(join(agentDir, "workflows"), { recursive: true });
	const log = openSync(join(agentDir, "workflows", "fires.log"), "a");
	// Through the one launch helper: a native build is started without its virtual entry path (3 Nov 2026).
	const launch = createCliSubprocessLaunchSpec(["workflow", "run", fire.name, "--fired-by", fire.firedBy]);
	const child = spawn(launch.command, launch.args, {
		cwd: fire.repo,
		detached: true,
		stdio: ["ignore", log, log],
		env: process.env,
	});
	child.unref();
	return child.pid;
}

export interface WorkflowSchedules {
	stop(): void;
	/** Fires what is due now; the scheduler's own timer does this when the time comes. */
	runDue(now?: Date): Promise<number>;
}

/**
 * The scheduler of workflows, for Relay's background service. Undefined, and nothing read or written, while the
 * switch is off in this process.
 */
export function startWorkflowSchedules(input: {
	agentDir: string;
	log: (line: string) => void;
	fire?: (fire: WorkflowFire) => number | undefined;
	env?: NodeJS.ProcessEnv;
	rescanMs?: number;
}): WorkflowSchedules | undefined {
	if (!workflowsEnabled(input.env)) return undefined;
	// The background service must start whatever happens here: a scheduler that cannot start says so and fires nothing.
	try {
		return startScheduler({ ...input, fire: input.fire ?? ((what) => spawnWorkflowFire(input.agentDir, what)) });
	} catch (error) {
		input.log(`Scheduled workflows could not start: ${error instanceof Error ? error.message : String(error)}`);
		return undefined;
	}
}

function startScheduler(input: {
	agentDir: string;
	log: (line: string) => void;
	fire: (fire: WorkflowFire) => number | undefined;
	rescanMs?: number;
}): WorkflowSchedules {
	const store = workflowScheduleStore(input.agentDir);
	const fire = input.fire;
	const scheduler = new AgentCronScheduler(store, {
		runJob: async (job) => {
			if (!existsSync(job.cwd)) {
				input.log(`Workflow ${job.prompt} did not run: its repository ${job.cwd} is not there.`);
				return "skipped";
			}
			const pid = fire({ repo: job.cwd, name: job.prompt, firedBy: firedBy(job) });
			input.log(`Workflow ${job.prompt} fired in ${job.cwd}${pid ? ` (pid ${pid})` : ""}.`);
			return undefined;
		},
		onError: (job, error) => {
			input.log(`Workflow ${job.prompt} could not fire: ${error instanceof Error ? error.message : String(error)}`);
		},
	});
	scheduler.start();
	writeSchedulerMark(input.agentDir);
	const rescan = setInterval(() => scheduler.wake(), input.rescanMs ?? RESCAN_MS);
	rescan.unref();
	return {
		stop() {
			clearInterval(rescan);
			scheduler.stop();
		},
		runDue: (now) => scheduler.runDue(now),
	};
}

const MARK_FILE = "scheduler.json";

/** Which process runs the workflows' scheduler, so `relay workflow list` can say whether anything will fire them. */
function writeSchedulerMark(agentDir: string): void {
	try {
		writeFileSync(
			join(agentDir, "workflows", MARK_FILE),
			`${JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() })}\n`,
		);
	} catch {
		// Only `relay workflow list`'s one line depends on it.
	}
}

/** Whether a live process runs the workflows' scheduler on this machine. */
export function schedulerRunning(agentDir: string): boolean {
	try {
		const { pid } = JSON.parse(readFileSync(join(agentDir, "workflows", MARK_FILE), "utf8")) as { pid?: unknown };
		if (typeof pid !== "number") return false;
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}
