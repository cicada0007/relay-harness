/**
 * VERIFY AND PICK (D-99): the meta-harness's verifier. Given a task, its profile and the attempts its arms finished, it
 * checks each attempt and picks the proven one, or none.
 *
 * 1. Reproduce first. For a bug, before any attempt is read, a model writes one failing test from the request alone;
 *    it must fail on the base commit, for the bug, and an attempt is proven only if it passes there. A test an arm that
 *    works test first wrote is held to the same and run the same way (`reproduce.ts`).
 * 2. Project checks. The profile's checks, and the queue's own gates, run on a clean copy of each attempt on the queue's
 *    check machine (`machine.ts`).
 * 3. Requirement checks. The request turned into a short list of requirements, each judged on each attempt with its
 *    evidence, as the request check (D-75) judges a task (`requirements.ts`).
 * 4. Cross-review. Every attempt's change reviewed by a model that is not told which harness made it, comparing them
 *    when there are two or more (`review.ts`).
 * 5. One repair try. When no attempt passes every check but one is close (at most relay.arch's
 *    `verify.repairMaxFailures` failed checks), it is sent back once through the injected `repair`, then checked again.
 *    Since D-114 (17 Nov 2026) only a check Relay ran itself, or a requirement marked "not met" with its reason, sends
 *    an attempt back (`repairTriggers`); a reviewer's verdict alone never does, in either round.
 * 6. Pick. Only an attempt that fails none of its project checks and reproducing tests, and is proven or meets every
 *    requirement and review with at least one check passed, may be handed over. Among those: proven first, then complete, then the most checks passed.
 *    Attempts still level are shown to the blind picker (`pick.ts`), which sees only what each did and its result; when
 *    it cannot choose, the smallest change wins, then the cheapest.
 *
 * Every model call goes through Relay's own model layer on the tier relay.arch names (strong), and every call and check
 * machine counts against what the task's budget leaves after its arms; a check that does not fit is recorded as not
 * run, with why (`budget.ts`). Behind `RELAY_META_VERIFY` (`switch.ts`): off, the arm runner's stand-in picks.
 *
 * Amended 25 Oct 2026 (D-99):
 * - **The reproducing test goes into the change.** A test that failed on the base and passes on the picked attempt is
 *   laid into the change handed over, when that attempt has no file of its own at its path, the blueprint's scope lets
 *   a task change it, and the project's checks still pass with it in (`addTests`); the proof says so.
 * - **A wrong reproducing test cannot veto everything.** When every attempt fails a test while one passes every project
 *   check and meets every requirement, the test is taken to be wrong itself (`findSuspects`): it is said why, it counts
 *   for nothing in the pick or the repair, and it is not added to the change.
 * - **A worse repair never stands.** The repair works in a copy of the attempt's worktree (D-98's `repairArm`), so the
 *   attempt as it first finished is still there; the repaired one replaces it only when it does at least as well
 *   (`atLeastAsGood`), and `PickResult.repairTry` says which stands.
 * - **The repair's cost is counted once.** It is in `PickResult.costUsd`, unless the repaired attempt is the one handed
 *   over, when it is in `repairedAttempt.costUsd`.
 *
 * Amended in round 3 on 25 Oct 2026 (D-99): **each attempt is checked as soon as its arm ends** (`Verify.start`, a
 * `VerifySession`): its reproducing tests known by then, its project checks and its requirements, all that one attempt
 * can be checked on alone, so the queue can stop the arms still working once one attempt is proven. The pick then
 * reads those checks rather than running them again, and the cross-review, the repair try and the blind tie-break, which
 * need every attempt, come once every arm has ended. An arm stopped that way (`superseded`) is never checked.
 *
 * Amended 29 Oct 2026 (D-99), after a real end-to-end run:
 * - **A reproducing test stays a gate for one attempt.** It is taken to be wrong only when every attempt fails it and
 *   at least two attempts each pass every project check and meet every requirement (`findSuspects`). One attempt that
 *   does is what a wrong fix looks like, so with one arm the attempt fails the test: it gets the repair try, then, if it
 *   still fails, nothing is handed over.
 * - **An arm that failed is never checked** (`isCandidate`): a session given up as stuck is never picked or proven,
 *   whatever its copy holds, and the reason says so.
 * - **An attempt's failures are said once**: when the one more try leaves the same failures, its sentence says both.
 * - **The label names the model that ran** (`FinishedAttempt.model`) in place of the harness's "default".
 *
 * Amended 30 Oct 2026 (D-99, E4 and E5 of the redesign):
 * - **One list of requirements.** The requirements are the task's own, written by Understand before any arm started
 *   and shown on its card (`TaskProfile.requirements`); the verifier writes its own only when there are none.
 * - **Test integrity** (`integrity.ts`): a deterministic check that the change did not change, skip or delete an
 *   existing test. It counts as a project check does: an attempt that fails it is not proven and is never handed over.
 * - **Cross-review by the other vendor** (`review.ts`): when a Claude Code arm and a Codex arm both worked the task,
 *   each one's change is reviewed by the other vendor's model.
 * - **What was not verified** (`PickResult.notVerified`): every check that did not run, every requirement nobody could
 *   judge, a bug no failing test was found for, and what the reviewer said the checks cannot show.
 *
 * Amended 17 Nov 2026 (D-115): **the request check on every attempt** (`request.ts`). The request check (D-75), which
 * ran only inside Relay's own worker, is asked once of every attempt checked here, whichever agent made it, and again
 * of an attempt a repair try changed. A detail it finds unmet counts as a requirement not met does: it may send the
 * attempt back, it does not stop a proven attempt being handed over, and the task is then partly proven, not verified.
 *
 * Amended 30 Oct 2026 (D-99, E6 of the redesign): **allowed failures.** A project check whose every failed test the
 * blueprint allows to fail (`allowed_failures`, `relay snapshot --allow-failing`) passes, its detail says how many, and
 * the proof's "not verified" lists them; a failed project check names the tests it failed (`VerifierCheck.failing`), so
 * a stop can tell main's own failures from the agents'.
 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	andList,
	type CheckRunner,
	checkScope,
	DEFAULT_SCOPE_ALLOW,
	DEFAULT_SCOPE_DENY,
	failingTestNames,
	gatePassed,
	LocalCheckRunner,
	type QueueCommands,
	runTestCounts,
} from "@relay/supervisor";
import { RELAY_ARCH } from "../../arch/relay-arch.generated.js";
import type { RelayArchVerify } from "../../arch/schema.js";
import type { DeciderCall } from "../../queue/decider.js";
import { describeTaskDiff } from "../../queue/request-check.js";
import type { RelayTaskContext } from "../../relay-models/registry.js";
import { withoutPassedChecks } from "../../tasks/not-verified.js";
import type {
	EarlyVerdict,
	FinishedAttempt,
	MetaTask,
	PickResult,
	ReproducingTest,
	TaskDifficulty,
	TaskKind,
	TaskProfile,
	VerifierCheck,
	Verify,
	VerifySession,
	VerifyStart,
} from "../types.js";
import { VerifyBudget, worstCallUsd } from "./budget.js";
import { ask, type CheckMachineInfo, cut, type VerifyContext } from "./context.js";
import {
	changedLines,
	diffCommits,
	diffFiles,
	diffPath,
	ensureCommitIn,
	ignoredPaths,
	missingAtCommit,
	overlayCommit,
	readAtCommit,
	snapshotCommit,
} from "./git.js";
import { integrityCheck, isTestPath } from "./integrity.js";
import { checkEstimateUsd, ending, outputOf, placeOf, runClean, runOf } from "./machine.js";
import {
	ATTEMPT_BUDGET_CHARS,
	checkPick,
	isNoisePath,
	LETTERS,
	neutralSteps,
	PICK_SYSTEM_PROMPT,
	patchEvidence,
	pickerInput,
	showOrder,
	workLog,
} from "./pick.js";
import {
	armReproduction,
	checkReproduction,
	type Reproduction,
	reproducingTestName,
	verifierReproduction,
} from "./reproduce.js";
import { requestCheck } from "./request.js";
import { checkRequirements, listRequirements, type Requirements } from "./requirements.js";
import { crossReview, type ReviewerFor, vendorReviewers } from "./review.js";
import { metaVerifyEnabled, verifyRules } from "./switch.js";
import { armLabel, checkPhrase } from "./words.js";

/**
 * Sends a close attempt back to its arm once, with the checks it failed, and resolves to the attempt as the arm left it
 * then (D-98 supplies it). Its `costUsd` is the attempt's whole cost, the first run and the repair together, and it may
 * spend at most `budgetUsd` more. It works in a copy of the attempt's worktree and leaves the first one as it was
 * (D-98's `repairArm`, amended 25 Oct 2026): then, when the repair does no better, the attempt as it first finished
 * still stands. A repair made in the same worktree is always the one that stands, since the first result is gone.
 */
