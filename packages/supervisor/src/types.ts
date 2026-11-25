import type { LearningArm } from "./ablation.js";
import type { RunReview, TaskReview } from "./consult.js";
import type { DiffSize, FileChangeStatus } from "./git.js";
import type { DeciderSkip, TaskProfile, TaskRoute, WorkerTier } from "./route.js";
import type { StuckSignal } from "./stuck.js";

export type TaskPriority = "high" | "normal" | "low";

export const TASK_PRIORITIES: readonly TaskPriority[] = ["high", "normal", "low"];

/**
 * queued: waiting for an attempt. running: an attempt is in progress. verified: the supervisor's own gates passed in a
 * clean checkout. parked: stopped with a reason, and the queue moved on. removed: taken off the queue by hand.
 */
export type TaskStatus = "queued" | "running" | "verified" | "parked" | "removed";

export type TaskSource = { kind: "text" } | { kind: "issue"; repo: string; number: number; url: string };

/** The blueprint fields whose commands are gates (D-09), in the order they run. */
export const GATE_FIELDS = ["test", "lint", "build"] as const;

export type GateField = (typeof GATE_FIELDS)[number];

/**
 * The setup command a task was chosen to make pass (REPO-06): a gate command that failed when setup tried it, so it is
 * not a gate on this machine (D-09). Once the task is verified, the run tries the command once on the task's branch.
 */
export interface CommandToFix {
	field: GateField;
	command: string;
}

/**
 * verified: every gate passed on a change inside the scope. gate_failed: a gate failed. scope_failed: the change touched
 * files outside the scope. no_changes: the attempt left nothing to verify. blocked: the agent left BLOCKED.md.
 * stuck: the session was stuck, and its model judged the task beyond it or a fresh start did not help (D-43).
 * error: the run or the preparation failed. interrupted: the run was stopped, and the attempt does not count.
 */
export type AttemptOutcome =
	| "verified"
	| "gate_failed"
	| "scope_failed"
	| "no_changes"
	| "blocked"
	| "stuck"
	| "error"
	| "interrupted";

/** One command the supervisor ran in the clean checkout of an attempt's final commit. */
export interface GateResult {
	command: string;
	exitCode: number | null;
	timedOut: boolean;
	durationMs: number;
	/** Where it ran: `local, not sandboxed`, or `sandbox <id>` (D-50). */
	where?: string;
	/** Whether the blueprint lists it under `test`. Absent in records that did not say. */
	test?: boolean;
	/** It exited 0 but ran no tests ("Ran 0 tests"), so it did not pass (24 Nov 2026). Absent otherwise. */
	noTests?: true;
}

/** A recorded check that passed: it exited 0 in time and ran tests if it is a test run (24 Nov 2026). */
export function gateResultPassed(gate: Pick<GateResult, "exitCode" | "timedOut" | "noTests">): boolean {
	return gate.exitCode === 0 && !gate.timedOut && gate.noTests !== true;
}

/** A gate's JUnit output, copied into the run's artifacts (D-45). */
export interface CollectedTests {
	command: string;
	/** Where the copy is, relative to the run's folder. */
	artifact: string;
	/** SHA-256 of the XML. */
	digest: string;
	tests: number;
	/** Failures and errors. */
	failed: number;
	skipped: number;
	/** Where the gate ran (D-50). */
	where?: string;
}

/**
 * Tokens by bucket (D-64, DASH-07): what the model read fresh, what it wrote, and what it read from and wrote to its
 * prompt cache. Cache writes are a bucket of their own because providers bill them apart, above fresh input.
 */
export interface TokenBuckets {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
}

/** One run of an attempt. An attempt that was interrupted and resumed has a record for each run (D-42). */
export interface AttemptRecord {
	attempt: number;
	startedAt: number;
	finishedAt: number;
	outcome: AttemptOutcome;
	detail?: string;
	/** What this run spent on models, in US dollars, as its runner reported. */
	costUsd?: number;
	/**
	 * The tokens this run used, by bucket, as its runner reported: the same span as `costUsd`. Absent when the runner
	 * reported none, and when the run resumed from a checkpoint that did not record them, so it is unknown, not zero.
	 */
	tokens?: TokenBuckets;
	/** Assistant turns this run used. */
	turns?: number;
	/** The commit that was verified, or that failed verification. */
	commit?: string;
	/** The supervisor's own gate runs, when verification got that far. */
	gates?: GateResult[];
	/** The command that failed, when one did. */
	failingCommand?: string;
	/** The budget that ran out during this run, when one did. */
	budget?: "turns" | "spend" | "time";
	/**
	 * What the task's branch changes against its base at `commit`, or at the commit that showed nothing changed, before
	 * the task's report is committed on top (TEAM-14). The task horizon sizes a task from it and the turns. Absent when
	 * the run stopped before its work was committed, and in records written before it existed.
	 */
	diff?: DiffSize;
}

export interface PullRequestRef {
	number: number;
	url: string;
	/** Still a draft on GitHub: Relay opens every pull request as one, and marks it ready once L1 is proven (K10). */
	draft?: boolean;
}

export interface TaskBudgets {
	/** Assistant turns per attempt. The runner stops the session when they are used up. */
	turns: number;
	/** Model spend per attempt in US dollars. Unset means only the run's spend cap applies. */
	usd?: number;
}

