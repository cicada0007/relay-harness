/**
 * What the verifier may spend (D-99): the task's budget less what its arms spent, every check together. A model call is
 * priced at its most before it is made (every round of it, its whole answer, at the model's list prices) and made only
 * when that fits; a check machine's cost is counted once it is known, and none starts once the budget is spent. A check
 * that does not fit is recorded as not run, with why, never run over the budget.
 */

import type { Api, Model } from "@relay/ai";
import { usdText } from "../../sandbox/e2b-pricing.js";

/** Characters a token stands for when a request is priced before it is sent. Low, so the guess errs high. */
export const CHARS_PER_TOKEN = 3;

export class VerifyBudget {
	private spentUsd = 0;

	constructor(readonly limitUsd: number) {}

	/** What the verifier has spent so far. */
	get spent(): number {
		return this.spentUsd;
	}

	remaining(): number {
		return this.limitUsd - this.spentUsd;
	}

	spend(usd: number): void {
		if (Number.isFinite(usd) && usd > 0) this.spentUsd += usd;
	}

	/** Why something that could cost up to `usd` may not start, or undefined when it may. */
	refusal(usd = 0): string | undefined {
		const left = this.remaining();
		if (!(left > 0)) return "the task's budget is spent";
		if (usd > left) return `it could cost up to ${usdText(usd)}, and the task's budget has ${usdText(left)} left`;
		return undefined;
	}
}

/**
 * The most one model call could cost: each round's request, which carries the rounds before it, and a whole answer, at
 * the model's prices, its long-context prices when the request is past their threshold.
 */
export function worstCallUsd(model: Model<Api>, promptChars: number, maxTokens: number, rounds: number): number {
	const request = Math.ceil(promptChars / CHARS_PER_TOKEN);
	let total = 0;
	for (let round = 0; round < rounds; round++) {
		const input = request + round * (maxTokens + 200);
		const long = model.cost.longContext;
		const price = long && input > long.above ? long : model.cost;
		total += (input * price.input + maxTokens * price.output) / 1_000_000;
	}
	return total;
}
