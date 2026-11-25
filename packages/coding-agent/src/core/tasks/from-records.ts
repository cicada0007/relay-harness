/**
 * A TASK VIEW FROM TODAY'S RECORDS (D-104). One pure function, `taskViewFromRecords`, turns what the queue and the
 * meta-harness already write down into the `TaskView` every redesigned screen reads:
 *   - the supervisor's `Task` (its status, history, pull request and reasons) and its queue's repository;
 *   - the task's lines of the queue run's event log, where the meta-harness writes `meta.route` (the arms it chose),
 *     `meta.proven` (an attempt proven as its arm ended) and `meta.pick` (a row for every arm, and the kept work);
 *   - the verifier's checks for the attempt (`PickResult.checks`), while the runner still holds them;
 *   - the task's lines of the arm outcome store (`<queue>/meta/arm-outcomes.jsonl`, D-101);
 *   - (E4) what Understand wrote down before any arm started (`<queue>/meta/understanding/<task>.json`): the
 *     requirements with their inferred marks, as the person left them, the assumptions, similar tasks and lessons;
 *   - (E5) the proof level read from the task's pull request (`<queue>/meta/proof-levels/<task>.json`): its CI and
 *     the approval.
 *
 * It reads nothing from disk and never throws on a malformed record: a field the records cannot fill is left unset,
 * and the `TODO(<lane>)` beside it names the lane of the redesign that will fill it. It changes no behaviour; nothing
 * calls it yet but the tests and the lanes building on it.
 */

import {
	gateResultPassed,
	harnessActor,
	type QueueFile,
	runTestCounts,
	type Task,
	type TaskLogEntry,
} from "@relay/supervisor";
import { bestAttemptBranch } from "../meta/arms/kept.js";
import type { ArmEnding, ArmOutcome, ArmSpec, HarnessId, PickResult, VerifierCheck } from "../meta/types.js";
import type { StoredUnderstanding } from "../meta/understand/understanding.js";
import { levelGaps, type ProofLevelRecord } from "../meta/verify/levels.js";
import { stopViewOf, taskEventsOfLog } from "./log.js";
import { withoutPassedChecks } from "./not-verified.js";
import { reduceTaskEvents } from "./reduce.js";
import type {
	ArmView,
	PlanProvider,
	PlanUsage,
	ProofCheck,
	ProofView,
	StopView,
	TaskPhase,
	TaskRequirement,
	TaskState,
	TaskView,
} from "./view.js";

/** One line of the queue run's event log (`RunEventLog`, `@relay/supervisor`), as it was read back. */
export interface LoggedTaskEvent {
	type: string;
	taskId?: string;
	attempt?: number;
	ts?: string;
	[key: string]: unknown;
}

/** Everything today's code writes down about one task. Only `task` and `repo` are required. */
export interface TaskRecords {
	task: Task;
	/** The queue's repository: the view names the task's repository by it. */
	repo: Pick<QueueFile["repo"], "name">;
	/** The task's lines of the queue run's event log, oldest first. Lines of other tasks are ignored. */
	events?: readonly LoggedTaskEvent[];
	/** The verifier's checks for the task's latest attempt, while the runner holds its pick, and what they left out (E5). */
	pick?: Pick<PickResult, "picked" | "checks" | "notVerified">;
	/** The task's lines of the arm outcome store (D-101). Lines of other tasks are ignored. */
	outcomes?: readonly ArmOutcome[];
	/** What Understand wrote down for the task before any arm started (E4). Another task's is ignored. */
	understanding?: StoredUnderstanding;
	/** What was read of the task's pull request: its CI and approval (E5). One for another pull request is ignored. */
	proofLevel?: ProofLevelRecord;

	/**
	 * E1: the task's own log (`<queue>/tasks/<id>/log.jsonl`, `readTaskLog`), oldest first. Its latest attempt gives each
	 * agent's step, tokens, phase and change, and the task's said-done and stalled phases. Lines of other tasks are
	 * ignored.
	 */
	log?: readonly TaskLogEntry[];
	/**
	 * E1's stub for E2: the plan-usage meter's reading, when it has one. A waiting task with no reset time of its own
	 * resumes at its plan's `resetsAt`. `task-ports.ts` passes the meter's latest readings (`readPlanUsage`).
	 */
	planUsage?: readonly PlanUsage[];
}

