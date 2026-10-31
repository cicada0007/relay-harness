/**
 * THE PROVEN CARD (C08, T13; wave 2 of the redesign, C-e, 30 Oct 2026; drawn as the canvas draws it, 30 Oct 2026).
 * Relay's own checks proved an attempt (E5), and the card says what was proven, how, and what was not.
 *
 * From 140 columns (Chat UI · full, C08) it is a green box, with "What now?" in its own box under it:
 *
 *     ╭─✓ Proven L1 of 3 by codex · L2 when your CI passes · 9m 04s · used codex 11% · claude 9% of a 5h window──╮
 *     │ How           Relay ran pnpm test · lint · typecheck on commit a4c9e12 in a clean copy · exit 0          │
 *     │ Tests         419 passed · 0 failed · 4 new · 0 existing tests changed, skipped or deleted               │
 *     │ Reproduced    R1–R4 failed on main a41e1c and pass on a4c9e12                                            │
 *     │ ✓ R1  429 on the 11th request          upload.limit.test.ts › rejects the 11th request                   │
 *     │ Not verified  … · Scope · Review · Log                                                                   │
 *     │ ──────────────────────────────────────────────────────────────────────────────────────────────────────── │
 *     │ The race                                                                                                 │
 *     │  codex     proven ✓   4 files +74 −2   codex 11%   9m 04s   picked   gpt-6.1-sol, as configured          │
 *     │  claude    ✗ stopped  when codex was proven · 1 of 7 checks done · not verified · Claude 9% · branch kept│
 *     │ ──────────────────────────────────────────────────────────────────────────────────────────────────────── │
 *     │ PR #231  feat(api): per-user rate limit on POST /api/upload                                              │
 *     │          relay/upload-limits → main · draft · proof is in the PR body · CI ⠧ running 1m 12s              │
 *     ╰──────────────────────────────────────────────────────────────────────────────────────────────────────────╯
 *
 * Below 140 (Terminal wireframes, T13) the same facts are flat rows, and the keys are one row:
 * "o open the PR   d review the diff here   m merge when CI passes   /why how this was decided   or type to start
 * something else". The proof level is the board's (E5's record of the pull request's CI and approval), so a proven task
 * reads L2 once its CI passed and L3 once it is approved; "Not verified" always lists what the checks did not cover and
 * the levels still to come.
 *
 * The choices are verbs the chat already has: `/diff` runs now, the pull request opens in the browser, and a merge is
 * put in the prompt as `/merge 231` for the person to send, where the proof is shown once more first (P4).
 */

import { runningGlyph } from "@relay/tui";
import { taskRef } from "../../../cli/task-words.js";
import { APP_NAME } from "../../../config.js";
import type { ArmView, ProofCheck, ProofLevel, TaskView } from "../../../core/tasks/view.js";
import { shortModelName } from "../onboarding-agents.js";
import { theme } from "../theme/theme.js";
import {
	agentChip,
	BOX_RULE,
	box,
	boxed,
	files,
	labelled,
	pad,
	planWord,
	plusMinus,
	requirementRange,
	taskTook,
	took,
	usageName,
} from "./card-frame.js";
import { type CardChoice, type CardContext, type CardMenu, ChatCard, clockWords, cutCells } from "./chat-card.js";

/** "L2 when your CI passes": what the next level is, after this one. */
const NEXT_LEVEL: Readonly<Record<ProofLevel, string>> = {
	L1: "L2 when your CI passes",
	L2: "L3 is your approval",
	L3: "your approval is in",
};

/** The check that proves a requirement: by its `requirement`, else by its name. */
export function requirementCheck(checks: readonly ProofCheck[], id: string): ProofCheck | undefined {
	return checks.find((check) => check.kind === "requirement" && (check.requirement === id || check.name === id));
}

/** "pnpm test · lint · typecheck": the project's own checks Relay ran. */
export function projectChecks(checks: readonly ProofCheck[]): string {
	return checks
		.filter((check) => check.kind === "project")
		.map((check) => check.name)
		.join(" · ");
}

