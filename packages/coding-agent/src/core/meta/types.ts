/**
 * THE META-HARNESS: the shapes its parts share.
 *
 * One queue task, worked by the meta-harness, goes through five parts, each its own decision:
 *
 *   Understand (D-100)   what kind of task it is, how hard, and whether the repository runs in a clean machine
 *   Route (D-101)        which arms work it: harness, model, strategy and budget, learned from what won here before
 *   Run arms (D-98)      every arm in its own copy of the repository, at once; model calls go through Relay
 *   Verify (D-99)        checks each finished attempt and picks the proven one, or none
 *   Record (D-101)       what every arm did, for the router to learn from
 *
 * Every part is a function of these shapes, so each can be built, tested and switched on alone, and a part that is
 * off is replaced by its plain stand-in (one Relay arm, no checks beyond the queue's own). Nothing here is used by a
 * queue task while the meta-harness is switched off (RELAY_META=0, D-98; on by default since 30 Oct 2026).
 */

/** The harnesses Relay knows by name. Claude Code and Codex run on the person's own install and login; Relay ships neither. */
export type BuiltInHarnessId = "relay" | "claude-code" | "codex";

/**
 * Added by D-98's amendment of 25 Oct 2026 (round 3). A command-line harness the person declared on this machine
 * (`arms/declared.ts`: in their settings' `meta.harnesses`, or `<agentDir>/meta/harnesses.json`), by the name they gave
 * it: `cli:aider`. It runs on their own install, in its own copy of the repository, as Claude Code and Codex do, and
 * the router starts it only once it has won on Relay's exam or the person allowed it (`relay router allow aider`).
 */
export type DeclaredHarnessId = `cli:${string}`;

/**
 * The harnesses an arm can run: Relay's own, the person's Claude Code and Codex, and since D-98's amendment of 25 Oct
 * 2026 (round 3) any command-line harness the person declared (`DeclaredHarnessId`). A line written before then names
 * only the first three.
 */
export type HarnessId = BuiltInHarnessId | DeclaredHarnessId;

/** What kind of change a task asks for. */
export type TaskKind = "bug" | "feature" | "refactor" | "test" | "docs" | "chore" | "other";

export type TaskDifficulty = "easy" | "medium" | "hard";

/** One queue task, as the meta-harness's parts see it. */
export interface MetaTask {
	/** The queue task's id. */
	id: string;
	/** The repository the task works on, on this machine. */
	repoDir: string;
	/** The project's key, as the self model and the client model name it. */
	projectKey: string;
	/** The request in the person's words. */
	request: string;
	/** The commit every arm starts from. */
	baseCommit: string;
	/**
	 * Added 17 Nov 2026 (D-113). Where the run started, when the task builds on earlier tasks whose work is not in the
	 * queue's base yet: the commit the task's stack grew from (`git merge-base <queue base> <baseCommit>`). A test file in
	 * `baseCommit` that is not in this commit was written by this run, and test integrity lets a later task edit it.
	 * Unset when the task starts from the queue's base, or it could not be read: every test in `baseCommit` is existing.
	 */
	startCommit?: string;
	/** The most the whole task may spend, every arm and every check together. */
	budgetUsd: number;
	/**
	 * Added 20 Nov 2026: which try of the queue task this is (its attempt). The verifier's calls on Relay's models are
	 * counted per try, as the arms' are (`relayTaskKey`).
	 */
	attempt?: number;
	/**
	 * Added 17 Nov 2026 (D-114). Set when the task is one piece of a larger request (`relay queue plan`, D-47): the
	 * piece's own text, the whole request it was planned from, and the other pieces. `request` still holds both, as the
	 * arms are told; the reviewer is shown the piece as its job and the whole request only as background.
	 */
	piece?: TaskPiece;
	/**
	 * Added by D-109. The repository's lessons the person accepted, which every arm is told (`lessons/arms.ts`). Unset or
	 * empty while lessons are off or there are none.
	 */
	lessons?: readonly string[];
}

/** Added 17 Nov 2026 (D-114). One piece of a larger request, as the queue planned it. */
export interface TaskPiece {
	/** The piece's title, as its task has it. */
	title: string;
	/** The piece's own text: its brief and what must hold for it to be done. */
	text: string;
	/** The whole request the piece was planned from. Background: its other parts are other pieces' work. */
	whole: string;
	/** The other pieces planned from the same request. */
	others: Array<{ id: string; title: string; doneCriteria?: string[] }>;
}

