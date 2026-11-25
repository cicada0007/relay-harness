/**
 * AN HONEST STOP, STRUCTURED (E6 of the harness redesign, D-98's amendment of 30 Oct 2026). When a task stops, the
 * person reads what failed in one plain sentence, the one command that gets it going again, and where every agent's
 * work is kept (the canvas's C10, T15, T22 and P5, in the TUI craft spec's rewrite 8). The cause never assigns blame
 * (§2.2) and never shows a provider's raw text: a provider's failure is said in the chat's own friendly words
 * (`friendly-errors.ts`). `whose` stays on the record for the screens that pick a card by it; no screen says it. This file decides those from what the attempt left; it changes
 * nothing on disk. `arms/kept.ts` keeps the work; the queue runner puts the record on the attempt's `RunResult.stop`,
 * and the supervisor keeps it on the task (`Task.stop`) and writes it on the task's log, which the task view reads.
 *
 * Which kind of stop it is, in this order (`whose` on the record):
 * 1. **The repository** (`red-main`): tests fail on main before any agent ran (the snapshot's baseline), and the
 *    blueprint does not allow them. Before any arm starts the task stops at once and no plan usage is spent; after the
 *    arms, an attempt whose only failed tests are main's is not blamed on its agent either.
 * 2. **Relay** (`needs-package`): a check, or the reproducing test, could not run because the snapshot lacks a package
 *    (`command not found`, a Playwright browser that is not installed). Next: `relay snapshot --add <it>`.
 * 3. **The provider** (`provider`): every attempt failed at its model provider (overloaded, an outage, refused).
 * 4. **Relay** (`not-reproduced`): the only checks that did not pass are reproducing tests that could not run at all.
 * 5. **The agents** (`proof-failed`, or `no-work` when no attempt changed anything that could be checked).
 */

import type { AssistantMessage } from "@relay/ai";
import type { TaskStop } from "@relay/supervisor";
import { isAllowedFailure } from "@relay/supervisor";
import { APP_NAME } from "../../config.js";
import { providerDisplayName } from "../auth-guidance.js";
import { providerBlocker } from "../counts/codes.js";
import { FRIENDLY_PROVIDER_ERRORS } from "../friendly-errors.js";
import type { BaselineFailure, FinishedAttempt, PickResult, VerifierCheck } from "./types.js";
import { isPackageName } from "./understand/machines.js";

/** The Playwright browsers `relay snapshot --add` installs with their system libraries. */
export const PLAYWRIGHT_BROWSERS: readonly string[] = ["webkit", "chromium", "firefox"];

/** One agent's kept branch, as rows name the agent. */
export interface KeptBranch {
	/** As rows name it: "claude", "codex", "relay". */
	arm: string;
	armId: string;
	branch: string;
}

/** How a person names the task in a command: its issue's number, else its slug. */
export function taskWord(task: { slug: string; source: { kind: string; number?: number } }): string {
	return task.source.kind === "issue" && typeof task.source.number === "number"
		? String(task.source.number)
		: task.slug;
}

/** `relay retry <task>`, and anything that must come first, as one line a person pastes. */
function then(first: string | undefined, word: string): string {
	const retry = `${APP_NAME} retry ${word}`;
	return first ? `${first} && ${retry}` : retry;
}

/** The baseline's failed tests the blueprint does not allow, by check; empty when main is green or allowed. */
export function unallowedBaseline(
	baseline: readonly BaselineFailure[] | undefined,
	allowed: readonly string[] | undefined,
): BaselineFailure[] {
	return (baseline ?? []).flatMap((each) => {
		const failing = each.failing.filter((test) => !isAllowedFailure(test, allowed ?? []));
		return failing.length > 0 ? [{ ...each, failing }] : [];
	});
}

/**
 * The stop before any arm starts (T22): tests fail on main and the blueprint does not allow them. Undefined when main
 * is green, or every failed test on it is allowed.
 *
 * D-121: a check that fails on main because no other command passes there is every task's check, and the task is held
 * to making it pass (`failingOnBase`), so its failures on main are what the task is for, not a stop.
 */