export interface Task {
	id: string;
	/** Lowercase words from the title, unique in the queue. Names the branch and the report. */
	slug: string;
	title: string;
	/** What the agent is asked to do. */
	brief: string;
	/** What must hold for the task to be done, from the Decider (D-46, D-47). */
	doneCriteria?: string[];
	source: TaskSource;
	priority: TaskPriority;
	/** Arrival order. Within a priority, lower runs first. */
	seq: number;
	/**
	 * The task this one builds on, or the tasks (D-97). It starts once every one of them is verified: from that task's
	 * branch, or, for several, from a commit merging their branches (`mergedBase`). One task is kept as a string, as
	 * queue files have always held it; `upstreamsOf` reads either form.
	 */
	dependsOn?: string | string[];
	/**
	 * D-97: the commit merging the branches of the tasks this one builds on, when it builds on more than one. Its branch
	 * starts there, and what it changed is measured from there. Made when its branch is first made.
	 */
	mergedBase?: string;
	/**
	 * Tasks of its plan this one was planned to build on that were parked, so it builds on the task before them, or on
	 * the queue's base, instead (D-74). Their changes are not in its branch. Nearest first.
	 */
	passedOver?: string[];
	/** Size, risk and kind, from the Decider, for the suitability table (D-46). */
	profile?: TaskProfile;
	/** The worker tier the Decider suggested. */
	suggestedTier?: WorkerTier;
	/** The plan the task came from (D-47). */
	planId?: string;
	/** Where the task runs, fixed before its first attempt (D-46). */
	route?: TaskRoute;
	/**
	 * Which arm of the standing learning ablation this task's learning runs in, fixed before its first attempt so every
	 * attempt of the task runs the same way (TEAM-15, DASHBOARD §6). Absent while the ablation is off, which is the
	 * default: every task then runs with learning on, as it always has.
	 */
	learningArm?: LearningArm;
	status: TaskStatus;
	/** Completed attempts. Interrupted attempts are not counted. */
	attempts: number;
	maxAttempts: number;
	branch: string;
	sessionFile?: string;
	budgets: TaskBudgets;
	history: AttemptRecord[];
	/** Why the last attempt was not verified. */
	lastFailure?: string;
	/** Why the task stopped, once it is parked. */
	parkedReason?: string;
	/** The verified commit. Absent when the task was verified with no changes. */
	commit?: string;
	pullRequest?: PullRequestRef;
	/** Why pushing or opening the pull request failed. The task itself stays verified. */
	publishError?: string;
	reportPath?: string;
	/** `initialize` has completed in the task's current worktree. */
	initialized?: boolean;
	/** Runs that died during the current attempt. Cleared when an attempt finishes (D-41). */
	recoveries?: number;
	/** Why a person took the task off the queue: cancelled, with their note, or split into other tasks. */
	removedReason?: string;
	/** The task this one is a part of, when a person split that task. */
	splitFrom?: string;
	/**
	 * The setup command this task was chosen to make pass, when it came from a "fix the failing tests" suggestion
	 * (REPO-06). Absent from tasks added any other way, and from queue files written before it existed.
	 */
	fixes?: CommandToFix;
	/**
	 * A new project's set-up task (D-84): the one task that runs before the project has checks of its own, checked by
	 * Relay's setup on its commit. Absent from every other task.
	 */
	setsUp?: boolean;
	/** What Relay's setup found on the set-up task's verified commit: the checks of every task built on it (D-84). */
	setUpChecks?: SetUpChecks;
	/**
	 * The Relay release and lessons the task started with (D-88), pinned when its first attempt starts. Every later
	 * attempt is checked against it. A person's retry clears it, so the next attempt is pinned again.
	 */
	release?: TaskRelease;
	/**
	 * How the adapter fitted the task (D-92): its tier and model, a single run or a checked plan, how deep its
	 * sub-agents may go and which optional checks run, each with its reason. Decided once, before the first attempt and
	 * before the release pin, and kept for good. Absent while the adapter's switch is off.
	 */
	adaptation?: TaskAdaptation;
	/** D-97: the saved workflow whose run made the task. Absent from every other task. */
	workflow?: TaskWorkflow;
	/**
	 * D-102 (amended 25 Oct 2026): the pull request this task follows up on, which Relay opened. Its branch starts from
	 * that pull request's branch as GitHub has it (`origin/<branch>`, fetched first), and its verified commit is pushed
	 * to that branch, so the same pull request carries it; no other pull request is opened. Absent from every other task.
	 */
	followsUp?: TaskFollowUp;
	/**
	 * E1 (D-104's amendment of 30 Oct 2026): the task went back to the queue at a model provider's usage limit, and waits
	 * for it to lift. Set while the task is queued for that reason; cleared when its next attempt starts, or when anything
	 * else takes it off the queue. The redesign shows it as `waiting` (◷ "waiting · Claude resets 21:00"). Absent from
	 * every other task, and from queue files written before it existed.
	 */
	waiting?: TaskWaiting;
	/**
	 * E1 (D-104's amendment): a question an agent parked on the task, which nothing waits on (E7 fills it). While it is
	 * set and the task is queued or running, the redesign shows the task as `needs-answer`. Absent from every other task.
	 */
	question?: TaskQuestion;
	/**
	 * E6 (D-98's amendment of 30 Oct 2026): why the task stopped and what gets it going again, set when it is parked
	 * after a meta-harness attempt that said so (`RunResult.stop`). Cleared when a person retries it. Absent from every
	 * other task, and from queue files written before it existed: `parkedReason` still says why in one sentence.
	 */
	stop?: TaskStop;
	/**
	 * D-115 (17 Nov 2026): how many of the task's requirements Relay's own checks proved on the change it kept, and each
	 * one they did not, with why (`RunResult.requirements`). A verified task with one marked "not met" is partly proven
	 * (`isPartlyProven`): its change is kept and later tasks build on it, but the run does not call it done. Absent from
	 * a task no meta-harness verifier checked, and from queue files written before it existed.
	 */
	requirements?: RequirementsProof;
	/**
	 * Added 23 Nov 2026: this task's own spend limit on Relay's models, in US dollars, that a person gave it from its stop
	 * (raised, or 10,000 for no limit) on a paid plan. It holds for this task in place of the plan's limit, and for no
	 * other task. Absent from every other task.
	 */
	relayLimitUsd?: number;
	createdAt: number;
	updatedAt: number;
	startedAt?: number;
	finishedAt?: number;
}

