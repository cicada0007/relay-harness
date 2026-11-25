/**
 * THE CHECKING CARD (C07, T12; wave 2 of the redesign, C-e, 30 Oct 2026; drawn as the canvas draws it, 30 Oct 2026; in
 * the TUI craft spec §6's words, 25 Nov 2026: "Checking the work…", what was checked, never a level).
 * An agent said done, and Relay runs your tests itself on a clean copy of its final commit (E5). The card shows each
 * candidate's checks as they run, from the task's view (`ArmView.checks`, else the proof's own for the agent it is
 * about).
 *
 * From 140 columns (Chat UI · full, C07), no box (a status, §1.5): the ● state line, one column per candidate under it,
 * and what Relay runs at the foot. The canvas drew it in a box:
 *
 *     ╭─Checking the work… · Relay runs your tests itself, not the agent · clean copy of each final commit────╮
 *     │  codex  gpt-6.1-sol · commit a4c9e12                       claude  opus-5.5 · commit 7b31d08           │
 *     │ ✓ Reproduce      R1–R4 fail on main a41e1c                 ✓ Reproduce      R1–R4 fail on main a41e1c   │
 *     │ ✓ pnpm test      exit 0 · 419 passed · 0 failed · 41.0s    ⠦ pnpm test      302/418 passed · 0 failed   │
 *     │ ⠼ R4  anonymous limited by IP                              ○ Cross-review by gpt-6.1-sol               │
 *     │      Running tests › limits anonymous uploads by IP · 3s   Stops as soon as codex passes.             │
 *     ╰────────────────────────────────────────────────────────────────────────────────────────────────────────╯
 *     ⠹ Checking the work… · upload-limits · 1m 02s · codex 7 of 9 · claude 1 of 7 · ChatGPT 11% · Claude 9% of 5h · …
 *
 * Below 140 (Terminal wireframes, T12) a table, one row per candidate (reproduce · checks · R1…Rn · review · repair),
 * then what the leading candidate is doing now: its command, its tests, the requirement it is on, and what the result
 * will show (tests pass, then your CI, then your review).
 *
 * Rules it keeps (T00): "said done" stays "Checking the work…" until Relay's check; green comes only from Relay's own
 * checks; one moving cell per running check on the shared clock (M01), ● under reduced motion. It is live while it is
 * the last thing in the chat and the task is still verifying; after that it keeps what it showed, and the proven or
 * stop card comes after it. It has no menu: nothing is asked while Relay checks.
 */

import { motionClock, runningGlyph, visibleWidth } from "@relay/tui";
import { taskRef } from "../../../cli/task-words.js";
import { APP_NAME } from "../../../config.js";
import { planSharesShortWords } from "../../../core/plan-usage/words.js";
import type { ArmView, ProofCheck, TaskView } from "../../../core/tasks/view.js";
import { shortModelName } from "../onboarding-agents.js";
import { theme } from "../theme/theme.js";
import { agentChip, boxed, files, pad, requirementRange, took } from "./card-frame.js";
import { type CardContext, ChatCard, clockWords, cutCells } from "./chat-card.js";
import type { ChatSurfaceHost } from "./chat-surface.js";
import { CHECKING_WORK } from "./loop-words.js";

/** C07: each candidate's column is this wide inside the box. */
const COLUMN = 72;

/** A check's glyph: ✓ passed (green: Relay's own check), ✗ failed, a moving cell while it runs, ○ not started. */
export function checkGlyph(check: ProofCheck, context: Pick<CardContext, "tick" | "live">, offset = 0): string {
	if (check.passed === true) return theme.fg("success", "✓");
	if (check.passed === false) return theme.fg("error", "✗");
	// Not passed or failed yet: running when it already says what it is doing, else not started.
	// C07 draws a requirement's moving cell in blue and a command's in amber.
	if (check.detail) {
		return theme.fg(
			check.kind === "requirement" ? "mdLink" : "warning",
			context.live ? runningGlyph(context.tick, { offset }) : "●",
		);
	}
	return theme.fg("muted", "○");
}

/** "7 of 9": how many of an agent's checks are done. */
export function doneOf(checks: readonly ProofCheck[]): string {
	return `${checks.filter((check) => check.passed !== null).length} of ${checks.length}`;
}

