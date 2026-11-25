/**
 * THE PLAN METER ON THE STATUS LINE (D-107; worded by tui-craft-spec §6, 25 Nov 2026): "Claude 12% of 5h · ChatGPT 3% of
 * 5h", one share per plan, of its 5-hour window, in the shared short form (`planShareShortWords`, words.ts). It is the
 * status line's money while the chat runs on a plan. It never names a model and never shows dollars.
 *
 * - **The week:** when the week is what is running out (80% or more, and above the 5-hour window), that plan says the
 *   week instead, "Claude 86% of the week", so the short form never hides a week about to close.
 * - **Escalation:** under 80% quiet, 80–94% amber, 95% and up red. The number is always printed, so colour is never the
 *   only signal. "↻21:00" follows a 5-hour share of 80% or more, the local time it resets.
 * - **When it does not fit:** the ↻ goes, then the plans under 80%, then the meter itself.
 * - **A window that has reset** since its reading reads 0%: the plan has opened it again.
 *
 * Cloud time is no longer part of the meter: it is its own segment, "4h 55m of cloud time left", shown only while a
 * cloud run goes or under an hour is left (`cloudTimeSegment`).
 */

import { visibleWidth } from "@relay/tui";
import type { PlanReading } from "./types.js";
import { cloudTimeLeftWords, cloudTimeShown, durationWords, planShareShortWords, planWeekShortWords } from "./words.js";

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

/** Whether the week is what is running out: 80% or more, and above the 5-hour window's share. */
function byWeek(values: Values): boolean {
	const week = values.week;
	return week !== undefined && week >= 80 && (values.fiveHour === undefined || week > values.fiveHour);
}

/** The share a plan's row says: its 5-hour window's, or the week's when the week is what is running out. */
function highest(values: Values): number {
	return byWeek(values) ? (values.week ?? 0) : (values.fiveHour ?? 0);
}

/** "Claude 6% of 5h", "Claude 86% of 5h ↻21:00" while the 5-hour window runs out, or "Claude 86% of the week". */
function renderProvider(values: Values, paint: MeterPaint, withReset: boolean): string {
	const pct = highest(values);
	const week = byWeek(values);
	const words = week ? planWeekShortWords(values.name, pct) : planShareShortWords(values.name, pct);
	const number = `${Math.round(Math.max(0, pct))}%`;
	const at = words.indexOf(number);
	const resets = withReset && !week && pct >= 80 ? values.resetsAt : undefined;
	const reset = resets === undefined ? "" : ` ${paint(meterRole(pct), `↻${resetClock(resets)}`)}`;
	const before = paint("dim", words.slice(0, at));
	const after = paint("dim", words.slice(at + number.length));
	return `${before}${paint(meterRole(pct), number)}${after}${reset}`;
}

/**
 * The meter for the status line's right side, at most `room` columns wide, for a line `columns` wide; "" when nothing
 * fits or there is no reading.
 */
export function formatPlanMeter(
	readings: readonly PlanReading[],
	options: { columns: number; room?: number; now?: number; paint?: MeterPaint },
): string {
	const paint = options.paint ?? plain;
	const room = options.room ?? options.columns;
	return providersMeter(readings, { ...options, paint, room });
}

/** The Relay plan's cloud minutes this month (`PlanSandbox`). */
export interface CloudTime {
	availableMinutes: number;
	usedMinutes: number;
}

/** "9h 12m", "9h", "42m" (R03). */
export function cloudTimeWords(minutes: number): string {
	return durationWords(minutes);
}

/**
 * "4h 55m of cloud time left" with its colour (amber under an hour, red under ten minutes), or undefined when it is not
 * worth a place: only while a cloud run is going, or when some is left but less than an hour (`cloudTimeShown`).
 */
export function cloudTimeSegment(
	cloud: CloudTime | undefined,
	cloudRunGoing: boolean,
	paint: MeterPaint = plain,
): string | undefined {
	if (!cloud || !cloudTimeShown({ leftMinutes: cloud.availableMinutes, cloudRunGoing })) return undefined;
	const left = cloud.availableMinutes;
	const role: MeterRole = left < 10 ? "alert" : left < 60 ? "warn" : "dim";
	return paint(role, cloudTimeLeftWords(left));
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