/**
 * E1: why and until when a task waits at a model provider's usage limit. Today the provider's own word is all there is
 * (`ProviderLimit.retryAt`); the plan-usage meter's `resetsAt` (E2) takes over when it lands, read where the task is
 * shown, so nothing here changes then.
 */
export interface TaskWaiting {
	/** When the limit stopped it. */
	since: number;
	/** When the limit lifts, as the provider said. Absent when it did not say. */
	resumesAt?: number;
	/** Whose plan ran out, as rows name it ("claude", "codex"), when the runner said. */
	provider?: string;
	/** The provider's message, as the session showed it. */
	reason: string;
	/**
	 * Added 20 Nov 2026: what the person can do instead of waiting, as a sentence, when the wait is not a plan's limit
	 * (`ProviderLimit.nextStep` of a limit that `waits`): "Run it now on your own Claude or ChatGPT plan or key: …".
	 */
	next?: string;
}

/**
 * E1's slot for E7: a question an agent parked, as the queue keeps it. Set by the meta-harness's question desk while
 * the question waits (D-108), and cleared once it is answered or closes itself.
 */
export interface TaskQuestion {
	/** "Can I run pnpm add -D ioredis-mock?" */
	text: string;
	/** The agent asking, as rows name it: "claude". */
	arm?: string;
	askedAt: number;
	/** The answers it offers, in order. */
	choices?: string[];
	/** Index into `choices` of the one it recommends. */
	recommended?: number;
	/** Added 30 Oct 2026 (D-108). What it wants to run: "pnpm add -D ioredis-mock". */
	command?: string;
	/** Added 30 Oct 2026 (D-108). The reason it gave: "mock Redis in the limit tests". */
	why?: string;
	/** Added 30 Oct 2026 (D-108). The person's rule it ran into: "never: add packages". */
	blockedBy?: string;
}

/**
 * Whose side a stop is on (E6, the canvas's C10 "Relay's setup, not the agents' code or a provider"):
 * - `relay`: Relay's own setup, its sandbox or snapshot lacked something (WebKit, a system package);
 * - `agents`: the agents' changes did not pass Relay's checks;
 * - `provider`: a model provider refused or failed every attempt (an outage, a limit);
 * - `repo`: the repository itself, its main failing tests before any agent ran (T22);
 * - `you`: a person's rule or choice, a package their rules do not allow (P5), or they stopped it.
 */
export type TaskStopWhose = "relay" | "agents" | "provider" | "repo" | "you";

/**
 * What kind of stop it is, so a screen can choose its card (C10, T15, T22, P5):
 * - `red-main`: tests fail on the repository's main before any agent ran, and the blueprint does not allow them;
 * - `not-reproduced`: no failing test could show the bug, so no fix could be shown to work;
 * - `needs-package`: Relay's snapshot lacks a package the checks need (`missing` names it);
 * - `proof-failed`: the agents' attempts failed Relay's checks after the one repair;
 * - `provider`: the model provider refused or failed every attempt;
 * - `no-work`: no attempt changed anything that could be checked.
 */
export type TaskStopKind =
	| "red-main"
	| "not-reproduced"
	| "needs-package"
	| "proof-failed"
	| "provider"
	| "no-work"
	/** Added 17 Nov 2026 (pricing v5): a task on Relay's models reached its spend limit, or the credits ran out. */
	| "spend-limit"
	| "out-of-credits";

/**
 * AN HONEST STOP, STRUCTURED (E6, D-98's amendment of 30 Oct 2026): why a task stopped, whose side that is on, the one
 * command that gets it going again, and where its work is. Every agent's work is kept, each on its own local branch.
 */
export interface TaskStop {
	/** One plain sentence: "Relay's sandbox has no webkit, so R1 couldn't be reproduced". */
	cause: string;
	whose: TaskStopWhose;
	kind?: TaskStopKind;
	/** The one command that gets it proven: "relay snapshot --add webkit && relay retry 214". Absent when none can. */
	next?: string;
	/** The closest attempt's branch: "relay/214-codex". Absent when no attempt changed anything. */
	branch?: string;
	/** Every agent's branch, in start order: each attempt with work is kept, nothing is deleted. */
	branches?: { arm: string; branch: string }[];
	/** The package Relay's snapshot lacks, for `needs-package` (`relay snapshot --add <it>`). */
	missing?: string;
	/** For `red-main`: the test command, the commit it failed on, and the tests that failed there. */
	mainRed?: { command: string; commit?: string; failing: string[] };
	/**
	 * Added 23 Nov 2026, for `spend-limit`: the limit it stopped at, in dollars, and whether the plan lets the person raise
	 * or remove it (a paid plan; Free's $0.50 stays).
	 */
	limit?: { usd: number; adjustable: boolean };
}

/**
 * THE PER-TASK LOG (E1, D-104's amendment of 30 Oct 2026): `<queue>/tasks/<id>/log.jsonl`, one JSON line per entry,
 * append only, never edited after it is written. Every command an agent or Relay ran with its exit code, every edit, each
 * claim ("said done"), each verdict and each change of the task's state, in order (Main §05: "One log, many views").
 * The queue's run log (`runs/<id>/events.jsonl`) is what the run did; this is what happened to one task, across runs.
 *
 * Written by `RunEventLog` from the events both the queue's own runner and the meta-harness's runner already send it
 * (`taskLogLinesOf`, `events.ts`); read back by `readTaskLog`, and as the redesign's `TaskEvent`s by
 * `core/tasks/log.ts` in the coding agent.
 */