/** The checks Relay runs on an agent's commit: its own, else the proof's when the proof is about it. */
export function checksOf(view: TaskView, arm: ArmView): ProofCheck[] {
	if (arm.checks && arm.checks.length > 0) return arm.checks;
	if (view.proof && view.proof.by === arm.name) return view.proof.checks;
	return [];
}

/** The candidate furthest along: the most checks done. */
function leader(view: TaskView): ArmView | undefined {
	let best: ArmView | undefined;
	let most = -1;
	for (const arm of view.arms) {
		const done = checksOf(view, arm).filter((check) => check.passed !== null).length;
		if (done > most) {
			best = arm;
			most = done;
		}
	}
	return best;
}

/** The requirement a check proves: its own field, else the id its name starts with ("R1", "R1 429 on …"). */
export function requirementOf(check: ProofCheck): string | undefined {
	if (check.kind !== "requirement") return undefined;
	return check.requirement ?? /^(R\d+)(?=\s|$)/u.exec(check.name)?.[1];
}

/** "R1  429 on the 11th request" for a requirement check, else its name. */
function checkName(view: TaskView, check: ProofCheck): string {
	const id = requirementOf(check);
	if (!id) return check.name;
	const text = view.requirements.find((requirement) => requirement.id === id)?.text;
	return text ? `${id}  ${text}` : check.name;
}

/**
 * C07: the checks still to come on a candidate behind the leader, so its column and its count say what is left ("claude
 * 1 of 7"): the leader's commands and integrity check it has not started, the requirements as one row ("R1–R4"), the
 * cross-review by the other agent's model, and the one repair (decision 7). Each is ○, not started.
 */
function pendingChecks(view: TaskView, arm: ArmView, lead: ArmView | undefined): ProofCheck[] {
	if (!lead || lead === arm) return [];
	const own = checksOf(view, arm);
	if (own.length === 0) return [];
	const has = (name: string) => own.some((check) => check.name === name);
	const pending: ProofCheck[] = [];
	for (const check of checksOf(view, lead)) {
		if (check.kind === "project" || check.kind === "integrity" || check.kind === "reproduce") {
			if (!has(check.name)) pending.push({ name: check.name, kind: check.kind, passed: null });
		}
	}
	if (!own.some((check) => check.kind === "requirement")) {
		const range = requirementRange(view);
		if (range) pending.push({ name: range, kind: "requirement", passed: null });
	}
	if (!own.some((check) => check.kind === "review") && checksOf(view, lead).some((check) => check.kind === "review")) {
		pending.push({ name: `Cross-review by ${shortModelName(lead.model)}`, kind: "review", passed: null });
	}
	if (pending.length > 0) pending.push({ name: "One repair, if anything fails", kind: "project", passed: null });
	return pending;
}

/** A candidate's checks with what is still to come: C07's column and its count. */
function plannedChecks(view: TaskView, arm: ArmView, lead: ArmView | undefined): ProofCheck[] {
	return [...checksOf(view, arm), ...pendingChecks(view, arm, lead)];
}

/** The agents that used some of their plan, the most first, in §6's short form: "ChatGPT 11% · Claude 9% of 5h". */
function usage(view: TaskView): string {
	return planSharesShortWords(
		view.arms
			.filter((arm) => arm.usage5hPct !== undefined)
			.sort((left, right) => (right.usage5hPct ?? 0) - (left.usage5hPct ?? 0))
			.map((arm) => [arm.plan?.provider ?? arm.name, arm.usage5hPct ?? 0] as const),
	);
}

export class VerifyCard extends ChatCard {
	private stopClock: (() => void) | undefined;

	constructor(host: ChatSurfaceHost, view: TaskView, board: Parameters<ChatCard["update"]>[1]) {
		super(host, view, board);
		this.syncClock();
	}

	protected override fits(view: TaskView): boolean {
		return verifying(view);
	}

	override update(view: TaskView, board: Parameters<ChatCard["update"]>[1]): boolean {
		const fits = super.update(view, board);
		this.syncClock();
		return fits;
	}

	override freeze(): void {
		super.freeze();
		this.syncClock();
	}

	override dispose(): void {
		this.stopClock?.();
		this.stopClock = undefined;
	}

