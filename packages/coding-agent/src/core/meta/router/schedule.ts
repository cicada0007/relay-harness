/**
 * THE WEEKLY REBUILD (D-101), through the cron-jobs machinery schedules already use.
 *
 * One job in an `AgentCronJobStore` of its own, `<agentDir>/meta/router-schedule.json`, on relay.arch's
 * `router.learnSchedule` (Monday 06:00 by default), with the same claims, fires and recovery as `relay schedule`'s jobs
 * and saved workflows (D-97). Relay's background service (the daemon supervisor) runs its scheduler while the switch is
 * on in its process. A fire, in that process and without a model call, rebuilds the router table of every repository
 * on this machine that has arm outcomes (or of every one, once benchmark results were imported), after filling in what
 * became of their pull requests (reading GitHub only for those it waits on, `pulls.ts`), then writes the week's note
 * for each (`note.ts`). A job whose schedule relay.arch no longer says is replaced at start.
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import { relayArch } from "../../arch/arch.js";
import type { RelayArch } from "../../arch/schema.js";
import type { PullReader } from "../../client/pulls.js";
import { type AgentCronJob, AgentCronJobStore, AgentCronScheduler } from "../../cron-jobs.js";
import { learnRepository } from "./learn.js";
import { type LearnedNote, makeWeeklyNote } from "./note.js";
import { machineRouterDir, OUTCOMES_FILE, queueFolders, routerDir, sharedOutcomesPath } from "./store.js";
import { metaRouterEnabled } from "./switch.js";
import { routerRules } from "./table.js";

export const ROUTER_SCHEDULE_FILE = "router-schedule.json";
const LANE = "meta:router";
const JOB_PROMPT = "router-learn";

export function routerScheduleStore(agentDir: string): AgentCronJobStore {
	return new AgentCronJobStore(join(machineRouterDir(agentDir), ROUTER_SCHEDULE_FILE));
}

/** The weekly job, made or replaced so it runs on relay.arch's schedule. */
export function ensureRouterJob(store: AgentCronJobStore, schedule: string, now = new Date()): AgentCronJob {
	let current: AgentCronJob | undefined;
	for (const job of store.list()) {
		if (job.status !== "active" || job.activeSessionId !== LANE) continue;
		if (!current && job.schedule.expression === schedule) current = job;
		else store.cancel(job.id, now);
	}
	return (
		current ??
		store.create({
			activeSessionId: LANE,
			sessionId: LANE,
			sessionFile: "",
			cwd: "",
			label: "Relay learns which arms win which tasks",
			prompt: JOB_PROMPT,
			scheduleText: schedule,
			now,
		})
	);
}

/** Every repository on this machine the router can learn for, by key: those with outcomes, or all once evidence was imported. */
export function routerRepositories(agentDir: string): Array<{ projectKey: string; queueDir: string }> {
	const shared = existsSync(sharedOutcomesPath(agentDir));
	return queueFolders(agentDir).filter(
		({ queueDir }) => shared || existsSync(join(routerDir(queueDir), OUTCOMES_FILE)),
	);
}

export interface WeekLearned {
	projectKey: string;
	changes: number;
	note?: LearnedNote;
	error?: string;
}

/**
 * The week's rebuild: every repository's router table, one after another, then its note. One repository that fails
 * does not stop the rest.
 */
export async function learnTheWeek(input: {
	agentDir: string;
	now: number;
	env?: NodeJS.ProcessEnv;
	arch?: RelayArch;
	/** Tests stand in for GitHub with it. */
	reader?: PullReader;
}): Promise<WeekLearned[]> {
	const results: WeekLearned[] = [];
	for (const { projectKey, queueDir } of routerRepositories(input.agentDir)) {
		results.push(await learnOne(input, projectKey, queueDir));
	}
	return results;
}

async function learnOne(
	input: Parameters<typeof learnTheWeek>[0],
	projectKey: string,
	queueDir: string,
): Promise<WeekLearned> {
	try {
		const learned = await learnRepository({
			agentDir: input.agentDir,
			projectKey,
			queueDir,
			now: input.now,
			...(input.env ? { env: input.env } : {}),
			...(input.arch ? { arch: input.arch } : {}),
			...(input.reader ? { reader: input.reader } : {}),
		});
		const note = makeWeeklyNote({
			agentDir: input.agentDir,
			queueDir,
			table: learned.table,
			now: input.now,
			...(input.arch ? { arch: input.arch } : {}),
		});
		return { projectKey, changes: learned.changes.length, ...(note ? { note } : {}) };
	} catch (error) {
		return { projectKey, changes: 0, error: error instanceof Error ? error.message : String(error) };
	}
}

export interface RouterLearning {
	stop(): void;
	/** Fires what is due now; the scheduler's own timer does this when the time comes. */
	runDue(now?: Date): Promise<number>;
}

/**
 * The weekly rebuild's scheduler, for Relay's background service. Undefined, and nothing read or written, while the
 * switch is off in this process.
 */
export function startRouterLearning(input: {
	agentDir: string;
	log: (line: string) => void;
	env?: NodeJS.ProcessEnv;
	arch?: RelayArch;
	now?: () => Date;
}): RouterLearning | undefined {
	if (!metaRouterEnabled(input.env)) return undefined;
	// The background service must start whatever happens here: a scheduler that cannot start says so and does nothing.
	try {
		const arch = input.arch ?? relayArch();
		const store = routerScheduleStore(input.agentDir);
		ensureRouterJob(store, routerRules(arch).learnSchedule, input.now?.() ?? new Date());
		const scheduler = new AgentCronScheduler(store, {
			...(input.now ? { now: input.now } : {}),
			runJob: async () => {
				const now = (input.now?.() ?? new Date()).getTime();
				const results = await learnTheWeek({
					agentDir: input.agentDir,
					now,
					...(input.env ? { env: input.env } : {}),
					...(input.arch ? { arch: input.arch } : {}),
				});
				for (const result of results) {
					input.log(
						result.error
							? `The router could not learn for ${result.projectKey}: ${result.error}`
							: `The router learned for ${result.projectKey}: ${result.changes === 1 ? "1 change" : `${result.changes} changes`}${result.note ? ", and a note on what it learned" : ""}.`,
					);
				}
				return "ran";
			},
			onError: (_job, error) => {
				input.log(`The router could not learn: ${error instanceof Error ? error.message : String(error)}`);
			},
		});
		scheduler.start();
		return { stop: () => scheduler.stop(), runDue: (now) => scheduler.runDue(now) };
	} catch (error) {
		input.log(
			`The router's weekly rebuild could not start: ${error instanceof Error ? error.message : String(error)}`,
		);
		return undefined;
	}
}