/** The supervisor's five statuses, as the six states (M02). */
export function stateOfStatus(status: Task["status"]): TaskState {
	switch (status) {
		case "queued":
			return "queued";
		case "running":
			return "running";
		case "verified":
			return "proven";
		// A parked task stopped with a reason; a removed one was taken off the queue by hand.
		case "parked":
		case "removed":
			return "stopped";
	}
}

/**
 * The task's state (E1): its status as the six states, except that a queued task back at a plan limit is `waiting`
 * (`Task.waiting`), and a queued or running task with a parked question is `needs-answer` (`Task.question`, E7).
 */
export function stateOfTask(task: Task): TaskState {
	if ((task.status === "queued" || task.status === "running") && task.question) return "needs-answer";
	if (task.status === "queued" && task.waiting) return "waiting";
	return stateOfStatus(task.status);
}

/** How rows name an arm's harness: "claude", "codex", "relay" (decision 5), or a declared harness's own name. */
export function armName(harness: HarnessId): string {
	return harnessActor(harness);
}

/** The model's id without its provider: "openai-codex/gpt-6.1-sol" is "gpt-6.1-sol"; "default" stays. */
export function modelId(model: string): string {
	const slash = model.lastIndexOf("/");
	return slash >= 0 ? model.slice(slash + 1) : model;
}

/** Whose subscription an arm's harness runs on; unset for Relay's own agent and declared harnesses. */
function planOf(harness: HarnessId): PlanProvider | undefined {
	if (harness === "claude-code") return "claude";
	if (harness === "codex") return "codex";
	return undefined;
}

/** "a", "b", … "z", then "a27": the sandbox an arm runs in, by its start order. */
function sandboxLetter(index: number): string {
	return index < 26 ? String.fromCharCode(97 + index) : `a${index + 1}`;
}

