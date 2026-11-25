/**
 * AN HONEST STOP, WORK KEPT (D-98, amended in round 3 on 25 Oct 2026). When nothing is proven after the one repair try,
 * nothing is handed over, and the closest attempt's work is not thrown away with the arms' copies: it is kept as a
 * patch beside the queue (`<queue>/meta/best/<task>.patch`) and on a local branch, `relay/<task>/best-attempt`, which
 * Relay never pushes. The other copies are removed as before. One plain sentence says what was tried, why none was
 * handed over and where the work is: on the task's report (the `meta.pick` event's `kept`), in the run's log, and in
 * the attempt's failure, which the queue's next try reads.
 *
 * The closest attempt is the one the checks put nearest to done: the fewest project checks and reproducing tests
 * failed, then the most checks passed, then the fewest failed in all, then one that finished over one stopped at its
 * budget or that failed, then the smallest change. An attempt that changed nothing, only wrote a BLOCKED.md, or was
 * stopped (by a person, or because another was proven) is never the closest.
 *
 * Amended 30 Oct 2026 (E6): every attempt with work is kept too, each on its own local branch `relay/<task>-<agent>`
 * (`keepArmBranches`), so a stop deletes nothing an agent did; the structured stop (`../stop.ts`) names them all.
 */

import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { andList, harnessActor } from "@relay/supervisor";
import { harnessLabel } from "../harness-ids.js";
import { diffPaths, writesBlockedNote } from "../parts.js";
import type { KeptBranch } from "../stop.js";
import type { FinishedAttempt, MetaTask, PickResult, VerifierCheck } from "../types.js";
import { attemptCommit, attemptPatch, keepBranch } from "./worktrees.js";

/** Where the closest attempt's work went, and the sentence that says so. */
export interface KeptWork {
	/** One plain sentence: what was tried, why none was handed over, and where the work is. For the log and the next try. */
	sentence: string;
	/**
	 * Added 25 Nov 2026 (TUI craft spec §3 rewrite 8): what failed, in the person's words, for the stopped card's
	 * "✗ Not done: …": "2 tests still fail after the changes (test_punctuation, test_spaces)". Where the work is kept is
	 * the card's own sentence; "tries" is said only when there was more than one.
	 */
	cause: string;
	armId?: string;
	/** The local branch, never pushed, when git made it. */
	branch?: string;
	/** The patch file, when it was written. */
	patch?: string;
}

/** The local branch the closest attempt of a task is kept on. */
export function bestAttemptBranch(taskId: string): string {
	return `relay/${taskId}/best-attempt`;
}

/** The closest attempt of those with work to keep, by its checks, or undefined when none has any. */
export function bestAttempt(attempts: readonly FinishedAttempt[], pick: PickResult): FinishedAttempt | undefined {
	const candidates = attempts.filter(hasWork);
	const score = (attempt: FinishedAttempt) => {
		const checks = pick.checks[attempt.arm.id] ?? [];
		const hard = checks.filter((check) => check.kind === "project" || check.kind === "reproduce");
		return {
			hardFailed: hard.filter((check) => check.passed === false).length,
			passed: checks.filter((check) => check.passed === true).length,
			failed: checks.filter((check) => check.passed === false).length,
			ended: attempt.ending === "finished" ? 0 : attempt.ending === "stopped-at-budget" ? 1 : 2,
			lines: changedLineCount(attempt.diff),
		};
	};
	return [...candidates].sort((left, right) => {
		const a = score(left);
		const b = score(right);
		return (
			a.hardFailed - b.hardFailed ||
			b.passed - a.passed ||
			a.failed - b.failed ||
			a.ended - b.ended ||
			a.lines - b.lines
		);
	})[0];
}

/**
 * Keeps the closest attempt's work when nothing was handed over: its change as a commit on the local branch
 * `relay/<task>/best-attempt` of `repo` (never pushed) and as a patch in `<queueDir>/meta/best/<task>.patch`. Never
 * throws: what could not be kept is left out of the sentence, and the log says why.
 */
