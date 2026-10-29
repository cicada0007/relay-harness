/**
 * A TASK'S BUDGET AS A SHARE OF THE PLAN (D-107, the founder's decision 4 of 30 Oct 2026). For a person on a Claude or
 * ChatGPT plan, a task may use up to 25% of each 5-hour window, and Relay keeps 20% of the week for the person: no
 * task starts or goes on once the week is at 80%. A dollar cap applies only where an API key pays, and is shown only
 * there.
 *
 * The share is counted from the plan's own readings: from the window's use when the task started, plus what earlier
 * windows saw it use when a window resets while it runs. Every arm of the task on the same plan counts against the same
 * share (`PlanShares`). What the person uses at the same time in their own Claude Code or Codex counts too: the plan
 * cannot tell them apart, and the share is there to leave the person room.
 */

import type { PlanLimit, PlanProvider, PlanReading } from "./types.js";

/** Decision 4: a task's share of each 5-hour window, in percent. */
export const PLAN_TASK_SHARE_PCT = 25;
/** Decision 4: the part of the week Relay always leaves the person, in percent. */
export const PLAN_WEEK_RESERVE_PCT = 20;

/** How a plan pays for a harness's run: the person's plan, or an API key (dollars). */
export type Billing = "plan" | "api-key";

/** Why a task's arm must stop on its plan. */
export interface PlanStop {
	kind: "share" | "week";
	/** What the task has used of the 5-hour window so far, in percent. */
	usedPct: number;
	/** In plain words, for the log and the task's card. */
	text: string;
}

/** What to do before an arm starts on a plan: go, wait for the window to reset, or not start (the week is kept). */
export type PlanStart = { go: true } | { wait: PlanLimit } | { refuse: string };

const NAMES: Readonly<Record<PlanProvider, string>> = { claude: "Claude", codex: "ChatGPT" };

/** One task's share of one plan's 5-hour window. */
export class PlanShare {
	private baseline: number | undefined;
	private windowResetsAt: number | undefined;
	private earlier = 0;
	private last = 0;

	constructor(
		readonly provider: PlanProvider,
		readonly sharePct: number = PLAN_TASK_SHARE_PCT,
		readonly reservePct: number = PLAN_WEEK_RESERVE_PCT,
	) {}

	/** What the task has used of the 5-hour window so far, every window it ran in together. */
	get usedPct(): number {
		return Math.round((this.earlier + this.last) * 10) / 10;
	}

	/**
	 * Takes the reading the task starts from: the window's use before any of its work. The first reading `observe` gets
	 * stands in when none was given.
	 */
	start(reading: PlanReading | undefined, now: number): void {
		if (this.baseline !== undefined || !reading || reading.fiveHourPct === undefined) return;
		const reset = reading.resetsAt !== undefined && reading.resetsAt <= now;
		this.baseline = reset ? 0 : reading.fiveHourPct;
		this.windowResetsAt = reset ? undefined : reading.resetsAt;
	}

	/** A new reading while the task works: why it must stop now, or undefined while it may go on. */
	observe(reading: PlanReading): PlanStop | undefined {
		if (reading.provider !== this.provider) return undefined;
		const pct = reading.fiveHourPct;
		if (pct !== undefined) {
			if (this.baseline === undefined) {
				this.baseline = pct;
				this.windowResetsAt = reading.resetsAt;
			} else if (newWindow(this.windowResetsAt, reading.resetsAt)) {
				// The window reset while the task worked: what it used in the last one stays counted, and the new one
				// counts from nothing, as the plan does.
				this.earlier += this.last;
				this.last = 0;
				this.baseline = 0;
				this.windowResetsAt = reading.resetsAt;
			}
			this.last = Math.max(this.last, pct - this.baseline);
		}
		const name = NAMES[this.provider];
		if (reading.weekPct !== undefined && reading.weekPct >= 100 - this.reservePct) {
			return {
				kind: "week",
				usedPct: this.usedPct,
				text: `your ${name} plan's week is at ${Math.round(reading.weekPct)}%, and Relay keeps the last ${this.reservePct}% for you`,
			};
		}
		if (this.usedPct >= this.sharePct) {
			return {
				kind: "share",
				usedPct: this.usedPct,
				text: `the task used ${Math.round(this.usedPct)}% of your ${name} plan's 5-hour window, its ${this.sharePct}% share`,
			};
		}
		return undefined;
	}
}

