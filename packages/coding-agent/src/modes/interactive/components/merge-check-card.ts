/**
 * CHECK THE PROOF, THEN MERGE (P4; match the canvas, 30 Oct 2026). `/merge <task>` in the chat on a proven task shows
 * the proof once more before anything is merged, from the board alone (no GitHub needed to read it):
 *
 *     ✓ PR #231 · upload-limits   proven L2 of 3 · L3 is your approval
 *
 *       How          Relay ran pnpm test · pnpm lint · pnpm typecheck on commit a4c9e12 in a clean copy · exit 0 · …
 *       Tests        14 passed · 0 failed · 4 new · 0 existing tests changed, skipped or deleted
 *
 *         ✓ R1  11th upload in a minute gets a 429         rejects the 11th request
 *
 *       Not verified  behaviour against your production Redis · traffic above 50 requests/second
 *       Scope        4 files, all in the plan · no new packages · +74 −2
 *       Picked       2 attempts, both proven · claude's diff was smaller (opus-5.5, as configured)
 *
 *       One line worth your eyes · src/middleware/rateLimit.ts  +41 −2 · line 16 · flagged in review
 *
 *                 ⋯ 15 unchanged lines
 *         16  +   const { count, retryAfter } = await hit(`rl:${id}`, 60)
 *                 ⋯ 22 unchanged lines
 *       The 60-second window is hard-coded. Your other limits live in config/limits.ts.
 *     ╭──────────────────────────────────────────────────────────────────────────╮
 *     │ ❯ 1. Ask Relay to move it to config/limits.ts   re-proven before the PR updates │
 *     │   2. Fine as is — merge once @api-team approves                          │
 *     │   3. Compare both attempts side by side                                  │
 *     ╰──────────────────────────────────────────────────────────────────────────╯
 *
 * "Fine as is" runs the merge verb itself (`relay merge 231`), so it merges without this card coming back. The first
 * choice shows only when the review flagged a line with a suggestion, and puts the request in the prompt for the
 * person to send; the third only when there were two attempts. d opens the full diff, l the command log.
 */

import { taskRef } from "../../../cli/task-words.js";
import type { TaskView } from "../../../core/tasks/view.js";
import { theme } from "../theme/theme.js";
import { files, pad, plusMinus } from "./card-frame.js";
import { type CardChoice, type CardContext, type CardMenu, ChatCard, cutCells } from "./chat-card.js";
import { projectChecks, requirementCheck } from "./proven-card.js";

/** "rejects the 11th request": a test's own name, without its file. */
function testName(test: string): string {
	const parts = test.split(" › ");
	return parts.length > 1 ? parts.slice(1).join(" › ") : test;
}

export class MergeCheckCard extends ChatCard {
	protected override fits(view: TaskView): boolean {
		return view.state === "proven";
	}

	override menu(): CardMenu | undefined {
		const view = this.view;
		const ref = taskRef(view);
		const proof = view.proof;
		const choices: CardChoice[] = [];
		const flag = proof?.flag;
		if (flag?.suggestion) {
			choices.push({
				label: `Ask Relay to ${flag.suggestion}`,
				detail: "re-proven before the PR updates",
				action: {
					kind: "prefill",
					text: `In PR #${view.pullRequest?.number ?? ref}, ${flag.suggestion} (${flag.file} line ${flag.line})`,
				},
				done: "Press enter to ask for it.",
			});
		}
		choices.push({
			label: proof?.approver ? `Fine as is — merge once ${proof.approver} approves` : "Fine as is — merge it",
			action: { kind: "verbs", steps: [{ verb: "merge", args: ref }] },
		});
		if (view.arms.filter((arm) => arm.ended).length >= 2) {
			choices.push({
				label: "Compare both attempts side by side",
				action: { kind: "verbs", steps: [{ verb: "diff", args: ref }] },
			});
		}
		return {
			style: "box",
			tone: "accent",
			choices,
			hint: "enter choose · d full diff · l command log · esc back",
			extra: [
				{ key: "d", action: { kind: "verbs", steps: [{ verb: "diff", args: ref }] } },
				{ key: "l", action: { kind: "verbs", steps: [{ verb: "log", args: ref }] } },
			],
		};
	}

