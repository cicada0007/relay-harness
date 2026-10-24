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
 * 6. Pick. Only an attempt that fails none of its project checks and reproducing tests, and is proven or meets every
 *    requirement and review with at least one check passed, may be handed over. Among those: proven first, then complete, then the most checks passed.
 *    Attempts still level are shown to the blind picker (`pick.ts`), which sees only what each did and its result; when
 *    it cannot choose, the smallest change wins, then the cheapest.
 *
 * Every model call goes through Relay's own model layer on the tier relay.arch names (strong), and every call and check
 * machine counts against what the task's budget leaves after its arms; a check that does not fit is recorded as not
 * run, with why (`budget.ts`). Behind `RELAY_META_VERIFY` (`switch.ts`): off, the arm runner's stand-in picks.
 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { andList, type CheckRunner, commandSucceeded, LocalCheckRunner, type QueueCommands } from "@relay/supervisor";
import { RELAY_ARCH } from "../../arch/relay-arch.generated.js";
import type { RelayArchVerify } from "../../arch/schema.js";
import type { DeciderCall } from "../../queue/decider.js";
import { describeTaskDiff } from "../../queue/request-check.js";
import type { FinishedAttempt, MetaTask, PickResult, TaskProfile, VerifierCheck, Verify } from "../types.js";
import { VerifyBudget, worstCallUsd } from "./budget.js";
import { ask, cut, type VerifyContext } from "./context.js";
import { changedLines, diffPath, ensureCommitIn, snapshotCommit } from "./git.js";
import { ending, outputOf, placeOf, runClean, runOf } from "./machine.js";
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
import { checkReproduction, prepareReproduction, type Reproduction, reproducingTestName } from "./reproduce.js";
import { checkRequirements, listRequirements, type Requirements } from "./requirements.js";
import { crossReview } from "./review.js";
import { metaVerifyEnabled, verifyRules } from "./switch.js";
import { armLabel, checkPhrase } from "./words.js";

/**
 * Sends a close attempt back to its arm once, with the checks it failed, and resolves to the attempt as the arm left it
 * then (D-98 supplies it). Its `costUsd` is the attempt's whole cost, the first run and the repair together, and it may
 * spend at most `budgetUsd` more. It should work in a copy of the attempt's worktree and leave the first one as it was:
 * then, when the repair does no better, the attempt as it first finished still stands. A repair made in the same
 * worktree is always the one that stands, since the first result is gone.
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
	 * The check machine: the queue's clean checkout or its E2B sandbox runner (D-50, D-89). Without one, a clean checkout
	 * of each commit beside the repository. Never the person's own runner (D-69): it reports one run for every command,
	 * and a GitHub Actions runner pushes the branch it checks.
	 */
	runner?: CheckRunner;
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
	return (task, profile, attempts, signal) => verifyAttempts(options, task, profile, attempts, signal);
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

