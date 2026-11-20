/**
 * What a run report says (D-44). It is gathered from the run's event log, its test artifacts, git, and the task
 * sessions, and rendering reads nothing else, so every number and file in a report can be traced to where it came from.
 */

import type { ReviewedChange } from "../consult.js";
import type { StopReason } from "../supervisor.js";
import type { AttemptOutcome, GateResult, TaskSource } from "../types.js";
import type { TestRecord } from "./junit.js";

export interface ReportData {
	title: string;
	/**
	 * Lines the caller puts at the top of Needs you, ahead of anything the run itself asks for: the harness's "sign in
	 * before your next run" once a run ended with the machine waiting for a sign-in (D-71).
	 */
	needsFirst?: readonly string[];
	runId: string;
	/** How the repository is named, for example `acme/lib`. */
	repo: string;
	/** `owner/name` on GitHub, so a pull request in the same repository is written as `#n`. */
	fullName?: string;
	base: string;
	/** The task's branch, when the report is about one task. */
	branch?: string;
	startedAt: number;
	finishedAt: number;
	/** The run's default model. A routed task names its own. */
	model?: string;
	/** What the Decider may spend in this run, when the run has a spend cap (D-46). */
	deciderBudgetUsd?: number;
	/** Why the run stopped claiming tasks, once it has. */
	stopReason?: StopReason;
	/** The error that stopped the run, when one did. */
	error?: string;
	/** The usage limit that stopped the run, when one did. */
	providerLimit?: { message: string; retryAt?: number; what?: string; nextStep?: string };
	/** The spending ceiling that stopped the run, when one did. */
	ceiling?: string;
	spendCapUsd?: number;
	/** The Decider's review of the run, once the run ended (D-49). */
	review?: ReportReview;
	/** Decisions the run made for every task, such as replacing a refused Decider (D-61). */
	steering?: DatedLine[];
	tasks: ReportTask[];
	/** The blueprint's commands that were not used on this machine, so the tasks were verified without them (REPO-03). */
	notGates?: NotGate[];
	/** Tasks still queued or running when the run ended, which it never started. */
	waiting: WaitingTask[];
	timeline: DatedLine[];
	/**
	 * Models the catalogue added for a provider this machine has connected, which routing waits to use until they pass
	 * the exam (D-93). Only while model watch is on: the run's start records them.
	 */
	newModels?: string[];
	/**
	 * What Relay knows about the person that went into the run's sessions (D-96), in the run report's words: "keep pull
	 * requests small, as you prefer". Only while the client model is on: the run's start records them. Only the run
	 * report says them; a task's report and its pull request never do.
	 */
	client?: string[];
}

/**
 * A command that is not a gate on this machine. failed: the blueprint names it and it failed here. deferred: setup's
 * guard put it off. left_out: setup left it out of the file when it failed, and it is listed only while a task is
 * queued to fix it or once it passed on such a task's branch (REPO-06). failing_on_base: a test command that runs and
 * fails its tests on the base, which is every task's check because no other command passes there (D-121): it is a
 * check, and the line says the tests were failing before any task.
 */
export interface NotGate {
	field: "initialize" | "test" | "lint" | "build";
	command: string;
	/** What the setup record says about it. */
	reason: string;
	kind: "failed" | "deferred" | "left_out" | "failing_on_base";
	/** The branch setup tried it on, when the record says: a task that builds on another starts from elsewhere. */
	base?: string;
	/** The queued task chosen to fix it (REPO-06). */
	fix?: { id: string; title: string };
	/** The task branch it passed on (REPO-06). It becomes a gate once it passes on the base, once that is merged. */
	passedOn?: { task: string; branch: string };
}

/** How the command a verified task was chosen to fix went on the task's branch (REPO-06). */
export interface ReportFix {
	field: string;
	command: string;
	branch: string;
	outcome: "passed" | "failed" | "timed out" | "not tried";
	/** How it failed, or why it was not tried. */
	detail?: string;
}