/** Whether the repository's own checks run in a clean machine, from its runnable snapshot (D-100). */
export interface Runnable {
	ok: boolean;
	/** The snapshot every arm and check starts from, when there is one. */
	snapshotId?: string;
	/** The commands that run the project's own checks (tests, lint, types), in order. */
	checks: string[];
	/** Why it is not runnable, in plain words, when it is not. */
	why?: string;
	/**
	 * The commands that install the project in a fresh copy of it, in order, already done in the snapshot (D-100). An
	 * arm working in a copy on this machine runs them before the checks.
	 */
	setup?: string[];
	/** Where the setup and the checks run, relative to the repository root, when not at the root (D-100). */
	workingDirectory?: string;
	/**
	 * Added by D-100's amendment of 30 Oct 2026 (E6). The tests that failed on main when the snapshot was made, by the
	 * check that failed them: the red-main baseline. A task whose only failures are these is not blamed on its agents,
	 * and one that meets them before any agent starts stops (T22), unless the blueprint allows them.
	 */
	baseline?: BaselineFailure[];
}

/** Added by D-100's amendment of 30 Oct 2026 (E6). One check that failed on main in the snapshot, and its failed tests. */
export interface BaselineFailure {
	command: string;
	/** The commit the snapshot was tried on. */
	commit: string;
	/** The tests its output says failed, as the runner printed them. */
	failing: string[];
}

/**
 * Added by D-100's amendment of 25 Oct 2026 (round 3). How big a repository is, as the router's table and its learning
 * group tasks: by its tracked files and their lines, with the edges in relay.arch's `router.repoSizes`.
 */
export type RepoSizeBucket = "small" | "medium" | "large";

/** Added by D-100's amendment of 25 Oct 2026 (round 3). A repository's size at the task's commit. */
export interface RepoSize {
	bucket: RepoSizeBucket;
	/** Its tracked files, vendored and generated folders left out. */
	files: number;
	/** The lines of those files that are text; unset when git could not count them in time. */
	lines?: number;
}

/** What Understand says about a task before any arm starts (D-100). */
export interface TaskProfile {
	kind: TaskKind;
	difficulty: TaskDifficulty;
	runnable: Runnable;
	/** Why, in plain words. */
	reason: string;
	/**
	 * What Understand spent on this task: a model call when its rules could not tell, and the clean machine and the one
	 * repair when the repository's snapshot was made for it (D-100). Counted against the task's budget.
	 */
	costUsd?: number;
	/**
	 * Added by D-100's amendment of 25 Oct 2026 (round 3). The repository's main languages at the task's commit, the
	 * largest first ("TypeScript", "Python"), by the size of its tracked files in each, vendored and generated folders
	 * left out. The router matches and learns by the first. Empty when no tracked file is in a language Understand
	 * names; unset when Understand did not read it (it is off, or git could not list the files).
	 */
	languages?: string[];
	/** Added by D-100's amendment of 25 Oct 2026 (round 3). How big the repository is at the task's commit. */
	repoSize?: RepoSize;
	/**
	 * Added by D-100's amendment of 30 Oct 2026 (E4). What the finished change must do, R1 to Rn, written before any arm
	 * starts: the contract the person sees and may edit on the task's card (C03, T06, T07) and the very list the verifier
	 * holds every attempt to (D-99). Unset when none could be written; the verifier then writes its own, as before.
	 */
	requirements?: RequirementSpec[];
	/** Added by D-100's amendment of 30 Oct 2026 (E4). What Understand took for granted: "the store is Redis". */
	assumptions?: string[];
	/** Added by D-100's amendment of 30 Oct 2026 (E4). Earlier tasks of the same kind in this repository (C03 "history"). */
	similar?: SimilarTasks;
	/** Added by D-100's amendment of 30 Oct 2026 (E4). The repository's accepted lessons that bear on this task. */
	lessons?: string[];
}

