/**
 * PLAN USAGE (D-104): how much of a person's Claude or ChatGPT plan is used, as the plan itself says it.
 *
 * `PlanUsage` is the shape the redesign's shared contract (S0, `core/tasks/view.ts`) names. S0 had not landed on main
 * when this was built, so the same shape is defined here; once `core/tasks/view.ts` exists, this file re-exports its
 * type and keeps only what is Relay's own (`PlanReading`, `PlanLimit`).
 *
 * Every percentage is 0 to 100, as `claude /usage` and Codex's `/status` print them. Every time is epoch milliseconds.
 */

/** The plans Relay reads: Claude's (Pro, Max, Team) and ChatGPT's (Plus, Pro, Team), as Codex uses it. */
export type PlanProvider = "claude" | "codex";

export const PLAN_PROVIDERS: readonly PlanProvider[] = ["claude", "codex"];

/** S0's contract: one provider's plan, as last read. A value its plan has not said yet is undefined. */
export interface PlanUsage {
	provider: PlanProvider;
	/** How much of the 5-hour window is used, 0 to 100. */
	fiveHourPct: number | undefined;
	/** How much of the weekly window is used, 0 to 100. */
	weekPct: number | undefined;
	/** When the 5-hour window resets, epoch milliseconds. */
	resetsAt: number | undefined;
}

/** A reading as Relay keeps it: S0's shape, when it was read, and when the week resets. */
export interface PlanReading extends PlanUsage {
	/** When it was read, epoch milliseconds. */
	at: number;
	/** When the weekly window resets, epoch milliseconds. */
	weekResetsAt?: number;
}

/** The plan refused a request: its window is full, and when it opens again. */
export interface PlanLimit {
	provider: PlanProvider;
	/** Which window is full: the 5-hour one, the week, or a model's own weekly bucket (Claude's Opus). */
	window: "five_hour" | "week" | "model_week" | "unknown";
	/** When it lifts, epoch milliseconds, when the plan said. */
	resetsAt: number | undefined;
	/** What the plan said, in its own words, for the log. */
	message: string;
}

/** A percentage kept to 0..100 with one decimal place, or undefined when it is not a number. */
export function percent(value: unknown, scale = 1): number | undefined {
	if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
	const pct = value * scale;
	return Math.round(Math.max(0, Math.min(100, pct)) * 10) / 10;
}

/** Epoch seconds as milliseconds, or undefined when it is not a usable time. */
export function epochSecondsToMs(value: unknown): number | undefined {
	if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return undefined;
	// A value already in milliseconds (13 digits) is kept as it is.
	return value > 1e12 ? Math.round(value) : Math.round(value * 1000);
}

/**
 * One reading laid over the one before it. A window the new reading does not mention keeps its old value while that
 * window has not reset; once it has, its old value no longer holds and is dropped.
 */
export function mergeReading(previous: PlanReading | undefined, next: PlanReading): PlanReading {
	if (!previous || previous.provider !== next.provider) return next;
	const now = next.at;
	const oldFiveHourHolds = previous.resetsAt === undefined || previous.resetsAt > now;
	const oldWeekHolds = previous.weekResetsAt === undefined || previous.weekResetsAt > now;
	const merged: PlanReading = {
		provider: next.provider,
		fiveHourPct: next.fiveHourPct ?? (oldFiveHourHolds ? previous.fiveHourPct : undefined),
		weekPct: next.weekPct ?? (oldWeekHolds ? previous.weekPct : undefined),
		resetsAt:
			next.fiveHourPct !== undefined || next.resetsAt !== undefined
				? (next.resetsAt ?? (oldFiveHourHolds ? previous.resetsAt : undefined))
				: oldFiveHourHolds
					? previous.resetsAt
					: undefined,
		at: now,
	};
	const weekResetsAt =
		next.weekResetsAt ?? (next.weekPct === undefined && oldWeekHolds ? previous.weekResetsAt : undefined);
	if (weekResetsAt !== undefined) merged.weekResetsAt = weekResetsAt;
	return merged;
}

/** S0's shape alone, for a reader that wants nothing else. */
export function toPlanUsage(reading: PlanReading): PlanUsage {
	return {
		provider: reading.provider,
		fiveHourPct: reading.fiveHourPct,
		weekPct: reading.weekPct,
		resetsAt: reading.resetsAt,
	};
}
