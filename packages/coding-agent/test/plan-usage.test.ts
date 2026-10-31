/**
 * D-107: the plan meter's readers, its store, a task's share of the plan, the status line's meter and the keep-awake.
 * The events are synthetic, in the exact shapes the installed Claude Code 2.1.303 (its Agent SDK 0.3.286) and Codex
 * 0.146 write; the Codex `token_count` line's fields are those of a real session file on the founder's machine, with
 * the numbers changed. Nothing here reaches a model, a plan or a person's files.
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	isPlanModel,
	PLAN_TASK_SHARE_PCT,
	PLAN_WEEK_RESERVE_PCT,
	PlanShare,
	PlanShares,
	planStart,
	taskBudgetWords,
} from "../src/core/plan-usage/budget.js";
import {
	claudeLimitFromEvent,
	claudeLimitFromText,
	claudeReadingFromEvent,
	claudeReadingFromUsageAnswer,
} from "../src/core/plan-usage/claude.js";
import {
	codexLimitFromText,
	codexReadingFromLine,
	codexReadingFromRateLimits,
	codexRetryTime,
	findCodexSession,
	latestCodexReading,
} from "../src/core/plan-usage/codex.js";
import { KeepAwake, keepAwakeCommand } from "../src/core/plan-usage/keep-awake.js";
import { cloudSegment, formatPlanMeter, meterRole, meterTier } from "../src/core/plan-usage/status.js";
import { PlanUsageStore, reportPlanReading, setPlanUsageSink } from "../src/core/plan-usage/store.js";
import { mergeReading, type PlanReading } from "../src/core/plan-usage/types.js";
import { readWaiting, TaskWaiting } from "../src/core/plan-usage/waiting.js";
import { formatFirstTaskPlan } from "../src/modes/interactive/first-task.js";

/** 30 Oct 2026, 17:00 local time. */
const NOW = new Date(2026, 9, 30, 17, 0, 0, 0).getTime();
const at = (hours: number, minutes = 0) => new Date(2026, 9, 30, hours, minutes, 0, 0).getTime();
const seconds = (ms: number) => Math.round(ms / 1000);

function reading(extra: Partial<PlanReading> = {}): PlanReading {
	return { provider: "claude", fiveHourPct: 34, weekPct: 52, resetsAt: at(21), at: NOW, ...extra };
}