export interface TaskLogBase {
	/** 1, 2, 3, … in the order lines were written, across every run of the task. */
	seq: number;
	/** Epoch milliseconds. */
	at: number;
	taskId: string;
	/** Who did it, as rows name it: "relay" for Relay itself (and its own worker, decision 5), "claude", "codex". */
	actor: string;
	/** The queue attempt it happened in, when there was one. */
	attempt?: number;
	/** The meta-harness arm it happened in ("a1"), when it happened in one. */
	arm?: string;
	/** For Relay's lines about an agent (a check of its attempt, a verdict on it): the agent, as rows name it. */
	about?: string;
}

/** The six states of the redesign (D-104 `TaskState`), as the log writes them. */
export type TaskLogState = "queued" | "running" | "waiting" | "needs-answer" | "stopped" | "proven";

/** The three phases a running task passes through (D-104 `TaskPhase`). */
export type TaskLogPhase = "said-done" | "verifying" | "stalled";

/** How big a change is: files, lines added, lines removed. */
export interface TaskLogChange {
	files: number;
	added: number;
	removed: number;
}

/** Added 30 Oct 2026 (C05, T09): an edit's changed lines, from `start` (1-based, in the new file), as a unified diff. */
export interface TaskLogHunk {
	start: number;
	/** Each "+…", "-…" or " …" (context). */
	lines: string[];
}

/** At most this many lines of an edit's hunk are kept in the log. */
export const TASK_LOG_HUNK_LINES = 40;
/** A thought or a note is cut at this many characters in the log. */
export const TASK_LOG_TEXT_MAX = 400;

/** What one line says, by its kind. */
export type TaskLogLine =
	/** The task moved to another of the six states. `reason` says why, in the engine's words. */
	| {
			kind: "state";
			state: TaskLogState;
			phase?: TaskLogPhase;
			reason?: string;
			/** The verified commit, on `proven`. */
			commit?: string;
			pullRequest?: { number: number; url: string };
			/** When a waiting task resumes, when it is known. */
			resumesAt?: number;
			/** Whose plan a waiting task waits for. */
			provider?: string;
			/** E6: on `stopped`, the structured stop: whose side it is on, what gets it going, every agent's branch. */
			stop?: TaskStop;
	  }
	/** An agent started on its own copy. */
	| { kind: "start"; model: string; sandbox?: string; harness?: string }
	/**
	 * A command ran. An agent's run is what it says it saw (`claim` when it reads as a test run); Relay's on a clean copy
	 * (`clean`) is the proof. `exitCode` is null when the command was killed or its harness did not say.
	 */
	| {
			kind: "run";
			command: string;
			exitCode: number | null;
			timedOut?: boolean;
			clean?: boolean;
			/** The commit a clean run checked. */
			commit?: string;
			/** What its output said about tests: "419 passing", "2 failed". */
			summary?: string;
			claim?: boolean;
			/** Added 30 Oct 2026 (C05): its output's last line that says something, "PASS tests/api/upload.test.ts (14 tests) 2.1s". */
			output?: string;
	  }
	/**
	 * An agent changed a file: wrote it whole (`write`), deleted it, or edited it. **Amendment, 30 Oct 2026 (the canvas
	 * match, C04/C05/T09):** `note` is the agent's own one-line reason said with the edit (C04's "└ sliding window with
	 * INCR + EXPIRE on the shared client"), and `hunk` the changed lines with the line they start at, at most
	 * `TASK_LOG_HUNK_LINES`, each prefixed "+", "-" or " " as a unified diff (C05's inline diff, T09's expanded row).
	 */
	| {
			kind: "edit";
			path: string;
			write?: boolean;
			deleted?: boolean;
			added?: number;
			removed?: number;
			note?: string;
			hunk?: TaskLogHunk;
	  }
	/**
	 * Added 30 Oct 2026 (C04, T09): an agent read a file, and how many lines; `paths` when it read several at once (one
	 * turn's reads), `path` being the first. Rows fold reads in a row into one.
	 */
	| { kind: "read"; path: string; paths?: string[]; lines?: number }
	/** Added 30 Oct 2026 (T09): an agent searched: its pattern, where, and how many matches. */
	| { kind: "search"; pattern: string; paths?: string[]; matches?: number }
	/**
	 * Added 30 Oct 2026 (C04, C05, T09): what an agent said it is thinking, as it said it, its own line breaks kept (cut
	 * at `TASK_LOG_TEXT_MAX`).
	 */
	| { kind: "think"; text: string }
	/**
	 * Added 30 Oct 2026 (C04, T08, T09): an agent started a tool call that has not finished yet: C04's live row
	 * "⠙ Bash pnpm test tests/api  Running tests · 38s". Its finished line (a run, an edit, a read) follows.
	 */
	| { kind: "tool"; verb: string; target: string; lines?: number }
	/** Where an agent is in its own plan: "4/6 running the API tests for R1–R3". */
	| { kind: "plan"; index: number; of: number; text: string }
	/** The tokens an agent has used so far (fresh input and output; not prompt-cache reads). */
	| { kind: "tokens"; tokens: number }
	/** An agent printed nothing for `quietMs` (`stall_after`, 90 s): stalled. */
	| { kind: "stall"; quietMs: number }
	/** A stalled agent printed again, after `quietMs` of silence. */
	| { kind: "active"; quietMs: number }
	/**
	 * Added 25 Nov 2026: an agent's model calls keep failing and it is trying again, written once per streak, not per
	 * call. `who` is whose models in plain words ("Relay's models", "Anthropic"); `reason` what goes wrong, in plain words.
	 */
	| { kind: "models-failing"; who: string; reason: string }
	/** Added 25 Nov 2026: its model calls answer again, after `failedMs` of failing. */
	| { kind: "models-answering"; failedMs: number }
	/** An agent says it is done. A claim, never a proof: "said done · not verified yet". */
	| { kind: "said"; claim: "done"; change?: TaskLogChange; commit?: string }
	/** One of Relay's checks of an agent's attempt. `passed` is null when it could not run. */
	| { kind: "check"; name: string; check: string; passed: boolean | null; detail?: string }
	/** Relay's verdict on an agent's attempt: proven, or proof failed (and which checks). */
	| {
			kind: "verdict";
			verdict: "proven" | "failed";
			level?: "L1" | "L2" | "L3";
			/** The requirements it proves: "R1–R4". */
			requirements?: string;
			/** Existing tests the change edited, skipped or deleted (E5's test-integrity check), when it ran. */
			testsTouched?: number;
			/** The checks that failed: "R4", "pnpm test". */
			failed?: string[];
			reason?: string;
			/** It was proven as its agent ended, and the agents still working were stopped. */
			early?: boolean;
			stopped?: string[];
	  }
	/** An agent's run ended (`ArmEnding`), with why when it did not finish. */
	| { kind: "ended"; ending: string; why?: string; durationMs?: number; change?: TaskLogChange }
	/**
	 * An agent parked a question (E7, D-108): asked in its own words (`QUESTION.md`), or a permission Claude Code was
	 * refused or an approval Codex asked for. `command` is what it wanted to run, `why` the reason it gave, and
	 * `blockedBy` the person's rule it ran into ("never: add packages").
	 */
	| {
			kind: "question";
			text: string;
			choices?: string[];
			recommended?: number;
			command?: string;
			why?: string;
			blockedBy?: string;
	  }
	/** The person answered the parked question (E7). `choice` is the 0-based choice they picked by its number. */
	| { kind: "answer"; text: string; choice?: number }
	/**
	 * E7 (D-108): the parked question closed without an answer: another attempt was proven first, the task stopped, or
	 * nobody answered in time. Relay's line; the task goes on as it was.
	 */
	| { kind: "closed"; reason: string };