export function redMainStop(input: {
	word: string;
	baseline: readonly BaselineFailure[] | undefined;
	allowed: readonly string[] | undefined;
	failingOnBase?: readonly string[];
}): TaskStop | undefined {
	const held = input.failingOnBase ?? [];
	const red = unallowedBaseline(
		input.baseline?.filter((each) => !held.includes(each.command)),
		input.allowed,
	);
	const first = red[0];
	if (!first) return undefined;
	const failing = red.flatMap((each) => each.failing);
	const count = failing.length === 1 ? "1 test fails" : `${failing.length} tests fail`;
	return {
		cause: `${count} on main before any change (\`${first.command}\` at ${first.commit.slice(0, 7)}), so no change could be shown to work`,
		whose: "repo",
		kind: "red-main",
		next: then(`${APP_NAME} snapshot --allow-failing`, input.word),
		mainRed: { command: first.command, commit: first.commit, failing },
	};
}

/**
 * The package a check's output says the snapshot lacks: a Playwright browser that is not installed, or a command the
 * shell could not find. Undefined when it names none apt-get could install.
 */
export function missingPackageOf(detail: string): string | undefined {
	const browser = /Executable doesn't exist at \S*?(webkit|chromium|firefox)/iu.exec(detail)?.[1];
	if (browser) return browser.toLowerCase();
	const asked = /npx playwright install(?: --with-deps)? (webkit|chromium|firefox)\b/iu.exec(detail)?.[1];
	if (asked && /playwright/iu.test(detail) && /doesn't exist|not installed|missing/iu.test(detail)) {
		return asked.toLowerCase();
	}
	const command =
		/command not found: ([A-Za-z0-9][A-Za-z0-9.+-]*)/u.exec(detail)?.[1] ??
		/(?:[\w./-]+: )?(?:line \d+: |\d+: )?([A-Za-z0-9][A-Za-z0-9.+-]*): (?:command )?not found/u.exec(detail)?.[1];
	return command && isPackageName(command) ? command : undefined;
}

/** Whether an arm's error reads as its model provider's: overloaded, an outage, a refusal or a limit. */
export function providerError(error: string | undefined): boolean {
	if (!error) return false;
	return /\b(?:overloaded|529|503|502|rate.?limit|usage limit|quota|server error|service unavailable|provider|api error|unauthori[sz]ed|401|403)\b/iu.test(
		error,
	);
}

/** Provider names an error's text may say, as people know them. */
const NAMED_PROVIDERS = /\b(Anthropic|OpenAI|Google|Gemini|Mistral|DeepSeek|Groq|OpenRouter|xAI|Bedrock)\b/u;

/** The provider an attempt ran on, as people know it: named in its error, else its model's, else its harness's. */
function providerNameOf(attempt: FinishedAttempt | undefined): string {
	const named = NAMED_PROVIDERS.exec(attempt?.error ?? "")?.[1];
	if (named) return named;
	const model = attempt?.model ?? attempt?.arm.model ?? "";
	if (model.includes("/")) return providerDisplayName(model.split("/", 1)[0] ?? "");
	if (attempt?.arm.harness === "claude-code") return "Anthropic";
	if (attempt?.arm.harness === "codex") return "OpenAI";
	return "The model provider";
}

/**
 * What went wrong at the provider, in the chat's friendly words (`friendly-errors.ts`), first sentence only and without
 * its full stop: "Anthropic is busy right now". Never the provider's raw text.
 */
export function providerTrouble(attempt: FinishedAttempt | undefined): string {
	const name = providerNameOf(attempt);
	const message = { stopReason: "error", errorMessage: attempt?.error ?? "" } as AssistantMessage;
	const code = providerBlocker(message);
	const sentence = (code ? FRIENDLY_PROVIDER_ERRORS[code]?.(name) : undefined) ?? `${name} had a problem answering.`;
	return (sentence.split(/(?<=\.)\s/u)[0] ?? sentence).replace(/\.$/u, "");
}

/** The checks that did not pass on an attempt, project and reproducing ones first. */
function notPassed(checks: readonly VerifierCheck[]): VerifierCheck[] {
	return checks.filter((check) => check.passed !== true);
}