	protected rows(context: CardContext): string[] {
		return boxed(context.width) ? this.boxedRows(context) : this.flatRows(context);
	}

	/** One candidate's column in C07's box. */
	private column(arm: ArmView, context: CardContext, offset: number, lead: ArmView | undefined): string[] {
		const view = this.view;
		const head = ` ${agentChip(arm.name)}${theme.fg("muted", `  ${shortModelName(arm.model)}${arm.commit ? ` · commit ${arm.commit}` : ""}`)}`;
		const rows = [head, ""];
		const checks = plannedChecks(view, arm, lead);
		let moving = offset;
		for (const check of checks) {
			const running = check.passed === null && !!check.detail;
			const name = checkName(view, check);
			if (check.passed === null && !running) {
				rows.push(theme.fg("muted", `○ ${name}`));
				continue;
			}
			if (running) moving += 2;
			const glyph = checkGlyph(check, context, running ? moving : 0);
			if (check.kind === "requirement" || (running && check.kind !== "project")) {
				rows.push(`${glyph} ${theme.fg("text", name)}`);
				if (running && check.detail) rows.push(`     ${theme.fg("muted", check.detail)}`);
			} else {
				rows.push(
					`${glyph} ${theme.fg("text", pad(name, 15))}${check.detail ? theme.fg("muted", check.detail) : ""}`,
				);
			}
		}
		if (checks.length === 0) {
			rows.push(
				theme.fg(
					"muted",
					arm.phase === "said-done"
						? `● ${CHECKING_WORK} · Relay's checks start on its final commit`
						: "○ Relay's checks on its final commit show here as they run",
				),
			);
		}
		if (lead && lead !== arm && view.arms.length > 1)
			rows.push("", theme.fg("muted", `Stops as soon as ${lead.name} passes.`));
		return rows;
	}

	/**
	 * C07, without its box (TUI craft spec §1.5: boxes only around a decision, never a status): the ● state line, the
	 * candidates side by side under it, and what Relay runs, quiet, at the foot. The rows keep the box's columns.
	 */
	private boxedRows(context: CardContext): string[] {
		const view = this.view;
		const lead = leader(view);
		const columns = view.arms.map((arm, index) => this.column(arm, context, index * 2, lead));
		const rows: string[] = [];
		// Two at a time, side by side; a third and fourth under them.
		for (let pair = 0; pair < columns.length; pair += 2) {
			const left = columns[pair] ?? [];
			const right = columns[pair + 1] ?? [];
			if (pair > 0) rows.push("");
			for (let index = 0; index < Math.max(left.length, right.length); index++) {
				const one = left[index] ?? "";
				const two = right[index] ?? "";
				rows.push(two ? `${one}${" ".repeat(Math.max(1, COLUMN - visibleWidth(one)))}${two}` : one);
			}
		}
		return [
			...saidDoneLines(view, context.width),
			this.liveLine(context),
			...rows.map((row) => cutCells(`  ${row}`, context.width)),
			"",
			cutCells(
				`  ${theme.fg("muted", "Relay runs your tests itself on a clean copy of each final commit, not the agent")}`,
				context.width,
			),
		];
	}

	/** C07's live line: one moving cell, the verify clock, each agent's checks done, and plan usage. */
	private liveLine(context: CardContext): string {
		const view = this.view;
		const glyph = context.live ? runningGlyph(context.tick) : "●";
		const since = view.verifyingSince ?? view.times.startedAt;
		const parts: string[] = [view.name];
		if (since !== undefined) parts.push(took(context.now - since));
		const lead = leader(view);
		for (const arm of view.arms) {
			const checks = plannedChecks(view, arm, lead);
			if (checks.length > 0) parts.push(`${arm.name} ${doneOf(checks)}`);
		}
		const used = usage(view);
		if (used) parts.push(used);
		parts.push("esc to interrupt", "ctrl+o full log");
		// §1.1: the state's colour is the glyph's alone.
		return cutCells(
			`${theme.fg("success", glyph)} ${theme.fg("text", CHECKING_WORK)} ${theme.fg("muted", `· ${parts.join(" · ")}`)}`,
			context.width,
		);
	}

