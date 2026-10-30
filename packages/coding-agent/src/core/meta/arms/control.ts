/**
 * A PERSON'S STEER AND BUDGET, FOR EVERY ARM (D-98, amended 25 Oct 2026).
 *
 * A Relay arm reads the queue's control channel itself, as any queue attempt does, so a person's message reaches its
 * session and a budget change its spend limit. Claude Code and Codex cannot be told anything while they run, so the
 * meta-harness's runner reads the channel for them (`queue-runner.ts`) and hands what it finds to this hub:
 *
 * - **A message** is queued for each such arm and given to it as one more round once its current one ends, in the
 *   same copy of the repository, the way the verifier's one repair try is (`run-arms.ts`).
 * - **A budget** is the most each arm may spend from then on: never more than the share the router gave it, since
 *   Claude Code holds the `--max-budget-usd` it started with. An arm that has already spent the new budget is stopped
 *   at once, and one that reaches it later is stopped then.
 */

/** What one arm reads of a person's control commands. */
export interface ArmControl {
	/** The messages a person sent that this arm has not been given yet, oldest first. Each is given once. */
	takeMessages(): string[];
	/** The most the arm may spend now: its own budget, or less when a person lowered the task's. */
	limitUsd(armBudgetUsd: number): number;
	/** Calls `listener` with the person's new budget each time they change it. Returns how to stop listening. */
	onBudget(listener: (usd: number) => void): () => void;
}

/** One task's commands, for every arm of it that does not read the control channel itself. */
export class ArmSteering {
	private readonly messages: string[] = [];
	private budgetUsd: number | undefined;
	private readonly listeners = new Set<(usd: number) => void>();

	private readonly stops = new Map<string, AbortController>();

	/** Added 30 Oct 2026 (T10): a person stopped one agent, by the name rows show ("claude"). */
	stopArm(name: string): void {
		this.armStop(name).abort(new Error(`a person stopped ${name}`));
	}

	/** Aborts when a person stops the agent of that name; the other agents go on. */
	armSignal(name: string): AbortSignal {
		return this.armStop(name).signal;
	}

	private armStop(name: string): AbortController {
		let stop = this.stops.get(name);
		if (!stop) {
			stop = new AbortController();
			this.stops.set(name, stop);
		}
		return stop;
	}

	/** A person's message for the task. */
	message(text: string): void {
		if (text.trim()) this.messages.push(text.trim());
	}

	/** A person's new spend limit for the task. */
	budget(usd: number): void {
		if (!Number.isFinite(usd) || usd < 0) return;
		this.budgetUsd = usd;
		for (const listener of this.listeners) listener(usd);
	}

	/** What one arm reads, from the first message on. */
	forArm(): ArmControl {
		let given = 0;
		return {
			takeMessages: () => {
				const fresh = this.messages.slice(given);
				given = this.messages.length;
				return fresh;
			},
			limitUsd: (armBudgetUsd) =>
				this.budgetUsd === undefined ? armBudgetUsd : Math.min(armBudgetUsd, this.budgetUsd),
			onBudget: (listener) => {
				this.listeners.add(listener);
				return () => this.listeners.delete(listener);
			},
		};
	}
}

/** What an arm is told in its follow-up round for a person's messages: the queue's own words for a steer. */
export function steerText(messages: readonly string[]): string {
	return messages.map((text) => `A person watching the run says: ${text}`).join("\n\n");
}