export type RepairAttempt = (
	attempt: FinishedAttempt,
	failures: VerifierCheck[],
	options: { budgetUsd: number; signal?: AbortSignal },
) => Promise<FinishedAttempt>;

export interface VerifyOptions {
	/** The verifier's model: the run's model for relay.arch's `verify.tier` (strong), with the registry it is asked through. */
	call: DeciderCall;
	/**
	 * The check machine: the queue's clean checkout or its E2B sandbox runner (D-50, D-89), or the person's own runner
	 * over ssh, one command per run (D-69, `verifierMachine`). Without one, a clean checkout of each commit beside the
	 * repository. Never a runner command or a GitHub Actions workflow: they give one verdict for every command, and the
	 * workflow pushes a branch for what it checks.
	 */
	runner?: CheckRunner;
	/** What is known of the check machine: whether it bills, whether each command is a run of its own, and why it is used. */
	machine?: CheckMachineInfo;
	/** The queue's own commands: how a clean copy is prepared (initialize, maintenance, services) and its gates. */
	commands?: QueueCommands;
	/** Where the default check machine puts its clean checkouts. Without one, a folder of its own, removed after. */
	worktreesDir?: string;
	/** The one repair try. Without it, an attempt that fails a check is never sent back. */
	repair?: RepairAttempt;
	/** Per command on the check machine. relay.arch's gate timeout by default. */
	timeoutMs?: number;
	/** How many attempts are checked at once. */
	concurrency?: number;
	/** relay.arch's verify rules, for a test to change. */
	rules?: RelayArchVerify;
	/**
	 * Added 30 Oct 2026 (E5). The other vendor's reviewer, when a Claude Code arm and a Codex arm both worked the task.
	 * By default, from the models the verifier's registry can ask (`vendorReviewers`).
	 */
	reviewerFor?: ReviewerFor;
	/** Added 17 Nov 2026 (D-117). The request check's model, when not the verifier's: on Relay models, the helper. */
	helperCall?: DeciderCall;
	/** Added 17 Nov 2026 (D-117). The reviewer of a change made on a Relay model: never of the code's family. */
	relayReviewer?: (codeModel: string, difficulty: TaskDifficulty, kind?: TaskKind) => DeciderCall | undefined;
	log?: (line: string) => void;
}

const EMPTY_COMMANDS: QueueCommands = { initialize: [], maintenance: [], gates: [] };
const DEFAULT_CONCURRENCY = 2;
const PICK_MAX_TOKENS = 2_000;
/** What checking a repaired attempt again may ask: a requirement check and a review, each about this big at most. */
const RECHECK_PROMPT_CHARS = 30_000;
const RECHECK_MAX_TOKENS = 8_000;

/** One attempt with every check run on it. */
interface Verified {
	attempt: FinishedAttempt;
	checks: VerifierCheck[];
	/** Its change as the requirement checks and the review read it. */
	diff: string;
	/** Lines its change adds and removes, a harness's notes and lock files left out. */
	lines: number;
	/** The commit its checks ran on, when its change could be made into one. */
	head?: string;
	/** The reproducing tests taken to be wrong, by name, which count for nothing: one map for every attempt of a task. */
	suspect: ReadonlyMap<string, string>;
	/** What its reviewer said the checks cannot show (E5). */
	unverified?: string[];
}

/** Where a verified attempt stands. */
interface Standing {
	/** Every project check and reproducing test ran and passed, and there was at least one. */
	proven: boolean;
	/** No requirement is unmet and no reviewer would refuse it. */
	complete: boolean;
	passed: number;
	/** A project check or a reproducing test failed. */
	hardFailed: boolean;
	failures: VerifierCheck[];
}

/** The verifier, switched on: what `Verify` is while RELAY_META_VERIFY is on. */
export function createVerify(options: VerifyOptions): Verify {
	const verify: Verify = (task, profile, attempts, signal) =>
		new VerifyRun(options, task, profile, { armsHeldUsd: () => 0, ...(signal ? { signal } : {}) }).pick(
			attempts,
			signal,
		);
	// Round 3 (D-99, 25 Oct 2026): each attempt checked as soon as its arm ends, while the others still work.
	verify.start = (task, profile, start) => new VerifyRun(options, task, profile, start);
	return verify;
}

/**
 * The verify part a meta-harness run uses: this verifier while RELAY_META_VERIFY is on, else the arm runner's stand-in
 * (D-98). `options` is read only when the switch is on, so with it off no verifier model is resolved.
 */
export function verifyPart(
	standIn: Verify,
	options: () => VerifyOptions,
	env: NodeJS.ProcessEnv = process.env,
): Verify {
	return metaVerifyEnabled(env) ? createVerify(options()) : standIn;
}

/** A part of the reproducing tests, or the requirements, as made: whether the budget cut it short. */
interface Made<T> {
	value: T;
	/** Nothing in it was refused for want of money: it is not made again at the pick. */
	whole: boolean;
}

/** An attempt checked as soon as its arm ended, and against which tests and requirements. */
interface Early {
	attempt: FinishedAttempt;
	verified: Verified;
	/** The reproducing tests it ran, by name. */
	tests: Set<string>;
	/** The requirements it was judged on. */
	requirements: Made<Requirements>;
}

const NO_SUSPECTS: ReadonlyMap<string, string> = new Map();

/**
 * One verification of one attempt of a task (D-99; round 3, 25 Oct 2026). An attempt can be checked as soon as its arm
 * ends (`check`): its reproducing tests known by then, its project checks and its requirements, all that one attempt
 * can be checked on alone. The pick (`pick`) takes every attempt once the arms have all ended: one checked already is
 * not checked again, only run against a reproducing test that came after it (and judged again on the requirements
 * when they had to be written again); the others are checked then. The cross-review, the one repair try and the blind
 * tie-break need every attempt, so they come at the pick, as before.
 *
 * Money: what the verifier may spend is the task's budget less what the ended arms spent, less what the arms still
 * working may yet spend (`VerifyStart.armsHeldUsd`), so a check made while they work never spends what an arm may
 * still claim. A check, a test or the requirements that the budget cut short while the arms worked are made again at
 * the pick, when every arm's money is known; what they spent is counted either way. Without early checks, the pick is
 * the verifier as it was.
 */
class VerifyRun implements VerifySession {
	private readonly budget: VerifyBudget;
	/** The attempts whose arms have ended, whose cost comes off the budget, by arm id. */
	private readonly ended = new Map<string, FinishedAttempt>();
	/** Every arm has ended: nothing is held back for arms still working. */
	private final = false;
	private ownDir?: Promise<string>;
	/** The check machine: the queue's, or a clean checkout here made once. */
	private runner?: CheckRunner;
	/** The verifier's own reproducing test. */
	private verifierTest?: Made<Reproduction>;
	/** Each test-first arm's own test, in the order taken. */
	private readonly armTests = new Map<string, Made<Reproduction>>();
	private requirementsMade?: Promise<Made<Requirements>>;
	/** One reproducing test is tried on the base commit at a time, so they are numbered in the order they came. */
	private reproLine: Promise<unknown> = Promise.resolve();
	private readonly early = new Map<string, Promise<Early | undefined>>();

	constructor(
		private readonly options: VerifyOptions,
		private readonly task: MetaTask,
		private readonly profile: TaskProfile,
		private readonly start: VerifyStart,
	) {
		this.budget = new VerifyBudget(() => this.limit());
		if (options.runner) this.runner = options.runner;
	}

	get spentUsd(): number {
		return this.budget.spent;
	}

	/** The task's budget, less what the ended arms spent and, until the pick, what the others may yet spend. */
	private limit(): number {
		if (!Number.isFinite(this.task.budgetUsd)) return this.task.budgetUsd;
		const spent = [...this.ended.values()].reduce((sum, attempt) => sum + finiteUsd(attempt.costUsd), 0);
		const held = this.final ? 0 : this.start.armsHeldUsd();
		return this.task.budgetUsd - spent - (Number.isNaN(held) ? Number.POSITIVE_INFINITY : Math.max(0, held));
	}

	private log(line: string): void {
		(this.options.log ?? (() => {}))(line);
	}

	/** D-117: the task every check's model call is made for, which Relay's gateway counts it against. */
	private relayTask(): RelayTaskContext {
		const budget = this.task.budgetUsd;
		return {
			id: this.task.id,
			...(this.task.attempt === undefined ? {} : { attempt: this.task.attempt }),
			limitUsd: () => (Number.isFinite(budget) && budget > 0 ? budget : undefined),
		};
	}