describe("Claude's plan, from its rate_limit_event (D-107)", () => {
	it("reads both windows from unifiedWindows, as fractions and epoch seconds", () => {
		const event = {
			type: "rate_limit_event",
			rate_limit_info: {
				status: "allowed",
				resetsAt: seconds(at(21)),
				rateLimitType: "five_hour",
				utilization: 0.34,
				unifiedWindows: {
					five_hour: { utilization: 0.34, resetsAt: seconds(at(21)) },
					seven_day: { utilization: 0.523, resetsAt: seconds(at(21) + 3 * 86_400_000) },
				},
			},
			uuid: "u",
			session_id: "s",
		};
		expect(claudeReadingFromEvent(event, NOW)).toEqual({
			provider: "claude",
			fiveHourPct: 34,
			weekPct: 52.3,
			resetsAt: at(21),
			weekResetsAt: at(21) + 3 * 86_400_000,
			at: NOW,
		});
		expect(claudeLimitFromEvent(event)).toBeUndefined();
	});

	it("reads the limiting window alone when an older Claude Code sends no unifiedWindows", () => {
		const fiveHour = claudeReadingFromEvent(
			{
				type: "rate_limit_event",
				rate_limit_info: {
					status: "allowed_warning",
					resetsAt: seconds(at(21)),
					rateLimitType: "five_hour",
					utilization: 0.86,
				},
			},
			NOW,
		);
		expect(fiveHour).toMatchObject({ fiveHourPct: 86, weekPct: undefined, resetsAt: at(21) });
		const week = claudeReadingFromEvent(
			{
				type: "rate_limit_event",
				rate_limit_info: {
					status: "allowed",
					resetsAt: seconds(at(9) + 86_400_000),
					rateLimitType: "seven_day",
					utilization: 0.61,
				},
			},
			NOW,
		);
		expect(week).toMatchObject({ fiveHourPct: undefined, weekPct: 61, weekResetsAt: at(9) + 86_400_000 });
		// A line that is not a rate-limit event, or says no usage, is no reading.
		expect(claudeReadingFromEvent({ type: "assistant" }, NOW)).toBeUndefined();
		expect(
			claudeReadingFromEvent({ type: "rate_limit_event", rate_limit_info: { status: "allowed" } }, NOW),
		).toBeUndefined();
	});

	it("takes a rejection as its window full and as the plan's limit, unless extra usage pays", () => {
		const rejected = {
			type: "rate_limit_event",
			rate_limit_info: { status: "rejected", resetsAt: seconds(at(21)), rateLimitType: "five_hour" },
		};
		expect(claudeReadingFromEvent(rejected, NOW)).toMatchObject({ fiveHourPct: 100, resetsAt: at(21) });
		expect(claudeLimitFromEvent(rejected)).toMatchObject({
			provider: "claude",
			window: "five_hour",
			resetsAt: at(21),
		});
		const opus = {
			type: "rate_limit_event",
			rate_limit_info: { status: "rejected", resetsAt: seconds(at(9)), rateLimitType: "seven_day_opus" },
		};
		expect(claudeLimitFromEvent(opus)?.window).toBe("model_week");
		const overage = {
			type: "rate_limit_event",
			rate_limit_info: { ...rejected.rate_limit_info, isUsingOverage: true },
		};
		expect(claudeLimitFromEvent(overage)).toBeUndefined();
		expect(claudeLimitFromText("You've hit your session limit · resets 9pm", at(21))).toMatchObject({
			resetsAt: at(21),
		});
		expect(claudeLimitFromText("Invalid API key · Please run /login", undefined)).toBeUndefined();
	});

	it("reads the SDK's usage answer (0..100 and ISO times), the numbers `claude /usage` prints", () => {
		const answer = {
			subscription_type: "max",
			rate_limits_available: true,
			rate_limits: {
				five_hour: { utilization: 34, resets_at: new Date(at(21)).toISOString() },
				seven_day: { utilization: 52, resets_at: new Date(at(9) + 86_400_000).toISOString() },
			},
		};
		expect(claudeReadingFromUsageAnswer(answer, NOW)).toMatchObject({
			fiveHourPct: 34,
			weekPct: 52,
			resetsAt: at(21),
		});
		expect(claudeReadingFromUsageAnswer({ rate_limits_available: false, rate_limits: null }, NOW)).toBeUndefined();
	});
});

describe("Codex's plan, from its session file and its words (D-107)", () => {
	/** A `token_count` line as Codex 0.146 writes it in `rollout-*.jsonl`. */
	const line = (primary: number, secondary: number) =>
		JSON.stringify({
			timestamp: "2026-10-30T11:30:00.000Z",
			type: "event_msg",
			payload: {
				type: "token_count",
				info: { total_token_usage: {}, last_token_usage: {}, model_context_window: 258400 },
				rate_limits: {
					limit_id: "codex",
					limit_name: null,
					primary: { used_percent: primary, window_minutes: 300, resets_at: seconds(at(19, 40)) },
					secondary: {
						used_percent: secondary,
						window_minutes: 10080,
						resets_at: seconds(at(9) + 4 * 86_400_000),
					},
					credits: { has_credits: false, unlimited: false, balance: "0" },
					individual_limit: null,
					spend_control_reached: null,
					plan_type: "pro",
					rate_limit_reached_type: null,
				},
			},
		});

	it("reads the 5-hour window and the week by their lengths", () => {
		expect(codexReadingFromLine(line(18, 30), NOW)).toEqual({
			provider: "codex",
			fiveHourPct: 18,
			weekPct: 30,
			resetsAt: at(19, 40),
			weekResetsAt: at(9) + 4 * 86_400_000,
			at: NOW,
		});
		// The protocol's own token_count event, and windows named only by place.
		expect(
			codexReadingFromRateLimits({ primary: { used_percent: 97 }, secondary: { used_percent: 88 } }, NOW),
		).toMatchObject({ fiveHourPct: 97, weekPct: 88 });
		expect(codexReadingFromLine(JSON.stringify({ type: "turn.completed", usage: {} }), NOW)).toBeUndefined();
		expect(codexReadingFromLine("not json, with rate_limits", NOW)).toBeUndefined();
	});

	it("reads Codex's limit words and when it says to try again, in local time", () => {
		const said =
			"You've hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again at 9:00 PM.";
		expect(codexLimitFromText(said, NOW)).toMatchObject({ provider: "codex", resetsAt: at(21) });
		// Past today's time, it is tomorrow's; another day is said in full.
		expect(codexRetryTime("try again at 9:00 AM.", NOW)).toBe(at(9) + 86_400_000);
		expect(codexRetryTime("Try again at Nov 2nd, 2026 9:05 PM.", NOW)).toBe(new Date(2026, 10, 2, 21, 5).getTime());
		expect(codexLimitFromText("unexpected status 401 Unauthorized", NOW)).toBeUndefined();
	});

	describe("on disk", () => {
		let home: string;
		beforeEach(() => {
			home = mkdtempSync(join(tmpdir(), "plan-codex-"));
		});
		afterEach(() => rmSync(home, { recursive: true, force: true }));

		it("finds a thread's session file and the newest reading of the person's own sessions", async () => {
			const now = Date.now();
			const day = new Date(now);
			const dir = join(
				home,
				"sessions",
				String(day.getFullYear()),
				String(day.getMonth() + 1).padStart(2, "0"),
				String(day.getDate()).padStart(2, "0"),
			);
			mkdirSync(dir, { recursive: true });
			const thread = "0199aaaa-0000-7000-8000-00000000abcd";
			writeFileSync(join(dir, `rollout-2026-10-30T10-00-00-${thread}.jsonl`), `${line(4, 27)}\n${line(18, 30)}\n`);
			expect(await findCodexSession(home, thread, now)).toBe(
				join(dir, `rollout-2026-10-30T10-00-00-${thread}.jsonl`),
			);
			expect(await findCodexSession(home, "nothing", now)).toBeUndefined();
			expect(await latestCodexReading({ CODEX_HOME: home }, now)).toMatchObject({ fiveHourPct: 18, weekPct: 30 });
			expect(await latestCodexReading({ CODEX_HOME: join(home, "none") }, now)).toBeUndefined();
		});
	});
});

