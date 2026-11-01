/**
 * ONE SOURCE FOR THE PLAN USAGE ON SCREEN (design spec, 1 Nov 2026). The status line, first run's agent check and
 * `relay plan(s)` all say a plan's 5-hour and weekly %, and they must say the same numbers: they all read them here.
 *
 * - The stand-in a capture or test sets, RELAY_PLAN_USAGE_FAKE as JSON (`{"claude":{"fiveHourPct":12,"weekPct":30}}`),
 *   wins for the providers it names.
 * - Otherwise the plan meter's latest reading (`plan-usage.json`, D-107).
 */

import type { PlanUsageStore } from "./store.js";
import { PLAN_PROVIDERS, type PlanProvider, type PlanReading, type PlanUsage } from "./types.js";

/** The stand-in's numbers for one provider, or undefined when none is set. */
export function planUsageFromEnv(name: PlanProvider, env: NodeJS.ProcessEnv = process.env): PlanUsage | undefined {
	const raw = env.RELAY_PLAN_USAGE_FAKE;
	if (!raw) return undefined;
	try {
		const parsed = JSON.parse(raw) as Record<string, { fiveHourPct?: unknown; weekPct?: unknown }>;
		const entry = parsed[name];
		if (!entry || typeof entry.fiveHourPct !== "number" || typeof entry.weekPct !== "number") return undefined;
		return { provider: name, fiveHourPct: entry.fiveHourPct, weekPct: entry.weekPct, resetsAt: undefined };
	} catch {
		return undefined;
	}
}

/** Every provider's reading now: the stand-in's where it names one, else the meter's. */
export function planReadingsNow(
	store: Pick<PlanUsageStore, "latest"> | undefined,
	env: NodeJS.ProcessEnv = process.env,
	now: number = Date.now(),
): PlanReading[] {
	return PLAN_PROVIDERS.flatMap((provider): PlanReading[] => {
		const fake = planUsageFromEnv(provider, env);
		if (fake) {
			return [{ provider, fiveHourPct: fake.fiveHourPct, weekPct: fake.weekPct, resetsAt: undefined, at: now }];
		}
		try {
			const kept = store?.latest(provider);
			return kept ? [kept] : [];
		} catch {
			return [];
		}
	});
}