	protected rows(context: CardContext): string[] {
		const view = this.view;
		const proof = view.proof;
		const width = context.width;
		const level = proof?.level ?? "L1";
		const next =
			level === "L1" ? "L2 when your CI passes" : level === "L2" ? "L3 is your approval" : "your approval is in";
		const pr = view.pullRequest;
		const lines = [
			"",
			cutCells(
				`${theme.fg("success", "✓")} ${theme.bold(theme.fg("text", `${pr ? `PR #${pr.number} · ` : ""}${view.name}`))}   ${theme.fg("success", `proven ${level} of 3`)}${theme.fg("muted", ` · ${next}`)}`,
				width,
			),
			"",
		];
		const field = (label: string, value: string, colour: "muted" | "warning" = "muted") =>
			lines.push(cutCells(`  ${theme.fg(colour, pad(label, Math.max(13, label.length + 2)))}${value}`, width));
		const checks = proof?.checks ?? [];
		const ran = projectChecks(checks);
		if (ran) {
			const passed = checks.filter((check) => check.kind === "project").every((check) => check.passed);
			field(
				"How",
				`${theme.fg("text", "Relay ran ")}${theme.fg("text", ran)}${theme.fg("text", ` ${proof?.commit ? `on commit ${proof.commit} ` : ""}in a clean copy · `)}${passed ? theme.fg("success", "exit 0") : theme.fg("error", "exit 1")}${proof?.ci?.state === "passed" ? theme.fg("text", " · then your CI passed") : ""}`,
			);
		}
		const tests = proof?.tests;
		if (tests || proof?.testsTouched !== undefined) {
			const rest = [
				tests ? `${tests.failed} failed` : undefined,
				tests?.added === undefined ? undefined : `${tests.added} new`,
				proof?.testsTouched === undefined
					? undefined
					: `${proof.testsTouched} existing tests changed, skipped or deleted`,
			].filter((word): word is string => !!word);
			field(
				"Tests",
				`${tests ? theme.fg("success", `${tests.passed} passed`) : ""}${theme.fg("text", `${tests ? " · " : ""}${rest.join(" · ")}`)}`,
			);
		}
		if (view.requirements.length > 0) {
			lines.push("");
			for (const requirement of view.requirements) {
				const check = requirementCheck(checks, requirement.id);
				const glyph = check?.passed
					? theme.fg("success", "✓")
					: check?.passed === false
						? theme.fg("error", "✗")
						: theme.fg("muted", "·");
				lines.push(
					cutCells(
						`    ${glyph} ${theme.fg("text", `${requirement.id}  ${pad(cutCells(requirement.text, 41), 43)}`)}${check?.test ? theme.fg("muted", testName(check.test)) : ""}`,
						width,
					),
				);
			}
			lines.push("");
		}
		if (proof && proof.notVerified.length > 0) {
			field(
				"Not verified",
				theme.fg("text", proof.notVerified.filter((item) => !/\(L[23]\)$/u.test(item)).join(" · ")),
				"warning",
			);
		}
		const scope = proof?.scope;
		if (scope) {
			field(
				"Scope",
				theme.fg(
					"text",
					[
						`${files(scope.files)}${scope.allInPlan ? ", all in the plan" : ""}`,
						scope.newPackages === 0 ? "no new packages" : undefined,
						`+${scope.added} −${scope.removed}`,
					]
						.filter((word) => word)
						.join(" · "),
				),
			);
		}
		const ended = view.arms.filter((arm) => arm.ended);
		const picked = view.arms.find((arm) => arm.name === proof?.by) ?? view.arms.find((arm) => arm.ended?.picked);
		if (ended.length > 0 && picked) {
			const proven = ended.filter((arm) => arm.ended?.proven === true).length;
			const attempts =
				ended.length === 2
					? `2 attempts, ${proven === 2 ? "both proven" : `${proven} proven`}`
					: `${ended.length} ${ended.length === 1 ? "attempt" : "attempts"}, ${proven} proven`;
			field(
				"Picked",
				`${theme.fg("text", [attempts, proof?.pickReason].filter((word) => word).join(" · "))}${theme.fg("muted", ` (${picked.model}, as configured)`)}`,
			);
		}
		const flag = proof?.flag;
		if (flag) {
			const change = flag.change ? `  ${plusMinus(flag.change.added, flag.change.removed)}` : "";
			lines.push(
				"",
				cutCells(
					`  ${theme.fg("warning", "One line worth your eyes")}${theme.fg("muted", ` · ${flag.file}`)}${change}${theme.fg("muted", ` · line ${flag.line} · flagged in review`)}`,
					width,
				),
				"",
			);
			const tint = theme.getSelectionBackgroundColor();
			const fold = (count: number) => tint(theme.fg("muted", pad(`            ⋯ ${count} unchanged lines`, 30)));
			if (flag.before > 0) lines.push(fold(flag.before));
			const code = flag.token ? flag.text.split(flag.token) : [flag.text];
			const body = code
				.map((part) => tint(theme.fg("success", part)))
				.join(flag.token ? theme.fg("text", flag.token) : "");
			lines.push(
				cutCells(
					`${tint(`    ${theme.fg("muted", pad(String(flag.line), 4))}${theme.bold(theme.fg("success", "+"))}   `)}${body}`,
					width,
				),
			);
			if (flag.after > 0) lines.push(fold(flag.after));
			lines.push(cutCells(`  ${theme.fg("muted", flag.note)}`, width));
		}
		return lines;
	}
}