describe("the meter's store (D-107)", () => {
	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "plan-store-"));
	});
	afterEach(() => {
		setPlanUsageSink(undefined);
		rmSync(dir, { recursive: true, force: true });
	});

	it("keeps the latest reading per provider, with the window a reading leaves out while it holds", async () => {
		const store = new PlanUsageStore(dir, { now: () => NOW, cacheMs: 0 });
		store.record(reading({ fiveHourPct: 30, weekPct: 50, weekResetsAt: at(9) + 86_400_000 }));
		store.record(reading({ fiveHourPct: 34, weekPct: undefined, at: NOW + 1000 }));
		store.record({ provider: "codex", fiveHourPct: 18, weekPct: 30, resetsAt: at(19, 40), at: NOW });
		await store.flush();
		const again = new PlanUsageStore(dir, { now: () => NOW, cacheMs: 0 });
		expect(again.latest("claude")).toMatchObject({ fiveHourPct: 34, weekPct: 50, weekResetsAt: at(9) + 86_400_000 });
		expect(again.list().map((each) => each.provider)).toEqual(["claude", "codex"]);
		// An older reading from another process never replaces a newer one.
		again.record(reading({ fiveHourPct: 10, at: NOW - 60_000 }));
		expect(again.latest("claude")?.fiveHourPct).toBe(34);
		const file = JSON.parse(readFileSync(join(dir, "plan-usage.json"), "utf8")) as { version: number };
		expect(file.version).toBe(1);
	});

	it("drops a window's old value once it has reset", () => {
		const merged = mergeReading(
			reading({ fiveHourPct: 90, resetsAt: NOW - 1 }),
			reading({ fiveHourPct: undefined, weekPct: 53 }),
		);
		expect(merged.fiveHourPct).toBeUndefined();
		expect(merged.weekPct).toBe(53);
	});

	it("takes readings from the chat only once a sink is installed", () => {
		const store = new PlanUsageStore(dir, { now: () => NOW, cacheMs: 0 });
		reportPlanReading(reading());
		expect(store.latest("claude")).toBeUndefined();
		setPlanUsageSink(store);
		reportPlanReading(reading());
		expect(store.latest("claude")?.fiveHourPct).toBe(34);
	});
});