/**
 * verified and parked are final; removed is a task a person took off the queue, by cancelling or splitting it;
 * unfinished is a task the run started and did not finish.
 */
export type TaskState = "verified" | "parked" | "removed" | "unfinished";

export interface ReportTask {
	id: string;
	title: string;
	branch: string;
	base: string;
	source: TaskSource;
	/** The model that did the task's turns, when the log names it. */
	model?: string;
	/** The task's worker tier, when it was routed (D-46). */
	tier?: string;
	/** How the task was routed, when this run routed it. */
	route?: ReportRoute;
	/** The plan the task came from (D-47). */
	plan?: ReportPlan;
	/** The Decider's review of the task, once it was verified (D-49). */
	review?: ReportReview;
	/** Every consult of the Decider during the task (D-48). */
	consults?: ReportConsult[];
	/** Browser results its checks kept (D-51). */
	artifacts?: ReportArtifact[];
	/** Sandboxes its checks ran in (D-50). */
	sandboxes?: ReportSandbox[];
	/** Checks that ran on this machine when a sandbox was wanted (D-50). */
	fallbacks?: ReportFallback[];
	/**
	 * What its E2B sandboxes ran and cost, its attempts' and its checks', in the person's own E2B account (D-89).
	 * `inSpendUsd` is the part already in its spend: the sandboxes of attempts worked at once (D-98, amended 25 Oct 2026).
	 */
	e2b?: { seconds: number; usd: number; inSpendUsd?: number };
	/** The attempts the meta-harness worked at once on its latest try, one row each (D-98, amended 25 Oct 2026). */
	arms?: ReportArms;
	/** The failing setup command the task was chosen to fix, as it went on the task's branch (REPO-06). */
	fix?: ReportFix;
	state: TaskState;
	/** How the last attempt ended. */
	outcome?: AttemptOutcome;
	parkedReason?: string;
	/** Why a person took the task off the queue, once it is removed. */
	removedReason?: string;
	/** The pull request's URL. */
	pullRequest?: string;
	publishError?: string;
	budgets: { turns: number; usd?: number };
	attempts: ReportAttempt[];
	checks: ReportCheck[];
	changes: ReportChange[];
	commits: ReportCommit[];
	steering: DatedLine[];
	learning: LearningEntry[];
	/** The Relay release the task was pinned to (D-88), while the pinning is enforced. */
	release?: ReportRelease;
	/** How the adapter fitted the task, each choice with its reason (D-92), while the adapter is on. */
	adaptation?: string[];
	/** The saved workflow whose run made the task (D-97). */
	workflow?: { name: string; run: string };
}

/** A task's attempts at once (D-98): which try of the task, and each attempt, in the words the meta-harness wrote. */
export interface ReportArms {
	attempt: number;
	rows: ReportArm[];
	/**
	 * Added in round 3 (D-98, 25 Oct 2026): when no attempt was handed over, one plain sentence saying what was tried, why
	 * none was handed over and where the closest attempt's work is kept.
	 */
	kept?: string;
	/**
	 * Added 17 Nov 2026 (D-116): the attempts were worked one after another, a later one started only because the one
	 * before it failed Relay's own checks. Unset: at once, or there was one.
	 */
	inTurn?: boolean;
}

export interface ReportArm {
	arm: string;
	picked: boolean;
	words: {
		harness: string;
		model: string;
		strategy: string;
		where: string;
		ending: string;
		cost: string;
		time: string;
	};
}

/** The release a task was pinned to (D-88), as the report's Release line names it. */
export interface ReportRelease {
	version: string;
	build: string;
	/** relay.arch's version and SHA-256 (D-91), when the pin names them. */
	arch?: { version: number; hash: string };
	lessons: number;
	/** `sha256:…`, as the learning gate names a set of lessons. */
	lessonsHash: string;
}

