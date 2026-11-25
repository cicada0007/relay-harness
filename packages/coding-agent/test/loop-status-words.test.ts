/**
 * The active loop's shared words for money, plan share and cloud time (tui-craft-spec §6), and the status line they
 * make (§1.7): left, where you are and what waits for you; right, money in one fixed phrase.
 */

import stripAnsi from "strip-ansi";
import { beforeAll, describe, expect, it } from "vitest";
import type { TaskBoard } from "../src/cli/task-verbs.js";
import { cloudTimeSegment, formatPlanMeter } from "../src/core/plan-usage/status.js";
import {
	CLOUD_TIME_LOW_MINUTES,
	cloudTimeLeftWords,
	cloudTimeShown,
	cloudTimeWords,
	creditsWords,
	limitUsdWords,
	listPriceWords,
	planName,
	planShareShortWords,
	planShareWords,
	planTaskRuleShortWords,
	planTaskRuleWords,
	planWeekShortWords,
	relayMoneyWords,
	taskSpendWords,
	usdWords,
	weeklyReserveWords,
} from "../src/core/plan-usage/words.js";
import { NO_TASK_LIMIT_USD } from "../src/core/relay-credits/limits.js";
import type { TaskView } from "../src/core/tasks/view.js";
import { ChatSurface } from "../src/modes/interactive/components/chat-surface.js";
import { needYouWords, StatusLineComponent } from "../src/modes/interactive/components/status-line.js";
import type { MoneyMode } from "../src/modes/interactive/onboarding-steps.js";
import { statusMoneyWords } from "../src/modes/interactive/relay-spend-status.js";
import { initTheme } from "../src/modes/interactive/theme/theme.js";

beforeAll(() => {
	initTheme("relay");
});

describe("the shared words (tui-craft-spec §6)", () => {
	it("money on Relay's models: the credits idle, the task's spend against its limit while one runs", () => {
		expect(usdWords(1.8)).toBe("$1.80");
		expect(limitUsdWords(5)).toBe("$5");
		expect(limitUsdWords(0.5)).toBe("$0.50");
		expect(creditsWords(9.55)).toBe("$9.55 credits");
		expect(taskSpendWords(1.8, 5)).toBe("$1.80 of $5 this task");
		expect(taskSpendWords(1.8, NO_TASK_LIMIT_USD)).toBe("$1.80 this task, no limit");
		expect(relayMoneyWords({ balance: 9.55 })).toBe("$9.55 credits");
		expect(relayMoneyWords({ task: { usd: 1.8, limitUsd: 5 }, balance: 9.55 })).toBe(
			"$1.80 of $5 this task · $9.55 credits",
		);
		expect(relayMoneyWords({})).toBeUndefined();
		expect(listPriceWords(0.42)).toBe("$0.42 at list price");
		expect(listPriceWords(27.4)).toBe("$27 at list price");
	});

	it("never says cap, 'no limit a task', 'wk kept' or 'task budget'", () => {
		const all = [
			creditsWords(1),
			taskSpendWords(1, 5),
			taskSpendWords(1, NO_TASK_LIMIT_USD),
			planShareWords("claude", 12),
			planShareShortWords("claude", 12),
			planTaskRuleWords(),
			planTaskRuleShortWords(),
			weeklyReserveWords(),
			cloudTimeLeftWords(295),
		].join("\n");
		expect(all).not.toMatch(/\bcap\b|no limit a task|wk kept|task budget|\+\d+%/u);
	});

	it("plan share, long and short, the task rule and the weekly reserve, from the plan's constants", () => {
		expect(planName("claude")).toBe("Claude");
		expect(planName("codex")).toBe("ChatGPT");
		expect(planShareWords("claude", 12)).toBe("12% of your Claude 5-hour window");
		expect(planShareShortWords("claude", 12)).toBe("Claude 12% of 5h");
		expect(planShareShortWords("codex", 3.4)).toBe("ChatGPT 3% of 5h");
		expect(planWeekShortWords("claude", 86)).toBe("Claude 86% of the week");
		expect(planTaskRuleWords()).toBe("a task pauses at 25% of a 5-hour window");
		expect(planTaskRuleShortWords()).toBe("pauses at 25% of 5h");
		expect(weeklyReserveWords()).toBe("keeps 20% of each week for you");
	});

	it("cloud time: shown while a cloud run goes or when under an hour is left, hidden otherwise", () => {
		expect(cloudTimeLeftWords(295)).toBe("4h 55m of cloud time left");
		expect(cloudTimeLeftWords(42)).toBe("42m of cloud time left");
		expect(cloudTimeWords(120)).toBe("2h of cloud time");
		expect(cloudTimeShown({ leftMinutes: 295, cloudRunGoing: false })).toBe(false);
		expect(cloudTimeShown({ leftMinutes: 295, cloudRunGoing: true })).toBe(true);
		expect(cloudTimeShown({ leftMinutes: CLOUD_TIME_LOW_MINUTES - 1, cloudRunGoing: false })).toBe(true);
		expect(cloudTimeShown({ leftMinutes: CLOUD_TIME_LOW_MINUTES, cloudRunGoing: false })).toBe(false);
		expect(cloudTimeShown({ leftMinutes: 0, cloudRunGoing: false })).toBe(false);
		expect(cloudTimeShown({ leftMinutes: undefined, cloudRunGoing: true })).toBe(false);
	});
});

const NOW = Date.UTC(2026, 10, 25, 9, 30);

