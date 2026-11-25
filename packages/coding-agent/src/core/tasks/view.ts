/**
 * THE TASK VIEW (D-104): one task as every screen of the redesign shows it.
 *
 * The chat's inline blocks (C01 Needs you and Running, C03 the task card, C04 the racing agents, C06 a parked question,
 * C07 verifying, C08 proven, C10 an honest stop), the board rows of M02, the status line and title of M03, and the
 * shell verbs (`relay status`, `relay watch`, `relay why`) all read a task through this one shape. Each screen reads
 * the fields it needs and nothing else, so a lane can build a screen against the fixtures in
 * `test/fixtures/task-views.ts` before the engine fills every field.
 *
 * This file is types only. `from-records.ts` builds a view from today's queue and meta-harness records; a field those
 * records cannot fill yet is left unset, and its comment names the lane that will fill it:
 *   E1 task states and the per-task log · E2 plan usage · E3 waiting at a plan limit · E4 requirements before start ·
 *   E5 proof levels · E6 the structured stop · E7 parked questions.
 *
 * Words on screen never come from here: the view holds facts (numbers, ids, sentences the engine wrote), and each
 * screen words them. Times are milliseconds since the epoch; durations are milliseconds.
 */

import type { ArmEnding } from "../meta/types.js";

/**
 * Where a task is, one of six (M02). Every task is always in exactly one.
 * - `queued`: waiting for a slot. Board ○ "queued"; C03's card before Start.
 * - `running`: at least one agent is working. Board ⠹ "Working"; C04's agent blocks; C01's Running block.
 * - `waiting`: paused at a plan limit, work saved, resumes at the reset (E3). Board ◷ "waiting · Claude resets 21:00".
 * - `needs-answer`: an agent parked a question; other agents keep going (E7). Board ? ; C06's question card.
 * - `stopped`: an honest stop, or proof failed (E6). Board ✗ ; C10's stop card.
 * - `proven`: Relay's own checks proved an attempt (E5 adds the levels). Board ✓ ; C08's proven card.
 *
 * Board order is needs-answer, stopped, proven, running, waiting, queued (`TASK_STATE_ORDER`).
 */
export type TaskState = "queued" | "running" | "waiting" | "needs-answer" | "stopped" | "proven";

/** The board's urgency order (M02): the first state sorts to the top. */
export const TASK_STATE_ORDER: readonly TaskState[] = [
	"needs-answer",
	"stopped",
	"proven",
	"running",
	"waiting",
	"queued",
];

/**
 * A step a task (or one agent) passes through while it is still being worked, shown instead of plain "Working" (M02):
 * - `said-done`: an agent says it is done; nothing is verified yet. ◇ "said done · not verified yet" (C06, C07).
 * - `verifying`: Relay runs the proof itself on a clean copy. ⠼ "Verifying 9/14" (C07, C01's Running row).
 * - `stalled`: no output for `stall_after` (90 s); the spinner stops, the timer keeps counting. ◌ (M02).
 * - `models-failing` (25 Nov 2026): every model call fails and the agent is trying again. The task is said to wait
 *   ("○ Waiting: Relay's models aren't answering · trying again"), not to work, until a call answers (`modelsDown`).
 *
 * A phase only goes with `running`, or with `needs-answer` while the other agents keep working (C06).
 */
export type TaskPhase = "said-done" | "verifying" | "stalled" | "models-failing";

/** Added 25 Nov 2026: whose model calls keep failing, why in plain words, and since when (`models-failing`). */
export interface ModelsDown {
	/** "Relay's models", or the provider's name: "Anthropic". */
	who: string;
	/** What goes wrong, in plain words: "their answers couldn't be read". */
	reason: string;
	since: number;
}

/** The vendors whose subscription plans Relay meters (E2). Status line right side (M03), C01's agents, C03's route. */
export type PlanProvider = "claude" | "codex";

/**
 * How much of one subscription plan is used right now (E2). The status line's right side ("claude 5h 34% · wk 52%",
 * M03), C01's banner, and every "% of 5h" on a task. Percentages are 0 to 100.
 *
 * This is the one definition: the plan meter (`core/plan-usage/types.ts`, D-107) re-exports it and adds only what is
 * its own (`PlanReading`, `PlanLimit`). **Amendment, 30 Oct 2026 (C-a):** a window the plan has not said yet is
 * `undefined` rather than a guessed 0, as the meter has always kept it; a screen leaves an unknown value out.
 */
