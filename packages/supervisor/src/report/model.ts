/**
 * What a run report says (D-44). It is gathered from the run's event log, its test artifacts, git, and the task
 * sessions, and rendering reads nothing else, so every number and file in a report can be traced to where it came from.
 */

import type { StopReason } from "../supervisor.js";
import type { AttemptOutcome, GateResult, TaskSource } from "../types.js";
import type { TestRecord } from "./junit.js";

export interface ReportData {
	title: string;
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
	model?: string;
	/** Why the run stopped claiming tasks, once it has. */
	stopReason?: StopReason;
	/** The error that stopped the run, when one did. */
	error?: string;
	spendCapUsd?: number;
	tasks: ReportTask[];
	/** Tasks still queued or running when the run ended, which it never started. */
	waiting: WaitingTask[];
	timeline: DatedLine[];
}

/** verified and parked are final; unfinished is a task the run started and did not finish. */
export type TaskState = "verified" | "parked" | "unfinished";

export interface ReportTask {
	id: string;
	title: string;
	branch: string;
	base: string;
	source: TaskSource;
	state: TaskState;
	/** How the last attempt ended. */
	outcome?: AttemptOutcome;
	parkedReason?: string;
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
}

export type FileStatus = "added" | "modified" | "deleted" | "changed";

export interface ReportChange {
	path: string;
	status: FileStatus;
	major: boolean;
	/** Why the change counts as major or minor, in a few words. */
	reason: string;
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

export interface DatedLine {
	at: number;
	text: string;
}