export interface ReportAttempt {
	attempt: number;
	outcome: AttemptOutcome;
	startedAt: number;
	finishedAt: number;
	turns?: number;
	costUsd?: number;
	commit?: string;
	failingCommand?: string;
	/** Why the attempt ended as it did. The log keeps its first line; the attempt that just ended keeps all of it. */
	detail?: string;
	/** The budget that ran out during the attempt, when one did. */
	budget?: "turns" | "spend" | "time";
	gates: GateResult[];
}

/** One gate's JUnit output from one attempt, with every test it lists. */
export interface ReportCheck {
	attempt: number;
	command: string;
	/** Where the XML is, relative to the run's folder. */
	artifact: string;
	digest: string;
	tests: TestRecord[];
	/** Where the gate ran (D-50). */
	where?: string;
}

/** A browser result a check kept (D-51): a trace, a screenshot or a video. */
export interface ReportArtifact {
	attempt: number;
	command: string;
	kind: string;
	/** Where the gate wrote it, relative to its working directory. */
	path: string;
	digest: string;
	/** Where the copy is, relative to the run's folder. */
	artifact: string;
	bytes: number;
}

/** A sandbox a check ran in (D-50). */
export interface ReportSandbox {
	at: number;
	attempt: number;
	id: string;
	template: string;
	minutes: number;
}

/** A check that ran on this machine when a sandbox was wanted (D-50). */
export interface ReportFallback {
	at: number;
	attempt: number;
	reason: string;
	quotaExhausted: boolean;
}

export type FileStatus = "added" | "modified" | "deleted" | "changed";

export interface ReportChange {
	path: string;
	status: FileStatus;
	major: boolean;
	/** Why the change counts as major or minor, in a few words. */
	reason: string;
	/** The Decider classified it (D-49); otherwise its file type did (D-44). */
	byDecider?: boolean;
}

export interface ReportCommit {
	sha: string;
	subject: string;
}

export interface LearningEntry {
	at: number;
	summary: string;
	/** What refine expected the change to do. Sessions record no observed outcome. */
	expected: string;
	edits: Array<{ action: string; kind: string; title: string }>;
}

export interface WaitingTask {
	id: string;
	title: string;
	status: string;
}

/** A task's `route.assigned` event (D-46). */
export interface ReportRoute {
	at: number;
	tier: string;
	model: string;
	decider: string;
	row: string;
	suggested?: string;
	reviewAtDone: boolean;
	/** What asking the Decider cost, in US dollars. */
	costUsd: number;
	/** Why the Decider was not asked, or its answer not used. */
	skipped?: string;
	note?: string;
}

/** A `review.final` event (D-49). */
export interface ReportReview {
	at: number;
	summary?: string;
	/** `provider/id` of the Decider. */
	decider?: string;
	needsYou: string[];
	/** The Decider's classification of each changed file, when it reviewed a task. */
	changes: ReviewedChange[];
	costUsd: number;
	/** Why there is no review. */
	skipped?: string;
	note?: string;
}

/** A consult of the Decider during a task (D-48), from its `consult.request` and `consult.direction` events. */
export interface ReportConsult {
	at: number;
	attempt: number;
	reason: string;
	/** What set it off: the question, the stuck signal, the failing command or the diff's size. */
	detail?: string;
	direction?: string;
	instructions?: string;
	decider?: string;
	costUsd: number;
	/** Why the Decider was not asked. */
	skipped?: string;
	/** Why its answer could not be used. */
	note?: string;
	/** What happened next. */
	after?: string;
}

/** The plan a task came from, as `relay queue plan` kept it (D-47). */
export interface ReportPlan {
	id: string;
	at: number;
	prompt: string;
	decider: string;
	costUsd: number;
	taskIds: string[];
	/** What the Decider said it followed of what Relay knows about the person (D-96). */
	followed?: string[];
}

export interface DatedLine {
	at: number;
	text: string;
}
