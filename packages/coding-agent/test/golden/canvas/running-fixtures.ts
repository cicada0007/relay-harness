// biome-ignore-all lint/suspicious/noTemplateCurlyInString: the sample diffs quote TypeScript template literals as text.
/**
 * The design's own sample data for the "while it runs" screens (C04, C05, T08, T09, T10, T11, P2): upload-limits raced
 * by codex and claude, as the task's log (E1) would hold it at each screen's moment. Names, numbers and times are the
 * canvas's; a screen reads them through the same `workedTaskOf` the chat uses.
 */

import type { TaskLogDraft, TaskLogEntry } from "@relay/supervisor";
import type { TaskBoard } from "../../../src/cli/task-verbs.js";
import type { ArmView, TaskView } from "../../../src/core/tasks/view.js";
import type { ChatSurfaceHost } from "../../../src/modes/interactive/components/chat-surface.js";

/** 09:14 local (the tests run in UTC): when the agents started. */
export const START = Date.UTC(2026, 9, 25, 9, 14);
export const at = (minutes: number, seconds = 0) => START + minutes * 60_000 + seconds * 1000;
export const ID = "upload-limits";

export const CODEX: ArmView = {
	name: "codex",
	model: "gpt-6.1-sol",
	plan: { provider: "codex" },
	sandbox: "a",
};
export const CLAUDE: ArmView = {
	name: "claude",
	model: "opus-5.5",
	plan: { provider: "claude" },
	sandbox: "b",
};

/** R1–R4 as the person said yes to them (C03). */
export const REQUIREMENTS: TaskView["requirements"] = [
	{ id: "R1", text: "11th upload in a minute from one user gets a 429" },
	{ id: "R2", text: "the 429 says when to retry (1–60 seconds)" },
	{ id: "R3", text: "one user hitting the limit doesn't block anyone else" },
	{ id: "R4", text: "anonymous uploads are limited by IP, 5 a minute" },
];

/** The repository's runnable snapshot as Understand recorded it (T08 "snap_9f2c · cached"). */
export const SNAPSHOT = { id: "snap_9f2c", cached: true };

export function view(arms: ArmView[], extra: Partial<TaskView> = {}): TaskView {
	return {
		id: ID,
		name: "upload-limits",
		title: "Per-user rate limit on POST /api/upload",
		repo: "scriptonia",
		branch: "relay/upload-limits",
		state: "running",
		profile: { kind: "feature", difficulty: "hard" },
		requirements: REQUIREMENTS,
		arms,
		times: { createdAt: at(-1), startedAt: at(0), updatedAt: at(4, 12) },
		...extra,
	};
}

type Draft = TaskLogDraft & { at: number };

/** Log lines, numbered in order. */
export function log(drafts: readonly Draft[]): TaskLogEntry[] {
	return drafts.map((draft, index) => ({ seq: index + 1, taskId: ID, ...draft }) as unknown as TaskLogEntry);
}

/** The start of the race: running, and both agents on their copies. */
export const RACE_START_LINES: Draft[] = [
	{ actor: "relay", at: at(0), attempt: 1, kind: "state", state: "running" },
	{ actor: "codex", at: at(0), attempt: 1, arm: "a1", kind: "start", model: "gpt-6.1-sol", sandbox: "a" },
	{ actor: "claude", at: at(0), attempt: 1, arm: "a2", kind: "start", model: "opus-5.5", sandbox: "b" },
];