/** Builds the view of one task from today's records. */
export function taskViewFromRecords(records: TaskRecords): TaskView {
	const { task } = records;
	const events = (records.events ?? []).filter((event) => event.taskId === undefined || event.taskId === task.id);
	// The verifier's verdicts: the runner's while it holds them, else the ones its run logged (`meta.checks`, `meta.pick`),
	// so a board read after the run (the chat, `relay status`) shows each requirement met or not, not "not checked".
	const pick = records.pick ?? pickOfEvents(events);
	const outcomes = (records.outcomes ?? []).filter((line) => line.taskId === task.id);
	const state = stateOfTask(task);

	// The latest attempt's meta-harness events: its route, then what came of it.
	const routeAt = lastIndex(events, "meta.route");
	const route = routeAt >= 0 ? events[routeAt] : undefined;
	const after = routeAt >= 0 ? events.slice(routeAt + 1) : [];
	const pickEvent = lastOf(after, "meta.pick");
	const provenEvent = lastOf(after, "meta.proven");
	const specs = armSpecsOf(route?.arms);
	const rows = armRowsOf(pickEvent?.attempts);
	const picked =
		pick?.picked ??
		(typeof pickEvent?.picked === "string" ? pickEvent.picked : undefined) ??
		(typeof provenEvent?.arm === "string" ? provenEvent.arm : undefined);
	const kept = typeof pickEvent?.kept === "string";

	const arms: ArmView[] = specs.map((spec, index) => {
		const row = rows.get(spec.id);
		const outcome = outcomes.find((line) => line.armId === spec.id);
		const plan = planOf(spec.harness);
		const arm: ArmView = {
			name: armName(spec.harness),
			model: modelId(row?.model ?? spec.model),
			sandbox: sandboxLetter(index),
			...(plan ? { plan: { provider: plan } } : {}),
			// The share of its plan's 5-hour window the task had used when the arm ended (the pick's row, 31 Oct 2026).
			...(row?.usage5hPct !== undefined ? { usage5hPct: row.usage5hPct } : {}),
			// TODO(E2): the plan's name ("Claude Max") comes from the plan-usage meter.
			// E1: `step`, `tokens`, `phase` and `change` come from the task's log, below.
		};
		if (row) {
			const checked = pick?.checks[spec.id];
			let proven = outcome ? (outcome.proven ?? outcome.verified) : provenOf(checked);
			// An attempt stopped before its checks finished (another was proven first, or it was cancelled) is not
			// verified, not failed: `verified: false` only says not every check passed (H5, C08 "✗ stopped … not
			// verified"; spec 1 Nov 2026). It failed only when a check Relay ran on it failed.
			if (
				proven === false &&
				(row.ending === "superseded" || row.ending === "cancelled") &&
				!(checked ?? []).some((check) => check.passed === false)
			) {
				proven = undefined;
			}
			arm.ended = {
				ending: row.ending,
				picked: row.picked || spec.id === picked,
				...(proven === undefined ? {} : { proven }),
				...(row.error ? { why: row.error } : {}),
				...(row.durationMs === undefined ? {} : { durationMs: row.durationMs }),
			};
		}
		return arm;
	});

	const understanding = records.understanding?.taskId === task.id ? records.understanding : undefined;
	const requirements = requirementsOf(task, pick, picked, understanding);
	const view: TaskView = {
		id: task.id,
		name: task.source.kind === "issue" ? `#${task.source.number}` : task.slug,
		title: task.title,
		repo: records.repo.name,
		branch: task.branch,
		state,
		requirements,
		arms,
		times: {
			createdAt: task.createdAt,
			updatedAt: task.updatedAt,
			...(task.startedAt === undefined ? {} : { startedAt: task.startedAt }),
			...(task.finishedAt === undefined ? {} : { finishedAt: task.finishedAt }),
		},
	};
	if (understanding) {
		view.understanding = {
			assumptions: [...understanding.assumptions],
			...(understanding.similar
				? { similar: { count: understanding.similar.count, proven: understanding.similar.proven } }
				: {}),
			lessons: [...understanding.lessons],
			edited: understanding.writtenBy === "person",
		};
		// What reading the request used of a plan, as the card measured it (T06, C08, T17).
		if (understanding.readShare) {
			view.understandPct = understanding.readShare.pct;
			view.understandProvider = understanding.readShare.provider;
		}
	}

	// E1: each agent's step, tokens, phase and change, and the task's said-done or stalled phase, from its own log.
	const logged = records.log ? latestAttemptOf(view, records.log) : undefined;
	if (logged) {
		view.arms = view.arms.map((arm) => {
			const from = logged.arms.find((each) => each.name === arm.name);
			if (!from) return arm;
			return {
				...arm,
				// The model its start named (the one it runs on) in place of the route's "default".
				...(arm.model === "default" && from.model && from.model !== "default" ? { model: from.model } : {}),
				...(from.step ? { step: from.step } : {}),
				...(from.tokens === undefined ? {} : { tokens: from.tokens }),
				...(from.phase && !arm.ended ? { phase: from.phase } : {}),
				...(from.change ? { change: from.change } : {}),
				// Relay's checks on its attempt, from the log (C07, T12: the ✓ ⠼ ○ progress rows), when the pick has none.
				...(from.checks && from.checks.length > 0 && !(arm.checks && arm.checks.length > 0)
					? { checks: from.checks.map((check) => ({ ...check })) }
					: {}),
			};
		});
	}
	const phase = state === "running" || state === "needs-answer" ? (phaseOf(events) ?? logged?.phase) : undefined;
	if (phase) view.phase = phase;
	// 25 Nov 2026: while its model calls keep failing, whose they are and why, from its own log.
	if (phase === "models-failing" && logged?.modelsDown) view.modelsDown = { ...logged.modelsDown };
	const relaySpend = state === "running" || state === "needs-answer" ? relaySpendOf(events) : undefined;
	if (relaySpend) view.relaySpend = relaySpend;
	if (route && typeof route.kind === "string" && typeof route.difficulty === "string") {
		view.profile = { kind: route.kind, difficulty: route.difficulty };
	}
	const level =
		records.proofLevel &&
		records.proofLevel.taskId === task.id &&
		task.pullRequest &&
		records.proofLevel.pullRequest.number === task.pullRequest.number
			? records.proofLevel
			: undefined;
	const proof = proofOf(task, state, pick, picked, requirements, specs, level);
	if (proof) view.proof = proof;
	const stop = stopOf(task, kept);
	if (stop) {
		view.stop = stop;
		// E6: every agent's kept branch on its row.
		for (const each of stop.branches ?? []) {
			const arm = view.arms.find((row) => row.name === each.arm);
			if (arm) arm.branch = each.branch;
		}
	}
	if (task.pullRequest) view.pullRequest = { number: task.pullRequest.number, url: task.pullRequest.url };
	// E1: the question E7 parks on the task, and when a waiting task resumes: the provider's word, else its plan's reset.
	if (state === "needs-answer" && task.question) {
		view.question = {
			text: task.question.text,
			choices: (task.question.choices ?? []).map((label) => ({ label })),
			...(task.question.recommended === undefined ? {} : { recommended: task.question.recommended }),
			...(task.question.arm ? { arm: task.question.arm } : {}),
			askedAt: task.question.askedAt,
			...(task.question.blockedBy ? { blockedBy: task.question.blockedBy } : {}),
			...(task.question.command ? { command: task.question.command } : {}),
			...(task.question.why ? { reason: task.question.why } : {}),
		};
	}
	if (state === "waiting" && task.waiting) {
		const provider = task.waiting.provider;
		const resumesAt =
			task.waiting.resumesAt ?? records.planUsage?.find((usage) => usage.provider === provider)?.resetsAt;
		if (resumesAt !== undefined) view.resumesAt = resumesAt;
		if (provider === "claude" || provider === "codex") view.waitingFor = provider;
		// 20 Nov 2026: Relay's models paused, with what to do now (relay-models/errors.ts).
		if (provider === "relay") {
			view.relayPause = { what: task.waiting.reason, ...(task.waiting.next ? { next: task.waiting.next } : {}) };
		}
	}
	return view;
}