export interface PlanUsage {
	provider: PlanProvider;
	/** The plan's name as the provider says it: "Claude Max", "ChatGPT Pro". C01's banner and one-line header. */
	plan?: string;
	/** Share of the 5-hour window used. Status line "5h 34%"; amber from 80, red from 95 (M03). Unknown: undefined. */
	fiveHourPct: number | undefined;
	/** Share of the weekly limit used. Status line "wk 52%". Unknown: undefined. */
	weekPct: number | undefined;
	/** When the 5-hour window resets. Status line "↻HH:MM" once 5h reaches 50% (M03); the waiting row's "resets 21:00". */
	resetsAt?: number | undefined;
}

/**
 * One thing the change must do, as Relay will test it (E4). C03's Requirements list, C07's per-requirement checks,
 * C08's "R1 … → test" lines, and C10's "R1 couldn't be reproduced".
 */
export interface TaskRequirement {
	/** "R1", "R2", … in order. */
	id: string;
	/** "11th POST /api/upload in 60s from one user returns 429". */
	text: string;
	/**
	 * Set when Relay inferred it rather than the person saying it: where from, "upload.ts:31 · your earlier message".
	 * C03 marks inferred rows with it. Unset for requirements the person stated.
	 */
	inferred?: { source: string };
}

/** What Understand wrote down besides the requirements (E4). C03, T06. */
export interface TaskUnderstanding {
	/** "store is Redis (already a dependency)". C03 "assumed". */
	assumptions: string[];
	/** Earlier tasks of the same kind here: C03 "2 similar tasks here". Unset when there are none. */
	similar?: { count: number; proven: number };
	/** The repository's accepted lessons that bear on it: C03 "lesson: Redis only through lib/redis". */
	lessons: string[];
	/** The person edited the requirements on the card (T07). */
	edited: boolean;
}

/** One step of an agent's own plan: C04's "plan 4/6 · running the API tests for R1–R3". */
export interface ArmPlanStep {
	/** 1-based. */
	index: number;
	of: number;
	text: string;
}

/** How big a change is: C04 "+36", C07 "4 files · +74 −2", C08's race table and Scope. */
export interface ChangeSize {
	files: number;
	added: number;
	removed: number;
}

/**
 * How an agent's run ended. The meta-harness's endings (`ArmEnding`, `core/meta/types.ts`), plus what Relay's proof
 * said about it. C08's race table ("proven ✓", "✗ stopped when codex was proven"), C10's "What each agent tried".
 */
export interface ArmEnd {
	ending: ArmEnding;
	/** Relay's proof passed on it. Unset when it was never checked (C08: "not verified"). */
	proven?: boolean;
	/** Its attempt is the one handed over. C08 "picked". */
	picked: boolean;
	/** Why it failed or stopped, in the engine's own sentence. C10 "1 failed: reproduce R1". */
	why?: string;
	durationMs?: number;
}

/**
 * One agent working the task: C04's agent blocks, C05's header and tabs, C07's per-agent checklist, C08's race table,
 * C10's "What each agent tried", and the board's agent column (M02).
 */