describe("a task's share of the plan (D-107, decision 4)", () => {
	it("is 25% of the 5-hour window, all the task's arms on that plan together, and keeps 20% of the week", () => {
		expect(PLAN_TASK_SHARE_PCT).toBe(25);
		expect(PLAN_WEEK_RESERVE_PCT).toBe(20);
		const shares = new PlanShares();
		const share = shares.of("t0001", "claude");
		expect(shares.of("t0001", "claude")).toBe(share);
		expect(shares.of("t0001", "codex")).not.toBe(share);
		share.start(reading({ fiveHourPct: 40 }), NOW);
		expect(share.observe(reading({ fiveHourPct: 55 }))).toBeUndefined();
		expect(share.usedPct).toBe(15);
		expect(share.observe(reading({ fiveHourPct: 65 }))).toMatchObject({ kind: "share", usedPct: 25 });
		const week = new PlanShare("codex");
		expect(week.observe({ ...reading(), provider: "codex", fiveHourPct: 10, weekPct: 81 })).toMatchObject({
			kind: "week",
			text: "your ChatGPT plan's week is at 81%, and Relay keeps the last 20% for you",
		});
		shares.release("t0001");
		expect(shares.of("t0001", "claude")).not.toBe(share);
	});

	it("counts what earlier windows saw when the window resets while the task works", () => {
		const share = new PlanShare("claude");
		share.start(reading({ fiveHourPct: 80, resetsAt: at(18) }), NOW);
		expect(share.observe(reading({ fiveHourPct: 95, resetsAt: at(18) }))).toBeUndefined();
		// 18:00 passed: the new window counts from nothing, and the 15 points before stay counted.
		expect(share.observe(reading({ fiveHourPct: 6, resetsAt: at(23) }))).toBeUndefined();
		expect(share.usedPct).toBe(21);
		expect(share.observe(reading({ fiveHourPct: 10, resetsAt: at(23) }))).toMatchObject({
			kind: "share",
			usedPct: 25,
		});
	});

	it("does not start into the week's reserve, and waits out a full 5-hour window", () => {
		expect(planStart(undefined, NOW)).toEqual({ go: true });
		expect(planStart(reading({ weekPct: 80 }), NOW)).toHaveProperty("refuse");
		expect(planStart(reading({ fiveHourPct: 100 }), NOW)).toMatchObject({
			wait: { resetsAt: at(21), window: "five_hour" },
		});
		// Past its reset, the window is open again.
		expect(planStart(reading({ fiveHourPct: 100, resetsAt: NOW - 1 }), NOW)).toEqual({ go: true });
		expect(taskBudgetWords("plan")).toBe("up to 25% of each 5-hour window, then it pauses");
		expect(taskBudgetWords("api-key", 25)).toBe("$25 a task");
		expect(isPlanModel({ provider: "claude-plan" })).toBe(true);
		expect(isPlanModel({ provider: "openai-codex" })).toBe(true);
		expect(isPlanModel({ provider: "anthropic" })).toBe(false);
		expect(isPlanModel(undefined)).toBe(false);
	});
});