/**
 * The verifier's checks on the latest attempt, as its run logged them (`meta.checks`, then `meta.pick`), so the view's
 * proof is the meta-harness's and not only the queue's gates, with what the checks did not cover. Undefined when the
 * latest attempt was not picked by it. Amended 30 Oct 2026 (the audit's fixes): moved here from the GitHub replies so
 * every reader of the records gets it, and `notVerified` is read from `meta.pick` when the run wrote it.
 */
export function pickOfEvents(
	events: readonly LoggedTaskEvent[],
): Pick<PickResult, "picked" | "checks" | "notVerified"> | undefined {
	const route = lastIndex(events, "meta.route");
	if (route < 0) return undefined;
	const after = events.slice(route + 1);
	const pick = lastOf(after, "meta.pick");
	if (!pick) return undefined;
	const logged = lastOf(after, "meta.checks")?.checks;
	const checks: Record<string, VerifierCheck[]> = {};
	if (isRecord(logged)) {
		for (const [arm, list] of Object.entries(logged)) {
			if (Array.isArray(list)) checks[arm] = list.filter(isCheck);
		}
	}
	const notVerified = Array.isArray(pick.notVerified)
		? pick.notVerified.filter((item): item is string => typeof item === "string")
		: [];
	return { picked: typeof pick.picked === "string" ? pick.picked : null, checks, notVerified };
}

function isCheck(value: unknown): value is VerifierCheck {
	if (!isRecord(value)) return false;
	return typeof value.name === "string" && typeof value.kind === "string" && "passed" in value;
}

/**
 * The view the task's log gives of its latest attempt: replayed from the attempt's first line (`state running` with
 * its number) through `applyTaskEvent`, from a view with no agents. Undefined when the log has no attempt of the task.
 */