	/** What every check works with, on this signal. */
	private async context(signal: AbortSignal | undefined): Promise<VerifyContext> {
		const { options } = this;
		let runner = this.runner;
		if (!runner) {
			if (!options.worktreesDir) this.ownDir ??= mkdtemp(join(tmpdir(), "relay-verify-"));
			const dir = options.worktreesDir ?? (await (this.ownDir as Promise<string>));
			runner = new LocalCheckRunner({ repo: this.task.repoDir, worktreesDir: dir });
			this.runner = runner;
		}
		return {
			task: this.task,
			profile: this.profile,
			call: { ...options.call, ...(signal ? { signal } : {}), relayTask: this.relayTask() },
			runner,
			machine: options.machine ?? {},
			commands: options.commands ?? EMPTY_COMMANDS,
			rules: options.rules ?? verifyRules(),
			budget: this.budget,
			timeoutMs: options.timeoutMs ?? RELAY_ARCH.checks.gateTimeoutMinutes * 60_000,
			...(signal ? { signal } : {}),
			log: (line) => this.log(line),
			...(options.helperCall
				? { helperCall: { ...options.helperCall, ...(signal ? { signal } : {}), relayTask: this.relayTask() } }
				: {}),
			...(options.relayReviewer
				? {
						relayReviewer: (codeModel: string) => {
							const call = options.relayReviewer?.(codeModel, this.profile.difficulty, this.profile.kind);
							return call ? { ...call, ...(signal ? { signal } : {}), relayTask: this.relayTask() } : undefined;
						},
					}
				: {}),
		};
	}

	async check(attempt: FinishedAttempt): Promise<EarlyVerdict> {
		const id = attempt.arm.id;
		this.ended.set(id, attempt);
		if (this.final) return { armId: id, proven: false, reason: "the pick has begun" };
		if (!isCandidate(attempt)) {
			return {
				armId: id,
				proven: false,
				reason:
					attempt.ending === "superseded"
						? `${id} was stopped before it finished`
						: attempt.ending === "failed"
							? `${id} failed, so it is not checked`
							: `${id} changed nothing`,
			};
		}
		const made = this.checkEarly(attempt);
		this.early.set(id, made);
		const early = await made;
		if (!early) return { armId: id, proven: false, reason: `${id} is checked once every arm has ended` };
		const checks = early.verified.checks;
		const standing = standingOf(checks);
		const requirements = checks.filter((check) => check.kind === "requirement");
		// D-115: a detail the request check found unmet is no proof either, so the other arms are not stopped for it.
		const met =
			early.requirements.value.ok &&
			requirements.every((check) => check.passed === true) &&
			!checks.some((check) => check.kind === "request" && check.passed === false);
		const proven = standing.proven && met;
		// D-116: the checks Relay ran itself that failed, which start the next arm when they are worked one at a time.
		const failed = standing.failures.filter(isHard).map((check) => check.name);
		return {
			armId: id,
			proven,
			...(failed.length > 0 ? { failed } : {}),
			reason: proven
				? standingWords(checks)
				: standing.failures.length > 0
					? `${id} ${failurePhrases(standing.failures)}`
					: `${id} could not be proven yet, as ${standing.proven ? "not every requirement written from the request is met" : unprovenWords(checks)}`,
		};
	}

	/** One attempt checked while the arms work, or undefined when the budget had no room or cut it short. */
	private async checkEarly(attempt: FinishedAttempt): Promise<Early | undefined> {
		const signal = this.start.signal;
		try {
			const ctx = await this.context(signal);
			if (ctx.budget.refusal()) return undefined;
			const tests = await this.reproduction(ctx, [attempt]);
			const requirements = await this.requirements(ctx);
			const view = this.budget.view();
			const verified = await checkAttempt(
				{ ...ctx, budget: view },
				attempt,
				{ tests: [...tests.tests], notes: [] },
				requirements.value,
				NO_SUSPECTS,
			);
			if (view.refusals > 0) return undefined;
			return {
				attempt,
				verified,
				tests: new Set(tests.tests.map((test) => reproducingTestName(test))),
				requirements,
			};
		} catch (error) {
			if (!signal?.aborted) {
				this.log(
					`${this.task.id} ${attempt.arm.id} could not be checked as its arm ended (${error instanceof Error ? error.message : String(error)}); it is checked once every arm has ended`,
				);
			}
			return undefined;
		}
	}

	/**
	 * The reproducing tests known now: the verifier's own, made once, then each test-first arm's among `attempts`, taken
	 * once, one at a time so they are numbered in the order they came. A part the budget cut short is made again when
	 * `again` (the pick).
	 */
	private reproduction(
		ctx: VerifyContext,
		attempts: readonly FinishedAttempt[],
		again = false,
	): Promise<Reproduction> {
		const next = this.reproLine.then(async () => {
			if (!this.verifierTest || (again && !this.verifierTest.whole)) {
				this.verifierTest = await this.made((view) => verifierReproduction({ ...ctx, budget: view }));
			}
			for (const attempt of attempts) {
				const id = attempt.arm.id;
				const had = this.armTests.get(id);
				if (had && (had.whole || !again)) continue;
				if (had) this.armTests.delete(id);
				const before = this.combined();
				const made = await this.made((view) =>
					armReproduction({ ...ctx, budget: view }, attempt, before.tests.length + before.notes.length),
				);
				this.armTests.set(id, made);
			}
			return this.combined();
		});
		this.reproLine = next.catch(() => undefined);
		return next;
	}

	/** The verifier's test, then each arm's, in the order they were taken. */
	private combined(): Reproduction {
		const parts = [...(this.verifierTest ? [this.verifierTest] : []), ...this.armTests.values()];
		return {
			tests: parts.flatMap((part) => part.value.tests),
			notes: parts.flatMap((part) => part.value.notes),
		};
	}

	/** The requirements, written once from the request, one ask at a time; again at the pick when the budget cut them short. */
	private requirements(ctx: VerifyContext, again = false): Promise<Made<Requirements>> {
		const current = this.requirementsMade;
		const next = (async () => {
			const before = current ? await current.catch(() => undefined) : undefined;
			if (before && (before.whole || !again)) return before;
			return this.made((view) => listRequirements({ ...ctx, budget: view }));
		})();
		this.requirementsMade = next;
		return next;
	}

	/** `make` on a view of the budget, and whether nothing was refused for want of money. */
	private async made<T>(make: (view: VerifyBudget) => Promise<T>): Promise<Made<T>> {
		const view = this.budget.view();
		const value = await make(view);
		return { value, whole: view.refusals === 0 };
	}

	async pick(attempts: FinishedAttempt[], signal?: AbortSignal): Promise<PickResult> {
		for (const attempt of attempts) this.ended.set(attempt.arm.id, attempt);
		this.final = true;
		try {
			// The checks made while the arms worked are finished before the pick reads them.
			await Promise.allSettled([...this.early.values()]);
			const ctx = await this.context(signal ?? this.start.signal);
			return await this.pickWith(ctx, attempts);
		} finally {
			const dir = this.ownDir;
			if (dir) await rm(await dir, { recursive: true, force: true });
		}
	}