export interface ArmView {
	/** Who it is, as rows show it: "claude", "codex", "relay" (decision 5), or a declared harness's name. */
	name: string;
	/** The model it runs, as its id: "gpt-6.1-sol", "opus-5.5". Never a weaker fallback without asking (C05). */
	model: string;
	/** Whose subscription it runs on: C04 "your ChatGPT plan". The plan name is E2's; unset for Relay's own agent. */
	plan?: { provider: PlanProvider; name?: string };
	/** Its sandbox: "a", "b", … in start order. C04 "sandbox a". */
	sandbox: string;
	/** Where in its own plan it is (E1). C04 "plan 4/6 · …". Unset when the agent has no plan or it is unknown. */
	step?: ArmPlanStep;
	/** Tokens it used so far (E1). M02's "18.4k tok". */
	tokens?: number;
	/** Share of its provider's 5-hour window this task used through it (E2). C04 "4% of 5h", C08 "codex 11%". */
	usage5hPct?: number;
	/** Its own phase while it works: C06 "said done · not verified yet", M02's stalled row (E1). */
	phase?: TaskPhase;
	/** Its change so far, or at its end (E1). C07 "4 files · +74 −2". */
	change?: ChangeSize;
	/** Relay's checks on its final commit, while verifying: C07's per-agent checklist. The proven one's are `proof.checks`. */
	checks?: ProofCheck[];
	/** Set once it ended. Unset while it works. */
	ended?: ArmEnd;
	/** Its branch, when it is kept: C10 "relay/214-codex", C08 "branch kept". */
	branch?: string;
	/**
	 * Added 30 Oct 2026 (match the canvas, results). The commit Relay checks for it: C07 "codex gpt-6.1-sol · commit
	 * a4c9e12". Unset until it said done.
	 */
	commit?: string;
	/** Added 30 Oct 2026 (results). When it said done: T13 "said done 07:02", C07 "said done at 07:02". */
	saidDoneAt?: number;
	/** Added 30 Oct 2026 (results). What it tried, in the engine's words: C10 "set SameSite=None on the session cookie". */
	summary?: string;
	/**
	 * Added 30 Oct 2026 (results). A provider error it rode out (C10): "claude also hit Anthropic overloaded (529) at
	 * 10:42 · the provider's, not yours · retried in 8s · attempt 2/10 worked · nothing lost".
	 */
	retries?: ProviderRetry[];
	/** Added 30 Oct 2026 (results). How many repairs Relay's checks gave it (decision 7: one). C10 "after one repair each". */
	repairs?: number;
}

/** Added 30 Oct 2026 (results). One provider error an agent waited out, and the attempt that worked (C10). */
export interface ProviderRetry {
	/** "Anthropic". */
	provider: string;
	/** "overloaded (529)". */
	error: string;
	at: number;
	/** How long it waited before the attempt that worked. */
	waitMs: number;
	/** The attempt that worked, and the most it would make: "attempt 2/10". */
	attempt: number;
	of: number;
}

/**
 * The proof level (E5): L1 Relay's own checks on a clean copy, L2 the person's CI passed too, L3 the person approved
 * (merged). C08 "Proven L1 of 3 … L2 when your CI passes", C01 "proven ✓ L2", C12 "L3 of 3, your approval".
 */
export type ProofLevel = "L1" | "L2" | "L3";

/** One check Relay ran itself: C07's checklist rows, C08's How, Reproduced and R-lines. */
export interface ProofCheck {
	/** "pnpm test", "lint · types", "Test integrity", "Reproduce", "R1", "Cross-review by opus-5.5". */
	name: string;
	kind: "reproduce" | "project" | "integrity" | "requirement" | "review";
	/** null while it has not run or could not run (C07 ○, ⠼). */
	passed: boolean | null;
	/** What it ran and saw: "exit 0 · 419 passed · 0 failed · 41.0s". */
	detail?: string;
	/** The requirement it proves, for `requirement` checks: "R1". */
	requirement?: string;
	/** The test that proves it: "upload.limit.test.ts › rejects the 11th request" (C08). */
	test?: string;
}

/** What Relay proved, and what it did not. C07 (while verifying), C08's proven card, C10's Level/How/Tests lines. */
export interface ProofView {
	/** Unset when nothing reached L1 (C10 "Level none"). */
	level?: ProofLevel;
	/** The agent whose attempt it proves: "codex". */
	by?: string;
	/** The commit the checks ran on: "a4c9e12". */
	commit?: string;
	checks: ProofCheck[];
	/** What the checks do not cover (E5): C08 "behaviour against your production Redis". Empty when nothing is listed. */
	notVerified: string[];
	/**
	 * Existing tests the change edited, skipped or deleted (E5's deterministic test-integrity check). C08 "0 existing
	 * tests changed, skipped or deleted". Unset when the check did not run.
	 */
	testsTouched?: number;
	/** C08 Tests: "419 passed · 0 failed · 4 new". */
	tests?: { passed: number; failed: number; added?: number; total?: number };
	/** C08 Scope: "4 files, all in the plan · no new packages · +74 −2". */
	scope?: ChangeSize & { allInPlan?: boolean; newPackages?: number };
	/** C08 Review: the cross-reviewer and its words. */
	/** The reviewer's note; `line` is the changed line it is about, when the reviewer named one (T14 "line 16 · opus-5.5"). */
	review?: { by: string; quote: string; line?: number };
	/**
	 * Added 30 Oct 2026 (results). The pull request's CI as last read (E5's proof-level record, `meta/verify/levels.ts`):
	 * C08 "CI ⠧ running 1m 12s". `since` is when the read began. Unset when it was never read.
	 */
	ci?: { state: "passed" | "failed" | "pending" | "none"; since?: number };
	/** Added 30 Oct 2026 (results). The commit main was at when Relay reproduced the requirements: "main a41e1c". */
	base?: string;
	/**
	 * Added 30 Oct 2026 (results). The one line the reviewer flagged, for P4's "One line worth your eyes": where it is,
	 * its text, the unchanged lines around it, the reviewer's note, and what it suggests ("move it to config/limits.ts").
	 */
	flag?: {
		file: string;
		line: number;
		text: string;
		before: number;
		after: number;
		change?: { added: number; removed: number };
		note: string;
		suggestion?: string;
		/** The word in the line the note is about: P4's "60". */
		token?: string;
	};
	/** Added 30 Oct 2026 (results). Why this attempt was picked: P4 "claude's diff was smaller". */
	pickReason?: string;
	/** Added 30 Oct 2026 (results). Who the pull request waits on for L3: P4 "@api-team". */
	approver?: string;
}