/** One line of a task's log. */
export type TaskLogEntry = TaskLogBase & TaskLogLine;

/** D-102: the pull request a follow-up task adds to, and the branch that pull request is opened from. */
export interface TaskFollowUp {
	pullRequest: PullRequestRef;
	/** The pull request's head branch, in the same repository. */
	branch: string;
}

/** D-97: what a task keeps of the saved workflow whose run made it. */
export interface TaskWorkflow {
	/** The workflow's name, as its file `.relay/workflows/<name>.yaml` is called. */
	name: string;
	/** The run of the workflow that made the task. */
	run: string;
	/** Its pull request opens as a draft, as the workflow's `results` asks. A run that opens drafts anyway still does. */
	draft?: boolean;
	/** Commands the workflow adds to the task's checks (`checks.add`): only ever more checks, never fewer. */
	checks?: string[];
}

/**
 * The commands Relay's setup verified on a set-up task's commit (D-84), as a blueprint's fields: each passed there in a
 * clean checkout. The tasks built on the set-up task run `initialize` and are checked with `test`, `lint` and `build`.
 */
export interface SetUpChecks {
	/** The commit they passed on. */
	commit: string;
	initialize: string[];
	maintenance: string[];
	test: string[];
	lint: string[];
	build: string[];
	/** The JUnit file each test command writes, as a blueprint's `junit` (D-45). */
	junit: Record<string, string>;
	workingDirectory?: string;
}

/**
 * THE RELAY RELEASE A TASK STARTED WITH (D-88): base plus overlay. The engine stores and compares it; what it names is
 * the runner's. Two pins with the same `id` are the same release.
 */
export interface TaskRelease {
	/** A short hash of the version, build, architecture, catalogue and lessons below. */
	id: string;
	/** Relay's version, as `relay --version` says it. */
	version: string;
	/** The build Relay names itself with: the git description its bundle was built from, or `release-<version>`. */
	build: string;
	/** The relay.arch this Relay was built with (D-91): its version and SHA-256. Absent from older pins. */
	arch?: { version: number; hash: string };
	/** The model catalogue the process loaded: the bundled one alone, or with the last good download. */
	catalog: { source: "bundled" | "downloaded"; pricesAsOf: string; sha256?: string };
	/** The lessons the task's sessions are given, read in the learning arm the task runs in (TEAM-15). */
	lessons: {
		count: number;
		/** SHA-256 of the lessons as they are given, which also names the file that keeps them. */
		sha256: string;
		/** The lessons' hash as the learning gate names a set (`sha256:…`), comparable with its `listActiveLessons`. */
		hash: string;
		mode: string;
	};
	/** What the catalogue said about the task's model when the task started. */
	model?: PinnedModelEntry;
	pinnedAt: number;
	/** The attempt it was pinned for. */
	attempt: number;
	/** Each attempt that started on a different release. Recorded whatever the switch says. */
	mismatches?: ReleaseMismatch[];
	/** The plain sentence the task is held with, while it is held for a different release. */
	held?: string;
}

/**
 * A single run, or a checked plan: the worker writes its plan first and checks it (with the Decider when the run has
 * one) before it changes a file (D-92).
 */
export type TaskPlanSize = "single" | "checked";

/** What one tier did with tasks of a kind in this repository, as the adapter read it (D-92). */
export interface AdaptationTierRecord {
	/** Finished tasks of the kind that ran on the tier: verified plus parked. */
	sample: number;
	verified: number;
	/** Whether the sample reached the self model's minimum, so the rate may be used. */
	known: boolean;
	/** The middle of what those tasks cost, over the ones whose every attempt recorded a cost. */
	middleUsd?: number;
}

