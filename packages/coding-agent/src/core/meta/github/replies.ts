/**
 * WHAT THE ISSUE IS TOLD (D-102's amendment of 30 Oct 2026; the redesign's W2, canvas screen 11). Four optional fields on
 * each task of the snapshot's `github` block, read from the same records every screen reads a task from (the task view,
 * `core/tasks/view.ts`, E4 and E5), so relayevals.com can say on the issue what Relay will prove and, at the end, the
 * proof or the honest stop:
 *
 * - `requirements`: R1..Rn as Understand wrote them (`<queue>/meta/understanding/<task>.json`), with a revision that
 *   starts at 1 and goes up by one each time a reply on the issue corrected them (`github.requirements`, `command.ts`).
 *   Only a list Understand kept: the Decider's done criteria or the verifier's own list are not sent. Each one line of
 *   at most 300 characters, cleaned like a reason; at most 20. THE ONLY TEXT A PERSON'S REQUEST SHAPED THAT LEAVES THIS
 *   MACHINE, and only here: relayevals.com posts it to the issue it came from and keeps none of it.
 * - `approach`: Understand's kind and difficulty, the agents on the task as rows show them, and the task's cap as a % of
 *   a 5-hour window (decision 4) when an agent runs on a subscription plan. Sent with the requirements.
 * - `proof`: with `opened`, when the meta-harness proved the attempt: its level, the full commit the checks ran on (the
 *   pull request's head, for the check run), the agent, each requirement's result, the checks passed and failed, the
 *   existing tests the change touched, how many things are not verified, how long it took. Counts and ids only.
 * - `stop`: with `stopped`, when the task's structured stop says: whose side it is on, the agent closest to done, and the
 *   one command that gets it going again.
 *
 * Everything else about the task (its brief, its checks' words, paths, the branch) stays here. Nothing here throws: a
 * record that cannot be read leaves its field out, and the issue hears what it heard before.
 */

import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { QueueStore, readTaskLog, type Task, type TaskLogEntry } from "@relay/supervisor";
import { PanelState } from "../../../panel/state.js";
import { PLAN_TASK_SHARE_PCT } from "../../plan-usage/budget.js";
import { type LoggedTaskEvent, taskViewFromRecords } from "../../tasks/from-records.js";
import type { TaskView } from "../../tasks/view.js";
import type { PickResult, VerifierCheck } from "../types.js";
import { readUnderstanding, type StoredUnderstanding } from "../understand/understanding.js";
import { type ProofLevelRecord, readProofLevel } from "../verify/levels.js";
import type { GitHubTaskRecord } from "./records.js";

/** One line, at most `max` characters, with path-like words, keys and emails replaced: `sanitizeLine`, handed in. */
export type CleanLine = (text: string, max: number) => string;

export interface FleetGitHubRequirements {
	revision: number;
	items: { id: string; text: string; inferred?: true }[];
}

export interface FleetGitHubApproach {
	kind?: string;
	difficulty?: string;
	agents: string[];
	capPct?: number;
}

export interface FleetGitHubProof {
	level?: "L1" | "L2" | "L3";
	commit: string;
	by?: string;
	requirements: { id: string; passed: boolean | null; reproduced?: boolean }[];
	checks: { passed: number; failed: number };
	testsTouched?: number;
	notVerified: number;
	durationMs?: number;
	usage5hPct?: number;
}

export interface FleetGitHubStop {
	whose?: "relay" | "agents" | "provider" | "repo" | "you";
	by?: string;
	next?: string;
}

/** The four fields, each only when there is something true to say. */
export interface GitHubTaskReply {
	requirements?: FleetGitHubRequirements;
	approach?: FleetGitHubApproach;
	proof?: FleetGitHubProof;
	stop?: FleetGitHubStop;
}

/** What is read of one GitHub task's queue task, for its reply and for a correction's checks. */
export interface GitHubTaskFacts {
	task: Task;
	queueDir: string;
	understanding?: StoredUnderstanding;
	events: LoggedTaskEvent[];
	log: TaskLogEntry[];
	proofLevel?: ProofLevelRecord;
}