	private async pickWith(ctx: VerifyContext, attempts: FinishedAttempt[]): Promise<PickResult> {
		const { options, task, profile, budget } = this;
		const { rules, signal } = ctx;
		const log = ctx.log;
		const candidates = attempts.filter(isCandidate);
		if (candidates.length === 0) {
			const reason = reasonFor(attempts, [], { level: [], how: "none" }, []);
			log(`${task.id} ${reason}`);
			return {
				picked: null,
				checks: Object.fromEntries(attempts.map((attempt) => [attempt.arm.id, []])),
				repaired: false,
				reason,
				// What checks made while the arms worked spent, if any.
				costUsd: budget.spent,
			};
		}
		// The reproducing tests and the requirements come from the request alone, before any attempt is read (or, for an
		// arm's own test, as its arm ended); made again here only when the budget cut them short while the arms worked.
		const reproduction = await this.reproduction(ctx, attempts, true);
		for (const note of reproduction.notes) log(`${task.id} ${note}`);
		const requirements = await this.requirements(ctx, true);
		const suspect = new Map<string, string>();
		const verified = await mapLimit(candidates, options.concurrency ?? DEFAULT_CONCURRENCY, (attempt) =>
			this.verifiedAt(ctx, attempt, reproduction, requirements, suspect),
		);
		const reviewing = {
			bothRan: bothVendorsRan(attempts),
			reviewerFor: options.reviewerFor ?? vendorReviewers(ctx.call),
			// D-114: the reviewer is shown what the attempts are held to, as the piece's own job.
			requirements: requirements.value.ok ? requirements.value.value : [],
		};
		await addReviews(ctx, verified, reviewing);
		findSuspects(verified, reproduction.tests, suspect);

		const notes = [...reproduction.notes];
		if (ctx.machine.note && profile.runnable.ok) {
			notes.push(ctx.machine.note);
			log(`${task.id} ${ctx.machine.note}`);
		}
		let repaired: Verified | undefined;
		let repairUsd = 0;
		// What of it is in the cost of the repaired attempt that stands: a later try that did no better is not.
		let repairStoodUsd = 0;
		let repairTry: PickResult["repairTry"];
		let repairNote: RepairNote | undefined;
		// A second round only follows a first that stood and left a requirement not met: a named fault often takes two.
		// D-114: a round starts only for what `repairTriggers` names, in both rounds; never for a reviewer's verdict alone.
		for (let round = 0; round < MAX_REPAIR_ROUNDS && options.repair; round++) {
			const close = repairCandidate(verified, rules);
			if (!close) break;
			// The second round is for the attempt the first one repaired, never for another arm's.
			if (round > 0 && close !== repaired) break;
			// Room is kept for checking the repaired attempt again: its requirement check, its request check (D-115) and its
			// review, and its runs on the check machine at what one is expected to cost there.
			const runs =
				(ctx.machine.onePerRun ? projectGates(profile, ctx.commands).length : 1) + reproduction.tests.length;
			const recheck =
				3 * worstCallUsd(ctx.call.model, rules.diffChars + RECHECK_PROMPT_CHARS, RECHECK_MAX_TOKENS, 2) +
				runs * checkEstimateUsd(ctx);
			const refused = budget.refusal(recheck);
			if (refused) {
				notes.push(
					`${close.attempt.arm.id} was close, but got no repair try, as checking it again ${refused.replace(/^it /u, "")}.`,
				);
				break;
			}
			{
				const failures = repairTriggers(close);
				const id = close.attempt.arm.id;
				try {
					const next = await options.repair(close.attempt, failures, {
						budgetUsd: Math.max(0, budget.remaining() - recheck),
						...(signal ? { signal } : {}),
					});
					signal?.throwIfAborted();
					// What the repair spent counts against the task; it is the arm's when its result is handed over.
					const spentNow = Math.max(0, finiteUsd(next.costUsd) - finiteUsd(close.attempt.costUsd));
					repairUsd += spentNow;
					budget.spend(spentNow);
					const again = await checkAttempt(ctx, next, reproduction, requirements.value, suspect);
					await addReviews(ctx, [again], reviewing);
					// A repair in a copy leaves the first attempt as it was, so the better of the two stands.
					const stands = next.worktree === close.attempt.worktree || atLeastAsGood(again, close);
					if (stands) {
						verified[verified.indexOf(close)] = again;
						repaired = again;
						repairStoodUsd = repairUsd;
						// The repaired attempt may pass a test every attempt failed before, which then counts again.
						findSuspects(verified, reproduction.tests, suspect);
					}
					if (!stands && repairTry) {
						// A second try that did no better: the first repair still stands, and is still what is reported.
						notes.push(`${id} was then given a second try, which did no better, so its first repair stands.`);
						break;
					}
					repairTry = { armId: id, attempt: next, stands, costUsd: repairUsd };
					const before = failurePhrases(failures);
					const after = !stands
						? ", which did no better, so the attempt as it first finished stands"
						: standingOf(counted(again)).failures.length === 0
							? ", after which it fails no check"
							: "";
					repairNote = {
						id,
						before,
						after,
						sentence: `${id} ${before}, so it was given the failures and one more try${after}.`,
					};
					notes.push(repairNote.sentence);
					// Sent back again only for what a check cannot settle by itself: a requirement still not met, with why.
					if (!stands || repairTriggers(again).some(isHard)) break;
				} catch (error) {
					signal?.throwIfAborted();
					notes.push(
						`${close.attempt.arm.id} was given ${round === 0 ? "one repair try" : "a second repair try"}, which failed: ${error instanceof Error ? error.message : String(error)}.`,
					);
					break;
				}
			}
		}

		for (const [name, why] of suspect) notes.push(suspectSentence(name, why));
		const choice = await choose(ctx, verified);
		const picked = choice.picked;
		const placed: Placed = picked
			? await addTests(ctx, picked, reproduction.tests)
			: { inChange: new Map(), notes: [] };
		notes.push(...placed.notes);
		const handedOver = picked !== undefined && picked === repaired;
		const result: PickResult = {
			picked: picked ? picked.attempt.arm.id : null,
			checks: Object.fromEntries(
				attempts.map((attempt) => [
					attempt.arm.id,
					verified.find((entry) => entry.attempt.arm.id === attempt.arm.id)?.checks ?? [],
				]),
			),
			repaired: handedOver,
			reason: reasonFor(attempts, verified, choice, notes, repairNote),
			// The repair is in its attempt's cost when that attempt is handed over; otherwise it is part of what verifying
			// cost, whether it stood or not, so it is counted once and never lost.
			costUsd: budget.spent - (handedOver ? repairStoodUsd : 0),
			...(picked && handedOver ? { repairedAttempt: picked.attempt } : {}),
			...(reproduction.tests.length > 0
				? {
						reproducingTests: reproduction.tests.map((test) => {
							const why = suspect.get(reproducingTestName(test));
							const inChange = placed.inChange.get(test);
							return { ...test, ...(inChange ? { inChange } : {}), ...(why ? { suspect: why } : {}) };
						}),
					}
				: {}),
			...(repairTry ? { repairTry } : {}),
		};
		// E5: what the proof of the picked attempt (or, with none picked, the closest one) does not cover.
		const shown = picked ?? [...verified].sort((left, right) => byEvidence(left, right) || bySize(left, right))[0];
		if (shown) result.notVerified = notVerifiedOf(shown, profile, reproduction.tests);
		log(`${task.id} ${result.reason}`);
		return result;
	}

	/**
	 * One attempt as the pick reads it: checked as its arm ended, then run against the reproducing tests that came after
	 * and judged again on the requirements when they were written again; or checked now.
	 */
	private async verifiedAt(
		ctx: VerifyContext,
		attempt: FinishedAttempt,
		reproduction: Reproduction,
		requirements: Made<Requirements>,
		suspect: ReadonlyMap<string, string>,
	): Promise<Verified> {
		const early = await this.early.get(attempt.arm.id);
		if (!early || early.attempt.worktree !== attempt.worktree || early.attempt.diff !== attempt.diff) {
			return checkAttempt(ctx, attempt, reproduction, requirements.value, suspect);
		}
		const { verified } = early;
		const id = attempt.arm.id;
		const before = verified.checks.filter((check) => check.kind === "reproduce");
		const reproduce: VerifierCheck[] = [];
		for (const [index, test] of reproduction.tests.entries()) {
			const name = reproducingTestName(test);
			const had = early.tests.has(name) ? before.find((check) => check.name === name) : undefined;
			if (had) reproduce.push(had);
			else if (verified.head) {
				reproduce.push(await checkReproduction(ctx, test, verified.head, `${id}-repro${index + 1}`));
			} else {
				reproduce.push({
					name,
					kind: "reproduce",
					passed: null,
					detail: "not run: its change could not be made into a commit to check",
				});
			}
		}
		const project = verified.checks.filter((check) => check.kind === "project");
		const integrity = verified.checks.filter((check) => check.kind === "integrity");
		const judged =
			early.requirements === requirements
				? verified.checks.filter((check) => check.kind === "requirement")
				: await checkRequirements(ctx, requirements.value, verified.diff, project);
		// D-115: the request check was asked once as the arm ended, and reads the request, not the list.
		const request = verified.checks.filter((check) => check.kind === "request");
		return { ...verified, checks: [...reproduce, ...project, ...integrity, ...judged, ...request], suspect };
	}
}

/**
 * Whether an attempt is checked at all: it changed something, was not stopped before it finished, and did not fail.
 * Amended 29 Oct 2026: an arm that failed (a session given up as stuck among them) is never checked, so never picked or
 * proven, whatever its copy holds.
 */
function isCandidate(attempt: FinishedAttempt): boolean {
	return attempt.ending !== "superseded" && attempt.ending !== "failed" && changesSomething(attempt);
}

/** Whether an attempt changed anything but a harness's own notes and lock files. */
function changesSomething(attempt: FinishedAttempt): boolean {
	return stripNoise(attempt.diff).trim().length > 0;
}

/**
 * Every check on one attempt: its reproducing tests, its project checks and its requirements. Anything that goes wrong
 * past what each check records itself leaves the attempt with one check that did not run, saying what; only a stop
 * goes on.
 */
async function checkAttempt(
	ctx: VerifyContext,
	attempt: FinishedAttempt,
	reproduction: Reproduction,
	requirements: Requirements,
	suspect: ReadonlyMap<string, string>,
): Promise<Verified> {
	try {
		return await checkAttemptFully(ctx, attempt, reproduction, requirements, suspect);
	} catch (error) {
		ctx.signal?.throwIfAborted();
		return {
			attempt,
			checks: [
				{
					name: "the project's checks",
					kind: "project",
					passed: null,
					detail: `it could not be checked: ${error instanceof Error ? error.message : String(error)}`,
				},
			],
			diff: stripNoise(attempt.diff),
			lines: changedLines(stripNoise(attempt.diff)),
			suspect,
		};
	}
}