async function verifyAttempts(
	options: VerifyOptions,
	task: MetaTask,
	profile: TaskProfile,
	attempts: FinishedAttempt[],
	signal?: AbortSignal,
): Promise<PickResult> {
	const rules = options.rules ?? verifyRules();
	const armsSpent = attempts.reduce(
		(sum, attempt) => sum + (Number.isFinite(attempt.costUsd) ? attempt.costUsd : 0),
		0,
	);
	const budget = new VerifyBudget(task.budgetUsd - armsSpent);
	const ownDir = options.runner || options.worktreesDir ? undefined : await mkdtemp(join(tmpdir(), "relay-verify-"));
	const runner =
		options.runner ??
		new LocalCheckRunner({ repo: task.repoDir, worktreesDir: options.worktreesDir ?? (ownDir as string) });
	const log = options.log ?? (() => {});
	const ctx: VerifyContext = {
		task,
		profile,
		call: { ...options.call, ...(signal ? { signal } : {}) },
		runner,
		commands: options.commands ?? EMPTY_COMMANDS,
		rules,
		budget,
		timeoutMs: options.timeoutMs ?? RELAY_ARCH.checks.gateTimeoutMinutes * 60_000,
		...(signal ? { signal } : {}),
		log,
	};
	try {
		const candidates = attempts.filter(changesSomething);
		if (candidates.length === 0) {
			const reason = reasonFor(attempts, [], { level: [], how: "none" }, []);
			log(`${task.id} ${reason}`);
			return {
				picked: null,
				checks: Object.fromEntries(attempts.map((attempt) => [attempt.arm.id, []])),
				repaired: false,
				reason,
				costUsd: 0,
			};
		}
		// The reproducing test and the requirements come from the request alone, before any attempt is read.
		const reproduction = await prepareReproduction(ctx, attempts);
		for (const note of reproduction.notes) log(`${task.id} ${note}`);
		const requirements = await listRequirements(ctx);
		const verified = await mapLimit(candidates, options.concurrency ?? DEFAULT_CONCURRENCY, (attempt) =>
			checkAttempt(ctx, attempt, reproduction, requirements),
		);
		await addReviews(ctx, verified);

		const notes = [...reproduction.notes];
		let repaired: Verified | undefined;
		let repairUsd = 0;
		const close = repairCandidate(verified, rules);
		if (close && options.repair) {
			// Room is kept for checking the repaired attempt again: its requirement check and its review.
			const recheck =
				2 * worstCallUsd(ctx.call.model, rules.diffChars + RECHECK_PROMPT_CHARS, RECHECK_MAX_TOKENS, 2);
			const refused = budget.refusal(recheck);
			if (refused) {
				notes.push(
					`${close.attempt.arm.id} was close, but got no repair try, as checking it again ${refused.replace(/^it /u, "")}.`,
				);
			} else {
				const failures = standingOf(close.checks).failures;
				const id = close.attempt.arm.id;
				try {
					const next = await options.repair(close.attempt, failures, {
						budgetUsd: Math.max(0, budget.remaining() - recheck),
						...(signal ? { signal } : {}),
					});
					signal?.throwIfAborted();
					// What the repair spent is the arm's (it is in the repaired attempt's cost), and counts against the task.
					repairUsd = Math.max(0, next.costUsd - close.attempt.costUsd);
					budget.spend(repairUsd);
					const again = await checkAttempt(ctx, next, reproduction, requirements);
					await addReviews(ctx, [again]);
					const better = !pickable(close) || (pickable(again) && byEvidence(again, close) <= 0);
					const stands = next.worktree === close.attempt.worktree || better;
					if (stands) {
						verified[verified.indexOf(close)] = again;
						repaired = again;
					}
					notes.push(
						`${id} ${failurePhrases(failures)}, so it was given the failures and one more try${
							!stands
								? ", which did no better, so the attempt as it first finished stands"
								: standingOf(again.checks).failures.length === 0
									? ", after which it fails no check"
									: ""
						}.`,
					);
				} catch (error) {
					signal?.throwIfAborted();
					notes.push(
						`${close.attempt.arm.id} was given one repair try, which failed: ${error instanceof Error ? error.message : String(error)}.`,
					);
				}
			}
		}

		const choice = await choose(ctx, verified);
		const picked = choice.picked;
		const result: PickResult = {
			picked: picked ? picked.attempt.arm.id : null,
			checks: Object.fromEntries(
				attempts.map((attempt) => [
					attempt.arm.id,
					verified.find((entry) => entry.attempt.arm.id === attempt.arm.id)?.checks ?? [],
				]),
			),
			repaired: picked !== undefined && picked === repaired,
			reason: reasonFor(attempts, verified, choice, notes),
			// A repair that stands is in its attempt's cost; one that did not stand is part of what verifying cost.
			costUsd: budget.spent - (repaired ? repairUsd : 0),
			...(picked && picked === repaired ? { repairedAttempt: picked.attempt } : {}),
			...(reproduction.tests.length > 0 ? { reproducingTests: reproduction.tests } : {}),
		};
		log(`${task.id} ${result.reason}`);
		return result;
	} finally {
		if (ownDir) await rm(ownDir, { recursive: true, force: true });
	}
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
): Promise<Verified> {
	try {
		return await checkAttemptFully(ctx, attempt, reproduction, requirements);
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
		};
	}
}

async function checkAttemptFully(
	ctx: VerifyContext,
	attempt: FinishedAttempt,
	reproduction: Reproduction,
	requirements: Requirements,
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
	const project = await projectChecks(ctx, id, head, why);
	const reproduce: VerifierCheck[] = [];
	for (const [index, test] of reproduction.tests.entries()) {
		reproduce.push(
			head
				? await checkReproduction(ctx, test, head, `${id}-repro${index + 1}`)
				: { name: reproducingTestName(test), kind: "reproduce", passed: null, detail: `not run: ${why}` },
		);
	}
	const diff = await diffForModels(ctx, attempt);
	const judged = await checkRequirements(ctx, requirements, diff, project);
	return {
		attempt,
		checks: [...reproduce, ...project, ...judged],
		diff,
		lines: changedLines(stripNoise(attempt.diff)),
	};
}

/** The profile's checks and the queue's gates, in that order, each once. */
export function projectGates(profile: TaskProfile, commands: QueueCommands): string[] {
	return [...new Set([...profile.runnable.checks, ...commands.gates].map((gate) => gate.trim()).filter(Boolean))];
}