export async function keepBestAttempt(input: {
	repo: string;
	queueDir: string;
	task: MetaTask;
	attempts: readonly FinishedAttempt[];
	pick: PickResult;
	log?: (line: string) => void;
	/** Added 17 Nov 2026 (D-116). The attempts were worked one after another, not at once. */
	inTurn?: boolean;
}): Promise<KeptWork> {
	const { task, attempts, pick, log } = input;
	const tried = triedWords(attempts, pick, input.inTurn === true);
	const best = bestAttempt(attempts, pick);
	if (!best) {
		return {
			sentence: `${tried}, but none was handed over, as none changed anything that could be checked, so there is no work to keep.`,
			cause:
				attempts.length > 1
					? `none of the ${attempts.length} tries changed anything that could be checked`
					: "nothing was changed that could be checked",
		};
	}
	const id = best.arm.id;
	const why = whyNotHandedOver(id, pick.checks[id] ?? []);
	let commit: string | undefined;
	try {
		commit = await attemptCommit(
			best.worktree,
			task.baseCommit,
			`relay: ${id}'s change, the closest of ${task.id}'s attempts`,
		);
	} catch (error) {
		log?.(`${task.id} could not keep ${id}'s work: ${messageOf(error)}`);
	}
	let patch: string | undefined;
	let branch: string | undefined;
	if (commit) {
		const file = join(input.queueDir, "meta", "best", `${task.id.replace(/[^A-Za-z0-9._-]/gu, "_")}.patch`);
		try {
			await mkdir(join(input.queueDir, "meta", "best"), { recursive: true, mode: 0o700 });
			await writeFile(file, await attemptPatch(best.worktree, task.baseCommit, commit), { mode: 0o600 });
			patch = file;
		} catch (error) {
			log?.(`${task.id} could not write ${id}'s work as a patch: ${messageOf(error)}`);
		}
		const name = bestAttemptBranch(task.id);
		try {
			await keepBranch(input.repo, name, commit);
			branch = name;
		} catch (error) {
			log?.(`${task.id} could not keep ${id}'s work on the local branch ${name}: ${messageOf(error)}`);
		}
	}
	const where = [
		branch ? `on the local branch ${branch} (never pushed)` : undefined,
		patch ? `in ${tildePath(patch)}` : undefined,
	].filter((part): part is string => part !== undefined);
	return {
		sentence: `${tried}, but none was handed over: the closest, ${id}'s, ${why}${where.length > 0 ? `, and its work is kept ${andList(where)}` : ", and its work could not be kept"}.`,
		cause: failedWords(pick.checks[id] ?? []),
		armId: id,
		...(branch ? { branch } : {}),
		...(patch ? { patch } : {}),
	};
}

/**
 * E6 (D-98's amendment of 30 Oct 2026): the local branch one agent's attempt is kept on when the task stops,
 * `relay/<task>-<agent>` ("relay/t0007-codex"), with the arm's id after it when two arms of one harness worked the
 * task ("relay/t0007-claude-a2").
 */
export function armBranch(taskId: string, arm: string, armId: string, shared: boolean): string {
	return `relay/${taskId}-${shared ? `${arm}-${armId}` : arm}`;
}

/**
 * E6: every attempt with work, kept on its own local branch from the task's base (never pushed), so nothing an agent
 * did is lost when nothing is handed over: C10's "codex … relay/214-codex · claude … relay/214-claude". The copies are
 * removed as before; the commits stay on the branches. Never throws: an attempt whose work could not be kept is left
 * out, and the log says why. In start order.
 */
export async function keepArmBranches(input: {
	repo: string;
	task: MetaTask;
	attempts: readonly FinishedAttempt[];
	log?: (line: string) => void;
}): Promise<KeptBranch[]> {
	const { task, log } = input;
	const withWork = input.attempts.filter(hasWork);
	const names = withWork.map((attempt) => harnessActor(attempt.arm.harness));
	const kept: KeptBranch[] = [];
	for (const [index, attempt] of withWork.entries()) {
		const arm = names[index] ?? attempt.arm.id;
		const name = armBranch(task.id, arm, attempt.arm.id, names.filter((each) => each === arm).length > 1);
		try {
			const commit = await attemptCommit(
				attempt.worktree,
				task.baseCommit,
				`relay: ${attempt.arm.id}'s attempt at ${task.id}, kept when nothing was handed over`,
			);
			await keepBranch(input.repo, name, commit);
			kept.push({ arm, armId: attempt.arm.id, branch: name });
		} catch (error) {
			log?.(`${task.id} could not keep ${attempt.arm.id}'s work on the local branch ${name}: ${messageOf(error)}`);
		}
	}
	return kept;
}