/** HOW THE ADAPTER FITTED A TASK (D-92). The engine stores and applies it; the queue command decides it. */
export interface TaskAdaptation {
	/** The tier the task works on, and its model: the table's, or the adapter's when it moved the task. */
	tier: WorkerTier;
	model: string;
	/** What the suitability table chose, when the adapter moved the task off it. */
	table?: { tier: WorkerTier; model: string };
	plan: TaskPlanSize;
	/** The deepest sub-agents the task's sessions may start, never above what they would have had without it. */
	subagentDepth: number;
	checks: {
		/** The check of a claim of done against the request (D-75). */
		requestCheck: boolean;
		/** The Decider's look when the worker says it is done (D-48). */
		deciderAtDone: boolean;
	};
	/** Each choice and why, in plain words: "strong tier: tasks like this passed 3 of 10 times on fast here". */
	reasons: { tier: string; plan: string; subagentDepth: string; checks: string };
	/** What it was decided from. */
	evidence: {
		/** The task's kind, as the self model counts it. */
		kind: string;
		/** Where the records were read. */
		source: string;
		/** Finished tasks a rate needs (relay.arch `selfModel.minSamples`). */
		minSample: number;
		tiers: Partial<Record<WorkerTier, AdaptationTierRecord>>;
		/** The task's spend limit per attempt, when it has one. */
		limitUsd?: number;
		/**
		 * What the person said a task should cost, when they said so (D-96), which the adapter read as a limit. Kept here;
		 * the reasons only say the choice kept to their usual budget.
		 */
		habitUsd?: number;
	};
	/** The relay.arch its defaults and thresholds came from. */
	arch: { version: number; hash: string };
	adaptedAt: number;
}

/**
 * Fits each task before its first attempt (D-92). Asked once, after routing and before the release pin, with the
 * queue's own records as its evidence. A failure leaves the task as routed.
 */
export interface TaskAdapter {
	adapt(task: Task, queue: QueueFile, signal?: AbortSignal): Promise<TaskAdaptation>;
}

/** The catalogue's word on one model as a task started with it (D-88): only what a catalogue may set (D-65). */
export interface PinnedModelEntry {
	provider: string;
	id: string;
	fields: Readonly<Record<string, unknown>>;
}

/** An attempt of a task that started on a release other than the one the task was pinned to (D-88). */
export interface ReleaseMismatch {
	attempt: number;
	at: number;
	version: string;
	build: string;
}

/** Why this process may not run a task's next attempt with what it was pinned to (D-88). */
export interface ReleaseCheck {
	/** One plain sentence, the task's parked reason while it is held. */
	reason: string;
	/** The release this process runs, when that is what differs. It is recorded on the task. */
	running?: { version: string; build: string };
}

/**
 * Pins each task to the release it started with (D-88). `pin` is asked once per task, when its first attempt starts,
 * after routing, so the task's model and learning arm are fixed; `check` before every attempt after that. While
 * `enforced` is false, pins and mismatches are only recorded on the task, and nothing a person sees changes.
 */
export interface ReleasePinning {
	readonly enforced: boolean;
	pin(task: Task, attempt: number): Promise<TaskRelease>;
	check(task: Task, release: TaskRelease): ReleaseCheck | undefined;
}

export interface RepoIdentity {
	/** GitHub owner, or `local` for a repository without a GitHub origin. */
	owner: string;
	name: string;
	/** Absolute path of the main checkout. */
	path: string;
	/** `owner/name` on GitHub, when origin points there. */
	github?: string;
}

export interface QueueFile {
	version: 2;
	repo: RepoIdentity;
	/** Branch or remote ref new task branches start from, for example `origin/main`. */
	baseBranch: string;
	nextSeq: number;
	tasks: Task[];
	/** Set while the queue is paused (D-54): a run claims nothing more, and attempts already running finish. */
	paused?: QueuePause;
	/** Set while the queue is quarantined: it stays paused, and cannot be resumed or run until a person lifts it. */
	quarantined?: QueueQuarantine;
	/** The repository's own ceilings, which may only be at or below the organization's. */
	policy?: RepoPolicy;
}

export interface QueuePause {
	at: number;
	reason?: string;
}

export interface QueueQuarantine {
	at: number;
	reason?: string;
}

/**
 * How far the engine may carry a task on its own. observe: report only. propose: open draft pull requests. deliver:
 * open pull requests ready for review. merge: merge them once checks pass.
 */
export type AutonomyLevel = "observe" | "propose" | "deliver" | "merge";

export const AUTONOMY_LEVELS: readonly AutonomyLevel[] = ["observe", "propose", "deliver", "merge"];

/** The levels the engine enforces today: propose opens draft pull requests, deliver opens ready ones. */
export const ENFORCED_AUTONOMY: readonly AutonomyLevel[] = ["propose", "deliver"];

/** A repository's ceilings on what its tasks may use. Unset fields leave the organization's ceiling in force. */
export interface RepoPolicy {
	/** Assistant turns per attempt. */
	maxTurnsPerTask?: number;
	/** Model spend per attempt, in US dollars. */
	maxUsdPerTask?: number;
	/** Model spend across this queue's runs in one UTC day, in US dollars. */
	maxUsdPerDay?: number;
	autonomy?: AutonomyLevel;
}

/** What a second attempt is told about the first. */
export interface RetryBrief {
	/** The supervisor's gate output from the attempt that was not verified. */
	failure: string;
	failingCommand?: string;
	/** Files the task has changed so far, relative to the repository root. */
	changedFiles: string[];
	/** The attempt before reported it was blocked, and the supervisor took its BLOCKED.md out of the branch (D-74). */
	blockedNoteRemoved?: boolean;
}

/** Where an attempt stands at the end of one of its turns. */
export interface AttemptProgress {
	/** Turns the attempt has used, counting those before a resume. */
	turn: number;
	/** What the attempt has spent on models so far, in US dollars, counting what it spent before a resume. */
	costUsd: number;
	/**
	 * Added 23 Nov 2026: the task's spend limit on Relay's models, when it runs on them, so the chat's status line says
	 * "task $1.80 of $5" while it works. Absent on any other model.
	 */
	relayLimitUsd?: number;
	/**
	 * The tokens the attempt has used so far, by bucket, counting those before a resume. Absent when it resumed from a
	 * checkpoint that did not record them.
	 */
	tokens?: TokenBuckets;
	/** Tool calls that finished in this turn. */
	toolCalls: number;
	/** Whether the worktree changed during this turn. Absent when git could not tell. */
	changed?: boolean;
}