/** C04 at 4m 12s: codex runs the API tests (38 s in), claude is thinking (22 s in). */
export function c04Log(): TaskLogEntry[] {
	return log([
		...RACE_START_LINES,
		{ actor: "codex", at: at(0, 20), kind: "read", path: "src/api/upload.ts", lines: 88 },
		{ actor: "claude", at: at(0, 22), kind: "read", path: "src/api/upload.ts", lines: 88 },
		{ actor: "claude", at: at(0, 24), kind: "read", path: "src/lib/redis.ts", lines: 30 },
		{ actor: "codex", at: at(0, 25), kind: "read", path: "src/lib/redis.ts", lines: 30 },
		{ actor: "claude", at: at(0, 26), kind: "read", path: "src/middleware/index.ts" },
		{ actor: "claude", at: at(0, 27), kind: "read", path: "src/middleware/auth.ts" },
		{ actor: "claude", at: at(0, 28), kind: "read", path: "src/auth/session.ts" },
		{ actor: "claude", at: at(0, 29), kind: "read", path: "tests/api/upload.test.ts" },
		{ actor: "codex", at: at(0, 30), kind: "read", path: "src/middleware/index.ts" },
		{
			actor: "codex",
			at: at(1, 10),
			kind: "edit",
			path: "src/lib/ratelimit.ts",
			write: true,
			added: 36,
			note: "sliding window with INCR + EXPIRE on the shared client",
		},
		{ actor: "claude", at: at(1, 30), kind: "edit", path: "src/lib/ratelimit.ts", added: 41, removed: 0 },
		{
			actor: "codex",
			at: at(2, 5),
			kind: "edit",
			path: "src/middleware/rateLimit.ts",
			write: true,
			added: 21,
			note: "keys by session.userId, falls back to `ip:`…",
		},
		{ actor: "claude", at: at(2, 40), kind: "plan", index: 3, of: 7, text: "writing the test for R2" },
		{ actor: "codex", at: at(3, 0), kind: "plan", index: 4, of: 6, text: "running the API tests for R1–R3" },
		{ actor: "codex", at: at(3, 34), kind: "tool", verb: "Bash", target: "pnpm test tests/api" },
		{
			actor: "claude",
			at: at(3, 50),
			kind: "think",
			text: "R2 needs Retry-After on every 429. Also cover a clock that moves backwards.",
		},
	]);
}

export const C04_NOW = at(4, 12);

export function c04Board(): TaskBoard {
	return {
		repo: "scriptonia",
		views: [
			view([
				{ ...CODEX, step: { index: 4, of: 6, text: "running the API tests for R1–R3" }, usage5hPct: 4 },
				{ ...CLAUDE, step: { index: 3, of: 7, text: "writing the test for R2" }, usage5hPct: 5 },
			]),
		],
		logs: { [ID]: c04Log() },
	};
}

/** T08 at 4m 12s: codex editing the limiter middleware, claude running the API tests. */
export function t08Board(): TaskBoard {
	return {
		repo: "scriptonia",
		views: [
			view([
				{
					...CODEX,
					step: { index: 3, of: 6, text: "adding the limiter middleware" },
					tokens: 38_400,
					usage5hPct: 6,
				},
				{ ...CLAUDE, step: { index: 4, of: 7, text: "writing the test for R2" }, tokens: 41_000, usage5hPct: 9 },
			]),
		],
		logs: {
			[ID]: log([
				...RACE_START_LINES,
				{ actor: "codex", at: at(2, 0), kind: "edit", path: "src/middleware/rateLimit.ts", added: 57, removed: 2 },
				{ actor: "codex", at: at(4, 0), kind: "tool", verb: "Edit", target: "src/middleware/rateLimit.ts" },
				{ actor: "claude", at: at(3, 58), kind: "tool", verb: "Bash", target: "pnpm test tests/api" },
			]),
		},
	};
}

/** T10 and T11: codex said done and is being verified; claude writes the test for R2 (R3 by 7m 41s). */
export function t10Board(step = "writing the test for R2", index = 3): TaskBoard {
	return {
		repo: "scriptonia",
		views: [
			view(
				[
					{ ...CODEX, phase: "verifying", change: { files: 4, added: 72, removed: 2 }, usage5hPct: 8 },
					{
						...CLAUDE,
						step: { index, of: 7, text: step },
						change: { files: 2, added: 63, removed: 0 },
						usage5hPct: 12,
					},
				],
				{ phase: "said-done" },
			),
		],
		logs: {
			[ID]: log([
				...RACE_START_LINES,
				{ actor: "codex", at: at(5, 0), kind: "said", claim: "done", change: { files: 4, added: 72, removed: 2 } },
				{ actor: "claude", at: at(6, 50), kind: "edit", path: "tests/api/upload.limit.test.ts", added: 63 },
			]),
		},
	};
}