async function checkAttemptFully(
	ctx: VerifyContext,
	attempt: FinishedAttempt,
	reproduction: Reproduction,
	requirements: Requirements,
	suspect: ReadonlyMap<string, string>,
): Promise<Verified> {
	const id = attempt.arm.id;
	let head: string | undefined;
	let why = "";
	try {
		head = await snapshotCommit(attempt.worktree, attempt.baseCommit, `relay verify: ${id}`, [], ctx.signal);
		await ensureCommitIn(ctx.task.repoDir, attempt.worktree, head, ctx.signal);
	} catch (error) {
		ctx.signal?.throwIfAborted();
		head = undefined;
		why = `its change could not be made into a commit to check: ${error instanceof Error ? error.message : String(error)}`;
	}
	const project = await projectChecks(ctx, `${id}-checks`, head, why);
	const reproduce: VerifierCheck[] = [];
	for (const [index, test] of reproduction.tests.entries()) {
		reproduce.push(
			head
				? await checkReproduction(ctx, test, head, `${id}-repro${index + 1}`)
				: { name: reproducingTestName(test), kind: "reproduce", passed: null, detail: `not run: ${why}` },
		);
	}
	const integrity = await integrityOf(ctx, attempt, head);
	const diff = await diffForModels(ctx, attempt);
	const judged = await checkRequirements(ctx, requirements, diff, project);
	// D-115: the request check, once, on every attempt, whichever agent made it.
	// D-117: on Relay models, the helper asks it.
	const request = await requestCheck(ctx.helperCall ? { ...ctx, call: ctx.helperCall } : ctx, diff);
	return {
		attempt,
		checks: [...reproduce, ...project, integrity, ...judged, request],
		diff,
		lines: changedLines(stripNoise(attempt.diff)),
		...(head ? { head } : {}),
		suspect,
	};
}

/**
 * The test integrity check (E5): the whole change from the base commit to the commit its checks ran on, or the arm
 * runner's diff when it could not be made into one.
 */
async function integrityOf(
	ctx: VerifyContext,
	attempt: FinishedAttempt,
	head: string | undefined,
): Promise<VerifierCheck> {
	let diff = attempt.diff;
	if (head) {
		try {
			diff = await diffCommits(ctx.task.repoDir, attempt.baseCommit, head, ctx.signal);
		} catch {
			ctx.signal?.throwIfAborted();
		}
	}
	// D-113: what "existing" means is read from git, never guessed. A test file the change edits is read as it was at
	// the base (so an import over several lines is known as one), and looked for in the commit the run started from: one
	// that is not there was written by an earlier task of this run, and is the run's own to edit.
	const edited = diffFiles(diff)
		.filter((file) => !file.deleted && isTestPath(file.path))
		.map((file) => file.path);
	const baseText = new Map<string, string>();
	const ownTests = new Set<string>();
	const start = ctx.task.startCommit;
	for (const path of edited) {
		const before = await readAtCommit(ctx.task.repoDir, attempt.baseCommit, path, ctx.signal);
		if (before === undefined) continue;
		baseText.set(path, before);
		if (start && start !== attempt.baseCommit && (await missingAtCommit(ctx.task.repoDir, start, path, ctx.signal))) {
			ownTests.add(path);
		}
	}
	return integrityCheck(diff, { kind: ctx.profile.kind, request: ctx.task.request, ownTests, baseText });
}

/** Whether a Claude Code arm and a Codex arm both worked the task, so each is reviewed by the other's vendor (E5). */
function bothVendorsRan(attempts: readonly FinishedAttempt[]): boolean {
	return (
		attempts.some((attempt) => attempt.arm.harness === "claude-code") &&
		attempts.some((attempt) => attempt.arm.harness === "codex")
	);
}

/** The most phrases a proof lists as not verified. */
const MAX_NOT_VERIFIED = 8;

/**
 * What an attempt's proof does not cover (E5), one phrase each: a project check or reproducing test that did not run, a
 * bug no failing test was kept for, a reproducing test taken to be wrong, a requirement nobody could judge, a review
 * that did not happen, and what its reviewer said the checks cannot show.
 */
function notVerifiedOf(entry: Verified, profile: TaskProfile, tests: readonly ReproducingTest[]): string[] {
	const out: string[] = [];
	for (const check of entry.checks) {
		if (check.passed !== null) continue;
		const why = cut(check.detail.replace(/^not (run|judged|reviewed): /u, "").replace(/\s+/gu, " "), 160);
		if (check.kind === "requirement") {
			out.push(
				`${check.requirement ? `${check.requirement} ` : ""}"${check.name}" (${check.detail.startsWith("unsure") ? "unsure" : `not judged: ${why}`})`,
			);
		} else if (check.kind === "review") {
			out.push(`a review (${why})`);
		} else if (!entry.suspect.has(check.name)) {
			out.push(`${check.name} (did not run: ${why})`);
		}
	}
	const counting = tests.filter((test) => !entry.suspect.has(reproducingTestName(test)));
	if (profile.kind === "bug" && counting.length === 0) out.push("that the bug is gone: no failing test showed it");
	for (const name of entry.suspect.keys()) out.push(`${name}, taken to be wrong`);
	// Not what Relay itself ran and saw pass: the reviewer reads the change, not the runs (20 Nov 2026).
	out.push(...withoutPassedChecks(entry.unverified ?? [], entry.checks));
	// E6: tests the blueprint allows to fail, which the change was not held to (T22: "listed in the proof of every PR
	// that relies on them").
	for (const check of entry.checks) {
		if (check.allowed && check.allowed.length > 0) {
			out.push(
				`${allowedWords(check.allowed)} the blueprint allows to fail: ${check.allowed.slice(0, 3).join("; ")}${check.allowed.length > 3 ? ` and ${check.allowed.length - 3} more` : ""}`,
			);
		}
	}
	return [...new Set(out)].slice(0, MAX_NOT_VERIFIED);
}

/** "1 failed test", "3 failed tests". */
function allowedWords(tests: readonly string[]): string {
	return tests.length === 1 ? "1 failed test" : `${tests.length} failed tests`;
}

/** The profile's checks and the queue's gates, in that order, each once. */
export function projectGates(profile: TaskProfile, commands: QueueCommands): string[] {
	return [...new Set([...profile.runnable.checks, ...commands.gates].map((gate) => gate.trim()).filter(Boolean))];
}

/**
 * The project's checks on a clean copy of `head`, each once, in order; ones after the first that fails do not run. On a
 * machine where each command is a run of its own (the person's runner over ssh), each is its own run, `<label>1`, ...
 */
async function projectChecks(
	ctx: VerifyContext,
	label: string,
	head: string | undefined,
	why: string,
): Promise<VerifierCheck[]> {
	const { runnable } = ctx.profile;
	if (!runnable.ok) {
		return [
			{
				name: "the project's checks",
				kind: "project",
				passed: null,
				detail: `not run: they do not run in a clean machine${runnable.why ? ` (${runnable.why})` : ""}`,
			},
		];
	}
	const gates = projectGates(ctx.profile, ctx.commands);
	if (gates.length === 0) {
		return [{ name: "the project's checks", kind: "project", passed: null, detail: "the project names no checks" }];
	}
	const named = (gate: string) => `\`${gate}\``;
	if (!head)
		return gates.map((gate) => ({ name: named(gate), kind: "project", passed: null, detail: `not run: ${why}` }));
	const groups = ctx.machine.onePerRun ? gates.map((gate) => [gate]) : [gates];
	const checks: VerifierCheck[] = [];
	/** Why the checks still to come do not run, once one has failed or could not run. */
	let stop: string | undefined;
	for (const [number, group] of groups.entries()) {
		if (stop !== undefined) {
			const rest = stop;
			checks.push(
				...group.map(
					(gate): VerifierCheck => ({
						name: named(gate),
						kind: "project",
						passed: null,
						detail: `not run: ${rest}`,
					}),
				),
			);
			continue;
		}
		const run = await runClean(ctx, groups.length === 1 ? label : `${label}${number + 1}`, head, group);
		if (!run.ran) {
			checks.push(
				...group.map(
					(gate, index): VerifierCheck => ({
						name: named(gate),
						kind: "project",
						// A copy that cannot be prepared fails the first check, as the queue counts it; the rest do not run.
						passed: run.preparationFailed && index === 0 ? false : null,
						detail: run.preparationFailed && index > 0 ? `not run: ${run.why}` : run.why,
					}),
				),
			);
			stop = run.why;
			continue;
		}
		const place = placeOf(run.result);
		for (const gate of group) {
			const result = runOf(run.result, gate, group);
			if (!result) {
				checks.push({
					name: named(gate),
					kind: "project",
					passed: null,
					detail: "not run: a check before it failed",
				});
				stop ??= "a check before it failed";
				continue;
			}
			// E6: a gate whose every failed test the blueprint allows passes, and says which; a failed one says its tests.
			const passed = gatePassed(result);
			const allowed = result.allowed && result.allowed.length > 0 ? result.allowed : undefined;
			const failing = passed ? undefined : failingTestNames(result.output);
			const tests = runTestCounts(result.output);
			checks.push({
				name: named(gate),
				kind: "project",
				passed,
				detail: allowed
					? `passed in ${place}, but for ${allowedWords(allowed)} the blueprint allows to fail`
					: passed
						? `passed in ${place}`
						: `${ending(result)} in ${place}:\n${outputOf(result)}`,
				...(allowed ? { allowed: [...allowed] } : {}),
				...(failing ? { failing } : {}),
				...(tests ? { tests } : {}),
			});
			if (!passed) stop ??= "a check before it failed";
		}
	}
	return checks;
}

