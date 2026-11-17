/**
 * The Decider's reviews for `relay queue` (D-49): each verified task before its report is written, and the run once it
 * ends. A review that cannot be had leaves the report to be built from the records (D-44).
 */

import type {
	ReviewOutcome,
	RunReview,
	RunReviewInput,
	TaskReview,
	TaskReviewer,
	TaskReviewInput,
} from "@relay/supervisor";
import type { RelayTaskContext } from "../relay-models/registry.js";
import { type DeciderAnswer, type DeciderCall, reviewRunWithDecider, reviewTaskWithDecider } from "./decider.js";
import { resolveModel } from "./models.js";
import type { DeciderBudget, Routing } from "./router.js";

export interface QueueReviewerOptions {
	routing: Routing;
	budget: DeciderBudget;
	log?: (line: string) => void;
	/** Added 17 Nov 2026 (D-117). The run's id, for the run's review on Relay models. */
	runId?: string;
}

export class QueueReviewer implements TaskReviewer {
	constructor(private readonly options: QueueReviewerOptions) {}

	reviewTask(input: TaskReviewInput): Promise<ReviewOutcome<TaskReview>> {
		return this.review((call) => reviewTaskWithDecider(call, input), input.signal, {
			id: input.task.id,
			limitUsd: () => input.task.budgets.usd,
		});
	}

	reviewRun(input: RunReviewInput): Promise<ReviewOutcome<RunReview>> {
		return this.review(
			(call) => reviewRunWithDecider(call, input),
			input.signal,
			this.options.runId ? { id: this.options.runId } : undefined,
		);
	}

	private async review<T>(
		ask: (call: DeciderCall) => Promise<DeciderAnswer<T>>,
		signal: AbortSignal | undefined,
		relayTask?: RelayTaskContext,
	): Promise<ReviewOutcome<T>> {
		const { routing, budget } = this.options;
		if (routing.oneModel) {
			return { costUsd: 0, skipped: "one_model" };
		}
		if (budget.exhausted) {
			return { decider: routing.policy.tiers.decider, costUsd: 0, skipped: "budget" };
		}
		const answer = await ask({
			model: resolveModel(routing.registry, routing.policy.tiers.decider),
			registry: routing.registry,
			onRefused: (model, refusal) => routing.replaceDecider(model, refusal),
			...(signal ? { signal } : {}),
			...(relayTask ? { relayTask } : {}),
		});
		budget.record(answer.costUsd, answer.calls);
		const decider = answer.model;
		if (answer.value === undefined) {
			return {
				decider,
				costUsd: answer.costUsd,
				tokens: answer.tokens,
				skipped: "failed",
				note: answer.error ?? "no answer",
			};
		}
		return { review: answer.value, decider, costUsd: answer.costUsd, tokens: answer.tokens };
	}
}