/** "Relay made 2 tries at once (Relay and Claude Code) and gave a1 one more try" (§6: "try", never "attempt"). */
function triedWords(attempts: readonly FinishedAttempt[], pick: PickResult, inTurn = false): string {
	const harnesses = [...new Set(attempts.map((attempt) => harnessLabel(attempt.arm.harness)))];
	const made =
		attempts.length === 1
			? `Relay made one try${harnesses[0] && harnesses[0] !== "Relay" ? ` with ${harnesses[0]}` : ""}`
			: `Relay made ${attempts.length} tries${inTurn ? ", one after another" : " at once"} (${andList(harnesses)})`;
	return pick.repairTry ? `${made} and gave ${pick.repairTry.armId} one more try` : made;
}

/** Why the closest attempt was not handed over, as a clause: "still fails `npm test`". */
function whyNotHandedOver(id: string, checks: readonly VerifierCheck[]): string {
	const hard = checks.filter(
		(check) => (check.kind === "project" || check.kind === "reproduce") && check.passed === false,
	);
	if (hard.length > 0) {
		// The stand-in names a check by its command; the verifier writes it as code already.
		const names = hard
			.slice(0, 2)
			.map((check) => (check.name.startsWith("`") || check.kind === "reproduce" ? check.name : `\`${check.name}\``));
		return `still fails ${andList(names)}${hard.length > 2 ? ` and ${hard.length - 2} more` : ""}`;
	}
	if (checks.some((check) => check.kind === "requirement" && check.passed === false)) {
		return "does not meet every requirement written from the request";
	}
	if (checks.some((check) => check.kind === "request" && check.passed === false)) {
		return "leaves a detail the request states unmet";
	}
	if (checks.some((check) => check.kind === "review" && check.passed === false)) {
		return "would not be merged by a reviewer as it is";
	}
	if (checks.length === 0) return "could not be checked at all";
	return `could not be proven, as a check ${id} needed did not run`;
}

/**
 * What failed on the closest try, for the person (rewrite 8): "2 tests still fail after the changes (test_punctuation,
 * test_spaces)", "`npm test` still fails after the changes". Never a level, an attempt or whose side it is on.
 */
function failedWords(checks: readonly VerifierCheck[]): string {
	const hard = checks.filter(
		(check) => (check.kind === "project" || check.kind === "reproduce") && check.passed === false,
	);
	const tests = hard.flatMap((check) => check.failing ?? []);
	if (hard.length > 0 && tests.length > 0) {
		const shown = tests.slice(0, 2).join(", ");
		const more = tests.length > 2 ? ` and ${tests.length - 2} more` : "";
		return tests.length === 1
			? `1 test still fails after the changes (${shown})`
			: `${tests.length} tests still fail after the changes (${shown}${more})`;
	}
	if (hard.length > 0) {
		const names = hard
			.slice(0, 2)
			.map((check) => (check.name.startsWith("`") || check.kind === "reproduce" ? check.name : `\`${check.name}\``));
		const many = hard.length > 1;
		return `${andList(names)}${hard.length > 2 ? ` and ${hard.length - 2} more` : ""} still ${many ? "fail" : "fails"} after the changes`;
	}
	if (checks.some((check) => check.kind === "requirement" && check.passed === false)) {
		return "the changes do not meet every requirement written from the request";
	}
	if (checks.some((check) => check.kind === "request" && check.passed === false)) {
		return "the changes leave a detail the request states unmet";
	}
	if (checks.some((check) => check.kind === "review" && check.passed === false)) {
		return "a reviewer would not merge the changes as they are";
	}
	if (checks.length === 0) return "the changes could not be checked at all";
	return "a check the changes needed did not run";
}

/** An attempt with work worth keeping: it changed something real, and was not stopped before it finished. */
function hasWork(attempt: FinishedAttempt): boolean {
	if (attempt.ending === "cancelled" || attempt.ending === "paused" || attempt.ending === "superseded") return false;
	if (!attempt.diff.trim()) return false;
	return !(writesBlockedNote(attempt.diff) && diffPaths(attempt.diff).length === 1);
}

/** A path under the home folder as `~/...`, as a person reads it. */
function tildePath(path: string): string {
	const home = homedir();
	return path === home || path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}

function changedLineCount(diff: string): number {
	return diff.split("\n").filter((line) => /^[+-](?![+-]{2} )/u.test(line)).length;
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