async function projectChecks(
	ctx: VerifyContext,
	id: string,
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
	const run = await runClean(ctx, `${id}-checks`, head, gates);
	if (!run.ran) {
		return gates.map((gate, index) => ({
			name: named(gate),
			kind: "project",
			// A copy that cannot be prepared fails the first check, as the queue counts it; the rest do not run.
			passed: run.preparationFailed && index === 0 ? false : null,
			detail: run.preparationFailed && index > 0 ? `not run: ${run.why}` : run.why,
		}));
	}
	const place = placeOf(run.result);
	return gates.map((gate): VerifierCheck => {
		const result = runOf(run.result, gate, gates);
		if (!result) {
			return { name: named(gate), kind: "project", passed: null, detail: "not run: a check before it failed" };
		}
		const passed = commandSucceeded(result);
		return {
			name: named(gate),
			kind: "project",
			passed,
			detail: passed ? `passed in ${place}` : `${ending(result)} in ${place}:\n${outputOf(result)}`,
		};
	});
}

/** Each attempt's review check, from one cross-review of them all. */
async function addReviews(ctx: VerifyContext, verified: readonly Verified[]): Promise<void> {
	const reviews = await crossReview(
		ctx,
		verified.map((entry) => ({ armId: entry.attempt.arm.id, diff: entry.diff })),
	);
	for (const entry of verified) {
		const review = reviews.get(entry.attempt.arm.id);
		if (review) entry.checks.push(review);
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

function standingOf(checks: readonly VerifierCheck[]): Standing {
	const hard = checks.filter((check) => check.kind === "project" || check.kind === "reproduce");
	const soft = checks.filter((check) => check.kind === "requirement" || check.kind === "review");
	return {
		proven: hard.length > 0 && hard.every((check) => check.passed === true),
		complete: soft.every((check) => check.passed !== false),
		passed: checks.filter((check) => check.passed === true).length,
		hardFailed: hard.some((check) => check.passed === false),
		failures: [...hard, ...soft].filter((check) => check.passed === false),
	};
}

/**
 * Whether an attempt may be handed over: no project check or reproducing test failed, and it is proven, or meets every
 * requirement and review with at least one check passed. An attempt nothing could check is never handed over.
 */
function pickable(entry: Verified): boolean {
	const standing = standingOf(entry.checks);
	return !standing.hardFailed && (standing.proven || (standing.complete && standing.passed > 0));
}

/** Proven first, then complete, then the most checks passed. */
function byEvidence(left: Verified, right: Verified): number {
	const a = standingOf(left.checks);
	const b = standingOf(right.checks);
	return Number(b.proven) - Number(a.proven) || Number(b.complete) - Number(a.complete) || b.passed - a.passed;
}

/** The smaller change, then the cheaper attempt. */
function bySize(left: Verified, right: Verified): number {
	return left.lines - right.lines || left.attempt.costUsd - right.attempt.costUsd;
}

/**
 * The attempt that gets the one repair try: none when one that may be handed over fails no check, else the best with
 * few failures and at least one check passed.
 */
function repairCandidate(verified: readonly Verified[], rules: RelayArchVerify): Verified | undefined {
	if (verified.some((entry) => pickable(entry) && standingOf(entry.checks).failures.length === 0)) return undefined;
	return verified
		.filter((entry) => {
			const standing = standingOf(entry.checks);
			return standing.failures.length <= rules.repairMaxFailures && standing.passed > 0;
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
	const checks = entry.checks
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

/** The pull request's reason, in plain words. */
function reasonFor(
	attempts: readonly FinishedAttempt[],
	verified: readonly Verified[],
	choice: Choice,
	notes: readonly string[],
): string {
	const sentences: string[] = [];
	const picked = choice.picked;
	if (picked) {
		sentences.push(`${armLabel(picked.attempt.arm)} is picked: ${standingWords(picked.checks)}.`);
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
		const standing = standingOf(entry.checks);
		const id = entry.attempt.arm.id;
		sentences.push(
			standing.failures.length > 0
				? `${id} ${failurePhrases(standing.failures)}.`
				: standing.proven
					? `${id} passes fewer of the checks.`
					: `${id} could not be proven, as ${unprovenWords(entry.checks)}.`,
		);
	}
	for (const attempt of attempts) {
		if (verified.some((entry) => entry.attempt.arm.id === attempt.arm.id)) continue;
		sentences.push(
			`${attempt.arm.id} changed nothing${attempt.error ? ` (${cut(attempt.error.replace(/\s+/gu, " "), 200)})` : ""}.`,
		);
	}
	sentences.push(...notes);
	return sentences.join(" ");
}

/** What the picked attempt passed, in a clause. */
function standingWords(checks: readonly VerifierCheck[]): string {
	const parts: string[] = [];
	const hard = checks.filter((check) => check.kind === "project" || check.kind === "reproduce");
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
				default:
					return `fails ${check.name}`;
			}
		}),
	);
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
