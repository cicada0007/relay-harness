/**
 * HOW ONE REQUEST COMBINED RELAY MODELS (D-117), for the run's last words: who planned it, which model each piece's
 * kept work came from, who reviewed and who made the final check.
 *
 *     planned by Kimi K3.1 · 4 pieces: 3 on Qwen3 Coder Next, 1 on Kimi K3.1 · reviewed by DeepSeek V3.2 and GLM-5
 *
 * Pieces of a long request are separate queue tasks, each routed by its own difficulty, so one request is worked by
 * several models at once; this only collects what they were.
 */

import { isRelayModelName, relayModelLabel } from "@relay/ai";

export class RelayCombination {
	private planner: string | undefined;
	private readonly pieces = new Map<string, string>();
	private readonly reviewers: string[] = [];
	private readonly finalChecks: string[] = [];

	/** The model that planned the request into pieces, when it is a Relay model. */
	setPlanner(model: string | undefined): void {
		if (model && isRelayModelName(model)) this.planner = model;
	}

	/** The model whose attempt a piece kept. */
	recordPiece(taskId: string, model: string | undefined): void {
		if (model && isRelayModelName(model)) this.pieces.set(taskId, model);
	}

	recordReviewer(model: string): void {
		if (isRelayModelName(model) && !this.reviewers.includes(model)) this.reviewers.push(model);
	}

	recordFinalCheck(model: string): void {
		if (isRelayModelName(model) && !this.finalChecks.includes(model)) this.finalChecks.push(model);
	}

	/** The models whose code the run kept, for the final check's family rule. */
	codeModels(): string[] {
		return [...new Set(this.pieces.values())];
	}

	/** The line, or undefined when no Relay model did any of it. */
	words(): string | undefined {
		const parts: string[] = [];
		if (this.planner) parts.push(`planned by ${relayModelLabel(this.planner)}`);
		if (this.pieces.size > 0) {
			const counts = new Map<string, number>();
			for (const model of this.pieces.values()) counts.set(model, (counts.get(model) ?? 0) + 1);
			const byCount = [...counts.entries()].sort((left, right) => right[1] - left[1]);
			const total = this.pieces.size;
			parts.push(
				total === 1
					? `1 piece on ${relayModelLabel(byCount[0]?.[0] ?? "")}`
					: `${total} pieces: ${byCount.map(([model, count]) => `${count} on ${relayModelLabel(model)}`).join(", ")}`,
			);
		}
		if (this.reviewers.length > 0)
			parts.push(`reviewed by ${listWords(this.reviewers.map((each) => relayModelLabel(each)))}`);
		if (this.finalChecks.length > 0) {
			parts.push(`final check by ${listWords(this.finalChecks.map((each) => relayModelLabel(each)))}`);
		}
		return parts.length > 0 ? parts.join(" · ") : undefined;
	}
}

function listWords(words: readonly string[]): string {
	return words.length <= 1 ? (words[0] ?? "") : `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}`;
}