/** "every command, by both agents and by Relay". */
export function logWords(view: TaskView): string {
	const who = view.arms.length === 2 ? "both agents" : view.arms.length === 1 ? "the agent" : "the agents";
	return `every command, by ${who} and by Relay: ${APP_NAME} log ${taskRef(view)}`;
}

/**
 * Everything "Not verified" lists: what the checks did not cover, then (`withLevels`, T13) the levels still to come. The
 * boxed card's title already says the next level ("L2 when your CI passes"), so C08 lists only what was not covered.
 */
export function notVerifiedOf(view: TaskView, withLevels = true): string[] {
	const proof = view.proof;
	const level = proof?.level;
	const items = [...(proof?.notVerified ?? [])].filter((item) => withLevels || !/\(L[23]\)$/u.test(item));
	if (!withLevels) return items;
	const gap = (mark: string, words: string) => {
		if (!items.some((item) => item.includes(mark))) items.push(words);
	};
	if (level === "L1" || level === undefined) gap("(L2)", "your CI hasn't run yet (L2)");
	if (level !== "L3") gap("(L3)", "your approval (L3)");
	return items;
}

/** The picked agent: the proof's, else the one whose end says picked. */
function pickedArm(view: TaskView): ArmView | undefined {
	return view.arms.find((arm) => arm.name === view.proof?.by) ?? view.arms.find((arm) => arm.ended?.picked);
}

/** "used codex 11% · claude 9%", picked agent first. */
function usedWords(view: TaskView): string | undefined {
	const picked = pickedArm(view);
	const arms = [...view.arms].sort((left, right) => Number(right === picked) - Number(left === picked));
	const used = arms.filter((arm) => arm.usage5hPct !== undefined).map((arm) => `${arm.name} ${arm.usage5hPct}%`);
	return used.length > 0 ? `used ${used.join(" · ")} of a 5h window` : undefined;
}