/** Added by D-100's amendment of 30 Oct 2026 (E4). One requirement of a task, as Understand wrote it. */
export interface RequirementSpec {
	/** "R1", "R2", ... in order. */
	id: string;
	text: string;
	/**
	 * Set when Relay inferred it rather than the request saying it: where from, as `file:line` where it can
	 * ("src/api/upload.ts:31"), else the file or "the repository". Unset for what the request states.
	 */
	inferred?: { source: string };
}

/** Added by D-100's amendment of 30 Oct 2026 (E4). Earlier tasks like this one, from the arm outcome store (D-101). */
export interface SimilarTasks {
	/** How many earlier tasks of the same kind this repository has. */
	count: number;
	/** How many of them had an attempt proven. */
	proven: number;
	/** Their task ids, the latest first, at most five. */
	taskIds: string[];
}

/** How an arm goes about the task. */
export type ArmStrategy = "direct" | "reproduce-first" | "plan-first";

/** One arm the router chooses (D-101). */
export interface ArmSpec {
	/** Unique within the task: "a1", "a2", ... */
	id: string;
	harness: HarnessId;
	/** `provider/id`, or "default" for the harness's own choice. */
	model: string;
	strategy: ArmStrategy;
	/** The most this arm may spend; the arm is stopped there. */
	budgetUsd: number;
	/** Where its copy of the repository is: a git worktree on this machine, or an E2B machine. */
	where: "local" | "e2b";
	/**
	 * Added 6 Nov 2026 (auto model). The model and reasoning effort the router picked for this task's difficulty
	 * (`router/auto-model.ts`), used while the person has not set the agent's model with /model. Unset: the agent's own.
	 */
	auto?: AutoModel;
}

/** What the router picks for an agent on a task (6 Nov 2026): a model as the agent names it, and how hard it thinks. */
export interface AutoModel {
	model?: string;
	effort?: "low" | "medium" | "high";
}

/** The router's plan for one task (D-101). */
export interface RoutePlan {
	arms: ArmSpec[];
	/** Every arm and every check together; never more than the task's own budget. */
	budgetUsd: number;
	/** Why these arms, in plain words. */
	reason: string;
	/**
	 * Added 17 Nov 2026 (D-116). The person asked for these arms at once, whatever the task's difficulty: their own
	 * `meta.attempts` (the stand-in route). Without it, a plan's arms are worked one at a time unless racing is on and
	 * the task is hard (`MetaTaskRunnerOptions.race`).
	 */
	atOnce?: boolean;
}

/** One action an arm took, as the verifier reads it: the call and what came back. Never the arm's own words. */
export interface ArmStep {
	call: string;
	output?: string;
}

/**
 * How an arm stopped. `cancelled` and `paused` were added by D-98's amendment of 25 Oct 2026: a person cancelled or
 * paused the task while the arm worked. They are written down for the router, which counts such a run neither as a
 * win nor as a loss (D-101), and are never handed to the verifier.
 *
 * `superseded` was added by D-98's round-3 amendment of 25 Oct 2026: the arm was still working when another attempt of
 * the task was proven, so it was stopped. It is written down for the router, which counts the arm neither for nor
 * against its set (the run counts by whether an attempt was proven and picked), and it is never checked.
 */
export type ArmEnding =
	| "finished"
	| "stopped-at-budget"
	| "timed-out"
	| "failed"
	| "cancelled"
	| "paused"
	| "superseded";

/** What an arm left when it stopped (D-98), for the verifier (D-99). */
export interface FinishedAttempt {
	/**
	 * Added 31 Oct 2026 (canvas round 2). What the task had used of this arm's plan's 5-hour window when it ended, in
	 * percent, for an arm on a Claude or ChatGPT plan (`ArmRunOutput.planUsedPct`).
	 */
	planUsedPct?: number;
	arm: ArmSpec;
	/** A git worktree on this machine holding the arm's result (copied back from E2B when it ran there). */
	worktree: string;
	baseCommit: string;
	/** The arm's whole change: `git diff <baseCommit>` in its worktree, new files included. */
	diff: string;
	steps: ArmStep[];
	costUsd: number;
	durationMs: number;
	ending: ArmEnding;
	/** What went wrong, when it failed. */
	error?: string;
	/**
	 * Added by D-98's amendment of 25 Oct 2026. What the arm's E2B sandbox cost at E2B's prices, when it worked in one;
	 * already in `costUsd`.
	 */
	sandboxUsd?: number;
	/**
	 * Added by D-98's amendment of 25 Oct 2026 (round 3). The harness and its version as the arm ran it,
	 * `claude-code@2.1.300`: read from the installed command (`--version`), or Relay's own version for a Relay arm.
	 * Unset when the version could not be read.
	 */
	harnessVersion?: string;
	/**
	 * Added by D-98's amendment of 29 Oct 2026. The model the arm actually ran on, `provider/id`: the one its Relay
	 * session's replies came from, or the one Claude Code's or Codex's own output names. Unset when it could not be read,
	 * and then `arm.model` stands ("default", the harness's own choice).
	 */
	model?: string;
	/**
	 * Added by D-98's amendment of 29 Oct 2026. The turns the arm took, every round of it (its repair try included), when
	 * its harness says: a Relay session's turns, Claude Code's `num_turns`, Codex's finished turns.
	 */
	turns?: number;
}