describe("the plan meter on the status line (D-107, M03)", () => {
	const claude = reading({ fiveHourPct: 34, weekPct: 52 });
	const codex: PlanReading = { provider: "codex", fiveHourPct: 18, weekPct: 30, resetsAt: at(19, 40), at: NOW };

	it("draws M03's three widths", () => {
		expect(meterTier(92)).toBe("full");
		expect(meterTier(68)).toBe("compact");
		expect(meterTier(50)).toBe("minimal");
		// From 100 columns the providers are set apart with "  │  " (T03, T04); M03's 92 columns draw " │ ".
		expect(formatPlanMeter([claude, codex], { columns: 137, now: NOW })).toBe(
			"claude 5h 34% · wk 52%  │  codex 5h 18% · wk 30%",
		);
		expect(formatPlanMeter([claude, codex], { columns: 92, now: NOW })).toBe(
			"claude 5h 34% · wk 52% │ codex 5h 18% · wk 30%",
		);
		expect(formatPlanMeter([claude, codex], { columns: 68, now: NOW })).toBe("claude 34%·52 │ codex 18%·30");
		// Minimal: providers under 80% go; the ↻ and a week under 80% too.
		const hot = reading({ fiveHourPct: 86, weekPct: 61 });
		expect(formatPlanMeter([hot, codex], { columns: 50, now: NOW })).toBe("claude 86%");
		expect(formatPlanMeter([claude, codex], { columns: 50, now: NOW })).toBe("");
	});

	it("adds the cloud segment last, only with cloud time in use, and drops it first (Foundations §5, R03)", () => {
		const cloud = { availableMinutes: 552, usedMinutes: 48 };
		expect(formatPlanMeter([claude, codex], { columns: 137, now: NOW, cloud })).toBe(
			"claude 5h 34% · wk 52%  │  codex 5h 18% · wk 30%  │  cloud 9h 12m",
		);
		// No cloud time used this month, or none on the plan: no segment.
		expect(formatPlanMeter([claude, codex], { columns: 137, now: NOW, cloud: { ...cloud, usedMinutes: 0 } })).toBe(
			"claude 5h 34% · wk 52%  │  codex 5h 18% · wk 30%",
		);
		expect(cloudSegment({ availableMinutes: 0, usedMinutes: 600 })).toBeUndefined();
		// Short room: the cloud goes before any provider value narrows.
		expect(formatPlanMeter([claude, codex], { columns: 137, room: 60, now: NOW, cloud })).toBe(
			"claude 5h 34% · wk 52%  │  codex 5h 18% · wk 30%",
		);
		// Under an hour, "42m"; amber at 80% used, red at 95%.
		const roles: string[] = [];
		cloudSegment({ availableMinutes: 42, usedMinutes: 558 }, (role, text) => {
			roles.push(`${role}:${text}`);
			return text;
		});
		expect(roles).toEqual(["dim:cloud", "warn:42m"]);
		roles.length = 0;
		cloudSegment({ availableMinutes: 20, usedMinutes: 580 }, (role, text) => {
			roles.push(`${role}:${text}`);
			return text;
		});
		expect(roles).toEqual(["dim:cloud", "alert:20m"]);
	});

	it("shows ↻ once a 5-hour value reaches 50%, and narrows by M03's order when the room is short", () => {
		const half = reading({ fiveHourPct: 62 });
		expect(formatPlanMeter([half], { columns: 137, now: NOW })).toBe("claude 5h 62% ↻21:00 · wk 52%");
		// Step 1: the ↻ goes from values under 80% first.
		expect(formatPlanMeter([half, codex], { columns: 137, room: 46, now: NOW })).toBe(
			"claude 5h 62% · wk 52% │ codex 5h 18% · wk 30%",
		);
		const full = reading({ fiveHourPct: 100, weekPct: 64 });
		expect(formatPlanMeter([full, { ...codex, fiveHourPct: 30, weekPct: 33 }], { columns: 137, now: NOW })).toBe(
			"claude 5h 100% ↻21:00 · wk 64%  │  codex 5h 30% · wk 33%",
		);
		// A window that has reset since its reading reads 0%.
		expect(formatPlanMeter([reading({ fiveHourPct: 90, resetsAt: NOW - 1 })], { columns: 137, now: NOW })).toBe(
			"claude 5h 0% · wk 52%",
		);
		expect(formatPlanMeter([], { columns: 137, now: NOW })).toBe("");
	});

	it("colours each value on its own: quiet, amber at 80, red at 95", () => {
		expect([meterRole(79), meterRole(80), meterRole(94), meterRole(95)]).toEqual(["quiet", "warn", "warn", "alert"]);
		const drawn = formatPlanMeter([{ ...codex, fiveHourPct: 97, weekPct: 88, resetsAt: at(19, 40) }], {
			columns: 137,
			now: NOW,
			paint: (role, text) => (role === "dim" ? text : `<${role}>${text}</${role}>`),
		});
		// The reset time takes its value's colour (M03).
		expect(drawn).toBe("codex 5h <alert>97%</alert> <alert>↻19:40</alert> · wk <warn>88%</warn>");
	});

	it("never names a model or shows dollars", () => {
		const text = formatPlanMeter([claude, codex], { columns: 137, now: NOW });
		expect(text).not.toMatch(/\$|opus|sonnet|gpt/iu);
	});
});