/** A chat surface host at 137×40 with the given board and time; `verbs` collects the task verbs it is asked to run. */
export function liveHost(board: () => TaskBoard, now: number, verbs: string[] = []): ChatSurfaceHost {
	return {
		requestRender: () => {},
		columns: () => 137,
		rows: () => 40,
		cwd: () => "/Users/sathwik/code/scriptonia",
		now: () => now,
		board,
		refreshBoard: async () => board(),
		appendToChat: () => {},
		isLatestInChat: () => true,
		focus: () => {},
		focusEditor: () => {},
		editorText: () => "",
		setEditorText: () => {},
		typeIntoEditor: () => {},
		openUrl: () => {},
		runTaskVerb: async (verb, args) => {
			verbs.push(`${verb} ${args ?? ""}`.trim());
		},
		showOverlay: () => ({ hide: () => {}, setHidden: () => {}, isHidden: () => false }) as never,
		showStatus: () => {},
		isStreaming: () => false,
	};
}

/** The plan meter the status line shows on the right, as the design's sample (M03's own format). */
export function meter(text: string): (columns: number, room: number) => string | undefined {
	return () => text;
}

/** Two tasks that need the person (C05 "2 need you"). */
export const NEED_YOU: TaskView[] = [
	{ ...view([], { id: "export-timezones", name: "export-timezones", state: "needs-answer" }) },
	{ ...view([], { id: "login-loops", name: "login-loops", state: "stopped" }) },
];

const RATELIMIT_LINES = [
	"import { redis } from './redis'",
	"",
	"export async function hit(key: string, windowSec: number) {",
	"  const n = await redis.incr(key)",
	"  if (n === 1) await redis.expire(key, windowSec)",
	"  const ttl = await redis.ttl(key)",
	"  return { count: n, retryAfter: Math.max(1, ttl) }",
	"}",
	...Array.from({ length: 32 }, (_, index) => `// more ${index}`),
];

/** C05 at 6m 40s: claude's own transcript, writing the limit test. */
export function c05Board(): TaskBoard {
	return {
		repo: "scriptonia",
		views: [
			view(
				[
					{ ...CODEX, usage5hPct: 6 },
					{ ...CLAUDE, step: { index: 3, of: 7, text: "writing the test for R2" }, usage5hPct: 7 },
				],
				{ times: { createdAt: at(-1), startedAt: at(0), updatedAt: at(6, 40) } },
			),
			...NEED_YOU,
		],
		logs: {
			[ID]: log([
				...RACE_START_LINES,
				{
					actor: "claude",
					at: at(1, 30),
					kind: "edit",
					path: "src/lib/ratelimit.ts",
					added: 41,
					removed: 0,
					hunk: { start: 1, lines: RATELIMIT_LINES.map((line) => `+${line}`) },
				},
				{
					actor: "claude",
					at: at(3, 10),
					kind: "run",
					command: "pnpm test tests/api/upload.test.ts",
					exitCode: 0,
					summary: "14 passed",
					claim: true,
					output: "PASS tests/api/upload.test.ts (14 tests) 2.1s",
				},
				{
					actor: "claude",
					at: at(3, 40),
					kind: "think",
					text: "The existing suite still passes. R2 needs Retry-After on every 429, and the ttl can be\n-1 if the key was created without an expiry, so clamp it. I should also cover a clock\nthat moves backwards, since the clock in Relay's check copy isn't guaranteed to be monotonic.",
				},
				{
					actor: "claude",
					at: at(5, 0),
					kind: "edit",
					path: "src/middleware/rateLimit.ts",
					added: 4,
					removed: 1,
					hunk: {
						start: 12,
						lines: [
							" export function rateLimit(opts: Opts) {",
							"   return async (req, res, next) => {",
							"-    const key = `rl:${req.ip}`",
							"+    const id = req.session?.userId ?? `ip:${req.ip}`",
							"+    const { count, retryAfter } = await hit(`rl:${id}`, 60)",
							"+    if (count > opts.max) {",
							"+      res.setHeader('Retry-After', String(retryAfter))",
							"       return tooMany(res)",
						],
					},
				},
				{
					actor: "claude",
					at: at(6, 20),
					kind: "tool",
					verb: "Write",
					target: "tests/api/upload.limit.test.ts",
					lines: 31,
				},
			]),
		},
	};
}

/** T09: claude's part of upload-limits' log at 07:07:14, Relay's lines among it. */
export const T09_NOW = Date.UTC(2026, 9, 25, 7, 7, 14);
const t = (hours: number, minutes: number, seconds = 0) => Date.UTC(2026, 9, 25, hours, minutes, seconds);