function view(fields: Partial<TaskView> & Pick<TaskView, "id" | "state">): TaskView {
	return fields as TaskView;
}

const running = view({ id: "1", state: "running", relaySpend: { usd: 1.8, limitUsd: 5 } });
const checking = view({ id: "1", state: "running", phase: "verifying", relaySpend: { usd: 1.8, limitUsd: 5 } });
const question = view({ id: "2", state: "needs-answer" });
const done = view({ id: "3", state: "proven" });

/** The status line as the chat builds it: the money segment, the cloud time, and the plan meter on a plan. */
function statusLine(
	width: number,
	input: { mode: MoneyMode; views?: TaskView[]; cloudLeft?: number; claude5h?: number },
): string {
	const surface = new ChatSurface();
	const board: TaskBoard = { repo: "shop-ux", views: input.views ?? [] };
	surface.addStatusSegment({
		id: "money",
		side: "right",
		order: 10,
		render: (context) =>
			statusMoneyWords({ mode: input.mode, views: context.board?.views, balance: 9.55, sessionCostUsd: 0.42 }),
	});
	surface.addStatusSegment({
		id: "cloud",
		side: "right",
		order: 90,
		render: (context) => {
			const going = (context.board?.views ?? []).some(
				(each) => each.state === "running" && each.phase === "verifying",
			);
			return input.cloudLeft === undefined
				? undefined
				: cloudTimeSegment({ availableMinutes: input.cloudLeft, usedMinutes: 5 }, going);
		},
	});
	const component = new StatusLineComponent(surface, {
		cwd: () => "/Users/someone/code/shop-ux",
		branch: () => "main",
		board: () => board,
		planMeter: (columns, room) =>
			input.mode === "plan"
				? formatPlanMeter(
						[
							{
								provider: "claude",
								fiveHourPct: input.claude5h ?? 12,
								weekPct: 20,
								resetsAt: undefined,
								at: NOW,
							},
						],
						{ columns, room, now: NOW },
					)
				: undefined,
	});
	return stripAnsi(component.render(width)[0] ?? "");
}

const pad = (left: string, right: string, width: number) =>
	`${left}${" ".repeat(width - left.length - right.length)}${right}`;

describe("the status line (tui-craft-spec §1.7)", () => {
	it("idle on credits, at 120 and 80 columns", () => {
		for (const width of [120, 80]) {
			expect(statusLine(width, { mode: "relay" })).toBe(pad("shop-ux · main", "$9.55 credits", width));
		}
	});

	it("a task running on Relay's models with a limit: its spend, then the credits; 'running' is not said", () => {
		for (const width of [120, 80]) {
			expect(statusLine(width, { mode: "relay", views: [running] })).toBe(
				pad("shop-ux · main", "$1.80 of $5 this task · $9.55 credits", width),
			);
		}
	});

	it("on a Claude plan: the plan share in the short form, no dollars, no task rule", () => {
		for (const width of [120, 80]) {
			const text = statusLine(width, { mode: "plan", views: [running] });
			expect(text).toBe(pad("shop-ux · main", "Claude 12% of 5h", width));
			expect(text).not.toMatch(/\$|pauses|kept/u);
		}
	});

	it("on a key: what the chat cost at list price", () => {
		expect(statusLine(120, { mode: "key" })).toBe(pad("shop-ux · main", "$0.42 at list price", 120));
	});

	it("with a question waiting: the needs-you count on the left", () => {
		for (const width of [120, 80]) {
			expect(statusLine(width, { mode: "relay", views: [question] })).toBe(
				pad("shop-ux · main ·  1  needs you", "$9.55 credits", width),
			);
		}
	});

	it("a done task is ready for review, said apart from what needs you", () => {
		expect(statusLine(120, { mode: "relay", views: [done] })).toBe(
			pad("shop-ux · main · 1 ready for review", "$9.55 credits", 120),
		);
		expect(statusLine(120, { mode: "relay", views: [question, done] })).toBe(
			pad("shop-ux · main ·  1  needs you · 1 ready for review", "$9.55 credits", 120),
		);
		const board = (views: TaskView[]): TaskBoard => ({ repo: "shop-ux", views });
		expect(stripAnsi(needYouWords(board([done, done])))).toBe("2 ready for review");
		expect(stripAnsi(needYouWords(board([question, view({ id: "4", state: "stopped" })])))).toBe(" 2  need you");
		expect(needYouWords(board([running]))).toBe("");
	});

	it("the cloud time: hidden with plenty left and no cloud run; shown while one goes, or under an hour left", () => {
		expect(statusLine(120, { mode: "relay", views: [running], cloudLeft: 295 })).toBe(
			pad("shop-ux · main", "$1.80 of $5 this task · $9.55 credits", 120),
		);
		expect(statusLine(120, { mode: "relay", views: [checking], cloudLeft: 295 })).toBe(
			pad("shop-ux · main", "$1.80 of $5 this task · $9.55 credits · 4h 55m of cloud time left", 120),
		);
		expect(statusLine(120, { mode: "relay", cloudLeft: 42 })).toBe(
			pad("shop-ux · main", "$9.55 credits · 42m of cloud time left", 120),
		);
		// Too narrow for both: the cloud time goes first, the money stays.
		expect(statusLine(80, { mode: "relay", views: [checking], cloudLeft: 295 })).toBe(
			pad("shop-ux · main", "$1.80 of $5 this task · $9.55 credits", 80),
		);
	});
});
