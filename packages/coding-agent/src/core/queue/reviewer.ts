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
import { type DeciderAnswer, type DeciderCall, reviewRunWithDecider, reviewTaskWithDecider } from "./decider.js";
import { resolveModel } from "./models.js";
import type { DeciderBudget, Routing } from "./router.js";

export interface QueueReviewerOptions {
	routing: Routing;
	budget: DeciderBudget;
	log?: (line: string) => void;
}

export class QueueReviewer implements TaskReviewer {
	constructor(private readonly options: QueueReviewerOptions) {}

	reviewTask(input: TaskReviewInput): Promise<ReviewOutcome<TaskReview>> {
		return this.review((call) => reviewTaskWithDecider(call, input), input.signal);
	}

	reviewRun(input: RunReviewInput): Promise<ReviewOutcome<RunReview>> {
		return this.review((call) => reviewRunWithDecider(call, input), input.signal);
	}

	private async review<T>(
		ask: (call: DeciderCall) => Promise<DeciderAnswer<T>>,
		signal: AbortSignal | undefined,
	): Promise<ReviewOutcome<T>> {
		const { routing, budget } = this.options;
		const decider = routing.policy.tiers.decider;
		if (routing.oneModel) {
			return { costUsd: 0, skipped: "one_model" };
		}
		if (budget.exhausted) {
			return { decider, costUsd: 0, skipped: "budget" };
		}
		const answer = await ask({
			model: resolveModel(routing.registry, decider),
			registry: routing.registry,
			...(signal ? { signal } : {}),
		});
		budget.record(answer.costUsd, answer.calls);
		if (answer.value === undefined) {
			return { decider, costUsd: answer.costUsd, skipped: "failed", note: answer.error ?? "no answer" };
		}
		return { review: answer.value, decider, costUsd: answer.costUsd };
	}
}