function latestAttemptOf(view: TaskView, log: readonly TaskLogEntry[]): TaskView | undefined {
	const lines = log.filter((entry) => entry.taskId === view.id);
	let start = -1;
	for (let index = lines.length - 1; index >= 0; index--) {
		const entry = lines[index];
		if (entry?.kind === "state" && entry.state === "running" && entry.attempt !== undefined) {
			start = index;
			break;
		}
	}
	if (start < 0) return undefined;
	// A run that resumed the attempt started it again: its first start is where the attempt's lines begin.
	const attempt = lines[start]?.attempt;
	start = lines.findIndex((entry) => entry.kind === "state" && entry.state === "running" && entry.attempt === attempt);
	const seed: TaskView = { ...view, state: "running", arms: [], requirements: [] };
	delete seed.phase;
	return reduceTaskEvents(seed, taskEventsOfLog(lines.slice(start)));
}

/**
 * Today's records show one phase: Relay checking an attempt. The supervisor's own checks (`check.*`) or the verifier's
 * (`meta.proven`, `meta.pick`) ran after the latest attempt started, and the task is still running.
 */
function phaseOf(events: readonly LoggedTaskEvent[]): TaskPhase | undefined {
	const started = lastIndex(events, "attempt.started");
	const since = events.slice(started + 1);
	if (
		since.some(
			(event) => event.type.startsWith("check.") || event.type === "meta.proven" || event.type === "meta.pick",
		)
	)
		return "verifying";
	// E1: `said-done`, `models-failing` and `stalled` come from the task's log (`latestAttemptOf`).
	return undefined;
}

/**
 * The requirements (E4): the list Understand wrote before any arm started, as the person left it on the card, with its
 * inferred marks; the verifier holds every attempt to that same list. Without one (Understand off, or none could be
 * written), the Decider's done criteria when the task has them, else the ones the verifier wrote inside verify (its
 * `requirement` checks), in order.
 */
function requirementsOf(
	task: Task,
	pick: TaskRecords["pick"],
	picked: string | undefined,
	understanding: StoredUnderstanding | undefined,
): TaskRequirement[] {
	if (understanding && understanding.requirements.length > 0) {
		return understanding.requirements.map((requirement) => ({
			id: requirement.id,
			text: requirement.text,
			...(requirement.inferred ? { inferred: { source: requirement.inferred.source } } : {}),
		}));
	}
	const texts =
		task.doneCriteria && task.doneCriteria.length > 0
			? task.doneCriteria
			: requirementChecks(pick, picked).map((check) => check.name);
	return texts.map((text, index) => ({ id: `R${index + 1}`, text }));
}

/** The verifier's requirement checks: the picked arm's, else the first arm's that has any. */
function requirementChecks(pick: TaskRecords["pick"], picked: string | undefined): VerifierCheck[] {
	if (!pick) return [];
	const of = (checks: VerifierCheck[] | undefined) => (checks ?? []).filter((check) => check.kind === "requirement");
	if (picked && of(pick.checks[picked]).length > 0) return of(pick.checks[picked]);
	for (const checks of Object.values(pick.checks)) if (of(checks).length > 0) return of(checks);
	return [];
}

/** Proven by the verifier's rule when every check it ran passed and there was at least one; unset when none ran. */
function provenOf(checks: VerifierCheck[] | undefined): boolean | undefined {
	if (!checks || checks.length === 0) return undefined;
	return checks.every((check) => check.passed === true);
}

/**
 * What Relay proved: the verifier's checks on the picked attempt when it is held, else the supervisor's own gates on
 * the verified commit. A proven task is at L1 (Relay ran the checks itself, on a clean checkout); with its pull
 * request read (E5), L2 once its CI passed and L3 once it is approved or merged. `notVerified` is what the verifier
 * listed, then what the level still waits for; `testsTouched` is the test integrity check's count; the review is the
 * picked attempt's reviewer and its words.
 * TODO(E5): the test counts (`tests`: passed, failed, new) need the project's test output read per runner.
 */