/** The site's own limits (relayevals.com `lib/fleet/payload.ts`, `fleetGitHubSchema`). */
export const MAX_REQUIREMENTS = 20;
const MAX_REQUIREMENT_CHARS = 300;
const MAX_NEXT_CHARS = 200;
const MAX_AGENTS = 6;
const REQUIREMENT_ID = /^R[1-9][0-9]?$/u;
const AGENT_NAME = /^[a-z][a-z0-9-]{0,23}$/u;
const PROFILE_WORD = /^[a-z][a-z-]{0,23}$/u;
const COMMIT = /^[0-9a-f]{40}$/u;
const WHOSE = new Set(["relay", "agents", "provider", "repo", "you"]);

/** The queue folder a GitHub task's queue task is in, when the record says where. */
export function queueDirOfRecord(home: string, record: Pick<GitHubTaskRecord, "queueKey">): string | undefined {
	return record.queueKey ? new PanelState(home).queueDir(record.queueKey) : undefined;
}

/** Reads what the reply is made from. Undefined when the record names no queue task, or it is not there. */
export async function readGitHubTaskFacts(
	home: string,
	record: Pick<GitHubTaskRecord, "queueKey" | "taskId">,
): Promise<GitHubTaskFacts | undefined> {
	const queueDir = queueDirOfRecord(home, record);
	if (!queueDir || !record.taskId) return undefined;
	try {
		const task = (await new QueueStore(queueDir).read()).tasks.find((each) => each.id === record.taskId);
		if (!task) return undefined;
		const understanding = await readUnderstanding(queueDir, task.id).catch(() => undefined);
		const proofLevel = await readProofLevel(queueDir, task.id).catch(() => undefined);
		const log = await readTaskLog(queueDir, task.id).catch((): TaskLogEntry[] => []);
		return {
			task,
			queueDir,
			...(understanding ? { understanding } : {}),
			events: await readTaskRunEvents(queueDir, task.id),
			log,
			...(proofLevel ? { proofLevel } : {}),
		};
	} catch {
		return undefined;
	}
}

/** The task's lines of every run's event log (`<queue>/runs/<run>/events.jsonl`), runs in the order they started. */
export async function readTaskRunEvents(queueDir: string, taskId: string): Promise<LoggedTaskEvent[]> {
	let runs: string[];
	try {
		runs = (await readdir(join(queueDir, "runs"))).sort();
	} catch {
		return [];
	}
	const events: LoggedTaskEvent[] = [];
	for (const run of runs) {
		const text = await readFile(join(queueDir, "runs", run, "events.jsonl"), "utf8").catch(() => "");
		for (const line of text.split("\n")) {
			if (!line.includes(taskId)) continue;
			try {
				const value = JSON.parse(line) as LoggedTaskEvent;
				if (value && typeof value.type === "string" && value.taskId === taskId) events.push(value);
			} catch {
				// A line cut short by a run that stopped mid-write is skipped.
			}
		}
	}
	return events;
}

/**
 * The verifier's checks on the latest attempt, as its run logged them (`meta.checks`, then `meta.pick`), so the view's
 * proof is the meta-harness's and not only the queue's gates. Undefined when the latest attempt was not picked by it.
 */
export function pickOfEvents(
	events: readonly LoggedTaskEvent[],
): Pick<PickResult, "picked" | "checks" | "notVerified"> | undefined {
	let route = -1;
	for (let index = events.length - 1; index >= 0; index--) {
		if (events[index]?.type === "meta.route") {
			route = index;
			break;
		}
	}
	if (route < 0) return undefined;
	const after = events.slice(route + 1);
	const pick = lastOf(after, "meta.pick");
	if (!pick) return undefined;
	const logged = lastOf(after, "meta.checks")?.checks;
	const checks: Record<string, VerifierCheck[]> = {};
	if (logged && typeof logged === "object") {
		for (const [arm, list] of Object.entries(logged as Record<string, unknown>)) {
			if (Array.isArray(list)) checks[arm] = list.filter(isCheck);
		}
	}
	return { picked: typeof pick.picked === "string" ? pick.picked : null, checks, notVerified: [] };
}