/** One answer an agent offers with its question: C06 "1. No, use the Redis that's already in the sandbox". */
export interface QuestionChoice {
	label: string;
	/** Text beside it: "it picks up in ~1 minute". */
	detail?: string;
}

/**
 * A question an agent parked (E7). Nothing waits on it: the other agents keep going, and it closes itself if another
 * attempt is proven first. C06's question card, the board's ? row, M03's notification, the phone inbox (later).
 */
export interface QuestionView {
	/** "Can I run pnpm add -D ioredis-mock?" */
	text: string;
	choices: QuestionChoice[];
	/** Index into `choices` of the recommended one (C06 "recommended"). Unset when none is. */
	recommended?: number;
	/** The agent asking: "claude". */
	arm?: string;
	askedAt?: number;
	/** The person's rule it ran into: C06 "never: add packages". */
	blockedBy?: string;
	/** Added 30 Oct 2026 (E7, D-108). What it wants to run: C06 "pnpm add -D ioredis-mock". */
	command?: string;
	/** Added 30 Oct 2026 (E7, D-108). The reason it gave: C06 "Reason given: "mock Redis in the limit tests"". */
	reason?: string;
	/** Added 30 Oct 2026 (results). What it was about to do: C06 "before it writes the limit tests". */
	before?: string;
	/** Added 30 Oct 2026 (results). What answering yes would change: C06 "Dev dependency only. Would change package.json …". */
	effect?: string;
	/** Added 30 Oct 2026 (results). What another agent did meanwhile: C06 "codex wrote the same tests … without a new package." */
	meanwhile?: string;
}

/**
 * Whose side a stop is on (E6). C10 "Relay's setup, not the agents' code or a provider", T22 "not the agents' or
 * Relay's", P5 "not an agent or Relay error":
 * - `relay`: Relay's own setup (its snapshot or sandbox lacked something);
 * - `agents`: the agents' changes did not pass Relay's checks;
 * - `provider`: a model provider refused or failed every attempt;
 * - `repo`: the repository itself (tests fail on its main before any agent ran);
 * - `you`: a person's rule or choice (a package their rules do not allow), or they stopped it.
 */
export type StopWhose = "relay" | "agents" | "provider" | "repo" | "you";

/**
 * What kind of stop it is, so a screen picks its card (E6): `red-main` T22's "Main is red"; `not-reproduced` and
 * `needs-package` C10 and T15 ("no WebKit, so R1 couldn't be reproduced"); `proof-failed` the agents' attempts failed
 * Relay's checks; `provider` every attempt failed at the provider; `no-work` nothing changed that could be checked.
 */
export type StopKind =
	| "red-main"
	| "not-reproduced"
	| "needs-package"
	| "proof-failed"
	| "provider"
	| "no-work"
	/** Added 17 Nov 2026 (pricing v5, D-118): Relay's models, at the task's spend limit or out of credits. */
	| "spend-limit"
	| "out-of-credits";

