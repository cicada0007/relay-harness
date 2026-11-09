/**
 * THE PLAN METER ON THE STATUS LINE (D-107, simplified 9 Nov 2026 at the founder's request): "claude 6% · codex 0%", one
 * number per provider, the higher of its 5-hour and weekly use. It never names a model and never shows dollars.
 *
 * - **Escalation:** under 80% quiet, 80–94% amber, 95% and up red. The number is always printed, so colour is never the
 *   only signal. "↻21:00" follows a value of 80% or more that comes from the 5-hour window, the local time it resets.
 * - **When it does not fit:** the ↻ goes, then the providers under 80%, then the meter itself.
 * - **A window that has reset** since its reading reads 0%: the plan has opened it again.
 * - **Cloud time** (Foundations §5, R03): " · cloud 9h 12m" last, the Relay plan's cloud time left (under an hour "42m"),
 *   bright, amber at 80% used and red at 95%. It shows only for a person who has cloud time and has used some this month,
 *   and is the first thing to go when the line is short.
 */

import { visibleWidth } from "@relay/tui";
import type { PlanReading } from "./types.js";

/** How a value is drawn: quiet, amber or red, or dim for the words around it. */
export type MeterRole = "quiet" | "warn" | "alert" | "dim" | "bright";
export type MeterPaint = (role: MeterRole, text: string) => string;

const plain: MeterPaint = (_role, text) => text;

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

function highest(values: Values): number {
	return Math.max(values.fiveHour ?? 0, values.week ?? 0);
}

/** "claude 6%", or "claude 86% ↻21:00" while the 5-hour window is what is running out. */
function renderProvider(values: Values, paint: MeterPaint, withReset: boolean): string {
	const pct = highest(values);
	const resets = withReset && pct >= 80 && values.fiveHour === pct ? values.resetsAt : undefined;
	const reset = resets === undefined ? "" : ` ${paint(meterRole(pct), `↻${resetClock(resets)}`)}`;
	return `${paint("dim", values.name)} ${paint(meterRole(pct), pctText(pct))}${reset}`;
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
	const separator = paint("dim", " · ");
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
	const separator = paint("dim", " · ");
	const hot = all.filter((values) => highest(values) >= 80);
	const attempts: Array<[readonly Values[], boolean]> = [
		[all, true],
		[all, false],
		[hot, false],
	];
	for (const [shown, withReset] of attempts) {
		if (shown.length === 0) continue;
		const text = shown.map((values) => renderProvider(values, paint, withReset)).join(separator);
		if (visibleWidth(text) <= room) return text;
	}
	return "";
}
