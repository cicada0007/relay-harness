/**
 * THE PROVEN CARD (C08, T13; wave 2 of the redesign, C-e, 30 Oct 2026). Relay's own checks proved an attempt (E5), and
 * the card says what was proven, how, and what was not:
 *
 *     ✓ Proven L1 of 3 by codex · L2 when your CI passes · 9m 04s · used codex 11% · claude 9% of 5h
 *     How           Relay ran pnpm test · lint · types on commit a4c9e12 in a clean copy · exit 0
 *     Tests         419 passed · 0 failed · 4 new · 0 existing tests changed, skipped or deleted
 *     Reproduced    R1–R4 fail on main a41e1c
 *     ✓ R1  429 on the 11th request          upload.limit.test.ts › rejects the 11th request
 *     …
 *     Not verified  behaviour against your production Redis · traffic above 50 requests/second
 *     Scope         4 files, all in the plan · no new packages · +74 −2
 *     Review        opus-5.5: "Clean, uses lib/redis as the lesson says. 60 could be a named constant."
 *     Log           every command, by the agents and by Relay: relay log upload-limits
 *
 *     The race
 *     codex    proven ✓   4 files +74 −2   codex 11%   9m 04s   picked
 *     claude   stopped    stopped when codex was proven · 1 of 7 checks done · branch kept
 *
 *     PR #231  relay/upload-limits → main · draft · proof is in the PR body
 *
 *     What now?
 *     ❯ 1. Review the diff here          4 files
 *       2. Open PR #231 in the browser
 *       3. Merge PR #231                 your CI hasn't passed yet (L2)
 *       4. Why this pick
 *       5. Leave it for later
 *
 * "What now?" uses the verbs the chat already has: `/diff` and `/why` run now, the pull request opens in the browser,
 * and a merge is put in the prompt as `/merge 231` for the person to send, since it cannot be undone. "Not verified"
 * always shows: what the checks did not cover, plus the levels still to come (L2 your CI, L3 your approval).
 */

import { durationWords, taskRef } from "../../../cli/task-words.js";
import { APP_NAME } from "../../../config.js";
import type { ArmView, ProofCheck, ProofLevel, TaskView } from "../../../core/tasks/view.js";
import { theme } from "../theme/theme.js";
import {
	type CardChoice,
	type CardContext,
	type CardMenu,
	ChatCard,
	cutCells,
	fieldRow,
	padCells,
} from "./chat-card.js";
import { tookWords, usedWords } from "./stop-card.js";

/** "L2 when your CI passes": what the next level is, after this one. */
const NEXT_LEVEL: Readonly<Record<ProofLevel, string>> = {
	L1: "L2 when your CI passes",
	L2: "L3 is your approval",
	L3: "your approval is in",
};

/** "4 files +74 −2". */
function changeWords(arm: { change?: ArmView["change"] }): string | undefined {
	const change = arm.change;
	return change ? `${change.files} files +${change.added} −${change.removed}` : undefined;
}

/** One agent's line in the race: how it ended, its change, its usage and time, and whether it was picked. */
function raceWords(arm: ArmView): { verdict: string; rest: string } {
	const ended = arm.ended;
	// The attempt handed over in a proven task is the one Relay's checks proved, even when its own row did not say so.
	const proven = ended?.proven === true || (ended?.picked === true && ended.proven !== false);
	const verdict = proven ? "proven ✓" : ended?.proven === false ? "proof failed ✗" : ended ? "stopped" : "working";
	const rest = [
		proven ? changeWords(arm) : ended?.why,
		arm.usage5hPct === undefined ? undefined : `${arm.name} ${arm.usage5hPct}%`,
		ended?.durationMs === undefined ? undefined : durationWords(ended.durationMs),
		ended?.picked ? "picked" : undefined,
		!ended?.picked && arm.branch ? "branch kept" : undefined,
	]
		.filter((word): word is string => !!word)
		.join("   ");
	return { verdict, rest };
}

export class ProvenCard extends ChatCard {
	protected override fits(view: TaskView): boolean {
		return view.state === "proven";
	}

	override menu(): CardMenu | undefined {
		const view = this.view;
		const ref = taskRef(view);
		const pr = view.pullRequest;
		const files = view.proof?.scope?.files ?? view.arms.find((arm) => arm.ended?.picked)?.change?.files;
		const choices: CardChoice[] = [
			{
				label: "Review the diff here",
				...(files === undefined ? {} : { detail: `${files} files` }),
				recommended: true,
				action: { kind: "verbs", steps: [{ verb: "diff", args: ref }] },
			},
		];
		if (pr) {
			choices.push({ label: `Open PR #${pr.number} in the browser`, action: { kind: "open", url: pr.url } });
			const level = view.proof?.level;
			choices.push({
				label: `Merge PR #${pr.number}`,
				...(level === "L1" || level === undefined ? { detail: "your CI hasn't passed yet (L2)" } : {}),
				action: { kind: "prefill", text: `/merge ${ref}` },
				done: `Press enter to merge PR #${pr.number}.`,
			});
		}
		choices.push({ label: "Why this pick", action: { kind: "verbs", steps: [{ verb: "why", args: ref }] } });
		choices.push({
			label: "Leave it for later",
			action: { kind: "later" },
			done: "Left for later. It stays in Needs you.",
		});
		return { title: "What now?", choices, escWord: "back to chat" };
	}

