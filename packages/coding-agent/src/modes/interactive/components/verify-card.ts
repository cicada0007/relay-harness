/**
 * THE VERIFYING CARD (C07, T12; wave 2 of the redesign, C-e, 30 Oct 2026). An agent said done, and Relay runs the proof
 * itself on a clean copy of its final commit (E5). The card shows each candidate's checks as they run, from the task's
 * view (`ArmView.checks`, else the proof's own `checks` for the agent it is about):
 *
 *     Verifying · Relay runs the proof itself, not the agent · clean copy of each final commit
 *
 *     codex gpt-6.1-sol · commit a4c9e12
 *     ✓ Reproduce       R1–R4 fail on main a41e1c
 *     ✓ pnpm test       exit 0 · 419 passed · 0 failed · 41.0s
 *     ✓ Test integrity  0 existing tests changed, skipped or deleted
 *     ⠼ R4              Running tests › limits anonymous uploads by IP · 3s
 *     ○ Cross-review by opus-5.5
 *
 *     claude opus-5.5
 *     ○ Relay's checks start once it says done
 *
 *     Stops as soon as one is proven. L1 when Relay's tests pass · L2 after your CI · L3 is your approval.
 *     ⠹ Verifying upload-limits 1m 02s · codex 7 of 9 · claude 0 of 6 · codex 11% · claude 9% of 5h
 *
 * Rules it keeps (T00): "said done" stays "not verified yet" until Relay's check; green comes only from Relay's own
 * checks; one moving cell per running check on the shared clock (M01), ● under reduced motion. It is live while it is
 * the last thing in the chat and the task is still verifying; after that it keeps what it showed, and the proven or
 * stop card comes after it. It has no menu: nothing is asked while Relay checks.
 */

import { motionClock, runningGlyph } from "@relay/tui";
import { durationWords } from "../../../cli/task-words.js";
import type { ArmView, ProofCheck, TaskView } from "../../../core/tasks/view.js";
import { theme } from "../theme/theme.js";
import { type CardContext, ChatCard, cutCells, padCells } from "./chat-card.js";
import type { ChatSurfaceHost } from "./chat-surface.js";

/** A check's glyph: ✓ passed (green: Relay's own check), ✗ failed, a moving cell while it runs, ○ not started. */
export function checkGlyph(check: ProofCheck, context: Pick<CardContext, "tick" | "live">, offset = 0): string {
	if (check.passed === true) return theme.fg("success", "✓");
	if (check.passed === false) return theme.fg("error", "✗");
	// Not passed or failed yet: running when it already says what it is doing, else not started.
	if (check.detail) return theme.fg("working", context.live ? runningGlyph(context.tick, { offset }) : "●");
	return theme.fg("dim", "○");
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

/** One check as a row: glyph, name in a fixed column, what it ran and saw. */
export function checkRow(check: ProofCheck, context: CardContext, offset: number): string {
	const name = check.requirement && check.name === check.requirement ? check.requirement : check.name;
	const nameColumn = context.width >= 100 ? 16 : 14;
	const detail = check.detail ? theme.fg("muted", check.detail) : "";
	return cutCells(
		` ${checkGlyph(check, context, offset)} ${theme.fg("text", padCells(name, nameColumn))}${detail}`,
		context.width,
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
		const view = this.view;
		const lines = [
			` ${theme.bold(theme.fg("text", "Verifying"))}${theme.fg("muted", " · Relay runs the proof itself, not the agent · clean copy of each final commit")}`,
		];
		let offset = 0;
		for (const arm of view.arms) {
			const commit = view.proof?.by === arm.name && view.proof.commit ? ` · commit ${view.proof.commit}` : "";
			lines.push("", ` ${theme.fg("text", `${arm.name} ${arm.model}`)}${theme.fg("dim", commit)}`);
			const checks = checksOf(view, arm);
			if (checks.length > 0) {
				for (const check of checks) lines.push(checkRow(check, context, offset++));
			} else if (arm.ended && arm.ended.proven === undefined) {
				lines.push(
					` ${theme.fg("dim", "·")} ${theme.fg("muted", `not verified · ${arm.ended.why ?? arm.ended.ending}`)}`,
				);
			} else if (arm.phase === "said-done" || arm.phase === "verifying") {
				lines.push(
					` ${theme.fg("dim", "◇")} ${theme.fg("muted", "said done · not verified yet · Relay's checks start on its final commit")}`,
				);
			} else {
				lines.push(
					` ${theme.fg("dim", "○")} ${theme.fg("muted", "Relay's checks on its final commit show here as they run")}`,
				);
			}
		}
		lines.push(
			"",
			` ${theme.fg("muted", view.arms.length > 1 ? "Stops as soon as one is proven." : "Relay's checks decide; the agent's word is not enough.")}${theme.fg("dim", " L1 when Relay's tests pass · L2 after your CI · L3 is your approval.")}`,
		);
		lines.push(this.liveLine(context));
		return lines;
	}

	/** C07's live line: one moving cell, the task's verify clock, each agent's checks done, and plan usage. */
	private liveLine(context: CardContext): string {
		const view = this.view;
		const glyph = theme.fg("working", context.live ? runningGlyph(context.tick) : "●");
		const since = view.times.startedAt;
		const parts = [`Verifying ${view.name}${since === undefined ? "" : ` ${durationWords(context.now - since)}`}`];
		for (const arm of view.arms) {
			const checks = checksOf(view, arm);
			if (checks.length > 0) parts.push(`${arm.name} ${doneOf(checks)}`);
		}
		const used = view.arms
			.filter((arm) => arm.usage5hPct !== undefined)
			.map((arm) => `${arm.name} ${arm.usage5hPct}%`);
		if (used.length > 0) parts.push(`${used.join(" · ")} of 5h`);
		return cutCells(` ${glyph} ${theme.fg("text", parts.join(" · "))}`, context.width);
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

/** True while Relay checks the task's attempts: C07's moment. */
export function verifying(view: TaskView): boolean {
	return (view.state === "running" || view.state === "needs-answer") && view.phase === "verifying";
}