/** How long a review of the change takes, roughly: "about 2 minutes" for 76 changed lines. */
function reviewMinutes(added: number, removed: number): string {
	const minutes = Math.max(1, Math.round((added + removed) / 40));
	return `about ${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
}

export class ProvenCard extends ChatCard {
	protected override fits(view: TaskView): boolean {
		return view.state === "proven";
	}

	override menu(): CardMenu | undefined {
		const view = this.view;
		const ref = taskRef(view);
		const pr = view.pullRequest;
		const level = view.proof?.level;
		const scope = view.proof?.scope;
		const change = scope ?? pickedArm(view)?.change;
		const choices: CardChoice[] = [
			{
				label: "Review the diff here",
				...(change ? { detail: `${files(change.files)}, ${reviewMinutes(change.added, change.removed)}` } : {}),
				key: "d",
				action: { kind: "verbs", steps: [{ verb: "diff", args: ref }] },
			},
		];
		if (pr) {
			choices.push({
				label: `Open PR #${pr.number} in the browser`,
				key: "o",
				action: { kind: "open", url: pr.url },
			});
			const waits = level === "L1" || level === undefined;
			choices.push({
				label: waits ? "Merge when CI passes" : `Merge PR #${pr.number}`,
				key: "m",
				action: { kind: "prefill", text: `/merge ${ref}` },
				done: `Press enter to see the proof once more and merge PR #${pr.number}.`,
			});
		}
		choices.push({
			label: "Leave it for later",
			action: { kind: "later" },
			done: "Left for later. It stays in Needs you.",
		});
		const flat = !boxed(this.width());
		if (flat) {
			// T13's row: o open the PR, d review the diff here, m merge when CI passes, then /why as a command.
			const byKey = (key: string) => choices.find((choice) => choice.key === key);
			const keyed: CardChoice[] = [];
			const open = byKey("o");
			if (open) keyed.push({ ...open, label: "open the PR" });
			keyed.push({ ...(byKey("d") as CardChoice), label: "review the diff here" });
			const merge = byKey("m");
			if (merge) keyed.push({ ...merge, label: merge.label.charAt(0).toLowerCase() + merge.label.slice(1) });
			keyed.push({
				label: "how this was decided",
				key: "/why",
				action: { kind: "verbs", steps: [{ verb: "why", args: ref }] },
			});
			return { style: "keys", choices: keyed, trailer: "or type to start something else" };
		}
		return {
			style: "box",
			title: "What now?",
			choices: choices.map(({ key: _key, ...choice }) => choice),
			hint: "↑↓ choose · enter confirm · /copy summary · l log · esc back",
			extra: [{ key: "l", action: { kind: "verbs", steps: [{ verb: "log", args: ref }] } }],
		};
	}

	protected rows(context: CardContext): string[] {
		return boxed(context.width) ? this.boxedRows(context) : this.flatRows(context);
	}

	/** C08: the green box. */
	private boxedRows(context: CardContext): string[] {
		const view = this.view;
		const proof = view.proof;
		const width = context.width;
		const level = proof?.level;
		const checks = proof?.checks ?? [];
		const title = [
			theme.bold(theme.fg("success", `✓ Proven${level ? ` ${level} of 3` : ""}`)),
			proof?.by ? theme.fg("text", ` by ${proof.by}`) : "",
			theme.fg(
				"muted",
				[level ? NEXT_LEVEL[level] : undefined, taskTook(view, context.now), usedWords(view)]
					.filter((word): word is string => !!word)
					.map((word) => ` · ${word}`)
					.join(""),
			),
		].join("");
		const rows: string[] = [];
		const field = (label: string, value: string, colour: "muted" | "warning" = "muted") =>
			rows.push(labelled(label, 14, value, colour));
		const ran = projectChecks(checks);
		if (ran) {
			const exit = checks.filter((check) => check.kind === "project").every((check) => check.passed)
				? " · exit 0"
				: "";
			field(
				"How",
				theme.fg(
					"text",
					`Relay ran ${ran}${proof?.commit ? ` on commit ${proof.commit}` : ""} in a clean copy${exit}`,
				),
			);
		}
		const counts = [
			proof?.tests ? `${proof.tests.passed} passed · ${proof.tests.failed} failed` : undefined,
			proof?.tests?.added === undefined ? undefined : `${proof.tests.added} new`,
		].filter((word): word is string => !!word);
		const touched =
			proof?.testsTouched === undefined
				? undefined
				: `${proof.testsTouched} existing tests changed, skipped or deleted`;
		if (counts.length > 0 || touched) {
			field(
				"Tests",
				`${theme.fg("text", counts.join(" · "))}${counts.length > 0 && touched ? theme.fg("text", " · ") : ""}${touched ? theme.fg("text", touched) : ""}`,
			);
		}
		const reproduced = reproducedWords(view, "boxed");
		if (reproduced) field("Reproduced", theme.fg("text", reproduced));
		for (const requirement of view.requirements) {
			const check = requirementCheck(checks, requirement.id);
			const glyph = check?.passed
				? theme.fg("success", "✓")
				: check?.passed === false
					? theme.fg("error", "✗")
					: theme.fg("dim", "·");
			const test = check?.test ? theme.fg("muted", check.test) : check ? "" : theme.fg("muted", "not checked");
			rows.push(
				`${glyph} ${theme.fg("text", `${requirement.id}  ${pad(cutCells(requirement.text, 31), 33)}`)}${test}`,
			);
		}
		field("Not verified", theme.fg("text", notVerifiedOf(view, false).join(" · ")), "warning");
		const scope = proof?.scope;
		if (scope) field("Scope", theme.fg("text", scopeWords(scope, true)));
		if (proof?.review)
			field("Review", theme.fg("text", `${shortModelName(proof.review.by)}: "${proof.review.quote}"`));
		field("Log", theme.fg("text", logWords(view)));
		if (view.arms.length > 1) {
			rows.push(BOX_RULE, theme.bold(theme.fg("text", "The race")));
			for (const arm of view.arms) rows.push(this.raceRow(arm));
			const removed = view.arms.length === 2 ? "both sandboxes removed" : `${view.arms.length} sandboxes removed`;
			const understood =
				view.understandPct === undefined
					? undefined
					: `understanding the task ${view.understandPct < 1 ? "<1" : Math.round(view.understandPct)}% of Claude`;
			rows.push(theme.fg("muted", [understood, removed].filter((word) => word).join(" · ")));
		}
		const pr = view.pullRequest;
		if (pr) {
			rows.push(BOX_RULE);
			rows.push(
				`${theme.bold(theme.fg("text", pad(`PR #${pr.number}`, 9)))}${pr.title ? theme.fg("text", pr.title) : ""}`,
			);
			const words = [pr.draft ? "draft" : undefined, "proof is in the PR body"].filter((word) => word).join(" · ");
			rows.push(
				`${" ".repeat(9)}${theme.fg("text", `${view.branch} → main`)}${theme.fg("muted", ` · ${words}`)}${this.ciWords(context)}`,
			);
		}
		return [...this.claimLines(width), ...box(width, "proven", title, rows)];
	}

	/**
	 * C08's lines above the box: each agent's claim and what Relay's check made of it (H5), then that Relay ran the
	 * proof itself. "●  codex  said done at 07:02 · 4 files · +74 −2 · after Relay's check: proven ✓".
	 */
	private claimLines(width: number): string[] {
		const view = this.view;
		const said = view.arms.filter((arm) => arm.saidDoneAt !== undefined);
		if (said.length === 0) return [];
		const lines = said.map((arm) => {
			const ended = arm.ended;
			const proven = ended?.proven === true || (ended?.picked === true && ended.proven !== false);
			const change = arm.change
				? [files(arm.change.files), `+${arm.change.added}${arm.change.removed ? ` −${arm.change.removed}` : ""}`]
				: [];
			const head = [`said done at ${clockWords(arm.saidDoneAt ?? 0)}`, ...change].join(" · ");
			const verdict = proven
				? `${theme.fg("muted", " · after Relay's check: ")}${theme.fg("success", "proven ✓")}`
				: ended?.proven === false
					? `${theme.fg("muted", " · after Relay's check: ")}${theme.fg("error", "proof failed ✗")}`
					: theme.fg(
							"muted",
							` · not verified${ended?.ending === "superseded" && view.proof?.by ? ` · its check stopped when ${view.proof.by} was proven` : ""}`,
						);
			return cutCells(
				`${theme.fg("muted", "● ")} ${agentChip(arm.name)}  ${theme.fg("muted", head)}${verdict}`,
				width,
			);
		});
		lines.push(
			cutCells(
				`${theme.fg("success", "●")} ${theme.fg("text", "Relay ran the proof itself, on a clean copy")} ${theme.fg("muted", "(ctrl+o full transcript)")}`,
				width,
			),
		);
		return lines;
	}

	/** C08 "· CI ⠧ running 1m 12s": the pull request's CI as last read, moving while it runs. */
	private ciWords(context: CardContext): string {
		const ci = this.view.proof?.ci;
		if (!ci) return "";
		const lead = theme.fg("muted", " · CI ");
		switch (ci.state) {
			case "pending": {
				const glyph = context.live ? runningGlyph(context.tick) : "●";
				const since = ci.since === undefined ? "" : ` ${took(context.now - ci.since)}`;
				return `${lead}${theme.fg("warning", `${glyph} running${since}`)}`;
			}
			case "passed":
				return `${lead}${theme.fg("success", "✓ passed")}`;
			case "failed":
				return `${lead}${theme.fg("error", "✗ failed")}`;
			case "none":
				return theme.fg("muted", " · no CI on the pull request");
		}
	}

	/** One agent in C08's race. */
	private raceRow(arm: ArmView): string {
		const view = this.view;
		const ended = arm.ended;
		const proven = ended?.proven === true || (ended?.picked === true && ended.proven !== false);
		const name = ` ${pad(agentChip(arm.name), 10)}`;
		if (proven) {
			const change = arm.change
				? `${theme.fg("text", files(arm.change.files))} ${plusMinus(arm.change.added, arm.change.removed)}`
				: "";
			const parts = [
				change,
				arm.usage5hPct === undefined ? "" : theme.fg("text", `${arm.name} ${arm.usage5hPct}%`),
				ended?.durationMs === undefined ? "" : theme.fg("text", took(ended.durationMs)),
				ended?.picked
					? `${theme.fg("text", "picked")}   ${theme.fg("muted", `${shortModelName(arm.model)}, as configured`)}`
					: "",
			].filter((part) => part);
			return `${name}${theme.fg("success", pad("proven ✓", 11))}${parts.join("   ")}`;
		}
		const verdict = ended?.proven === false ? "✗ failed" : ended ? "✗ stopped" : "working";
		const checks = arm.checks ?? [];
		const rest = [
			ended?.ending === "superseded" && view.proof?.by ? `when ${view.proof.by} was proven` : ended?.why,
			checks.length > 0
				? `${checks.filter((check) => check.passed !== null).length} of ${checks.length} checks done`
				: undefined,
			ended?.proven === undefined ? "not verified" : undefined,
			arm.usage5hPct === undefined ? undefined : `${usageName(arm.name)} ${arm.usage5hPct}%`,
			arm.branch ? "branch kept" : undefined,
		]
			.filter((word): word is string => !!word)
			.join(" · ");
		return `${name}${theme.fg("muted", `${pad(verdict, 11)}${rest}`)}`;
	}

	/** T13: flat rows under "✓ Proven L1 by codex in 9m 04s". */
	private flatRows(context: CardContext): string[] {
		const view = this.view;
		const proof = view.proof;
		const width = context.width;
		const checks = proof?.checks ?? [];
		const picked = pickedArm(view);
		const head = `Proven${proof?.level ? ` ${proof.level}` : ""}${proof?.by ? ` by ${proof.by}` : ""}${
			view.times.startedAt === undefined ? "" : ` in ${taskTook(view, context.now)}`
		}`;
		const after = [
			picked ? `${shortModelName(picked.model)}, as configured` : undefined,
			picked?.usage5hPct !== undefined && picked.plan
				? `used ${picked.usage5hPct}% of your ${planWord(picked.plan.provider)} 5-hour window`
				: undefined,
		].filter((word): word is string => !!word);
		const lines = [
			"",
			cutCells(
				`${theme.fg("success", "✓")} ${theme.fg("text", head)}${after.length > 0 ? theme.fg("muted", `  · ${after.join(" · ")}`) : ""}`,
				width,
			),
		];
		const ran = projectChecks(checks);
		if (ran) {
			const tail = [
				checks.filter((check) => check.kind === "project").every((check) => check.passed) ? "exit 0" : undefined,
				proof?.tests ? `${proof.tests.passed} passed · ${proof.tests.failed} failed` : undefined,
			].filter((word): word is string => !!word);
			lines.push(
				cutCells(
					`  ${theme.fg("muted", `Relay ran ${ran} itself${proof?.commit ? ` on commit ${proof.commit}` : ""} in a clean copy${tail.length > 0 ? " · " : ""}`)}${theme.fg("text", tail.join(" · "))}`,
					width,
				),
			);
		}
		if (view.requirements.length > 0) {
			lines.push("");
			for (const requirement of view.requirements) {
				const check = requirementCheck(checks, requirement.id);
				const test = check?.test ? theme.fg("muted", check.test) : check ? "" : theme.fg("muted", "not checked");
				lines.push(
					cutCells(
						`  ${theme.fg("text", `${requirement.id}  ${pad(cutCells(requirement.text, 31), 33)}`)}${test}`,
						width,
					),
				);
			}
		}
		lines.push("");
		const field = (label: string, value: string) =>
			lines.push(cutCells(`  ${labelled(label, 15, theme.fg("text", value))}`, width));
		const reproduced = reproducedWords(view, "flat");
		if (reproduced) field("reproduced", reproduced);
		const tests = [
			proof?.tests?.added === undefined ? undefined : `${proof.tests.added} new`,
			proof?.testsTouched === undefined
				? undefined
				: `${proof.testsTouched} existing tests changed, skipped or deleted`,
		].filter((word): word is string => !!word);
		if (tests.length > 0) field("tests", tests.join(" · "));
		if (proof?.scope) field("scope", scopeWords(proof.scope, false));
		field("not verified", notVerifiedOf(view).join(" · "));
		if (proof?.review) field("review", `${shortModelName(proof.review.by)}: "${proof.review.quote}"`);
		if (view.arms.length > 0) {
			lines.push("");
			for (const arm of view.arms) lines.push(cutCells(this.flatArmRow(arm), width));
		}
		const pr = view.pullRequest;
		if (pr) {
			const change = proof?.scope ?? picked?.change;
			const parts = [
				`${theme.fg("text", `${view.branch} → main`)}`,
				change ? `${theme.fg("text", files(change.files))}  ${plusMinus(change.added, change.removed)}` : undefined,
				theme.fg("muted", `sandboxes removed · every command in ${APP_NAME} log ${taskRef(view)} · bell sent`),
			].filter((part): part is string => !!part);
			lines.push(
				"",
				cutCells(`  ${theme.fg("text", `PR #${pr.number}`)}  ${parts.join(theme.fg("muted", "  ·  "))}`, width),
			);
		}
		return lines;
	}

	/** T13 "codex          said done 07:02 → proven ✓        Relay's check: 419 passed · 0 failed · this is the PR below". */
	private flatArmRow(arm: ArmView): string {
		const view = this.view;
		const ended = arm.ended;
		const proven = ended?.proven === true || (ended?.picked === true && ended.proven !== false);
		const said = arm.saidDoneAt === undefined ? "said done" : `said done ${clockWords(arm.saidDoneAt)}`;
		const verdict = proven
			? theme.fg("success", pad("proven ✓", 16))
			: ended?.proven === false
				? theme.fg("error", pad("proof failed ✗", 16))
				: theme.fg("muted", pad(ended ? "stopped" : "not verified yet", 16));
		const tests = view.proof?.tests;
		const rest = proven
			? [
					tests ? `Relay's check: ${tests.passed} passed · ${tests.failed} failed` : "Relay's check passed",
					view.pullRequest ? "this is the PR below" : undefined,
				]
			: [
					// A race loss is not a failure (H5): "stopped · when codex was proven · not verified".
					ended?.ending === "superseded" && view.proof?.by ? `when ${view.proof.by} was proven` : ended?.why,
					ended && ended.proven === undefined ? "not verified" : undefined,
					arm.usage5hPct === undefined ? undefined : `${arm.usage5hPct}% of ${usageName(arm.name)}`,
					arm.branch ? `kept on ${arm.branch}` : undefined,
				];
		return `  ${theme.fg("text", pad(arm.name, 15))}${theme.fg("muted", `${said} → `)}${verdict}${theme.fg(
			"muted",
			rest.filter((word) => word).join(" · "),
		)}`;
	}
}

/** "R1–R4 failed on main a41e1c and pass on a4c9e12" (C08) or "R1–R4 fail on main a41e1c, pass here" (T13). */
function reproducedWords(view: TaskView, style: "boxed" | "flat"): string | undefined {
	const proof = view.proof;
	const reproduce = proof?.checks.find((check) => check.kind === "reproduce");
	if (!reproduce?.passed) return reproduce?.detail;
	const range = requirementRange(view);
	if (!range || !proof?.base) return reproduce.detail;
	return style === "boxed"
		? `${range} failed on main ${proof.base}${proof.commit ? ` and pass on ${proof.commit}` : ""}`
		: `${range} fail on main ${proof.base}, pass here`;
}

/** "4 files, all in the plan · no new packages · +74 −2". */
function scopeWords(scope: NonNullable<NonNullable<TaskView["proof"]>["scope"]>, withSize: boolean): string {
	return [
		`${files(scope.files)}${scope.allInPlan ? ", all in the plan" : ""}`,
		scope.newPackages === 0 ? "no new packages" : scope.newPackages ? `${scope.newPackages} new packages` : undefined,
		withSize ? `+${scope.added} −${scope.removed}` : undefined,
	]
		.filter((word) => word)
		.join(" · ");
}
