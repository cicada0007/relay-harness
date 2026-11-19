/**
 * WHAT AUTO LEARNS OF RELAY MODELS (D-117): for each kind and difficulty of task, how often each Relay model's attempts
 * were proven (the verifier's rule, D-99; verified where an older line lacks it), what they cost and how long they took,
 * from the router's own record of every arm on this machine (`router/store.ts`, D-101). Nothing new is written: Relay's
 * arms already record the model their session ran on.
 *
 * The swap: once a model has at least `selfModel.minSamples` results in the cell, and so does the table's pick, the
 * pick is swapped for the one proven more often; between two proven equally often, the cheaper per task. A model with
 * fewer results than that is never chosen over the table, and the table's pick is never replaced while it has too few.
 */

import { isRelayModelName, relayModelLabel } from "@relay/ai";
import { armProvenIn, queueFolders, readOutcomes } from "../meta/router/store.js";
import type { ArmOutcome, TaskDifficulty, TaskKind } from "../meta/types.js";

export interface RelayModelCell {
	runs: number;
	proven: number;
	costUsd: number;
	durationMs: number;
}

/** `kind/difficulty` → model (`relay/<slug>`) → what its attempts did. */
export type RelayModelStats = Map<string, Map<string, RelayModelCell>>;

export const cellKey = (kind: TaskKind, difficulty: TaskDifficulty) => `${kind}/${difficulty}`;

/** What Relay's arms on Relay models did, by kind, difficulty and model. A cancelled or paused arm counts for nothing. */
export function relayModelStats(outcomes: readonly ArmOutcome[]): RelayModelStats {
	const stats: RelayModelStats = new Map();
	for (const outcome of outcomes) {
		if (outcome.arm.harness !== "relay" || !isRelayModelName(outcome.arm.model)) continue;
		if (outcome.ending === "cancelled" || outcome.ending === "paused" || outcome.ending === "superseded") continue;
		const key = cellKey(outcome.kind, outcome.difficulty);
		const cell = stats.get(key) ?? new Map<string, RelayModelCell>();
		const model = cell.get(outcome.arm.model) ?? { runs: 0, proven: 0, costUsd: 0, durationMs: 0 };
		model.runs += 1;
		if (armProvenIn(outcome)) model.proven += 1;
		model.costUsd += Number.isFinite(outcome.costUsd) ? outcome.costUsd : 0;
		model.durationMs += Number.isFinite(outcome.durationMs) ? outcome.durationMs : 0;
		cell.set(outcome.arm.model, model);
		stats.set(key, cell);
	}
	return stats;
}

/** Every arm outcome recorded in this machine's queues. */
export function machineOutcomes(agentDir: string): ArmOutcome[] {
	const all: ArmOutcome[] = [];
	for (const { queueDir } of queueFolders(agentDir)) {
		try {
			all.push(...readOutcomes(queueDir));
		} catch {
			// A queue whose record cannot be read teaches nothing.
		}
	}
	return all;
}

/**
 * The model to code with in place of the table's `pick`, when this machine's results say one does better: proven more
 * often, or as often for less. Only models `may` allows; only with `minSamples` results for both. Undefined: keep it.
 */
export function learnedSwap(input: {
	stats: RelayModelStats;
	kind: TaskKind;
	difficulty: TaskDifficulty;
	pick: string;
	minSamples: number;
	may: (model: string) => boolean;
}): { model: string; why: string } | undefined {
	const cell = input.stats.get(cellKey(input.kind, input.difficulty));
	const own = cell?.get(input.pick);
	if (!cell || !own || own.runs < input.minSamples) return undefined;
	const rate = (each: RelayModelCell) => each.proven / each.runs;
	const perTask = (each: RelayModelCell) => each.costUsd / each.runs;
	let best: { model: string; cell: RelayModelCell } | undefined;
	for (const [model, each] of cell) {
		if (model === input.pick || each.runs < input.minSamples || !input.may(model)) continue;
		const better = rate(each) > rate(own) || (rate(each) === rate(own) && perTask(each) < perTask(own));
		if (!better) continue;
		if (
			!best ||
			rate(each) > rate(best.cell) ||
			(rate(each) === rate(best.cell) && perTask(each) < perTask(best.cell))
		) {
			best = { model, cell: each };
		}
	}
	if (!best) return undefined;
	const words = (model: string, each: RelayModelCell) =>
		`${relayModelLabel(model)} was proven ${each.proven} of ${each.runs} times for about $${perTask(each).toFixed(2)} a task`;
	return {
		model: best.model,
		why: `Learned here: ${words(best.model, best.cell)}, ${words(input.pick, own)}.`,
	};
}
