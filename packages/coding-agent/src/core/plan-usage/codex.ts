/**
 * CODEX'S PLAN, AS CODEX SAYS IT (D-107). Read from the installed Codex 0.146 and the session files it writes, never
 * guessed:
 *
 * - **`codex exec --json` says no usage.** Its events are `thread.started` (with `thread_id`), `turn.started`,
 *   `turn.completed` (tokens only), `turn.failed`, `item.*` and `error`. When the plan is used up, a turn fails with
 *   Codex's own words: "You've hit your usage limit. … Try again at 9:00 PM." (or "Nov 2nd, 2026 9:00 PM" when it is
 *   not today, in the machine's local time).
 * - **Its session file does.** Unless a run is `--ephemeral`, Codex writes `$CODEX_HOME/sessions/YYYY/MM/DD/
 *   rollout-<time>-<thread id>.jsonl`, and every model reply there is followed by an `event_msg` whose payload is
 *   `{type: "token_count", info, rate_limits}`. `rate_limits` is `{limit_id, primary, secondary, credits, plan_type,
 *   rate_limit_reached_type}`, and each window is `{used_percent: 0..100, window_minutes, resets_at: epoch seconds}`:
 *   300 minutes is the 5-hour window and 10080 the week, as `codex /status` shows them.
 *
 * So a Codex arm on a ChatGPT plan runs without `--ephemeral`, and Relay reads its own session file by the thread id its
 * first event names. With no arm running, the newest session file of the person's own Codex says the same account's
 * windows.
 */

