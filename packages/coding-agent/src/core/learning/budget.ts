/**
 * Learning's own budget (D-90). With the gate on, refine's model calls — the automatic review, the plan, and replay —
 * spend from a ceiling of their own, per session and per UTC day on this machine. In a queue task they also count as
 * the task's spend and never plan past what the task has left, so learning can never spend outside the task's limits.
 *
 * A call is allowed only when its worst case fits: its prompt at the model's input price and its whole output budget at
 * the output price. Spend is charged from what the call reports afterwards.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Model, Usage } from "@relay/ai";

export const DEFAULT_LEARNING_SESSION_USD = 0.25;
export const DEFAULT_LEARNING_DAY_USD = 1;
const DAY_FILE = "learning-spend.json";

export interface LearningBudgetOptions {
	sessionUsd?: number;
	dayUsd?: number;
	/** The machine's global harness folder, where the day's spend is kept. Without one, only the session counts. */
	harnessDir?: string;
	/** What the task this session works may still spend, when it has a ceiling. */
	remainingTaskUsd?: () => number | undefined;
	/** Called with each call's cost, so the task counts it too. */
	onSpend?: (usd: number) => void;
	now?: () => number;
}

export interface BudgetAnswer {
	ok: boolean;
	/** Why not, in one line. */
	why?: string;
}

function positive(value: number | undefined, fallback: number): number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback;
}

function dayOf(now: number): string {
	return new Date(now).toISOString().slice(0, 10);
}

/** The most one call can cost: `promptChars` of input at the input price and the whole output budget at the output price. */
export function worstCaseUsd(model: Pick<Model<any>, "cost">, promptChars: number, maxOutputTokens: number): number {
	const inputTokens = Math.ceil(promptChars / 3);
	return (inputTokens * model.cost.input + maxOutputTokens * model.cost.output) / 1_000_000;
}

export class LearningBudget {
	readonly sessionUsd: number;
	readonly dayUsd: number;
	private spent = 0;
	private readonly now: () => number;

	constructor(private readonly options: LearningBudgetOptions = {}) {
		this.sessionUsd = positive(options.sessionUsd, DEFAULT_LEARNING_SESSION_USD);
		this.dayUsd = positive(options.dayUsd, DEFAULT_LEARNING_DAY_USD);
		this.now = options.now ?? Date.now;
	}

	/** What this session's learning has spent. */
	get spentUsd(): number {
		return this.spent;
	}

	/** What may still be spent now: the least of the session's ceiling, the day's and the task's. */
	remainingUsd(): number {
		const task = this.options.remainingTaskUsd?.();
		return Math.max(
			0,
			Math.min(
				this.sessionUsd - this.spent,
				this.dayUsd - this.daySpent(),
				task === undefined || !Number.isFinite(task) ? Number.POSITIVE_INFINITY : task,
			),
		);
	}

	/** Whether a call that could cost `worstUsd` may start. */
	allows(worstUsd: number): BudgetAnswer {
		const task = this.options.remainingTaskUsd?.();
		if (task !== undefined && Number.isFinite(task) && worstUsd > task) {
			return { ok: false, why: "the task's budget has too little left for learning" };
		}
		if (this.spent + worstUsd > this.sessionUsd) {
			return { ok: false, why: `learning has spent its $${this.sessionUsd.toFixed(2)} for this session` };
		}
		if (this.daySpent() + worstUsd > this.dayUsd) {
			return { ok: false, why: `learning has spent its $${this.dayUsd.toFixed(2)} for today` };
		}
		return { ok: true };
	}

	/** Charges what a call cost. A cost that is not a number charges nothing. */
	charge(usage: Pick<Usage, "cost"> | undefined): number {
		const usd = usage?.cost?.total;
		if (typeof usd !== "number" || !Number.isFinite(usd) || usd <= 0) return 0;
		this.spent += usd;
		this.addDay(usd);
		try {
			this.options.onSpend?.(usd);
		} catch {
			// The task's own count is its runner's; a failure there must not undo the charge here.
		}
		return usd;
	}

	private daySpent(): number {
		if (!this.options.harnessDir) return this.spent;
		const record = readDay(this.options.harnessDir);
		return record.day === dayOf(this.now()) ? record.usd : 0;
	}

	private addDay(usd: number): void {
		const dir = this.options.harnessDir;
		if (!dir) return;
		const today = dayOf(this.now());
		const record = readDay(dir);
		const next = { day: today, usd: (record.day === today ? record.usd : 0) + usd };
		try {
			mkdirSync(dir, { recursive: true });
			const path = join(dir, DAY_FILE);
			const temp = `${path}.${process.pid}.tmp`;
			writeFileSync(temp, `${JSON.stringify(next)}\n`, { mode: 0o600 });
			renameSync(temp, path);
		} catch {
			// The session's own count still binds.
		}
	}
}

function readDay(dir: string): { day: string; usd: number } {
	const path = join(dir, DAY_FILE);
	if (!existsSync(path)) return { day: "", usd: 0 };
	try {
		const value = JSON.parse(readFileSync(path, "utf8")) as { day?: unknown; usd?: unknown };
		return {
			day: typeof value.day === "string" ? value.day : "",
			usd: typeof value.usd === "number" && Number.isFinite(value.usd) ? value.usd : 0,
		};
	} catch {
		return { day: "", usd: 0 };
	}
}