/** One check the verifier ran on one attempt (D-99). */
export interface VerifierCheck {
	name: string;
	/**
	 * `integrity` was added by D-99's amendment of 30 Oct 2026 (E5): the deterministic check that no existing test was
	 * changed, skipped or deleted. Like a project check, an attempt that fails it is not proven.	 *
	 * `request` was added 17 Nov 2026 (D-115): the request check (D-75) run once on the attempt, whichever agent made it.
	 * It fails when a detail the task's part of the request states is not met, each with what the change does instead
	 * (`unmet`). Like a requirement, it does not stop a proven attempt being handed over, but makes it partly proven.
	 */
	kind: "reproduce" | "project" | "integrity" | "requirement" | "review" | "request";
	/** null when the check could not run. */
	passed: boolean | null;
	/** What it ran and what it saw, short. */
	detail: string;
	/** Added by D-99's amendment of 30 Oct 2026 (E4). A requirement check's id, "R1", from the task's one list. */
	requirement?: string;
	/** Added by D-99's amendment of 30 Oct 2026 (E5). A review check's reviewer, the model as `provider/id`. */
	by?: string;
	/** Added by D-99's amendment of 30 Oct 2026 (E5). The integrity check's findings, one per test touched. */
	touched?: TestTouch[];
	/**
	 * Added by D-99's amendment of 30 Oct 2026 (E6). For a project check: the tests its output says failed (a failed
	 * check), or the failed tests the blueprint allows that it passed despite (`allowed`).
	 */
	failing?: string[];
	allowed?: string[];
	/** Added 31 Oct 2026 (canvas round 2, C08). For a project check: how many tests passed and failed, as its run said. */
	tests?: { passed: number; failed: number };
	/** Added 17 Nov 2026 (D-115). For a failed request check: each stated detail not met, and what the change does. */
	unmet?: Array<{ requirement: string; problem: string }>;
}

/** Added by D-99's amendment of 30 Oct 2026 (E5). One existing test an attempt changed, skipped or deleted. */
export interface TestTouch {
	/** The test file, from the repository root. */
	path: string;
	how: "changed" | "skipped" | "deleted";
	/** For `skipped`, the marker added: "it.skip", "@pytest.mark.skip". */
	marker?: string;
	/** For `changed`, how many lines of it were removed or rewritten. */
	lines?: number;
	/** Allowed by the task itself: a test task, or one whose request names the file. Counted, but it fails nothing. */
	allowed?: boolean;
	/**
	 * Added 17 Nov 2026 (D-113). The run wrote this test file itself: it is not in the commit the run started from
	 * (`MetaTask.startCommit`), so a later task of the run may edit it. Always with `allowed`.
	 */
	own?: boolean;
}

/** A test that fails on the base commit because of the bug, which the verifier ran on every attempt (D-99). */
export interface ReproducingTest {
	/** "verifier" for the one the verifier's model wrote from the request alone, else the arm id that wrote it. */
	by: string;
	/** The test's files, as they were laid over each attempt. */
	files: { path: string; content: string }[];
	/** The command that runs only this test, from where the project's checks run. */
	command: string;
	/** The end of what it printed when it failed on the base commit. */
	baseOutput: string;
	/**
	 * Added by D-99's amendment of 25 Oct 2026. Where the test is in the change handed over: `added` when the verifier
	 * laid it into the picked attempt's change (the picked attempt passes it, and its project checks still pass with it
	 * in), `present` when the picked attempt already has it at its path. Unset when it is not in the change.
	 */
	inChange?: "added" | "present";
	/**
	 * Added by D-99's amendment of 25 Oct 2026. Why the test itself is taken to be wrong, when every attempt failed it
	 * while one passed every project check and met every requirement: it then decided nothing and is not in the change.
	 */
	suspect?: string;
}