function lastOf(events: readonly LoggedTaskEvent[], type: string): LoggedTaskEvent | undefined {
	for (let index = events.length - 1; index >= 0; index--) if (events[index]?.type === type) return events[index];
	return undefined;
}

function isCheck(value: unknown): value is VerifierCheck {
	if (!value || typeof value !== "object") return false;
	const check = value as Record<string, unknown>;
	return typeof check.name === "string" && typeof check.kind === "string" && "passed" in check;
}

/** The task view of a GitHub task's queue task, with the verifier's checks its run logged. */
export function viewOfFacts(facts: GitHubTaskFacts): TaskView {
	const pick = pickOfEvents(facts.events);
	return taskViewFromRecords({
		task: facts.task,
		repo: { name: facts.task.source.kind === "issue" ? (facts.task.source.repo.split("/")[1] ?? "") : "" },
		events: facts.events,
		...(pick ? { pick } : {}),
		...(facts.understanding ? { understanding: facts.understanding } : {}),
		...(facts.proofLevel ? { proofLevel: facts.proofLevel } : {}),
		log: facts.log,
	});
}

/**
 * Whether Relay is checking the latest attempt: the task view's `verifying` phase, or the verifier's checks logged
 * since that attempt started (`meta.checks`, written just before its pick). Its requirements can no longer change.
 */
export function isVerifying(facts: GitHubTaskFacts): boolean {
	if (facts.task.status !== "running") return false;
	if (viewOfFacts(facts).phase === "verifying") return true;
	let started = -1;
	for (let index = facts.events.length - 1; index >= 0; index--) {
		if (facts.events[index]?.type === "attempt.started") {
			started = index;
			break;
		}
	}
	return facts.events.slice(started + 1).some((event) => event.type === "meta.checks");
}

/**
 * The revision of the requirements the snapshot reports: the record's, one more while a correction is under way and
 * Understand has already written the list again since it was asked (`correctionLanded`).
 */
export function revisionOf(
	record: Pick<GitHubTaskRecord, "revision" | "correction">,
	understanding: StoredUnderstanding | undefined,
): number {
	const base = record.revision ?? 1;
	return correctionLanded(record, understanding) ? base + 1 : base;
}

/** Whether the list kept now was written after the correction under way was asked for. */
export function correctionLanded(
	record: Pick<GitHubTaskRecord, "correction">,
	understanding: StoredUnderstanding | undefined,
): boolean {
	if (!record.correction || !understanding || understanding.requirements.length === 0) return false;
	const at = Date.parse(understanding.at);
	return Number.isFinite(at) && at > record.correction.at;
}

/**
 * The four fields for one task, from its record and what was read of its queue task. `state` is the state the block
 * reports for it (`opened` or `stopped` decide whether a proof or a stop goes with it).
 */
export function githubTaskReply(
	record: GitHubTaskRecord,
	state: "working" | "opened" | "stopped",
	facts: GitHubTaskFacts | undefined,
	clean: CleanLine,
): GitHubTaskReply {
	if (!facts) return {};
	const reply: GitHubTaskReply = {};
	const view = viewOfFacts(facts);
	const kept = facts.understanding;
	// Only a list Understand kept (E4): never the Decider's done criteria or the verifier's own, which no one was shown.
	if (kept && kept.requirements.length > 0) {
		const items = view.requirements
			.slice(0, MAX_REQUIREMENTS)
			.map((requirement) => ({
				id: requirement.id,
				text: clean(requirement.text, MAX_REQUIREMENT_CHARS),
				...(requirement.inferred ? { inferred: true as const } : {}),
			}))
			.filter((item) => REQUIREMENT_ID.test(item.id) && item.text.trim().length > 0);
		if (items.length > 0) {
			reply.requirements = { revision: Math.min(1000, revisionOf(record, kept)), items };
			reply.approach = approachOf(view);
		}
	}
	if (state === "opened") {
		const proof = proofOf(facts, view);
		if (proof) reply.proof = proof;
	}
	// Only an honest stop of Relay's own: a task taken off the queue (by hand, or because relayevals.com gave it to
	// another machine) says nothing more than its reason.
	if (state === "stopped" && facts.task.status === "parked" && view.stop) {
		const stop = stopOf(view, clean);
		if (stop) reply.stop = stop;
	}
	return reply;
}