/**
 * Each attempt's review check, from one cross-review of them all; by the other vendor's model for Claude Code's and
 * Codex's changes when both worked the task (E5).
 */
async function addReviews(
	ctx: VerifyContext,
	verified: Verified[],
	options: { bothRan: boolean; reviewerFor: ReviewerFor; requirements?: readonly string[] },
): Promise<void> {
	const reviews = await crossReview(
		ctx,
		verified.map((entry) => ({
			armId: entry.attempt.arm.id,
			diff: entry.diff,
			harness: entry.attempt.arm.harness,
			...(entry.attempt.model ? { model: entry.attempt.model } : {}),
		})),
		options,
	);
	for (const entry of verified) {
		const review = reviews.get(entry.attempt.arm.id);
		if (review) {
			entry.checks.push(review.check);
			entry.unverified = review.unverified;
		}
	}
}

/**
 * An attempt's change as the requirement checks and the review read it: the request check's diff of its worktree (the
 * code first, then docs, then tests, lock files out), without a harness's own notes, cut to relay.arch's
 * `verify.diffChars`. The diff the arm runner recorded stands in when the worktree cannot be read.
 */
async function diffForModels(ctx: VerifyContext, attempt: FinishedAttempt): Promise<string> {
	let diff: string;
	try {
		diff = await describeTaskDiff(attempt.worktree, attempt.baseCommit, Number.MAX_SAFE_INTEGER, ctx.signal);
	} catch {
		ctx.signal?.throwIfAborted();
		diff = attempt.diff;
	}
	const kept = stripNoise(diff);
	const max = ctx.rules.diffChars;
	return kept.length > max
		? `${kept.slice(0, max)}\n[${kept.length - max} more characters of the diff are left out]`
		: kept;
}

/** A diff without the files that say nothing about the work: a harness's own notes and lock files. */
export function stripNoise(diff: string): string {
	return diff
		.split(/(?=^diff --git )/mu)
		.filter((part) => {
			// A part whose header cannot be read is kept: only a file known to be noise is left out.
			const path = diffPath(part);
			return path === undefined ? part.trim().length > 0 : !isNoisePath(path);
		})
		.join("");
}

/**
 * The proven rule: every project check and reproducing test of these ran and passed, and there was at least one. Pass
 * the checks that count (a reproducing test taken to be wrong left out). The router's record says it of every arm
 * (D-101's amendment of 25 Oct 2026, round 3).
 */
export function provenBy(checks: readonly VerifierCheck[]): boolean {
	const hard = checks.filter(isHard);
	// E5: the integrity check counts as a project check, but proves nothing alone: one project check or test must run.
	return hard.some((check) => check.kind !== "integrity") && hard.every((check) => check.passed === true);
}

/** A check that must pass for an attempt to be proven: a project check, a reproducing test or test integrity (E5). */
function isHard(check: VerifierCheck): boolean {
	return check.kind === "project" || check.kind === "reproduce" || check.kind === "integrity";
}

function standingOf(checks: readonly VerifierCheck[]): Standing {
	const hard = checks.filter(isHard);
	const soft = checks.filter(
		(check) => check.kind === "requirement" || check.kind === "review" || check.kind === "request",
	);
	return {
		proven: provenBy(checks),
		complete: soft.every((check) => check.passed !== false),
		// The integrity check passes for every attempt that leaves the tests alone, so it shows nothing was checked.
		passed: checks.filter((check) => check.passed === true && check.kind !== "integrity").length,
		hardFailed: hard.some((check) => check.passed === false),
		failures: [...hard, ...soft].filter((check) => check.passed === false),
	};
}

/** The checks that count for an attempt: every one but a reproducing test taken to be wrong itself. */
function counted(entry: { checks: readonly VerifierCheck[]; suspect: ReadonlyMap<string, string> }): VerifierCheck[] {
	return entry.checks.filter((check) => check.kind !== "reproduce" || !entry.suspect.has(check.name));
}

/**
 * Whether an attempt may be handed over: no project check or reproducing test failed, and it is proven, or meets every
 * requirement and review with at least one check passed. An attempt nothing could check is never handed over.
 */
function pickable(entry: Verified): boolean {
	const standing = standingOf(counted(entry));
	return !standing.hardFailed && (standing.proven || (standing.complete && standing.passed > 0));
}

/** Proven first, then complete, then the most checks passed. */
function byEvidence(left: Verified, right: Verified): number {
	const a = standingOf(counted(left));
	const b = standingOf(counted(right));
	return Number(b.proven) - Number(a.proven) || Number(b.complete) - Number(a.complete) || b.passed - a.passed;
}

/**
 * Whether a repaired attempt did at least as well as the attempt as it first finished: it may be handed over when that
 * one may, and it is no worse on the evidence and fails no more checks.
 */
function atLeastAsGood(next: Verified, first: Verified): boolean {
	// D-114: the try was sent back with what Relay's own checks found, never the reviewer's verdict, so it is held to
	// those: a reviewer who reads the second version differently does not undo a repair that fixed what it was sent for.
	const a = withoutReview(next);
	const b = withoutReview(first);
	if (pickable(a) !== pickable(b)) return pickable(a);
	return byEvidence(a, b) <= 0 && standingOf(counted(a)).failures.length <= standingOf(counted(b)).failures.length;
}

/** An attempt as its own checks alone leave it: its review left out. */
function withoutReview(entry: Verified): Verified {
	return { ...entry, checks: entry.checks.filter((check) => check.kind !== "review") };
}

/**
 * What may send an attempt back (D-114, 17 Nov 2026): a check Relay ran itself that failed (a project check, a
 * reproducing test, test integrity), or a requirement marked "not met" with a specific reason. Never a reviewer's
 * verdict: in the 12-task benchmark it started 37 of 40 repairs, and in 23 of the 40 the try did no better. Its notes
 * stay on the attempt's checks, in the pick's reason and in the proof.
 */
export function repairTriggers(entry: {
	checks: readonly VerifierCheck[];
	suspect: ReadonlyMap<string, string>;
}): VerifierCheck[] {
	return standingOf(counted(entry)).failures.filter(triggersRepair);
}

/**
 * How many failures an attempt has for relay.arch's `verify.repairMaxFailures` (D-115). The request check and the
 * requirement checks are two readings of the same thing, the request against the change, and name the same fault more
 * often than not: a failed request check beside a requirement already marked not met is not counted a second time. Both
 * are still sent back.
 */
function failuresForLimit(triggers: readonly VerifierCheck[]): number {
	const unmet = triggers.filter((check) => check.kind === "requirement").length;
	const request = triggers.some((check) => check.kind === "request") ? 1 : 0;
	return triggers.filter(isHard).length + Math.max(unmet, request);
}

/** Whether one failed check may send its attempt back. */
function triggersRepair(check: VerifierCheck): boolean {
	if (isHard(check)) return true;
	// D-115: each detail the request check names comes with what the change does instead.
	if (check.kind === "request") return (check.unmet ?? []).length > 0;
	return check.kind === "requirement" && hasReason(check.detail);
}

/** Whether a "not met" verdict says what is wrong: its evidence, in more than a word. */
function hasReason(detail: string): boolean {
	const reason = detail.replace(/^not met:?\s*/iu, "").trim();
	return reason.length > 0 && !/^no evidence given\.?$/iu.test(reason);
}

/**
 * The reproducing tests to take as wrong themselves (D-99, amended 25 Oct 2026, and again 29 Oct 2026): every attempt
 * failed one, while at least two attempts, made apart, each passed every project check and met every requirement
 * written from the request. One such attempt is no evidence against the test: that it fails a test confirmed to fail on
 * the base for the bug is what a wrong fix looks like, so with one arm the test always stands as a gate. `suspect` is
 * filled with each one's name and why; a test that is not that any more is taken out.
 */
