/**
 * THE PLAN METER ON THE STATUS LINE (D-107, the canvas's M03): its right side, "claude 5h 34% · wk 52% │ codex 5h 18%
 * · wk 30%". It never names a model and never shows dollars.
 *
 * - **Escalation, each value on its own:** under 80% quiet, 80–94% amber, 95% and up red. The number is always printed,
 *   so colour is never the only signal. "↻21:00" follows a 5-hour value once it reaches 50%, the local time it resets.
 * - **When it does not fit**, in this order: 1, the ↻ on values under 80% goes; 2, "5h 34% · wk 52%" becomes "34%·52";
 *   3, a provider whose values are all under 80% goes. The full tier (76 columns and up) starts at step 0, the compact
 *   one (52–75) at step 2, the minimal one (under 52) at step 3, and each goes further until the line fits. Past step
 *   3, the ↻ and a week under 80% go ("claude 86%"), and then the meter itself.
 * - **A window that has reset** since its reading reads 0%: the plan has opened it again.
 * - **Cloud time** (Foundations §5, R03): "  │  cloud 9h 12m" last, the Relay plan's cloud time left (under an hour
 *   "42m"), bright, amber at 80% used and red at 95%. It shows only for a person who has cloud time and has used some
 *   this month: the boards of a Pro user who runs locally (P0–P5, T*) draw no cloud segment. Where it sits in the
 *   truncation order is not drawn (M03 asks), so it is the first thing to go when the line is short.
 */

import { visibleWidth } from "@relay/tui";
import type { PlanReading } from "./types.js";

/** How a value is drawn: quiet, amber or red, or dim for the words around it. */
export type MeterRole = "quiet" | "warn" | "alert" | "dim" | "bright";
export type MeterPaint = (role: MeterRole, text: string) => string;

const plain: MeterPaint = (_role, text) => text;

/** From this many columns the providers are set apart with "  │  ", as the 137-column screens draw it. */
export const WIDE_SEPARATOR_COLUMNS = 100;

/** M03's width tiers, by the whole status line's width. */
export function meterTier(columns: number): "full" | "compact" | "minimal" {
	return columns >= 76 ? "full" : columns >= 52 ? "compact" : "minimal";
}

/** The role a value's colour takes. */
export function meterRole(pct: number): MeterRole {
	return pct >= 95 ? "alert" : pct >= 80 ? "warn" : "quiet";
}

interface Values {
	name: string;
	fiveHour: number | undefined;
	week: number | undefined;
	resetsAt: number | undefined;
}

function valuesOf(reading: PlanReading, now: number): Values {
	const fiveHourOpen = reading.resetsAt === undefined || reading.resetsAt > now;
	const weekOpen = reading.weekResetsAt === undefined || reading.weekResetsAt > now;
	return {
		name: reading.provider,
		fiveHour: reading.fiveHourPct === undefined ? undefined : fiveHourOpen ? reading.fiveHourPct : 0,
		week: reading.weekPct === undefined ? undefined : weekOpen ? reading.weekPct : 0,
		resetsAt: fiveHourOpen ? reading.resetsAt : undefined,
	};
}

