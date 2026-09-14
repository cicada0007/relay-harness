import { describe, expect, it } from "vitest";
import {
	type RetrySchedule,
	retriesUnattended,
	retryDelayMs,
	unattendedRetryLimit,
} from "../src/core/retry-schedule.js";

const schedule = (overrides: Partial<RetrySchedule> = {}): RetrySchedule => ({
	maxRetries: 3,
	baseDelayMs: 2000,
	maxDelayMs: 300_000,
	unattendedBudgetMs: 7_200_000,
	...overrides,
});

describe("retry schedule", () => {
	it("doubles the wait from the base delay and caps it", () => {
		expect([1, 2, 3, 4].map((attempt) => retryDelayMs(schedule(), attempt))).toEqual([2000, 4000, 8000, 16000]);
		expect(retryDelayMs(schedule(), 9)).toBe(300_000);
		expect(retryDelayMs(schedule(), 2000)).toBe(300_000);
		expect(retryDelayMs(schedule({ maxDelayMs: 0 }), 9)).toBe(512_000);
	});

	it("treats autonomous mode and an active goal as unattended, unless the unattended budget is 0", () => {
		expect(retriesUnattended(schedule(), { autonomous: true, goalActive: false })).toBe(true);
		expect(retriesUnattended(schedule(), { autonomous: false, goalActive: true })).toBe(true);
		expect(retriesUnattended(schedule(), { autonomous: false, goalActive: false })).toBe(false);
		expect(retriesUnattended(schedule({ unattendedBudgetMs: 0 }), { autonomous: true, goalActive: true })).toBe(
			false,
		);
	});

	it("gives an unattended run as many retries as fit in its budget, and never fewer than maxRetries", () => {
		// 2+4+...+256 s is 510 s; the remaining 6,690 s of two hours hold 22 more five-minute waits.
		expect(unattendedRetryLimit(schedule())).toBe(30);
		expect(unattendedRetryLimit(schedule({ unattendedBudgetMs: 0 }))).toBe(3);
		expect(unattendedRetryLimit(schedule({ unattendedBudgetMs: 1, maxRetries: 5 }))).toBe(5);
	});
});