function findSuspects(
	verified: readonly Verified[],
	tests: readonly ReproducingTest[],
	suspect: Map<string, string>,
): void {
	suspect.clear();
	if (verified.length < 2) return;
	const sound = verified.filter((entry) => {
		const project = entry.checks.filter((check) => check.kind === "project");
		const requirements = entry.checks.filter((check) => check.kind === "requirement");
		return (
			project.length > 0 &&
			project.every((check) => check.passed === true) &&
			requirements.length > 0 &&
			requirements.every((check) => check.passed === true)
		);
	});
	if (sound.length < 2) return;
	for (const test of tests) {
		const name = reproducingTestName(test);
		const failedEverywhere = verified.every((entry) =>
			entry.checks.some((check) => check.kind === "reproduce" && check.name === name && check.passed === false),
		);
		if (!failedEverywhere) continue;
		const project = sound[0]?.checks.filter((check) => check.kind === "project").map((check) => check.name) ?? [];
		suspect.set(
			name,
			`every attempt fails it, while ${andList(sound.map((entry) => entry.attempt.arm.id))} each pass ${andList(project)} and meet every requirement written from the request`,
		);
	}
}

function suspectSentence(name: string, why: string): string {
	return `${capitalized(name)} is taken to be wrong itself: ${why}. It decides nothing, and is not added to the change.`;
}

/** How many times an attempt that is close may be sent back with what failed. */
const MAX_REPAIR_ROUNDS = 2;

/** The smaller change, then the cheaper attempt. */
function bySize(left: Verified, right: Verified): number {
	return left.lines - right.lines || left.attempt.costUsd - right.attempt.costUsd;
}

/**
 * The attempt that gets a repair try: none when one that may be handed over has nothing that may send it back
 * (`repairTriggers`, D-114), else the best with few such failures, at least one, and at least one check passed.
 */
function repairCandidate(verified: readonly Verified[], rules: RelayArchVerify): Verified | undefined {
	if (verified.some((entry) => pickable(entry) && repairTriggers(entry).length === 0)) return undefined;
	return verified
		.filter((entry) => {
			const triggers = repairTriggers(entry);
			return (
				triggers.length > 0 &&
				failuresForLimit(triggers) <= rules.repairMaxFailures &&
				standingOf(counted(entry)).passed > 0
			);
		})
		.sort((left, right) => byEvidence(left, right) || bySize(left, right))[0];
}

/** How the pick was made. */
interface Choice {
	picked?: Verified;
	/** The other attempts that stood level with the picked one. */
	level: Verified[];
	how: "alone" | "picker" | "size" | "none";
	/** The blind picker's reason, or why it could not choose. */
	because?: string;
}

async function choose(ctx: VerifyContext, verified: readonly Verified[]): Promise<Choice> {
	const ranked = verified.filter(pickable).sort((left, right) => byEvidence(left, right) || bySize(left, right));
	const best = ranked[0];
	if (!best) return { level: [], how: "none" };
	// One letter each: the picker is shown at most as many attempts as there are letters.
	const level = ranked.filter((entry) => byEvidence(entry, best) === 0).slice(0, LETTERS.length);
	if (level.length === 1) return { picked: best, level: [], how: "alone" };
	const order = showOrder(`${ctx.task.id}|pick|${level.map((entry) => entry.attempt.arm.id).join(",")}`, level.length);
	const asked = await ask(
		ctx,
		PICK_SYSTEM_PROMPT,
		pickerInput(ctx.task.request, level.map(evidenceOf), order),
		PICK_MAX_TOKENS,
		(value) => checkPick(value, level.length),
	);
	if (asked.ok) {
		const picked = level[order[asked.value.shown] ?? -1];
		if (picked) {
			return {
				picked,
				level: level.filter((entry) => entry !== picked),
				how: "picker",
				because: asked.value.reason,
			};
		}
	}
	return {
		picked: best,
		level: level.filter((entry) => entry !== best),
		how: "size",
		because: asked.ok ? "its answer named no attempt" : asked.why,
	};
}

/**
 * What the blind picker is shown of one attempt (D-99): the results of the checks run on a clean copy of it, its
 * change and the actions it took. Never the arm, its harness, its model or anything it said about its own work, nor the
 * model-judged checks.
 */
function evidenceOf(entry: Verified): string {
	let test = 0;
	const checks = counted(entry)
		// Every attempt the picker sees passed test integrity, so it tells them nothing apart.
		.filter((check) => (check.kind === "project" || check.kind === "reproduce") && check.passed !== null)
		.map((check) => {
			const name = check.kind === "reproduce" ? `a test that fails on the base commit (${++test})` : check.name;
			return `${name}: ${check.passed ? "passed" : "failed"}`;
		});
	const half = Math.floor(ATTEMPT_BUDGET_CHARS / 2);
	return [
		`The checks run on a clean copy of the result: ${checks.join(", ") || "none ran"}.`,
		`The change:\n\n${patchEvidence(entry.attempt.diff, half)}`,
		`The actions it took:\n\n${workLog(neutralSteps(entry.attempt.steps), half)}`,
	].join("\n\n");
}

/** What the one repair try's sentence says, so the reason says an attempt's failures once. */
interface RepairNote {
	id: string;
	/** What it failed before the try, as `failurePhrases` says it. */
	before: string;
	/** How the try went, after "one more try". */
	after: string;
	sentence: string;
}

/** An arm as its label names it: the model it actually ran on, when it said (amended 29 Oct 2026). */
function ranArm(attempt: FinishedAttempt): FinishedAttempt["arm"] {
	return attempt.model ? { ...attempt.arm, model: attempt.model } : attempt.arm;
}

/** The pull request's reason, in plain words. */
function reasonFor(
	attempts: readonly FinishedAttempt[],
	verified: readonly Verified[],
	choice: Choice,
	notes: readonly string[],
	repair?: RepairNote,
): string {
	const sentences: string[] = [];
	/** The repair's own sentence, when the attempt's sentence says it instead (amended 29 Oct 2026). */
	let merged: string | undefined;
	const picked = choice.picked;
	if (picked) {
		sentences.push(`${armLabel(ranArm(picked.attempt))} is picked: ${standingWords(counted(picked))}.`);
		const level = choice.level.map((entry) => entry.attempt.arm.id);
		if (choice.how === "picker" && level.length > 0) {
			sentences.push(
				`${andList(level)} stood level with it on the checks; shown only what each attempt did and its result, never which harness made it, the blind picker chose ${picked.attempt.arm.id}: ${choice.because}`,
			);
		} else if (choice.how === "size" && level.length > 0) {
			sentences.push(
				`${andList(level)} stood level with it on the checks, and the blind picker could not choose (${choice.because}), so the smaller change was taken.`,
			);
		}
	} else {
		sentences.push("No attempt is good enough to hand over.");
	}
	for (const entry of verified) {
		if (entry === picked || choice.level.includes(entry)) continue;
		const standing = standingOf(counted(entry));
		const id = entry.attempt.arm.id;
		const failures = standing.failures.length > 0 ? failurePhrases(standing.failures) : undefined;
		if (failures !== undefined && repair?.id === id && repair.before === failures) {
			// The same failures after the one more try as before it: said once, with the try.
			merged = repair.sentence;
			sentences.push(`${id} ${failures}, even after it was given the failures and one more try${repair.after}.`);
			continue;
		}
		sentences.push(
			failures !== undefined
				? `${id} ${failures}.`
				: standing.proven
					? `${id} passes fewer of the checks.`
					: `${id} could not be proven, as ${unprovenWords(counted(entry))}.`,
		);
	}
	for (const attempt of attempts) {
		if (verified.some((entry) => entry.attempt.arm.id === attempt.arm.id)) continue;
		if (attempt.ending === "superseded") {
			// Round 3: stopped while it worked, once another attempt was proven; never checked.
			sentences.push(
				`${attempt.arm.id} was ${cut((attempt.error ?? "stopped before it finished").replace(/^it was /u, "").replace(/\s+/gu, " "), 200)}.`,
			);
			continue;
		}
		const why = attempt.error ? cut(attempt.error.replace(/\s+/gu, " "), 200) : undefined;
		if (attempt.ending === "failed" && changesSomething(attempt)) {
			// Amended 29 Oct 2026: its copy holds a change, but an arm that failed is never checked or handed over.
			sentences.push(
				`${attempt.arm.id} failed${why ? ` (${why})` : ""}, so its change is not checked or handed over.`,
			);
			continue;
		}
		sentences.push(`${attempt.arm.id} changed nothing${why ? ` (${why})` : ""}.`);
	}
	sentences.push(...notes.filter((note) => note !== merged));
	return sentences.join(" ");
}

