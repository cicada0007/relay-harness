/** The canvas's own sample data for the task screens (C03, T06, T07, P1): upload-limits in scriptonia. */

import type { TaskDraft } from "../../../../src/core/tasks/draft.js";

const HOUR = 3_600_000;
/** 30 Oct 2026 18:00 local: "resets 21:00" and "resets 20:40" are ahead of it. */
export const NOW = new Date(2026, 9, 30, 18, 0, 0).getTime();

export function uploadLimits(overrides: Partial<TaskDraft> = {}): TaskDraft {
	return {
		request: "yes do that, 10/min per user, 429 with retry-after, anonymous by IP",
		title: "upload limits",
		name: "upload-limits",
		profile: { kind: "feature", difficulty: "hard" },
		size: "~4 files",
		touches: "touches middleware",
		requirements: [
			{ id: "R1", text: "11th POST /api/upload in 60s from one user returns 429" },
			{ id: "R2", text: "the 429 carries Retry-After between 1 and 60 seconds" },
			{ id: "R3", text: "two users are limited independently" },
			{
				id: "R4",
				text: "anonymous uploads are limited by IP, 5 per minute",
				inferred: { source: "upload.ts:31 · your earlier message" },
			},
		],
		understanding: {
			assumptions: ["store is Redis (already a dependency · no new packages)"],
			similar: { count: 2, proven: 1 },
			lessons: ["Redis only through lib/redis, never a client per request"],
			edited: false,
		},
		writtenBy: "understand",
		read: ["src/api/upload.ts", "src/lib/redis.ts", "src/lib/share.ts", "src/middleware.ts", "package.json"],
		tookMs: 6_000,
		route: [
			{
				agent: "codex",
				plan: { provider: "codex", name: "ChatGPT Pro" },
				estimatePct: 10,
				minutes: 8,
				model: "gpt-6.1-sol",
				record: { proven: 5, of: 6 },
			},
			{
				agent: "claude",
				plan: { provider: "claude", name: "Claude Max" },
				estimatePct: 15,
				minutes: 9,
				model: "opus-5.5",
				record: { proven: 5, of: 8 },
			},
		],
		baseCommit: "a41e1c0",
		minutes: 10,
		baseBranch: "main",
		proof: ["pnpm test", "lint", "typecheck"],
		snapshot: { id: "snap_9f2c", green: true, cached: true },
		readShare: { provider: "claude", pct: 0.4 },
		usage: [
			{ provider: "claude", plan: "Claude Max", fiveHourPct: 34, weekPct: 52, resetsAt: NOW + 3 * HOUR },
			{
				provider: "codex",
				plan: "ChatGPT Pro",
				fiveHourPct: 18,
				weekPct: 30,
				resetsAt: NOW + 2 * HOUR + 40 * 60_000,
			},
		],
		...overrides,
	};
}

/** T06 and T07's version: the request as typed fresh, R4 inferred from the code. */
export function uploadLimitsT06(): TaskDraft {
	const draft = uploadLimits({
		request: "add rate limiting to @src/api/upload.ts, 10 req/min per user, 429 with retry-after",
	});
	draft.requirements[3] = {
		id: "R4",
		text: "anonymous uploads are limited by IP",
		inferred: { source: "upload.ts:31 allows anonymous" },
	};
	draft.understanding.assumptions = ["store is Redis (already a dependency)"];
	return draft;
}

/** P1's version: the same task said plainly. */
export function uploadLimitsP1(): TaskDraft {
	return uploadLimits({
		request: "add rate limiting to @src/api/upload.ts, 10/min per user, 429 with retry-after, anonymous by IP",
		requirements: [
			{ id: "R1", text: "11th upload in a minute from one user gets a 429" },
			{ id: "R2", text: "the 429 says when to retry (1–60 seconds)" },
			{ id: "R3", text: "one user hitting the limit doesn't block anyone else" },
			{ id: "R4", text: "anonymous uploads are limited by IP, 5 a minute", inferred: { source: "upload.ts:31" } },
		],
	});
}

/** T07: R4 being edited, with what changed and that it is still testable. */
export const T07_EDIT = {
	texts: [
		"11th POST /api/upload in 60s from one user returns 429",
		"the 429 carries Retry-After between 1 and 60 seconds",
		"two users are limited independently",
		"anonymous uploads are limited by IP, 5 per minute",
	],
	index: 3,
	changed: ["R4  now limits anonymous uploads to 5 per minute"],
	checked: ["R4 is still testable: 6th anonymous upload in 60s from one IP returns 429"],
};
