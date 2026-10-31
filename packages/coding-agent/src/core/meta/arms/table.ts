/**
 * EACH ARM, IN A ROW (D-98, amended 25 Oct 2026): what every arm of a task was and did, for the task's report, the
 * pull request's proof (D-99) and the run's log. One row an arm: its harness, model, way of working, where it worked,
 * how it ended, what it cost (its E2B sandbox included, and shown), how long it took, and whether it was kept.
 *
 * The rows carry their own words, so the report (written by the supervisor from the run's `meta.pick` event) and the
 * proof (`verify/proof.ts`) say the same thing the same way. `armTable` is the Markdown table both show.
 */

import { usdText } from "../../sandbox/e2b-pricing.js";
import type { ArmEnding, ArmStrategy, FinishedAttempt, HarnessId } from "../types.js";
import { durationText, harnessName, modelWords, strategyWords } from "../verify/words.js";

const MAX_WHY_CHARS = 160;

/** One arm of a task, as the report and the proof show it. */
export interface ArmRow {
	arm: string;
	harness: HarnessId;
	model: string;
	strategy: ArmStrategy;
	where: "local" | "e2b";
	ending: ArmEnding;
	/** Everything it cost, its E2B sandbox included. */
	costUsd: number;
	/** What its E2B sandbox cost, when it worked in one. */
	sandboxUsd?: number;
	durationMs: number;
	picked: boolean;
	error?: string;
	/** Added 31 Oct 2026. What the task had used of the arm's plan's 5-hour window when it ended, for a plan arm. */
	usage5hPct?: number;
	/** The same, in words a person reads. */
	words: {
		harness: string;
		model: string;
		strategy: string;
		where: string;
		ending: string;
		cost: string;
		time: string;
	};
}

/** Every attempt as a row, in the arms' order; `picked` is the arm that was kept, or null. */
export function armRows(attempts: readonly FinishedAttempt[], picked: string | null): ArmRow[] {
	return attempts.map((attempt) => {
		const { arm } = attempt;
		// Amended 29 Oct 2026: the model it actually ran on, when its session or output said.
		const model = attempt.model ?? arm.model;
		const sandboxUsd = attempt.sandboxUsd !== undefined && attempt.sandboxUsd > 0 ? attempt.sandboxUsd : undefined;
		return {
			arm: arm.id,
			harness: arm.harness,
			model,
			strategy: arm.strategy,
			where: arm.where,
			ending: attempt.ending,
			costUsd: attempt.costUsd,
			...(sandboxUsd === undefined ? {} : { sandboxUsd }),
			durationMs: attempt.durationMs,
			picked: arm.id === picked,
			...(attempt.error ? { error: attempt.error } : {}),
			...(attempt.planUsedPct !== undefined ? { usage5hPct: Math.round(attempt.planUsedPct) } : {}),
			words: {
				harness: harnessName(arm.harness),
				model: modelWords(model),
				strategy: strategyWords(arm.strategy),
				where: arm.where === "e2b" ? "E2B" : "this machine",
				ending: endingText(attempt.ending, attempt.error),
				cost: `${usdText(attempt.costUsd)}${sandboxUsd === undefined ? "" : `, ${usdText(sandboxUsd)} of it E2B`}`,
				time: durationText(attempt.durationMs),
			},
		};
	});
}

/** How an arm ended, in words: "finished", "failed: Codex is not installed on this machine", ... */
export function endingText(ending: ArmEnding, error?: string): string {
	switch (ending) {
		case "finished":
			return "finished";
		case "stopped-at-budget":
			return "stopped at its budget";
		case "timed-out":
			return "was stopped with the task";
		case "cancelled":
			return "stopped: a person cancelled the task";
		case "paused":
			return "stopped: a person paused the task";
		case "superseded":
			// Round 3: stopped while it worked, once another attempt was proven.
			return "stopped: another attempt was proven first";
		default: {
			const why = error?.replace(/\s+/gu, " ").trim();
			if (!why) return "failed";
			return `failed: ${why.length > MAX_WHY_CHARS ? `${why.slice(0, MAX_WHY_CHARS - 1)}…` : why}`;
		}
	}
}

/** The rows as a Markdown table; the kept arm's cell says `mark` ("kept", or the proof's "picked"). */
export function armTable(rows: readonly ArmRow[], mark = "kept"): string[] {
	return [
		"| Attempt | Harness | Model | How it worked | Where | Ended | Cost | Time |",
		"|---|---|---|---|---|---|---|---|",
		...rows.map(
			(row) =>
				`| ${[
					`${row.arm}${row.picked ? ` (${mark})` : ""}`,
					row.words.harness,
					row.words.model,
					row.words.strategy,
					row.words.where,
					row.words.ending,
					row.words.cost,
					row.words.time,
				]
					.map(cell)
					.join(" | ")} |`,
		),
	];
}

/** A table cell: one line, with the bars that would end it escaped. */
function cell(value: string): string {
	return value.replace(/\s+/gu, " ").replace(/\|/gu, "\\|").trim();
}