/** What the picked attempt passed, in a clause. */
function standingWords(checks: readonly VerifierCheck[]): string {
	const parts: string[] = [];
	// The integrity check is no command run on a clean copy: it is said by the proof, not in this clause.
	const hard = checks.filter((check) => isHard(check) && check.kind !== "integrity");
	const passedHard = hard.filter((check) => check.passed === true);
	const project = passedHard.filter((check) => check.kind === "project").map((check) => check.name);
	const tests = passedHard.filter((check) => check.kind === "reproduce").map((check) => check.name);
	const passes = [
		...(project.length > 0 ? [andList(project)] : []),
		...(tests.length > 0
			? [`${andList(tests)}, which ${tests.length === 1 ? "fails" : "fail"} on the base commit`]
			: []),
	].join(", and ");
	if (passedHard.length > 0 && passedHard.length === hard.length) {
		parts.push(`on a clean copy it passes ${passes}`);
	} else if (passedHard.length > 0) {
		parts.push(`on a clean copy it passes ${passes}, but ${unprovenWords(checks)}`);
	} else {
		parts.push(`it could not be proven, as ${unprovenWords(checks)}`);
	}
	const requirements = checks.filter((check) => check.kind === "requirement");
	const met = requirements.filter((check) => check.passed === true).length;
	const unmet = requirements.filter((check) => check.passed === false);
	if (requirements.length > 0 && requirements.every((check) => check.passed === null)) {
		parts.push(`its requirements were not judged (${cut(requirements[0]?.detail ?? "", 200)})`);
	} else if (requirements.length > 0) {
		parts.push(
			unmet.length > 0
				? `it meets ${met} of ${requirements.length} requirements and not ${andList(unmet.map(checkPhrase))}`
				: met === requirements.length
					? `it meets ${requirements.length === 1 ? "the requirement" : requirements.length === 2 ? "both requirements" : `all ${requirements.length} requirements`} written from the request`
					: `it meets ${met} of ${requirements.length} requirements written from the request, and the rest are unsure`,
		);
	}
	const request = checks.find((check) => check.kind === "request");
	if (request?.passed === false) {
		const details = request.unmet ?? [];
		parts.push(
			`the request check found ${details.length === 1 ? "a detail" : `${details.length} details`} of the request not met (${cut(
				details.map((entry) => `"${entry.requirement}": ${entry.problem}`).join("; "),
				300,
			)})`,
		);
	}
	const review = checks.find((check) => check.kind === "review");
	if (review?.passed === true) parts.push("and a reviewer who was not told which harness made it would merge it");
	else if (review?.passed === false)
		parts.push(`but a reviewer would not merge it as it is (${cut(review.detail, 300)})`);
	return parts.join("; ");
}

/** Why an attempt is not proven: its first check that did not run. */
function unprovenWords(checks: readonly VerifierCheck[]): string {
	const missing = checks.find(
		(check) => (check.kind === "project" || check.kind === "reproduce") && check.passed === null,
	);
	if (missing) return `${checkPhrase(missing)} did not run (${cut(missing.detail.replace(/^not run: /u, ""), 300)})`;
	return "no project check or reproducing test ran";
}

/** "fails `npm test` and does not meet "…"". */
function failurePhrases(failures: readonly VerifierCheck[]): string {
	return andList(
		failures.map((check) => {
			switch (check.kind) {
				case "requirement":
					return `does not meet ${checkPhrase(check)}`;
				case "review":
					return "would not be merged by the reviewer as it is";
				case "request": {
					const unmet = check.unmet ?? [];
					return `leaves ${unmet.length === 1 ? "a detail" : `${unmet.length} details`} of the request unmet (${cut(
						unmet.map((entry) => `"${entry.requirement}": ${entry.problem}`).join("; "),
						300,
					)})`;
				}
				case "integrity":
					return `weakens the existing tests (${cut(check.detail.replace(/^[^:]*: it /u, ""), 200)})`;
				default:
					return `fails ${check.name}`;
			}
		}),
	);
}

/** Where each reproducing test is in the change handed over, and what is said about the ones that are not. */
interface Placed {
	inChange: Map<ReproducingTest, "added" | "present">;
	notes: string[];
}

/**
 * The reproducing tests in the picked attempt's change (D-99, amended 25 Oct 2026). A test the picked attempt passes
 * is added to the change handed over when the attempt has no file at its paths, the blueprint's scope lets a task change
 * them, and the project's checks pass on a clean copy with it in; one whose files the attempt already has as they are
 * is there already. A test taken to be wrong, or one the attempt did not pass, is not added, and nothing is replaced.
 */
async function addTests(ctx: VerifyContext, picked: Verified, tests: readonly ReproducingTest[]): Promise<Placed> {
	const placed: Placed = { inChange: new Map(), notes: [] };
	const id = picked.attempt.arm.id;
	const head = picked.head;
	const adding: ReproducingTest[] = [];
	for (const test of tests) {
		const name = reproducingTestName(test);
		if (picked.suspect.has(name)) continue;
		const check = picked.checks.find((entry) => entry.kind === "reproduce" && entry.name === name);
		if (!head || check?.passed !== true) {
			placed.notes.push(`${capitalized(name)} is not added to ${id}'s change, as it did not pass there.`);
			continue;
		}
		const theirs = await Promise.all(
			test.files.map((file) => readAtCommit(ctx.task.repoDir, head, file.path, ctx.signal)),
		);
		const own = test.files.find((file, index) => {
			const content = theirs[index];
			return content !== undefined && !sameText(content, file.content);
		});
		if (own) {
			placed.notes.push(
				`${capitalized(name)} is not added to ${id}'s change, as ${id} has a file of its own at ${own.path}.`,
			);
			continue;
		}
		if (theirs.every((content) => content !== undefined)) {
			placed.inChange.set(test, "present");
			continue;
		}
		const outside = checkScope(
			test.files.map((file) => file.path),
			ctx.commands.scope ?? { allow: [...DEFAULT_SCOPE_ALLOW], deny: [...DEFAULT_SCOPE_DENY] },
		);
		if (outside.length > 0) {
			placed.notes.push(
				`${capitalized(name)} is not added to ${id}'s change, as the blueprint's scope does not let a task change ${andList(outside.map((violation) => violation.path))}.`,
			);
			continue;
		}
		// The task's commit is made from its files as git sees them: a path the repository ignores would never be in it.
		const ignored = await ignoredPaths(
			picked.attempt.worktree,
			test.files.map((file) => file.path),
			ctx.signal,
		);
		if (ignored.length > 0) {
			placed.notes.push(
				`${capitalized(name)} is not added to ${id}'s change, as the repository ignores ${andList(ignored)}.`,
			);
			continue;
		}
		adding.push(test);
	}
	if (!head || adding.length === 0) return placed;
	const names = andList(adding.map((test) => reproducingTestName(test)));
	const Names = capitalized(names);
	// The change handed over must still pass the project's checks with the tests in it.
	const gates = projectGates(ctx.profile, ctx.commands);
	let failed: string | undefined;
	if (gates.length > 0) {
		let commit: string | undefined;
		try {
			commit = await overlayCommit(
				ctx.task.repoDir,
				head,
				`relay verify: ${id} with ${names}`,
				adding.flatMap((test) => test.files),
				ctx.signal,
			);
		} catch (error) {
			ctx.signal?.throwIfAborted();
			failed = `${adding.length === 1 ? "it" : "they"} could not be laid into the change: ${error instanceof Error ? error.message : String(error)}`;
		}
		if (commit) {
			const checks = await projectChecks(ctx, `${id}-with-tests`, commit, "");
			const failure = checks.find((check) => check.passed !== true);
			if (failure) {
				failed =
					failure.passed === false
						? `${failure.name} fails with ${adding.length === 1 ? "it" : "them"} in`
						: `${failure.name} could not be run with ${adding.length === 1 ? "it" : "them"} in (${cut(failure.detail.replace(/^not run: /u, ""), 200)})`;
			}
		}
	}
	if (failed) {
		placed.notes.push(`${Names} ${adding.length === 1 ? "is" : "are"} not added to ${id}'s change, as ${failed}.`);
		return placed;
	}
	for (const test of adding) placed.inChange.set(test, "added");
	placed.notes.push(
		`${Names} ${adding.length === 1 ? "is" : "are"} added to ${id}'s change${gates.length > 0 ? `, and the project's checks pass with ${adding.length === 1 ? "it" : "them"} in` : ""}.`,
	);
	return placed;
}

/** Whether two files hold the same text, whatever their line endings and trailing space. */
function sameText(left: string, right: string): boolean {
	const plain = (text: string) => text.replace(/\r\n/gu, "\n").trimEnd();
	return plain(left) === plain(right);
}

function capitalized(text: string): string {
	return `${text.charAt(0).toUpperCase()}${text.slice(1)}`;
}

function finiteUsd(value: number): number {
	return Number.isFinite(value) && value > 0 ? value : 0;
}

/** `run` over `items`, at most `limit` at once, results in order. */
async function mapLimit<T, R>(items: readonly T[], limit: number, run: (item: T) => Promise<R>): Promise<R[]> {
	const results: R[] = new Array(items.length);
	let next = 0;
	const worker = async () => {
		while (next < items.length) {
			const index = next++;
			results[index] = await run(items[index] as T);
		}
	};
	// Every worker ends before the first failure is passed on, so nothing still runs when the caller cleans up.
	const settled = await Promise.allSettled(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
	const failed = settled.find((outcome): outcome is PromiseRejectedResult => outcome.status === "rejected");
	if (failed) throw failed.reason;
	return results;
}