describe("keeping the machine awake (D-107)", () => {
	it("holds caffeinate on macOS and systemd-inhibit on Linux, and nothing elsewhere", () => {
		expect(keepAwakeCommand("darwin", 4242, { PATH: "" })).toEqual({
			command: "/usr/bin/caffeinate",
			args: ["-i", "-w", "4242"],
		});
		const bin = mkdtempSync(join(tmpdir(), "plan-inhibit-"));
		try {
			writeFileSync(join(bin, "systemd-inhibit"), "#!/bin/sh\n", { mode: 0o755 });
			expect(keepAwakeCommand("linux", 1, { PATH: bin })).toMatchObject({
				command: join(bin, "systemd-inhibit"),
				args: expect.arrayContaining(["--what=idle:sleep", "sleep", "infinity"]),
			});
			expect(keepAwakeCommand("linux", 1, { PATH: join(bin, "none") })).toBeUndefined();
		} finally {
			rmSync(bin, { recursive: true, force: true });
		}
		expect(keepAwakeCommand("win32")).toBeUndefined();
	});

	it("starts one holder for every task at once and stops it when the last lets go", () => {
		const started: string[] = [];
		let stopped = 0;
		const awake = new KeepAwake({
			command: { command: "caffeinate", args: ["-i"] },
			spawner: {
				start: (command) => {
					started.push(command.command);
					return { pid: 1, stop: () => stopped++ };
				},
			},
		});
		const one = awake.acquire();
		const two = awake.acquire();
		expect(started).toEqual(["caffeinate"]);
		expect(awake.active).toBe(true);
		one();
		one();
		expect(stopped).toBe(0);
		two();
		expect(stopped).toBe(1);
		expect(awake.active).toBe(false);
		const lines: string[] = [];
		const none = new KeepAwake({ command: null, log: (line) => lines.push(line) });
		none.acquire()();
		none.acquire()();
		expect(lines).toHaveLength(1);
	});
});

describe("a task waiting for its plan (D-107)", () => {
	it("waits once every arm still working waits, and its note goes when it goes on", async () => {
		const queue = mkdtempSync(join(tmpdir(), "plan-waiting-"));
		try {
			const states: Array<boolean | undefined> = [];
			const waiting = new TaskWaiting(queue, "t0001", 2, (state) => states.push(state?.waiting));
			waiting.wait({ armId: "a1", provider: "claude", resetsAt: at(21), branch: "relay/t0001-a1", reason: "limit" });
			expect(waiting.state?.waiting).toBe(false);
			// The other arm ended: every arm still working waits.
			waiting.ended("a2");
			expect(waiting.state).toMatchObject({ waiting: true, resetsAt: at(21) });
			await waiting.flush();
			expect(readWaiting(queue)).toEqual([
				{
					taskId: "t0001",
					arms: [{ armId: "a1", provider: "claude", resetsAt: at(21), branch: "relay/t0001-a1", reason: "limit" }],
					waiting: true,
					resetsAt: at(21),
				},
			]);
			waiting.resume("a1");
			await waiting.flush();
			expect(readWaiting(queue)).toEqual([]);
			expect(states).toEqual([false, true, undefined]);
		} finally {
			rmSync(queue, { recursive: true, force: true });
		}
	});
});

describe("first run on a plan (D-107, decision 4)", () => {
	it("says the first task's budget as a share of the plan, and dollars only off a plan", () => {
		const rows = (onPlan: boolean) =>
			formatFirstTaskPlan({ title: "T", checks: [], setUp: false, name: "acme/api", perTaskUsd: 25, onPlan })[1];
		expect(rows(true)?.[2]).toBe(
			"At most   25% of your 5-hour window, keeping 20% of the week · it works while this terminal is open",
		);
		expect(rows(false)?.[2]).toBe("At most   $25 a task · it works while this terminal is open");
	});
});

describe("one source for the plan usage on screen", () => {
	it("the stand-in's numbers win where set, else the meter's reading (status line = first run = relay plans)", async () => {
		const { planReadingsNow } = await import("../src/core/plan-usage/readings.js");
		const store = {
			latest: (provider: "claude" | "codex") =>
				({ provider, fiveHourPct: 34, weekPct: 52, resetsAt: undefined, at: 1 }) as PlanReading,
		};
		const env = { RELAY_PLAN_USAGE_FAKE: JSON.stringify({ claude: { fiveHourPct: 12, weekPct: 30 } }) };
		const readings = planReadingsNow(store, env, 5);
		expect(readings.map((each) => [each.provider, each.fiveHourPct, each.weekPct])).toEqual([
			["claude", 12, 30],
			["codex", 34, 52],
		]);
		expect(planReadingsNow(store, {}, 5).map((each) => each.fiveHourPct)).toEqual([34, 34]);
	});
});