function approachOf(view: TaskView): FleetGitHubApproach {
	const agents = [...new Set(view.arms.map((arm) => arm.name))]
		.filter((name) => AGENT_NAME.test(name))
		.slice(0, MAX_AGENTS);
	const onPlan = view.arms.some((arm) => arm.plan !== undefined);
	return {
		...(view.profile && PROFILE_WORD.test(view.profile.kind) ? { kind: view.profile.kind } : {}),
		...(view.profile && PROFILE_WORD.test(view.profile.difficulty) ? { difficulty: view.profile.difficulty } : {}),
		agents,
		// Decision 4: a subscription task may use a quarter of a 5-hour window. A $ cap is never sent here.
		...(onPlan ? { capPct: PLAN_TASK_SHARE_PCT } : {}),
	};
}

/** The proof, when the meta-harness picked the attempt that was handed over and the commit is whole. */
function proofOf(facts: GitHubTaskFacts, view: TaskView): FleetGitHubProof | undefined {
	const pick = pickOfEvents(facts.events);
	const commit = facts.task.commit;
	if (!pick?.picked || !view.proof || !commit || !COMMIT.test(commit)) return undefined;
	const checks = view.proof.checks;
	const requirements = checks
		.filter((check) => check.kind === "requirement" && check.requirement && REQUIREMENT_ID.test(check.requirement))
		.slice(0, MAX_REQUIREMENTS)
		.map((check) => ({ id: check.requirement as string, passed: check.passed }));
	const picked = view.arms.find((arm) => arm.ended?.picked);
	const started = view.times.startedAt;
	const finished = view.times.finishedAt;
	const by = view.proof.by && AGENT_NAME.test(view.proof.by) ? view.proof.by : undefined;
	const usage = picked?.usage5hPct;
	return {
		...(view.proof.level ? { level: view.proof.level } : {}),
		commit,
		...(by ? { by } : {}),
		requirements,
		checks: {
			passed: checks.filter((check) => check.passed === true).length,
			failed: checks.filter((check) => check.passed === false).length,
		},
		...(view.proof.testsTouched === undefined ? {} : { testsTouched: view.proof.testsTouched }),
		notVerified: view.proof.notVerified.length,
		...(started !== undefined && finished !== undefined && finished >= started
			? { durationMs: Math.round(finished - started) }
			: picked?.ended?.durationMs !== undefined
				? { durationMs: Math.round(picked.ended.durationMs) }
				: {}),
		...(usage !== undefined && Number.isFinite(usage)
			? { usage5hPct: Math.max(0, Math.min(100, Math.round(usage))) }
			: {}),
	};
}

/** The honest stop's side, the agent closest to done, and the one command that gets it going, when the stop says. */
function stopOf(view: TaskView, clean: CleanLine): FleetGitHubStop | undefined {
	const stop = view.stop;
	if (!stop) return undefined;
	const closest = stop.branch ? stop.branches?.find((each) => each.branch === stop.branch)?.arm : undefined;
	const next = stop.next ? clean(stop.next, MAX_NEXT_CHARS) : "";
	const out: FleetGitHubStop = {
		...(stop.whose && WHOSE.has(stop.whose) ? { whose: stop.whose } : {}),
		...(closest && AGENT_NAME.test(closest) ? { by: closest } : {}),
		...(next.trim() ? { next } : {}),
	};
	return Object.keys(out).length > 0 ? out : undefined;
}