/** Added by D-99's amendment of 25 Oct 2026. The one repair try, made in a copy of the attempt's worktree. */
export interface RepairTry {
	/** The arm whose attempt was sent back. */
	armId: string;
	/** The attempt as the repair left it, in its own copy: its cost and time include the first round's. */
	attempt: FinishedAttempt;
	/** Whether it stands in place of the attempt as it first finished: it did at least as well on the checks. */
	stands: boolean;
	/** What the repair spent. In `PickResult.costUsd`, unless the repaired attempt is the one handed over. */
	costUsd: number;
}

/** The verifier's choice (D-99). */
export interface PickResult {
	/** The picked arm's id, or null when no attempt is good enough to hand over. */
	picked: string | null;
	/** Every check, by arm id. */
	checks: Record<string, VerifierCheck[]>;
	/** Whether the picked attempt is the result of the one repair try. */
	repaired: boolean;
	/** Why, in plain words: what the person reads on the pull request. */
	reason: string;
	/**
	 * What verifying cost (D-99): its model calls, its check machines, and the one repair try, unless the repaired
	 * attempt is the one handed over, when the repair is in `repairedAttempt.costUsd` (amended 25 Oct 2026: a repair
	 * that stood but was not picked was in neither).
	 */
	costUsd: number;
	/**
	 * Added by D-99. The attempt as the repair try left it, when `repaired`: its worktree and diff are what to hand over,
	 * and its cost and time include the repair.
	 */
	repairedAttempt?: FinishedAttempt;
	/** Added by D-99. The reproducing tests every attempt was run against, for the pull request's proof. */
	reproducingTests?: ReproducingTest[];
	/**
	 * Added by D-99's amendment of 30 Oct 2026 (E5). What the proof of the picked attempt (or, with none picked, the
	 * closest one) does not cover, one plain phrase each: a check that did not run, a requirement nobody could judge,
	 * what the reviewer said the checks cannot show. Empty when nothing is listed.
	 */
	notVerified?: string[];
	/** Added by D-99's amendment of 25 Oct 2026. The one repair try, when one was made, picked or not. */
	repairTry?: RepairTry;
}

/** What the person did with the pull request, from the client model's watch (D-96). */
export type PullRequestOutcome = "merged" | "merged-after-edits" | "closed" | "reverted";

/** One line of the arm outcome store (D-101): what one arm did on one task, for the router to learn from. */
export interface ArmOutcome {
	at: string;
	projectKey: string;
	taskId: string;
	kind: TaskKind;
	difficulty: TaskDifficulty;
	arm: Omit<ArmSpec, "id">;
	ending: ArmEnding;
	/** Every check the verifier ran on it passed. */
	verified: boolean;
	picked: boolean;
	/** Filled in later, once the pull request's outcome is final. */
	pullRequest?: PullRequestOutcome;
	costUsd: number;
	durationMs: number;
	/**
	 * The arm's id within its task ("a1"), so a later line that fills in `pullRequest` names the same arm (D-101). Every
	 * line Relay writes has it; a line imported from a benchmark run may not.
	 */
	armId?: string;
	/**
	 * Added by D-101's amendment of 25 Oct 2026 (round 3). The harness and its version as the arm ran it,
	 * `claude-code@2.1.300` or `relay@0.6.121`, so the router can tell which versions of a harness won on Relay's exam
	 * (harness watch, D-93's amendment). Older lines have none.
	 */
	version?: string;
	/**
	 * Added by D-101's amendment of 25 Oct 2026 (round 3). How many of the requirements the verifier wrote from the
	 * request this arm met, and how many there were (its `requirement` checks, D-99). Older lines have neither.
	 */
	requirementsMet?: number;
	requirements?: number;
	/**
	 * Added by D-101's amendment of 25 Oct 2026 (round 3). The verifier's proven rule (D-99): every project check and
	 * reproducing test that counts ran on it and passed, and there was at least one. The router learns from this where a
	 * line has it, and from `verified` where it does not.
	 */
	proven?: boolean;
	/**
	 * Added by D-101's amendment of 25 Oct 2026 (round 3). The repository's main language when the task was worked
	 * (`TaskProfile.languages[0]`), so the router can learn by it. Unset when it was not known.
	 */
	language?: string;
	/** Added by D-101's amendment of 25 Oct 2026 (round 3). The repository's size then (`TaskProfile.repoSize.bucket`). */
	repoSize?: RepoSizeBucket;
}

