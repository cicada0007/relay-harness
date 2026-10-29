/**
 * CLAUDE'S PLAN, AS CLAUDE SAYS IT (D-107). Two places say how much of a Claude plan is used, both read from the
 * installed Claude Code 2.1.303 and its Agent SDK 0.3.286, never guessed:
 *
 * - **`rate_limit_event`**, which the Agent SDK yields and `claude -p --output-format stream-json` prints, one line each:
 *   `{type: "rate_limit_event", rate_limit_info: {status, resetsAt, rateLimitType, utilization, unifiedWindows, ...}}`.
 *   `status` is allowed, allowed_warning or rejected; `resetsAt` is epoch seconds; `rateLimitType` names the window
 *   that limits now (five_hour, seven_day, seven_day_opus, seven_day_sonnet, seven_day_overage_included, overage);
 *   `utilization` is the fraction of that window used (0 to 1). `unifiedWindows`, when Claude Code sends it, holds
 *   both windows on every event: `{five_hour: {utilization, resetsAt}, seven_day: {utilization, resetsAt}}`, fractions
 *   and epoch seconds again. Claude Code says it is sent whenever a window's rounded percentage or reset time moves.
 * - **The SDK's usage answer** (`get_usage`, behind `/usage`): `rate_limits.five_hour` and `.seven_day`, each
 *   `{utilization: 0..100, resets_at: ISO 8601}`. It is marked experimental, so Relay reads it only to check the meter
 *   against what `claude /usage` prints, never to run on.
 *
 * A rejected event is the plan's limit, unless the account is running on extra usage (the request then goes through),
 * as `classifyRateLimitEvent` in `claude-plan/errors.ts` already reads it.
 */

import { epochSecondsToMs, type PlanLimit, type PlanReading, percent } from "./types.js";

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A window of `unifiedWindows`: its fraction used and when it resets. */
function unifiedWindow(value: unknown): { pct: number | undefined; resetsAt: number | undefined } | undefined {
	if (!isRecord(value)) return undefined;
	return { pct: percent(value.utilization, 100), resetsAt: epochSecondsToMs(value.resetsAt) };
}

/** Which of a reading's two windows a `rateLimitType` names. */
function windowOf(type: unknown): "five_hour" | "week" | "model_week" | "unknown" {
	if (type === "five_hour") return "five_hour";
	if (type === "seven_day" || type === "seven_day_overage_included") return "week";
	if (type === "seven_day_opus" || type === "seven_day_sonnet") return "model_week";
	return "unknown";
}

/**
 * The reading a `rate_limit_event` gives, or undefined for any other line or one that says no usage. `now` is when it
 * was read. Both windows come from `unifiedWindows` when it is there; otherwise the one `rateLimitType` names.
 */
export function claudeReadingFromEvent(event: unknown, now: number): PlanReading | undefined {
	if (!isRecord(event) || event.type !== "rate_limit_event" || !isRecord(event.rate_limit_info)) return undefined;
	const info = event.rate_limit_info;
	const reading: PlanReading = {
		provider: "claude",
		fiveHourPct: undefined,
		weekPct: undefined,
		resetsAt: undefined,
		at: now,
	};
	const windows = isRecord(info.unifiedWindows) ? info.unifiedWindows : undefined;
	const fiveHour = unifiedWindow(windows?.five_hour);
	const week = unifiedWindow(windows?.seven_day);
	if (fiveHour) {
		reading.fiveHourPct = fiveHour.pct;
		reading.resetsAt = fiveHour.resetsAt;
	}
	if (week) {
		reading.weekPct = week.pct;
		if (week.resetsAt !== undefined) reading.weekResetsAt = week.resetsAt;
	}
	const limiting = windowOf(info.rateLimitType);
	const used = percent(info.utilization, 100);
	const resetsAt = epochSecondsToMs(info.resetsAt);
	if (limiting === "five_hour" && reading.fiveHourPct === undefined) {
		reading.fiveHourPct = used;
		reading.resetsAt = resetsAt;
	} else if (limiting === "week" && reading.weekPct === undefined) {
		reading.weekPct = used;
		if (resetsAt !== undefined) reading.weekResetsAt = resetsAt;
	}
	// A rejection with nothing else said still says its window is full.
	if (info.status === "rejected" && !usingExtraUsage(info)) {
		if (limiting === "five_hour") {
			reading.fiveHourPct = Math.max(reading.fiveHourPct ?? 0, 100);
			reading.resetsAt ??= resetsAt;
		} else if (limiting === "week") {
			reading.weekPct = Math.max(reading.weekPct ?? 0, 100);
			if (resetsAt !== undefined) reading.weekResetsAt ??= resetsAt;
		}
	}
	if (reading.fiveHourPct === undefined && reading.weekPct === undefined) return undefined;
	return reading;
}

function usingExtraUsage(info: Record<string, unknown>): boolean {
	return info.isUsingOverage === true || info.overageInUse === true;
}

/** The plan's limit a rejected `rate_limit_event` says, or undefined when it allows the request. */
export function claudeLimitFromEvent(event: unknown): PlanLimit | undefined {
	if (!isRecord(event) || event.type !== "rate_limit_event" || !isRecord(event.rate_limit_info)) return undefined;
	const info = event.rate_limit_info;
	if (info.status !== "rejected" || usingExtraUsage(info)) return undefined;
	const window = windowOf(info.rateLimitType);
	const resetsAt = epochSecondsToMs(info.resetsAt);
	const type = typeof info.rateLimitType === "string" ? info.rateLimitType.replace(/_/g, " ") : "usage";
	return {
		provider: "claude",
		window,
		resetsAt,
		message: `Claude plan ${type} limit reached${resetsAt === undefined ? "" : `; resets at ${new Date(resetsAt).toISOString()}`}`,
	};
}

/**
 * The reading the SDK's usage answer gives (`SDKControlGetUsageResponse`), for checking the meter against `claude
 * /usage`: undefined when the account has no plan limits (an API key).
 */
export function claudeReadingFromUsageAnswer(answer: unknown, now: number): PlanReading | undefined {
	if (!isRecord(answer) || answer.rate_limits_available === false || !isRecord(answer.rate_limits)) return undefined;
	const limits = answer.rate_limits;
	const window = (value: unknown) => {
		if (!isRecord(value)) return undefined;
		const at = typeof value.resets_at === "string" ? Date.parse(value.resets_at) : Number.NaN;
		return { pct: percent(value.utilization), resetsAt: Number.isFinite(at) ? at : undefined };
	};
	const fiveHour = window(limits.five_hour);
	const week = window(limits.seven_day);
	if (!fiveHour && !week) return undefined;
	return {
		provider: "claude",
		fiveHourPct: fiveHour?.pct,
		weekPct: week?.pct,
		resetsAt: fiveHour?.resetsAt,
		at: now,
		...(week?.resetsAt === undefined ? {} : { weekResetsAt: week.resetsAt }),
	};
}

/** A Claude Code `result` line's words that say the plan's limit was hit, for a CLI that printed no event first. */
const CLAUDE_LIMIT_WORDS =
	/hit your (?:[\w-]+ )*limit|usage limit reached|out of (?:extra )?usage|limit reached[^.]*resets/i;

/** The limit a Claude Code result's words say, when they say one; its reset time is whatever an earlier event said. */
export function claudeLimitFromText(text: string, resetsAt: number | undefined): PlanLimit | undefined {
	if (!CLAUDE_LIMIT_WORDS.test(text)) return undefined;
	return { provider: "claude", window: "unknown", resetsAt, message: text.trim().slice(0, 300) };
}