/** What an attempt had already used when a run resumed it from its checkpoint. */
export interface ResumedUsage {
	turns: number;
	costUsd: number;
	/** Absent when the checkpoint did not record them. */
	tokens?: TokenBuckets;
}

export interface RunRequest {
	task: Task;
	/** Isolated git worktree the agent must work in. */
	cwd: string;
	attempt: number;
	/** The blueprint's test, lint and build commands, in that order. */
	gates: string[];
	/** The branch the task's branch started from, so the runner can describe the task's changes (D-48). */
	base?: string;
	/**
	 * The whole request the task was planned from, read from its plan's record (D-47). Absent for a task added without a
	 * plan, and when the record is missing or cannot be read.
	 */
	planRequest?: string;
	/**
	 * Parked tasks of its plan the task was planned to build on, nearest first (D-74). Their changes are not in its
	 * branch. Absent when there are none.
	 */
	passedOver?: Array<{ id: string; title: string }>;
	/** The other tasks planned from the same request (D-47), so a check of this one leaves their parts to them (D-75). */
	plannedWith?: Task[];
	retry?: RetryBrief;
	signal: AbortSignal;
	/** Receives the session file as soon as the run knows it, so an attempt cut short still resumes its session. */
	onSessionFile?: (sessionFile: string) => Promise<void>;
	/**
	 * Receives what this run spent on models, in US dollars, and the tokens it used by bucket when the runner counts
	 * them. Called once when the run ends, even when it throws.
	 */
	onCost?: (costUsd: number, tokens?: TokenBuckets) => void;
	/** Receives the attempt's progress at the end of each turn. */
	onProgress?: (progress: AttemptProgress) => void;
	/** Receives what happened to a stuck session (D-43), and every consult of the Decider (D-48). */
	onEvent?: (event: TaskEvent) => void;
	/**
	 * Receives what each call on the Decider cost, in US dollars, as it is made. It counts toward the run's spend cap, not
	 * the attempt's spend (D-48).
	 */
	onDeciderCost?: (costUsd: number) => void;
	/**
	 * Added 20 Nov 2026 (D-118): the whole task's spend budget, when this run works only a share of it (a meta-harness
	 * arm, whose copy of the task carries its share in `budgets.usd`). Relay's gateway counts what the whole task spent,
	 * so it is told this limit, and a stop at the limit names the one the person was shown.
	 */
	taskBudgetUsd?: number;
}

/** Why a run gave up on an attempt whose session was stuck (D-43). */
export interface StuckReport {
	signal: StuckSignal;
	/** What the signal saw. */
	detail: string;
	/** The model's view, from when it was asked. */
	reason: string;
	/** Fresh sessions the attempt had already started. */
	handoffs: number;
}

/** A model provider's usage limit: a plan's allowance or a billing quota, not a brief rate limit. */
export interface ProviderLimit {
	/** The provider's message, as the session showed it. */
	message: string;
	/** When the limit lifts, in epoch milliseconds, when the provider said. */
	retryAt?: number;
	/**
	 * What stopped the run, as a clause ("this task's Claude plan session is open in another Relay process"), when it is
	 * not the provider's usage limit. Reports then say this instead of naming a usage limit.
	 */
	what?: string;
	/** What to do about `what`, as a sentence, when it is set. */
	nextStep?: string;
	/**
	 * E1: whose plan ran out, as rows name it ("claude", "codex"), when the runner knows. The task waits for that plan's
	 * reset (`Task.waiting`).
	 */
	provider?: string;
	/**
	 * Added 20 Nov 2026: the task waits for this to lift, as at a usage limit, though `what` says it is something else
	 * (Relay's models paused for the day). Its `Task.waiting` keeps `what` as its reason and `nextStep` as its way on.
	 */
	waits?: boolean;
	/**
	 * Added 20 Nov 2026: the task's route named a model that cannot run until this lifts, so it is routed again when it
	 * next runs: on the person's own plan or key once they connect one, or on the same models once they are back.
	 */
	reroute?: boolean;
}

export interface RunResult {
	sessionFile?: string;
	/** Why the run failed. A run stopped at its turn budget did not fail: its work is still verified. */
	error?: string;
	/** Set when the session ended on its provider's usage limit, which every later task would meet too. */
	providerLimit?: ProviderLimit;
	/** Turns this run used. */
	turns?: number;
	stoppedAtTurnBudget?: boolean;
	/** The session wrote BLOCKED.md and was stopped at the end of that turn. */
	blocked?: boolean;
	/** Set when this run resumed an attempt a stopped run cut short (D-40). */
	resumed?: ResumedUsage;
	/** Set when the run gave up on a stuck session (D-43). */
	stuck?: StuckReport;
	/** The budget that ran out: the runner's turns or spend, or the supervisor's time limit. */
	budget?: "turns" | "spend" | "time";
	/** Set when a person cancelled the run through the control channel: their note, or "" when they left none. */
	cancelled?: string;
	/**
	 * Set when a person paused the attempt through the control channel (DASH-10): the pause's reason, or "" when it gave
	 * none. The session stopped at the end of a turn and is kept, so the next run resumes it (D-40).
	 */
	paused?: string;
	/**
	 * The meta-harness verifier's proof (D-99), when a meta-harness run worked the attempt and its verifier is on: a
	 * Markdown section the task's pull request carries after its report.
	 */
	proof?: string;
	/**
	 * E6 (D-98's amendment of 30 Oct 2026): a meta-harness attempt that handed nothing over says why, whose side that is
	 * on, what gets it going again, and where every agent's work is. Kept on the task when the attempt parks it.
	 */
	stop?: TaskStop;
	/**
	 * E6: another try cannot change what stopped this attempt (tests fail on main before any agent ran), so the task is
	 * parked now rather than tried again.
	 */
	stopNow?: boolean;
	/**
	 * D-115 (17 Nov 2026): what the meta-harness verifier proved of the task's requirements on the attempt it picked.
	 * Kept on the task when it is verified; one marked "not met" makes the task partly proven.
	 */
	requirements?: RequirementsProof;
}