import { existsSync } from "node:fs";
import { open, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { epochSecondsToMs, type PlanLimit, type PlanReading, percent } from "./types.js";

const FIVE_HOUR_MINUTES = 300;
const WEEK_MINUTES = 7 * 24 * 60;
/** How much of a session file's end is read for its last reading. */
const TAIL_BYTES = 256 * 1024;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The reading a `rate_limits` snapshot gives, or undefined when it says no window. */
export function codexReadingFromRateLimits(limits: unknown, now: number): PlanReading | undefined {
	if (!isRecord(limits)) return undefined;
	const reading: PlanReading = {
		provider: "codex",
		fiveHourPct: undefined,
		weekPct: undefined,
		resetsAt: undefined,
		at: now,
	};
	for (const key of ["primary", "secondary"] as const) {
		const window = limits[key];
		if (!isRecord(window)) continue;
		const pct = percent(window.used_percent);
		const resetsAt = epochSecondsToMs(window.resets_at);
		const minutes = typeof window.window_minutes === "number" ? window.window_minutes : undefined;
		// Codex names the windows by length; with none said, primary is the 5-hour window and secondary the week.
		const isWeek = minutes === undefined ? key === "secondary" : minutes >= WEEK_MINUTES - 60;
		const isFiveHour = minutes === undefined ? key === "primary" : Math.abs(minutes - FIVE_HOUR_MINUTES) <= 30;
		if (isFiveHour) {
			reading.fiveHourPct = pct;
			reading.resetsAt = resetsAt;
		} else if (isWeek) {
			reading.weekPct = pct;
			if (resetsAt !== undefined) reading.weekResetsAt = resetsAt;
		}
	}
	if (reading.fiveHourPct === undefined && reading.weekPct === undefined) return undefined;
	return reading;
}

/**
 * The reading one line of a session file gives: an `event_msg` whose payload is a `token_count` with `rate_limits`.
 * The bare `token_count` event is read too, as Codex's own protocol sends it.
 */
export function codexReadingFromLine(line: string | unknown, now: number): PlanReading | undefined {
	let entry: unknown = line;
	if (typeof line === "string") {
		if (!line.includes("rate_limits")) return undefined;
		try {
			entry = JSON.parse(line);
		} catch {
			return undefined;
		}
	}
	if (!isRecord(entry)) return undefined;
	const payload = entry.type === "event_msg" && isRecord(entry.payload) ? entry.payload : entry;
	if (payload.type !== "token_count") return undefined;
	return codexReadingFromRateLimits(payload.rate_limits, now);
}

/** Codex's own words for a used-up plan. */
const CODEX_LIMIT_WORDS = /you['’]ve hit your usage limit|usage_limit_reached/i;
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/**
 * The plan's limit Codex's words say ("You've hit your usage limit. … Try again at 9:00 PM."), with when it lifts in
 * the machine's local time, or undefined when they say no limit. `now` is when it was said.
 */
export function codexLimitFromText(text: string, now: number): PlanLimit | undefined {
	if (!CODEX_LIMIT_WORDS.test(text)) return undefined;
	return {
		provider: "codex",
		window: "unknown",
		resetsAt: codexRetryTime(text, now),
		message: text.trim().slice(0, 300),
	};
}

/** "try again at 9:00 PM" or "try again at Nov 2nd, 2026 9:00 PM", as epoch milliseconds in local time. */
export function codexRetryTime(text: string, now: number): number | undefined {
	const at = /try again at ([^.]+)/i.exec(text)?.[1]?.trim();
	if (!at) return undefined;
	const clock = /(\d{1,2}):(\d{2})\s*([AP]M)$/i.exec(at);
	if (!clock) return undefined;
	let hours = Number(clock[1]) % 12;
	if (clock[3]?.toUpperCase() === "PM") hours += 12;
	const minutes = Number(clock[2]);
	const dated = /^([A-Za-z]{3})\s+(\d{1,2})(?:st|nd|rd|th)?,\s*(\d{4})/.exec(at);
	if (dated) {
		const month = MONTHS.indexOf((dated[1] ?? "").toLowerCase());
		if (month < 0) return undefined;
		return new Date(Number(dated[3]), month, Number(dated[2]), hours, minutes, 0, 0).getTime();
	}
	const today = new Date(now);
	const time = new Date(today.getFullYear(), today.getMonth(), today.getDate(), hours, minutes, 0, 0).getTime();
	// A time already past today is tomorrow's.
	return time > now ? time : time + 24 * 60 * 60 * 1000;
}

/** Where Codex keeps its files: `CODEX_HOME`, else `~/.codex`. */
export function codexHome(env: NodeJS.ProcessEnv = process.env): string {
	return env.CODEX_HOME?.trim() || join(env.HOME?.trim() || homedir(), ".codex");
}

/** The session folders of today and the days before it, newest first: Codex files sessions by their start date. */
function recentDayDirs(home: string, now: number, days: number): string[] {
	const dirs: string[] = [];
	for (let back = 0; back < days; back++) {
		const day = new Date(now - back * 24 * 60 * 60 * 1000);
		const yyyy = String(day.getFullYear());
		const mm = String(day.getMonth() + 1).padStart(2, "0");
		const dd = String(day.getDate()).padStart(2, "0");
		dirs.push(join(home, "sessions", yyyy, mm, dd));
	}
	return dirs;
}

/** The session file of one thread, looked for in the last few days' folders. */
export async function findCodexSession(
	home: string,
	threadId: string,
	now: number = Date.now(),
): Promise<string | undefined> {
	for (const dir of recentDayDirs(home, now, 3)) {
		if (!existsSync(dir)) continue;
		const names = await readdir(dir).catch(() => [] as string[]);
		const name = names.find((entry) => entry.startsWith("rollout-") && entry.endsWith(`${threadId}.jsonl`));
		if (name) return join(dir, name);
	}
	return undefined;
}

/** The last reading in the end of one session file, or undefined when it holds none. */
export async function lastReadingInFile(path: string, now: number): Promise<PlanReading | undefined> {
	const handle = await open(path, "r").catch(() => undefined);
	if (!handle) return undefined;
	try {
		const size = (await handle.stat()).size;
		const length = Math.min(size, TAIL_BYTES);
		const buffer = Buffer.alloc(length);
		await handle.read(buffer, 0, length, size - length);
		const lines = buffer.toString("utf8").split("\n");
		for (let index = lines.length - 1; index >= 0; index--) {
			const reading = codexReadingFromLine(lines[index] ?? "", now);
			if (reading) return reading;
		}
		return undefined;
	} finally {
		await handle.close();
	}
}

/**
 * The newest reading in the person's own Codex sessions of the last week: the most recently written session file that
 * holds one. Undefined when Codex has written none.
 */
export async function latestCodexReading(
	env: NodeJS.ProcessEnv = process.env,
	now: number = Date.now(),
): Promise<PlanReading | undefined> {
	const home = codexHome(env);
	const files: Array<{ path: string; mtime: number }> = [];
	for (const dir of recentDayDirs(home, now, 8)) {
		if (!existsSync(dir)) continue;
		for (const name of await readdir(dir).catch(() => [] as string[])) {
			if (!name.startsWith("rollout-") || !name.endsWith(".jsonl")) continue;
			const path = join(dir, name);
			const info = await stat(path).catch(() => undefined);
			if (info) files.push({ path, mtime: info.mtimeMs });
		}
	}
	files.sort((left, right) => right.mtime - left.mtime);
	for (const file of files.slice(0, 5)) {
		// The reading is as old as the file's last write, not as old as this look at it.
		const reading = await lastReadingInFile(file.path, Math.min(now, Math.round(file.mtime)));
		if (reading) return reading;
	}
	return undefined;
}