function proofOf(
	task: Task,
	state: TaskState,
	pick: TaskRecords["pick"],
	picked: string | undefined,
	requirements: readonly TaskRequirement[],
	specs: readonly ArmSpec[],
	level: ProofLevelRecord | undefined,
): ProofView | undefined {
	const verifierChecks = picked ? pick?.checks[picked] : undefined;
	const last = task.history.at(-1);
	const gates = state === "proven" ? (last?.gates ?? []) : [];
	if (!verifierChecks && gates.length === 0 && state !== "proven") return undefined;
	const checks: ProofCheck[] = verifierChecks
		? verifierChecks.map((check) => proofCheck(check, requirements))
		: gates.map((gate) => ({
				name: gate.command,
				kind: "project",
				passed: gateResultPassed(gate),
				detail: gate.timedOut ? "timed out" : gate.noTests ? "ran no tests" : `exit ${gate.exitCode ?? "none"}`,
			}));
	const pickedSpec = specs.find((spec) => spec.id === picked);
	// A proof recorded before 20 Nov 2026 could list a check Relay ran and saw pass as not verified: never shown.
	const proof: ProofView = {
		checks,
		notVerified: verifierChecks ? withoutPassedChecks(pick?.notVerified ?? [], checks) : [],
	};
	if (state === "proven") {
		proof.level = level?.level ?? "L1";
		// The pull request's CI as last read (C08 "CI ⠧ running 1m 12s"); `since` is when the reading began.
		if (level) {
			const since = Date.parse(level.since);
			proof.ci = { state: level.ci.state, ...(Number.isNaN(since) ? {} : { since }) };
		}
		proof.notVerified.push(
			...(level ? levelGaps(level) : task.pullRequest ? ["your CI hasn't run yet (L2)", "your approval (L3)"] : []),
		);
	}
	// C08 "Tests 419 passed · 0 failed": what the project checks' runs said, added up (round 2); a check recorded
	// before the counts were kept says them only in its words ("exit 0 · 14 passed · 0 failed").
	const counted = (verifierChecks ?? [])
		.filter((check) => check.kind === "project" && check.passed !== null)
		.map((check) => check.tests ?? runTestCounts(check.detail));
	if (counted.length > 0 && counted.every((count) => count !== undefined)) {
		proof.tests = {
			passed: counted.reduce((sum, count) => sum + (count?.passed ?? 0), 0),
			failed: counted.reduce((sum, count) => sum + (count?.failed ?? 0), 0),
		};
	}
	const integrity = verifierChecks?.find((check) => check.kind === "integrity");
	if (integrity && integrity.passed !== null) proof.testsTouched = (integrity.touched ?? []).length;
	const review = verifierChecks?.find((check) => check.kind === "review" && check.passed !== null);
	if (review?.by) {
		proof.review = { by: modelId(review.by), quote: review.detail.replace(/^would (not )?merge: /u, "") };
	}
	if (pickedSpec) proof.by = armName(pickedSpec.harness);
	if (task.commit) proof.commit = task.commit.slice(0, 7);
	if (state === "proven" && last?.diff) {
		proof.scope = { files: last.diff.files, added: last.diff.added, removed: last.diff.deleted };
	}
	return proof;
}

function proofCheck(check: VerifierCheck, requirements: readonly TaskRequirement[]): ProofCheck {
	// E4: the verifier's check names its requirement's id on the task's one list; an older check is matched by its words.
	const requirement =
		check.kind === "requirement"
			? (requirements.find((item) => item.text === check.name)?.id ??
				(check.requirement && requirements.some((item) => item.id === check.requirement)
					? check.requirement
					: undefined))
			: undefined;
	return {
		name: requirement ?? check.name,
		// D-115: the request check is not one of the view's kinds; the run leaves it out of the records the view reads, and
		// one that reached it anyway is shown with the other model-judged checks.
		kind: check.kind === "request" ? "review" : check.kind,
		passed: check.passed,
		...(check.detail ? { detail: check.detail } : {}),
		...(requirement ? { requirement } : {}),
	};
}