	/** T12: the table, then what the leading candidate is doing now. */
	private flatRows(context: CardContext): string[] {
		const view = this.view;
		const width = context.width;
		const lead = leader(view);
		const glyph = context.live ? runningGlyph(context.tick) : "●";
		const since = view.verifyingSince;
		const head = [
			theme.fg("text", `${glyph} ${CHECKING_WORK}${since === undefined ? "" : ` ${took(context.now - since)}`}`),
			theme.fg(
				"muted",
				[
					view.times.startedAt === undefined ? undefined : `task ${took(context.now - view.times.startedAt)}`,
					usage(view) || undefined,
					"Relay runs them itself on a clean copy",
				]
					.filter((word) => word)
					.map((word) => ` · ${word}`)
					.join(""),
			),
		].join("");
		const said = saidDoneSummary(view);
		const lines = [
			...(said ? [cutCells(theme.fg("muted", said), width)] : []),
			"",
			cutCells(`${theme.fg("text", pad(view.name, 15))}${head}`, width),
			"",
		];
		// The table: reproduce, checks, each requirement, review, repair.
		const ids = view.requirements.map((requirement) => requirement.id);
		const at = [17, 30, ...ids.map((_, index) => 40 + index * 5)];
		const reviewAt = (at[at.length - 1] ?? 30) + 6;
		const columns = [...at, reviewAt, reviewAt + 10];
		const labels = ["reproduce", "checks", ...ids, "review", "repair"];
		const place = (cells: string[]) => {
			let line = "";
			cells.forEach((cell, index) => {
				line += " ".repeat(Math.max(1, (columns[index] ?? 0) - visibleWidth(line))) + cell;
			});
			return line;
		};
		lines.push(theme.fg("muted", place(labels)).replace(/^ +/u, (spaces) => spaces));
		let offset = 0;
		for (const arm of view.arms) {
			const checks = checksOf(view, arm);
			const cell = (picked: ProofCheck[]): string => {
				if (picked.length === 0) return theme.fg("muted", "·");
				if (picked.some((check) => check.passed === false)) return theme.fg("error", "✗");
				if (picked.every((check) => check.passed === true)) return theme.fg("success", "✓");
				if (picked.some((check) => check.passed === null && check.detail)) {
					offset += 2;
					return theme.fg("text", context.live ? runningGlyph(context.tick, { offset }) : "●");
				}
				return theme.fg("muted", "·");
			};
			const cells = [
				cell(checks.filter((check) => check.kind === "reproduce")),
				// "checks": the static ones (lint, types, test integrity); the test run itself shows in the requirements.
				cell(
					checks.filter(
						(check) => (check.kind === "project" && !/\btest\b/u.test(check.name)) || check.kind === "integrity",
					),
				),
				...ids.map((id) => cell(checks.filter((check) => requirementOf(check) === id))),
				cell(checks.filter((check) => check.kind === "review")),
				cell(checks.filter((check) => /repair/iu.test(check.name))),
			];
			lines.push(cutCells(`  ${theme.fg("text", arm.name)}${place(cells).slice(2 + arm.name.length)}`, width));
		}
		lines.push("");
		const field = (label: string, value: string) =>
			lines.push(cutCells(`  ${theme.fg("muted", pad(label, 12))}${value}`, width));
		const checks = lead ? checksOf(view, lead) : [];
		const reproduce = checks.find((check) => check.kind === "reproduce");
		const range = requirementRange(view);
		if (reproduce?.passed && range && view.proof?.base) {
			field("reproduce", theme.fg("text", `${range} fail on main ${view.proof.base}, so the task is real`));
		} else if (reproduce?.detail) field("reproduce", theme.fg("text", reproduce.detail));
		const project = checks.filter((check) => check.kind === "project");
		if (lead && project.length > 0) {
			const short = (check: ProofCheck) => check.name.split(/\s+/u).pop() ?? check.name;
			const states = [...project]
				.sort((left, right) => Number(left.passed === null) - Number(right.passed === null))
				.map((check) =>
					check.passed === null ? `${short(check)} running` : `${short(check)} exit ${check.passed ? 0 : 1}`,
				);
			field(
				"command",
				`${theme.fg("text", `${project.map((check) => check.name).join(" · ")} on ${lead.name}'s commit${lead.commit ? ` ${lead.commit}` : ""}`)}${theme.fg("muted", ` · ${states.join(" · ")}`)}`,
			);
		}
		const tests = view.proof?.tests;
		if (tests) {
			const running = project.some((check) => check.passed === null);
			const count = `${running ? `${context.live ? runningGlyph(context.tick, { offset: 4 }) : "●"} ` : ""}${tests.total === undefined ? "" : `${tests.passed + tests.failed} of ${tests.total} · `}${tests.passed} passed · ${tests.failed} failed `;
			const touched = view.proof?.testsTouched;
			field(
				"tests",
				`${theme.fg("text", count)}${touched === undefined ? "" : `${theme.fg("muted", " · ")}${theme.fg("text", `${touched} existing tests changed, skipped or deleted`)}`}`,
			);
		}
		const now = checks.find((check) => check.kind === "requirement" && check.passed === null && check.detail);
		const nowId = now ? requirementOf(now) : undefined;
		if (now && nowId) {
			const text = view.requirements.find((requirement) => requirement.id === nowId)?.text ?? "";
			const doing = `${context.live ? runningGlyph(context.tick, { offset: 3 }) : "●"} ${now.test ? `Running ${now.test}` : now.detail}`;
			field(`${nowId} now`, `${theme.fg("text", text)}  ${theme.fg("muted", doing)}`);
		}
		field("will show", theme.fg("text", "whether your tests pass · then your CI · then it is ready for your review"));
		const first =
			view.arms.length > 1
				? "The first to pass stops the other agent."
				: "Relay's checks decide; the agent's word is not enough.";
		lines.push(
			"",
			cutCells(
				theme.fg(
					"muted",
					`${first}   w watch checks   ctrl+o full test output   ^D detach   ${APP_NAME} log ${taskRef(view)}`,
				),
				width,
			),
		);
		return lines;
	}