/** Whether `next` is a later window than `current`: its reset is more than a minute after the one before. */
function newWindow(current: number | undefined, next: number | undefined): boolean {
	return current !== undefined && next !== undefined && next > current + 60_000;
}

/** Every task's share of each plan, so a task's arms on the same plan share one. */
export class PlanShares {
	private readonly shares = new Map<string, PlanShare>();

	constructor(
		private readonly sharePct: number = PLAN_TASK_SHARE_PCT,
		private readonly reservePct: number = PLAN_WEEK_RESERVE_PCT,
	) {}

	/** The task's share of a plan, made on first ask. */
	of(taskId: string, provider: PlanProvider): PlanShare {
		const key = `${taskId}\u0000${provider}`;
		let share = this.shares.get(key);
		if (!share) {
			share = new PlanShare(provider, this.sharePct, this.reservePct);
			this.shares.set(key, share);
		}
		return share;
	}

	/** Forgets a task's shares once it is done. */
	release(taskId: string): void {
		for (const key of [...this.shares.keys()]) if (key.startsWith(`${taskId}\u0000`)) this.shares.delete(key);
	}
}

/**
 * Whether an arm may start on a plan now, from its latest reading: not while the week is in the person's reserve, and
 * not into a full 5-hour window, which it waits out instead.
 */
export function planStart(
	reading: PlanReading | undefined,
	now: number,
	reservePct: number = PLAN_WEEK_RESERVE_PCT,
): PlanStart {
	if (!reading) return { go: true };
	const name = NAMES[reading.provider];
	const weekHolds = reading.weekResetsAt === undefined || reading.weekResetsAt > now;
	if (weekHolds && reading.weekPct !== undefined && reading.weekPct >= 100 - reservePct) {
		return {
			refuse: `your ${name} plan's week is at ${Math.round(reading.weekPct)}%, and Relay keeps the last ${reservePct}% for you`,
		};
	}
	if (
		reading.fiveHourPct !== undefined &&
		reading.fiveHourPct >= 100 &&
		reading.resetsAt !== undefined &&
		reading.resetsAt > now
	) {
		return {
			wait: {
				provider: reading.provider,
				window: "five_hour",
				resetsAt: reading.resetsAt,
				message: `your ${name} plan's 5-hour window is full`,
			},
		};
	}
	return { go: true };
}

/** The words for a task's budget, by how it is paid: "up to 25% of each 5-hour window, then it pauses", or "$25 a task". */
export function taskBudgetWords(billing: Billing, perTaskUsd?: number): string | undefined {
	if (billing === "plan") return `up to ${PLAN_TASK_SHARE_PCT}% of each 5-hour window, then it pauses`;
	if (perTaskUsd === undefined) return undefined;
	return `$${Number.isInteger(perTaskUsd) ? perTaskUsd : perTaskUsd.toFixed(2)} a task`;
}

/** The providers whose models run on a person's plan: Claude through Claude Code's login, ChatGPT through Codex's. */
const PLAN_MODEL_PROVIDERS: ReadonlySet<string> = new Set(["claude-plan", "openai-codex"]);

/** Whether a chat model runs on the person's Claude or ChatGPT plan, so its budgets are plan shares, never dollars. */
export function isPlanModel(model: { provider: string } | undefined): boolean {
	return model !== undefined && PLAN_MODEL_PROVIDERS.has(model.provider);
}