/**
 * Why the task stopped. E6: the structured stop the meta-harness kept on the task (`Task.stop`: cause, whose, kind,
 * next, every agent's branch). Without one, the parked reason (or the last failure), and the branch the closest attempt
 * is kept on when the meta-harness kept one; a removed task was taken off the queue by its person.
 */
function stopOf(task: Task, kept: boolean): StopView | undefined {
	if (task.status === "removed") {
		return { cause: task.removedReason ?? "taken off the queue by hand", whose: "you" };
	}
	if (task.status !== "parked") return undefined;
	if (task.stop) return stopViewOf(task.stop);
	return {
		cause: task.parkedReason ?? task.lastFailure ?? "stopped",
		...(kept ? { branch: bestAttemptBranch(task.id) } : {}),
	};
}

/**
 * What the latest attempt has spent on Relay's models and the limit it stops at (23 Nov 2026): each `attempt.progress`
 * since the attempt started that names a Relay limit, the latest of each agent (arm) added up. Undefined when the
 * attempt does not run on Relay's models, or has not finished a turn yet.
 */
function relaySpendOf(events: readonly LoggedTaskEvent[]): { usd: number; limitUsd: number } | undefined {
	const since = events.slice(lastIndex(events, "attempt.started") + 1);
	const byArm = new Map<string, number>();
	let limitUsd: number | undefined;
	for (const event of since) {
		if (event.type !== "attempt.progress") continue;
		const limit = event.relayLimitUsd;
		const cost = event.costUsd;
		if (typeof limit !== "number" || !Number.isFinite(limit) || typeof cost !== "number" || !Number.isFinite(cost))
			continue;
		byArm.set(typeof event.arm === "string" ? event.arm : "", cost);
		limitUsd = Math.max(limitUsd ?? 0, limit);
	}
	if (limitUsd === undefined) return undefined;
	let usd = 0;
	for (const cost of byArm.values()) usd += cost;
	return { usd, limitUsd };
}

function lastIndex(events: readonly LoggedTaskEvent[], type: string): number {
	for (let index = events.length - 1; index >= 0; index--) if (events[index]?.type === type) return index;
	return -1;
}

function lastOf(events: readonly LoggedTaskEvent[], type: string): LoggedTaskEvent | undefined {
	const index = lastIndex(events, type);
	return index >= 0 ? events[index] : undefined;
}

const ENDINGS: ReadonlySet<string> = new Set<ArmEnding>([
	"finished",
	"stopped-at-budget",
	"timed-out",
	"failed",
	"cancelled",
	"paused",
	"superseded",
]);

/** The arms of a `meta.route` event, skipping any that are not well formed. */
function armSpecsOf(value: unknown): ArmSpec[] {
	if (!Array.isArray(value)) return [];
	return value.filter(
		(item): item is ArmSpec =>
			isRecord(item) &&
			typeof item.id === "string" &&
			typeof item.harness === "string" &&
			typeof item.model === "string",
	);
}

interface PickRow {
	ending: ArmEnding;
	picked: boolean;
	model?: string;
	error?: string;
	durationMs?: number;
	usage5hPct?: number;
}

/** The rows of a `meta.pick` event (`ArmRow`, `arms/table.ts`), by arm id, skipping any that are not well formed. */
function armRowsOf(value: unknown): Map<string, PickRow> {
	const rows = new Map<string, PickRow>();
	if (!Array.isArray(value)) return rows;
	for (const item of value) {
		if (!isRecord(item) || typeof item.arm !== "string" || typeof item.ending !== "string") continue;
		if (!ENDINGS.has(item.ending)) continue;
		rows.set(item.arm, {
			ending: item.ending as ArmEnding,
			picked: item.picked === true,
			...(typeof item.model === "string" ? { model: item.model } : {}),
			...(typeof item.error === "string" ? { error: item.error } : {}),
			...(typeof item.durationMs === "number" ? { durationMs: item.durationMs } : {}),
			...(typeof item.usage5hPct === "number" ? { usage5hPct: item.usage5hPct } : {}),
		});
	}
	return rows;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}