	/** T12: "upload-limits ⠧ checking the work" while Relay checks the task's tries. */
	override statusWords(): string | undefined {
		if (this.isFrozen() || !verifying(this.view)) return undefined;
		return `${this.view.name} ${runningGlyph(this.tick)} checking the work`;
	}

	/** One shared clock (M01), held only while the card is live and something runs. */
	private syncClock(): void {
		const moving = !this.isFrozen() && verifying(this.view);
		if (moving && !this.stopClock) {
			this.stopClock = motionClock.subscribe((tick) => {
				this.tick = tick.tick;
				if (tick.mode === "full" || tick.timers) this.host.requestRender();
			});
		} else if (!moving && this.stopClock) {
			this.stopClock();
			this.stopClock = undefined;
		}
	}
}

/**
 * C07's claim lines above the box, one per agent that said done (H5: a claim, quiet, until Relay's check):
 * "●  codex  said done at 07:02 · 4 files · +74 −2 · Checking the work…". The time is the clock's, as T13 reads it.
 */
export function saidDoneLines(view: TaskView, width: number): string[] {
	return view.arms
		.filter((arm) => arm.saidDoneAt !== undefined)
		.map((arm) => {
			const change = arm.change
				? [files(arm.change.files), `+${arm.change.added}${arm.change.removed ? ` −${arm.change.removed}` : ""}`]
				: [];
			const rest = [`said done at ${clockWords(arm.saidDoneAt ?? 0)}`, ...change, CHECKING_WORK].join(" · ");
			return cutCells(`${theme.fg("muted", "● ")} ${agentChip(arm.name)}  ${theme.fg("muted", rest)}`, width);
		});
}

/** T12's quiet line: "· codex said done 07:02 · claude said done 07:50 · Checking the work…". */
export function saidDoneSummary(view: TaskView): string | undefined {
	const said = view.arms.filter((arm) => arm.saidDoneAt !== undefined);
	if (said.length === 0) return undefined;
	const each = said.map((arm) => `${arm.name} said done ${clockWords(arm.saidDoneAt ?? 0)}`);
	return `· ${[...each, CHECKING_WORK].join(" · ")}`;
}

/** True while Relay checks the task's attempts: C07's moment. */
export function verifying(view: TaskView): boolean {
	return (view.state === "running" || view.state === "needs-answer") && view.phase === "verifying";
}