	protected rows(context: CardContext): string[] {
		const view = this.view;
		const proof = view.proof;
		const width = context.width;
		const level = proof?.level;
		const head = [
			`Proven${level ? ` ${level} of 3` : ""}${proof?.by ? ` by ${proof.by}` : ""}`,
			level ? NEXT_LEVEL[level] : undefined,
			tookWords(view),
			usedWords(view.arms).replace(" (task budget 25%)", ""),
		]
			.filter((word) => word)
			.join(" · ");
		const lines = [` ${theme.fg("success", "✓")} ${theme.bold(theme.fg("text", head))}`];
		const field = (label: string, value: string) => lines.push(` ${fieldRow(label, value, width)}`);
		const checks = proof?.checks ?? [];
		const project = checks.filter((check) => check.kind === "project");
		if (project.length > 0) {
			const exit = project.every((check) => check.passed) ? " · exit 0" : "";
			field(
				"How",
				`Relay ran ${project.map((check) => check.name).join(" · ")}${proof?.commit ? ` on commit ${proof.commit}` : ""} in a clean copy${exit}`,
			);
		}
		const tests = [
			proof?.tests ? `${proof.tests.passed} passed · ${proof.tests.failed} failed` : undefined,
			proof?.tests?.added === undefined ? undefined : `${proof.tests.added} new`,
			proof?.testsTouched === undefined
				? undefined
				: `${proof.testsTouched} existing tests changed, skipped or deleted`,
		].filter((word) => word);
		if (tests.length > 0) field("Tests", tests.join(" · "));
		const reproduce = checks.find((check) => check.kind === "reproduce");
		if (reproduce?.detail) field("Reproduced", reproduce.detail);
		for (const requirement of view.requirements) {
			const check = requirementCheck(checks, requirement.id);
			const glyph = check?.passed
				? theme.fg("success", "✓")
				: check?.passed === false
					? theme.fg("error", "✗")
					: theme.fg("dim", "·");
			const text = check?.detail ?? requirement.text;
			const column = width >= 100 ? 36 : 30;
			const testWords = check?.test ? theme.fg("dim", check.test) : check ? "" : theme.fg("dim", "not checked");
			lines.push(
				cutCells(
					` ${glyph} ${theme.fg("text", requirement.id)}  ${theme.fg("text", padCells(cutCells(text, column), column))} ${testWords}`,
					width,
				),
			);
		}
		const notVerified = [...(proof?.notVerified ?? [])];
		// The levels still to come; the task view may already list them (from-records adds them on a proven task).
		const gap = (mark: string, words: string) => {
			if (!notVerified.some((item) => item.includes(mark))) notVerified.push(words);
		};
		if (level === "L1" || level === undefined) gap("(L2)", "your CI hasn't run yet (L2)");
		if (level !== "L3") gap("(L3)", "your approval (L3)");
		field("Not verified", notVerified.join(" · "));
		const scope = proof?.scope;
		if (scope) {
			field(
				"Scope",
				[
					`${scope.files} files${scope.allInPlan ? ", all in the plan" : ""}`,
					scope.newPackages === 0
						? "no new packages"
						: scope.newPackages
							? `${scope.newPackages} new packages`
							: undefined,
					`+${scope.added} −${scope.removed}`,
				]
					.filter((word) => word)
					.join(" · "),
			);
		}
		if (proof?.review) field("Review", `${proof.review.by}: "${proof.review.quote}"`);
		field("Log", `every command, by the agents and by Relay: ${APP_NAME} log ${taskRef(view)}`);

		if (view.arms.length > 1) {
			lines.push("", ` ${theme.bold(theme.fg("text", "The race"))}`);
			for (const arm of view.arms) {
				const { verdict, rest } = raceWords(arm);
				const colour = verdict.startsWith("proven") ? "success" : arm.ended?.proven === false ? "error" : "muted";
				lines.push(
					cutCells(
						` ${theme.fg("text", padCells(arm.name, 9))}${theme.fg(colour, padCells(verdict, 16))}${theme.fg("muted", rest)}`,
						width,
					),
				);
			}
		}
		const pr = view.pullRequest;
		if (pr) {
			const words = [`${view.branch} → main`, pr.draft ? "draft" : undefined, "proof is in the PR body"]
				.filter((word) => word)
				.join(" · ");
			lines.push("", cutCells(` ${theme.fg("accent", `PR #${pr.number}`)}  ${theme.fg("muted", words)}`, width));
		}
		return lines;
	}
}

/** The check that proves a requirement: by its `requirement`, else by its name. */
function requirementCheck(checks: readonly ProofCheck[], id: string): ProofCheck | undefined {
	return checks.find((check) => check.kind === "requirement" && (check.requirement === id || check.name === id));
}