/** "21:00", the local time a window resets. */
export function resetClock(at: number): string {
	const date = new Date(at);
	return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

function pctText(pct: number): string {
	return `${Math.round(pct)}%`;
}

/** One provider at a given step of the truncation order. */
function renderProvider(values: Values, step: number, paint: MeterPaint, last: boolean): string {
	const { fiveHour, week } = values;
	const dropWeek = last;
	const showReset =
		!last &&
		fiveHour !== undefined &&
		fiveHour >= 50 &&
		values.resetsAt !== undefined &&
		// Step 1: the ↻ goes from values under 80%.
		(step < 1 || fiveHour >= 80);
	const reset =
		// M03: the reset time takes its value's colour ("86% ↻21:00" in amber).
		showReset && values.resetsAt !== undefined && fiveHour !== undefined
			? ` ${paint(meterRole(fiveHour), `↻${resetClock(values.resetsAt)}`)}`
			: "";
	const keepWeek = week !== undefined && !(dropWeek && week < 80);
	if (step < 2) {
		const parts: string[] = [];
		if (fiveHour !== undefined)
			parts.push(`${paint("dim", "5h")} ${paint(meterRole(fiveHour), pctText(fiveHour))}${reset}`);
		if (keepWeek && week !== undefined) parts.push(`${paint("dim", "wk")} ${paint(meterRole(week), pctText(week))}`);
		return `${paint("dim", values.name)} ${parts.join(paint("dim", " · "))}`;
	}
	// Step 2: "5h 34% · wk 52%" becomes "34%·52".
	const head = fiveHour !== undefined ? `${paint(meterRole(fiveHour), pctText(fiveHour))}${reset}` : "";
	const tail = keepWeek && week !== undefined ? paint(meterRole(week), String(Math.round(week))) : "";
	const body =
		head && tail ? `${head}${paint("dim", "·")}${tail}` : head || (tail ? `${paint("dim", "wk")} ${tail}%` : "");
	return `${paint("dim", values.name)} ${body}`;
}

function highest(values: Values): number {
	return Math.max(values.fiveHour ?? 0, values.week ?? 0);
}

/**
 * The meter for the status line's right side, at most `room` columns wide, for a line `columns` wide; "" when nothing
 * fits or there is no reading.
 */
export function formatPlanMeter(
	readings: readonly PlanReading[],
	options: { columns: number; room?: number; now?: number; paint?: MeterPaint; cloud?: CloudTime },
): string {
	const paint = options.paint ?? plain;
	const room = options.room ?? options.columns;
	const meter = providersMeter(readings, { ...options, paint, room });
	const cloud = cloudSegment(options.cloud, paint);
	if (!cloud || room <= 0) return meter;
	const separator = options.columns >= WIDE_SEPARATOR_COLUMNS ? `  ${paint("dim", "│")}  ` : ` ${paint("dim", "│")} `;
	const withCloud = meter ? `${meter}${separator}${cloud}` : cloud;
	if (
		visibleWidth(withCloud) <= room &&
		meter === providersMeter(readings, { ...options, paint, room: Number.MAX_SAFE_INTEGER })
	)
		return withCloud;
	return meter;
}

/** The Relay plan's cloud minutes this month (`PlanSandbox`). */
export interface CloudTime {
	availableMinutes: number;
	usedMinutes: number;
}

/** "9h 12m", "9h", "42m" (R03). */
export function cloudTimeWords(minutes: number): string {
	const safe = Math.max(0, Math.round(minutes));
	if (safe < 60) return `${safe}m`;
	const hours = Math.floor(safe / 60);
	const rest = safe % 60;
	return rest === 0 ? `${hours}h` : `${hours}h ${String(rest).padStart(2, "0")}m`;
}

/** "cloud 9h 12m" with its colour, or undefined when there is no cloud time or none has been used. */
export function cloudSegment(cloud: CloudTime | undefined, paint: MeterPaint = plain): string | undefined {
	if (!cloud || !(cloud.availableMinutes > 0) || !(cloud.usedMinutes > 0)) return undefined;
	const usedPct = (cloud.usedMinutes / (cloud.usedMinutes + cloud.availableMinutes)) * 100;
	const role = meterRole(usedPct);
	return `${paint("dim", "cloud")} ${paint(role === "quiet" ? "bright" : role, cloudTimeWords(cloud.availableMinutes))}`;
}

function providersMeter(
	readings: readonly PlanReading[],
	options: { columns: number; room: number; now?: number; paint: MeterPaint },
): string {
	const { paint, room } = options;
	const now = options.now ?? Date.now();
	const all = readings
		.map((reading) => valuesOf(reading, now))
		.filter((values) => values.fiveHour !== undefined || values.week !== undefined);
	if (all.length === 0 || room <= 0) return "";
	const tier = meterTier(options.columns);
	const first = tier === "full" ? 0 : tier === "compact" ? 2 : 3;
	// T03, T04, C01 and P3 draw "  │  " on their wide lines; M03 (92 columns) and T23 (80) draw " │ ". When room is
	// short the wide separator narrows first, before any value does.
	const narrow = ` ${paint("dim", "│")} `;
	const separators = options.columns >= WIDE_SEPARATOR_COLUMNS ? [`  ${paint("dim", "│")}  `, narrow] : [narrow];
	for (let step = first; step <= 4; step++) {
		// Step 3: a provider whose values are all under 80% goes.
		const shown = step >= 3 ? all.filter((values) => highest(values) >= 80) : all;
		if (shown.length === 0) return "";
		for (const separator of separators) {
			const text = shown
				.map((values) => renderProvider(values, Math.min(step, 2), paint, step >= 4 || tier === "minimal"))
				.join(separator);
			if (visibleWidth(text) <= room) return text;
		}
	}
	return "";
}