/** The parts, as functions. Each part's module exports one; a part that is off is replaced by its stand-in. */
export type Understand = (task: MetaTask) => Promise<TaskProfile>;
export type Route = (task: MetaTask, profile: TaskProfile) => Promise<RoutePlan>;
export type RunArms = (
	task: MetaTask,
	profile: TaskProfile,
	plan: RoutePlan,
	signal?: AbortSignal,
	/**
	 * Added 17 Nov 2026 (D-116). The arms of the plan to work now, by id, when not all of them: the others keep their
	 * place in the plan (their sandbox letter, their share) and may be started by a later call. Unset: every arm.
	 */
	only?: readonly string[],
) => Promise<FinishedAttempt[]>;
export type Verify = ((
	task: MetaTask,
	profile: TaskProfile,
	attempts: FinishedAttempt[],
	signal?: AbortSignal,
) => Promise<PickResult>) & {
	/**
	 * Added by D-99's round-3 amendment of 25 Oct 2026. A verifier that can check each attempt as soon as its arm ends,
	 * while the other arms still work, so the arms still running can be stopped once one attempt is proven. Without it,
	 * every attempt is checked once all the arms have ended, as before.
	 */
	start?: (task: MetaTask, profile: TaskProfile, options: VerifyStart) => VerifySession;
};

/** Added by D-99's round-3 amendment of 25 Oct 2026. What a verifier checking attempts as they end is told. */
export interface VerifyStart {
	/**
	 * What the arms still working may yet spend, in US dollars: held back from what the verifier may spend until they
	 * end, so checks made while they work never spend money an arm may still claim.
	 */
	armsHeldUsd: () => number;
	/** Stops the checks made while the arms work: a person's cancel or pause, or the run's own stop. */
	signal?: AbortSignal;
}

/** Added by D-99's round-3 amendment of 25 Oct 2026. One attempt as the verifier found it as soon as its arm ended. */
export interface EarlyVerdict {
	armId: string;
	/**
	 * Proven: no project check or reproducing test failed and each one ran and passed (there was at least one), and every
	 * requirement written from the request is met. The arms still working may then be stopped.
	 */
	proven: boolean;
	/** Why, in plain words. */
	reason: string;
	/**
	 * Added 17 Nov 2026 (D-116). The checks Relay ran itself on the attempt that failed, by name: a project check, a
	 * reproducing test, test integrity. With one arm worked at a time, a first attempt that fails one starts the next arm.
	 * Empty or unset when none failed, and when the attempt could not be checked yet.
	 */
	failed?: string[];
}

/** Added by D-99's round-3 amendment of 25 Oct 2026. A verification started before every arm has ended. */
export interface VerifySession {
	/** Checks one attempt now, as far as one attempt can be checked alone (its tests, its checks, its requirements). */
	check(attempt: FinishedAttempt): Promise<EarlyVerdict>;
	/**
	 * The pick, once every arm has ended: the attempts checked already are not checked again (only against a test that
	 * came later); then the cross-review, the one repair try and the blind tie-break, as `Verify` does.
	 */
	pick(attempts: FinishedAttempt[], signal?: AbortSignal): Promise<PickResult>;
	/** What verifying has spent so far, its early checks included: the queue counts it if no pick follows. */
	readonly spentUsd: number;
}
export type RecordOutcomes = (
	task: MetaTask,
	profile: TaskProfile,
	attempts: FinishedAttempt[],
	pick: PickResult,
) => Promise<void>;

export interface MetaParts {
	understand: Understand;
	route: Route;
	runArms: RunArms;
	verify: Verify;
	record: RecordOutcomes;
}