/** Why a task stopped, and what gets it going again. C10's stop card, the board's ✗ row, C01's Needs you row. */
export interface StopView {
	/** "Relay's sandbox has no WebKit, so R1 couldn't be reproduced". Today's records hold one sentence. */
	cause: string;
	/** Whose side it is on (E6). Unset when the record does not say. */
	whose?: StopWhose;
	/** Which card shows it (E6). Unset when the record does not say. */
	kind?: StopKind;
	/** The one command that gets it proven (E6): "relay snapshot --add webkit && relay retry 214". */
	next?: string;
	/** Where the closest work is kept: "relay/214-codex". */
	branch?: string;
	/**
	 * Every agent's branch (E6), in start order: each attempt with work is kept on its own, nothing is deleted. C10's
	 * "What each agent tried" rows and T15's "kept on relay/214-claude". The task's arms carry the same in `branch`.
	 */
	branches?: { arm: string; branch: string }[];
	/** The package the snapshot lacks, for `needs-package`: C10's "Add WebKit to the sandbox". */
	missing?: string;
	/**
	 * For `red-main` (T22): the test command, the commit main was at, and the tests that fail there before any agent ran.
	 * C-d lists them and asks "Allow these 3 … and continue?".
	 */
	mainRed?: { command: string; commit?: string; failing: string[] };
	/**
	 * Added 30 Oct 2026 (results). The one sentence the notification and the issue say (T15): "couldn't reproduce, no
	 * WebKit". Unset: the card says the cause.
	 */
	short?: string;
	/** Added 30 Oct 2026 (results). What the `next` command costs (C10, T15, P5): "~2 min to set up · then ~10 min". */
	estimate?: { setupMin?: number; runMin?: number; pct?: number; provider?: PlanProvider };
	/** Added 30 Oct 2026 (results). More of the engine's own sentences, said under the cause (P5's "The bug is real …"). */
	explain?: string[];
	/** Added 30 Oct 2026 (results). What was kept, in the engine's words: P5 "failing test + fix" (on the branch). */
	kept?: string;
	/** Added 30 Oct 2026 (results). The package a `needs-package` stop asks for (P5), with what the registry says. */
	package?: { name: string; facts?: string };
	/**
	 * Added 30 Oct 2026 (results). For `red-main` (T22): each step of the snapshot rebuild (install, test, build) with
	 * its time and verdict, the error each failing test gave, and the engine's sentences about why.
	 */
	steps?: { name: string; ms?: number; passed: boolean | null; detail?: string }[];
	errors?: string[];
	/** What changed on main to break it: "the lockfile changed in a41e1c → 7c09d2". */
	changedIn?: string;
	/** The engine's sentences about the failures: "All three started failing with the lockfile change: …". */
	notes?: string[];
	/**
	 * Added 23 Nov 2026, for `spend-limit`: the limit it stopped at, and whether the plan lets the person raise or remove
	 * it. The stop card's keys follow it.
	 */
	limit?: { usd: number; adjustable: boolean };
}