export function t09Board(): TaskBoard {
	const entries = [
		{ seq: 30, actor: "relay", at: t(6, 50), attempt: 1, kind: "state", state: "running" },
		{
			seq: 31,
			actor: "claude",
			at: t(6, 52),
			kind: "read",
			path: "src/api/upload.ts",
			paths: ["src/api/upload.ts", "src/lib/redis.ts", "src/lib/auth.ts", "src/api/index.ts", "src/server.ts"],
		},
		{ seq: 32, actor: "codex", at: t(6, 53), kind: "read", path: "src/api/upload.ts" },
		{
			seq: 33,
			actor: "claude",
			at: t(6, 54),
			kind: "search",
			pattern: "userId",
			paths: ["src/auth/session.ts", "src/auth/user.ts", "src/api/me.ts"],
			matches: 6,
		},
		{ seq: 34, actor: "claude", at: t(6, 55), kind: "plan", index: 2, of: 7, text: "adding the limiter to lib" },
		{ seq: 35, actor: "codex", at: t(6, 57), kind: "plan", index: 3, of: 6, text: "adding the limiter middleware" },
		{ seq: 36, actor: "claude", at: t(6, 58), kind: "edit", path: "src/lib/ratelimit.ts", added: 41, removed: 2 },
		{
			seq: 37,
			actor: "codex",
			at: t(6, 59),
			kind: "edit",
			path: "src/middleware/rateLimit.ts",
			added: 57,
			removed: 2,
		},
		{
			seq: 38,
			actor: "claude",
			at: t(7, 0),
			kind: "read",
			path: "src/middleware/index.ts",
			paths: ["src/middleware/index.ts", "src/middleware/auth.ts"],
		},
		{ seq: 39, actor: "claude", at: t(7, 1), kind: "run", command: "pnpm typecheck", exitCode: 0 },
		{ seq: 40, actor: "codex", at: t(7, 2), kind: "said", claim: "done" },
		{
			seq: 41,
			actor: "claude",
			at: t(7, 2, 30),
			kind: "think",
			text: "the limiter belongs in middleware, not the route",
		},
		{
			seq: 42,
			actor: "claude",
			at: t(7, 3),
			kind: "edit",
			path: "src/middleware/rateLimit.ts",
			added: 22,
			removed: 1,
			hunk: {
				start: 12,
				lines: [
					" export function rateLimit(opts: Opts) {",
					"   return async (req, res, next) => {",
					"+    const key = `rl:${req.session.userId}`",
					"+    const n = await redis.incr(key)",
					...Array.from({ length: 18 }, (_, index) => `+    // line ${index}`),
				],
			},
		},
		{
			seq: 43,
			actor: "relay",
			at: t(7, 4),
			kind: "check",
			name: "Reproduce",
			check: "reproduce",
			passed: true,
			detail: "R1–R4 fail on main",
		},
		{ seq: 44, actor: "claude", at: t(7, 5), kind: "think", text: "R2 needs Retry-After; also cover clock skew" },
		{ seq: 45, actor: "claude", at: t(7, 5, 30), kind: "plan", index: 3, of: 7, text: "writing the test for R2" },
		{
			seq: 46,
			actor: "claude",
			at: t(7, 6),
			kind: "edit",
			path: "tests/api/upload.limit.test.ts",
			write: true,
			added: 38,
		},
		{
			seq: 47,
			actor: "claude",
			at: t(7, 6, 30),
			kind: "read",
			path: "tests/api/upload.test.ts",
			paths: ["tests/api/upload.test.ts", "tests/helpers/redis.ts"],
		},
		{ seq: 48, actor: "claude", at: t(7, 7), kind: "tool", verb: "Bash", target: "pnpm test tests/api" },
	].map((entry) => ({ taskId: ID, ...entry }) as unknown as TaskLogEntry);
	return {
		repo: "scriptonia",
		views: [
			view(
				[
					{ ...CODEX, phase: "verifying", tokens: 38_400, usage5hPct: 7 },
					{
						...CLAUDE,
						step: { index: 3, of: 7, text: "writing the test for R2" },
						tokens: 31_200,
						usage5hPct: 11,
					},
				],
				{ times: { createdAt: t(6, 50), startedAt: T09_NOW - (7 * 60 + 3) * 1000, updatedAt: T09_NOW } },
			),
		],
		logs: { [ID]: entries },
	};
}