/**
 * The structured stop for an attempt nothing was handed over from, after the one repair try. `sentence` is what failed
 * in the person's words, `KeptWork.cause` from `keepBestAttempt` (rewrite 8: "2 tests still fail after the changes …";
 * the card says where the work is kept); `closest` the closest attempt's arm id, when one had work.
 */
export function stopOfPick(input: {
	word: string;
	attempts: readonly FinishedAttempt[];
	pick: PickResult;
	sentence: string;
	branches: readonly KeptBranch[];
	closest?: string;
	baseline?: readonly BaselineFailure[];
	allowed?: readonly string[];
}): TaskStop {
	const { word, attempts, pick, branches } = input;
	const kept = branches.map(({ arm, branch }) => ({ arm, branch }));
	const branch = branches.find((each) => each.armId === input.closest)?.branch ?? branches[0]?.branch;
	const where = {
		...(branch ? { branch } : {}),
		...(kept.length > 0 ? { branches: kept } : {}),
	};
	const checked = attempts.filter((attempt) => (pick.checks[attempt.arm.id] ?? []).length > 0);
	const failedChecks = checked.flatMap((attempt) => notPassed(pick.checks[attempt.arm.id] ?? []));

	// 1. Main's own failures: every failed project check of every checked attempt failed only tests main fails too.
	const red = unallowedBaseline(input.baseline, input.allowed);
	const mainFailing = red.flatMap((each) => each.failing);
	if (mainFailing.length > 0 && checked.length > 0) {
		const only = checked.every((attempt) => {
			const failed = (pick.checks[attempt.arm.id] ?? []).filter((check) => check.passed === false);
			return (
				failed.length > 0 &&
				failed.every(
					(check) =>
						check.kind === "project" &&
						(check.failing ?? []).length > 0 &&
						(check.failing ?? []).every((test) =>
							mainFailing.some((main) => test === main || test.includes(main) || main.includes(test)),
						),
				)
			);
		});
		const first = red[0];
		if (only && first) {
			return {
				cause: `the only tests that fail already failed on main before any change (\`${first.command}\` at ${first.commit.slice(0, 7)})`,
				whose: "repo",
				kind: "red-main",
				next: then(`${APP_NAME} snapshot --allow-failing`, word),
				mainRed: { command: first.command, commit: first.commit, failing: mainFailing },
				...where,
			};
		}
	}

	// 2. Relay's snapshot lacks a package a check, or the reproducing test, needed.
	for (const check of failedChecks) {
		if (check.kind !== "project" && check.kind !== "reproduce") continue;
		const missing = missingPackageOf(check.detail);
		if (!missing) continue;
		const what =
			check.kind === "reproduce"
				? "so the bug couldn't be reproduced yet"
				: `so ${check.name.startsWith("`") ? check.name : `\`${check.name}\``} can't run yet`;
		return {
			cause: `${missing} isn't installed in the task's setup, ${what}`,
			whose: "relay",
			kind: "needs-package",
			missing,
			next: then(`${APP_NAME} snapshot --add ${missing}`, word),
			...where,
		};
	}

	// 3. Every attempt failed at its model provider.
	if (
		attempts.length > 0 &&
		attempts.every((attempt) => attempt.ending === "failed" && providerError(attempt.error))
	) {
		return {
			cause: `${providerTrouble(attempts[0])}, so the work stopped before it could be checked`,
			whose: "provider",
			kind: "provider",
			next: then(undefined, word),
			...where,
		};
	}

	// 4. The only checks left are reproducing tests that could not run at all.
	if (
		failedChecks.length > 0 &&
		failedChecks.every((check) => check.kind === "reproduce" && check.passed === null) &&
		checked.every((attempt) =>
			(pick.checks[attempt.arm.id] ?? []).every((check) => check.kind === "reproduce" || check.passed !== false),
		)
	) {
		return {
			cause: "the bug couldn't be reproduced in the task's setup, so no fix could be shown to work",
			whose: "relay",
			kind: "not-reproduced",
			next: then(`${APP_NAME} snapshot --rebuild`, word),
			...where,
		};
	}

	// 5. The agents' attempts did not pass, or none changed anything.
	return {
		cause: input.sentence,
		whose: "agents",
		kind: branches.length > 0 ? "proof-failed" : "no-work",
		next: then(undefined, word),
		...where,
	};
}