/** A task as every screen shows it. */
export interface TaskView {
	/** The queue task's id. Shell verbs take it. */
	id: string;
	/** How rows name it: "#214" for a GitHub issue, else its slug "upload-limits". C01, M02, C10. */
	name: string;
	/** "Login loops on Safari". */
	title: string;
	/** The repository's name: "acme-app". Status line left (M03) and title. */
	repo: string;
	/** The task's branch: "relay/upload-limits". C08's PR line. */
	branch: string;
	state: TaskState;
	/** Set only while the task is still being worked: see `TaskPhase`. */
	phase?: TaskPhase;
	/** What kind of change and how hard, from Understand (D-100). C03's card, C04's task line. */
	profile?: { kind: string; difficulty: string };
	/** What Relay will test, in order (E4). C03, C07, C08. Empty until the task is understood. */
	requirements: TaskRequirement[];
	/**
	 * What else Understand wrote down before any arm started (E4): C03's "assumed", "history" and "lesson" lines, T06's
	 * History and Lesson. Unset until the task is understood.
	 */
	understanding?: TaskUnderstanding;
	/** Every agent on the task, in start order. Empty before any started. */
	arms: ArmView[];
	/** Set from the first check Relay runs: C07 while verifying, C08 once proven, C10 when proof failed. */
	proof?: ProofView;
	/** Set while `state` is `needs-answer` (E7). */
	question?: QuestionView;
	/** Set while `state` is `stopped` (E6). */
	stop?: StopView;
	/** Its pull request, once opened: C08 "PR #231 … draft", C01 "PR #231". */
	pullRequest?: { number: number; url: string; draft?: boolean; title?: string };
	/** When it was added, started (its first agent), and last changed or finished. */
	times: { createdAt: number; startedAt?: number; updatedAt: number; finishedAt?: number };
	/** When a waiting task resumes: the plan's reset (E3). Board ◷ "resumes 21:00". */
	resumesAt?: number;
	/**
	 * Added 30 Oct 2026 (C-d): whose plan a waiting task waits for (E3's `Task.waiting.provider`), so T21's card names
	 * the agents that wait and the plan that is full. Unset when the runner did not say.
	 */
	waitingFor?: PlanProvider;
	/**
	 * Added 20 Nov 2026: a waiting task waits for Relay's models, paused (the gateway's `models_off`, `models_busy`), not
	 * for a plan of the person's: what paused it ("Relay's models are paused for today") and the way on now, to run it on
	 * the person's own plan or key. Its card is the pause card, not the plan-limit one (T21).
	 */
	relayPause?: { what: string; next?: string };
	/**
	 * Added 30 Oct 2026 (results). Why a task ran into its plan's limit (T21): the window's use when it started, what
	 * the task used of it, the week's use, how long it ran before the limit, and what used the window before the task
	 * ("your own Claude Code session"), when the meter can tell.
	 */
	limit?: {
		atStartPct?: number;
		taskPct?: number;
		weekPct?: number;
		afterMs?: number;
		plan?: string;
		before?: string;
	};
	/** Added 30 Oct 2026 (results). Plan use while Understand read the task (C08): "understanding the task <1% of Claude". */
	understandPct?: number;
	/** Added 31 Oct 2026 (canvas round 2). Whose plan `understandPct` is of: T17's "understand  claude 1%". */
	understandProvider?: PlanProvider;
	/** Added 30 Oct 2026 (results). When Relay began verifying (C07 "Verifying upload-limits 1m 02s", T12). */
	verifyingSince?: number;
	/** Added 30 Oct 2026 (results). The snapshot the checks run on a clean copy of: T12 "clean copy of snap_9f2c". */
	snapshot?: string;
	/**
	 * Added 23 Nov 2026: while the task runs on Relay's models, what its latest attempt has spent and the limit it stops
	 * at, in dollars, from the attempt's progress. The status line's "task $1.80 of $5". Unset on any other model.
	 */
	relaySpend?: { usd: number; limitUsd: number };
	/** Added 25 Nov 2026: set while `phase` is `models-failing`: whose calls fail, and why. */
	modelsDown?: ModelsDown;
}

/**
 * One change to a task, as a stream: the chat's live blocks (C04, C06, C07), the title and notifications (M03, one per
 * transition), the plain non-TTY log (M01: "17:52:04 export-tz claude needs-answer …"), and E1's per-task log replay.
 * A screen that holds a `TaskView` applies each event to it; `at` orders them.
 */
export type TaskEvent =
	| { type: "task.state"; taskId: string; at: number; state: TaskState; phase?: TaskPhase; modelsDown?: ModelsDown }
	| { type: "task.requirements"; taskId: string; at: number; requirements: TaskRequirement[] }
	| { type: "arm.started"; taskId: string; at: number; arm: ArmView }
	| { type: "arm.step"; taskId: string; at: number; arm: string; step: ArmPlanStep }
	| { type: "arm.usage"; taskId: string; at: number; arm: string; tokens?: number; usage5hPct?: number }
	| { type: "arm.phase"; taskId: string; at: number; arm: string; phase?: TaskPhase; change?: ChangeSize }
	| { type: "arm.ended"; taskId: string; at: number; arm: string; ended: ArmEnd; branch?: string }
	| { type: "proof.check"; taskId: string; at: number; arm: string; check: ProofCheck }
	| { type: "task.question"; taskId: string; at: number; question: QuestionView }
	| { type: "task.answered"; taskId: string; at: number; answer: string; choice?: number }
	/** E7 (D-108): the question closed itself, unanswered: another attempt was proven first, or nobody answered in time. */
	| { type: "task.question.closed"; taskId: string; at: number; reason: string }
	| { type: "task.proven"; taskId: string; at: number; proof: ProofView }
	| { type: "task.stopped"; taskId: string; at: number; stop: StopView }
	| { type: "task.waiting"; taskId: string; at: number; provider: PlanProvider; resumesAt: number }
	| { type: "task.pr"; taskId: string; at: number; pullRequest: NonNullable<TaskView["pullRequest"]> }
	| { type: "plan.usage"; at: number; usage: PlanUsage };

export type TaskEventType = TaskEvent["type"];
