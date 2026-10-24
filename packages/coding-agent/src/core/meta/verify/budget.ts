/**
 * What the verifier may spend (D-99): the task's budget less what its arms spent, every check together. A model call is
 * priced at its most before it is made (every round of it, its whole answer, at the model's list prices) and made only
 * when that fits, and held while it runs so checks made at once cannot both spend it; a check machine's cost is counted
 * once it is known, and none starts once the budget is spent. A check that does not fit is recorded as not run, with
 * why, never run over the budget.
 *
 * Amended in round 3 on 25 Oct 2026 (D-99): the limit may move. While arms still work, what they may yet spend is held
 * back from it (the verifier checks the attempts that ended meanwhile), and once every arm has ended it is the task's
 * budget less what they spent, as before. A view of the budget (`view`) spends and holds the same money and counts the
 * times it said no on its own, so a check made while the arms work can tell whether the budget cut it short.
 */

import type { Api, Model } from "@relay/ai";
import { usdText } from "../../sandbox/e2b-pricing.js";

/** Characters a token stands for when a request is priced before it is sent. Low, so the guess errs high. */
export const CHARS_PER_TOKEN = 3;

/** The money a budget and its views share. */
interface Ledger {
	spentUsd: number;
	/** What calls under way could still cost, held so checks made at the same time cannot spend it twice. */
	heldUsd: number;
	limit: () => number;
}

export class VerifyBudget {
	/** How many times this budget, or a view of it, said no for want of money. */
	refusals = 0;
	private readonly ledger: Ledger;

	/** `limit`: what the verifier may spend, or how to read it now when it moves (round 3). */
	constructor(
		limit: number | (() => number),
		private readonly parent?: VerifyBudget,
		ledger?: Ledger,
	) {
		this.ledger = ledger ?? { spentUsd: 0, heldUsd: 0, limit: typeof limit === "function" ? limit : () => limit };
	}

	/** What the verifier may spend in all, now. */
	get limitUsd(): number {
		return this.ledger.limit();
	}

	/** What the verifier has spent so far. */
	get spent(): number {
		return this.ledger.spentUsd;
	}

	remaining(): number {
		return this.limitUsd - this.ledger.spentUsd - this.ledger.heldUsd;
	}

	/** Holds `usd` for a call under way; the returned function lets it go once the call's real cost is spent. */
	hold(usd: number): () => void {
		const held = Number.isFinite(usd) && usd > 0 ? usd : 0;
		this.ledger.heldUsd += held;
		let released = false;
		return () => {
			if (released) return;
			released = true;
			this.ledger.heldUsd -= held;
		};
	}

	spend(usd: number): void {
		if (Number.isFinite(usd) && usd > 0) this.ledger.spentUsd += usd;
	}

	/** Why something that could cost up to `usd` may not start, or undefined when it may. */
	refusal(usd = 0): string | undefined {
		const left = this.remaining();
		if (!(left > 0)) {
			this.refused();
			return "the task's budget is spent";
		}
		if (usd > left) {
			this.refused();
			return `it could cost up to ${usdText(usd)}, and the task's budget has ${usdText(left)} left`;
		}
		return undefined;
	}

	/** Counts a no for want of money that was worded elsewhere. */
	refused(): void {
		this.refusals++;
		this.parent?.refused();
	}

	/** The same money, with a count of its own of the times it said no (round 3). */
	view(): VerifyBudget {
		return new VerifyBudget(0, this, this.ledger);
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