/** D-115: one requirement Relay's own checks did not prove on the change a task kept. */
export interface UnprovenRequirement {
	/** The requirement's id on the task's card, "R3", when it has one. */
	id?: string;
	/** The requirement, in the request's words. */
	text: string;
	/** "not met": a check said the change does something else. "not checked": nobody could judge it. */
	verdict: "not met" | "not checked";
	/** Why, as the check said it. */
	reason: string;
}

/** D-115: what Relay's own checks proved of a task's requirements on the change it kept. */
export interface RequirementsProof {
	proven: number;
	total: number;
	unproven: UnprovenRequirement[];
}

/** D-115: a verified task with a requirement its own checks marked "not met": partly proven, not done. */
export function isPartlyProven(task: Pick<Task, "requirements">): boolean {
	return task.requirements?.unproven.some((entry) => entry.verdict === "not met") === true;
}

export interface TaskRunner {
	run(request: RunRequest): Promise<RunResult>;
}

/** Decides where a task runs, once, before its first attempt (D-46). */
export interface TaskRouter {
	/** Throws only when the signal aborts: a Decider that fails leaves the task unprofiled, not stuck. */
	route(task: Task, signal?: AbortSignal): Promise<RoutedTask>;
}

export interface RoutedTask {
	route: TaskRoute;
	/** The profile the Decider gave a task that had none. */
	profile?: TaskProfile;
	/** Done-criteria the Decider wrote for a task that had none. */
	doneCriteria?: string[];
	/** What routing spent on the Decider, in US dollars. */
	costUsd: number;
	/** The same calls' tokens by bucket (PRO-04), when the Decider was asked. */
	tokens?: TokenBuckets;
	/** Why the Decider was not asked, or its answer not used. */
	skipped?: DeciderSkip;
	/** What went wrong, when the Decider's answer could not be used. */
	note?: string;
}

/** What the Decider is shown when it reviews a verified task (D-49). */
export interface TaskReviewInput {
	task: Task;
	/** The request the task came from: its plan's prompt, or its own brief. */
	request: string;
	/** The other tasks planned from the same request (D-47). What they cover is not missing from this one. */
	plannedWith?: Task[];
	changes: FileChangeStatus[];
	/** The task's diff, cut to a size a review can read. */
	diff: string;
	signal?: AbortSignal;
}

/** What the Decider is shown when it reviews a finished run (D-49). */
export interface RunReviewInput {
	/** The requests the run's tasks came from, each once. */
	requests: string[];
	/** `needsYou` is what the task's own review already listed, so the run's review need not repeat it. */
	tasks: Array<{ task: Task; changes: FileChangeStatus[]; diff: string; needsYou?: string[] }>;
	signal?: AbortSignal;
}

export interface ReviewOutcome<T> {
	review?: T;
	/** `provider/id` of the Decider that was asked. */
	decider?: string;
	/** What the review cost, in US dollars. */
	costUsd: number;
	/** The same calls' tokens by bucket (PRO-04), when the Decider was asked. */
	tokens?: TokenBuckets;
	/** Why the Decider was not asked, or its answer not used. */
	skipped?: DeciderSkip;
	note?: string;
}

/** D-115: what the final check is shown: one whole request, and what each of its tasks handed over. */
export interface FinalCheckInput {
	/** The whole request the tasks were planned from. */
	request: string;
	tasks: Array<{
		task: Task;
		/** The task's own change, cut to a size the check can read. Empty for a task that handed nothing over. */
		diff: string;
	}>;
	signal?: AbortSignal;
}

/** D-115: one detail the request states, as the final check found it in the combined result. */
export interface FinalCheckDetail {
	requirement: string;
	verdict: "met" | "not met" | "unsure";
	/** For "not met": what the combined result does instead. */
	problem?: string;
}

export interface FinalCheckOutcome {
	/** Every detail the check judged. Absent when the check could not be used. */
	details?: FinalCheckDetail[];
	/** `provider/id` of the model that was asked. */
	checker?: string;
	costUsd: number;
	tokens?: TokenBuckets;
	/** Why there are no details, when there are none. */
	note?: string;
}

/**
 * D-115 (17 Nov 2026): checks the combined result of a planned request against the whole request, once, before the
 * run's final summary. Never throws for a failed call.
 */
export interface FinalChecker {
	check(input: FinalCheckInput): Promise<FinalCheckOutcome>;
}

/** Reviews verified tasks and finished runs with the Decider (D-49). Never throws for a failed call. */
export interface TaskReviewer {
	reviewTask(input: TaskReviewInput): Promise<ReviewOutcome<TaskReview>>;
	reviewRun(input: RunReviewInput): Promise<ReviewOutcome<RunReview>>;
}

export interface PublishContext {
	/** The supervisor's gate runs on the verified commit. */
	gates: GateResult[];
	/** The branch the pull request targets: the base branch, or the upstream task's branch. */
	baseBranch: string;
	/** Files the task changed, relative to the repository root. */
	changedFiles: string[];
	/** The task's report as committed on its branch, which becomes the pull request body (D-35, D-44). */
	report?: string;
	/** The meta-harness verifier's proof (D-99), which follows the report. Only a meta-harness run with its verifier on gives one. */
	proof?: string;
}

export interface TaskPublisher {
	publish(task: Task, context: PublishContext): Promise<PullRequestRef | undefined>;
}

export interface TaskEvent {
	type: string;
	taskId?: string;
	[key: string]: unknown;
}
