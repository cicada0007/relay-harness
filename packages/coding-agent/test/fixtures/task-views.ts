/**
 * THE CANVAS SAMPLES AS TASK VIEWS (D-104). Every task the redesign canvas shows, as the `TaskView` its screens read,
 * so the chat, board, status line and shell verbs can be built against them before the engine fills every field.
 *
 * ONE SET OF NUMBERS. The canvas contradicts itself on its sample data (SPEC §4b items 5 and 6). These fixtures take:
 * - **#231 / upload-limits**: codex picked and proven; claude stopped when codex was proven, with its branch kept
 *   (C08, T13, D02; not P4's "both proven"). Usage: codex 11% of the ChatGPT 5-hour window and claude 9% of Claude's
 *   (C08; not 6% for codex as in 01/06/07, nor 14% for claude as in Main §07). 9m 04s, 4 files +74 −2, 419 tests
 *   passed, 4 new, 0 existing tests touched. It is L1 when proven (C08) and L2 once the person's CI passed (C01, M02).
 * - **#214**: stopped by Relay's setup (no WebKit in the sandbox), 14 minutes, claude 8% and codex 7% (C10).
 * - **#224 CSV unicode**: waiting at Claude's limit, resuming at the 11:40 reset (01). Not 21:00 (Main, M02's state
 *   table), since the race at 09:14 runs in that same 5-hour window; and not M02's board, where it is stopped: #214
 *   already covers a stop.
 * - **#230 export timezones**: claude's question "UTC or the viewer's timezone?", parked at 4% of Claude (09, D08).
 * - **#229 pdf-render**: codex, no output for 1m30s (M02's stalled row), for the stalled phase.
 * - **Plan usage**: the status line of C08, at the end of the race: claude 5h 44% · wk 54%, codex 5h 29% · wk 32%.
 *   Claude's window resets at 11:40, as #224 says; the canvas never shows Codex's reset, so it is left unset.
 *
 * Between them they cover all six states and the three phases. Times are on Sat 25 Oct 2026, the canvas's day, in UTC;
 * the race starts at 09:14 (C04).
 */

import type { PlanUsage, ProofCheck, TaskEvent, TaskRequirement, TaskView } from "../../src/core/tasks/view.js";

const MINUTE = 60_000;
/** 09:14 on Sat 25 Oct 2026: the race starts (C04). */
export const RACE_START = Date.UTC(2026, 9, 25, 9, 14);
const at = (minutes: number, seconds = 0) => RACE_START + minutes * MINUTE + seconds * 1000;
/** 11:40 the same day: Claude's 5-hour window resets (01). */
export const CLAUDE_RESET = Date.UTC(2026, 9, 25, 11, 40);

/** The status line's right side at the end of the race (C08). */
export const PLAN_USAGE: PlanUsage[] = [
	{ provider: "claude", plan: "Claude Max", fiveHourPct: 44, weekPct: 54, resetsAt: CLAUDE_RESET },
	{ provider: "codex", plan: "ChatGPT Pro", fiveHourPct: 29, weekPct: 32 },
];

/** upload-limits' requirements (C03): R4 is inferred. */
export const UPLOAD_LIMITS_REQUIREMENTS: TaskRequirement[] = [
	{ id: "R1", text: "11th POST /api/upload in 60s from one user returns 429" },
	{ id: "R2", text: "the 429 carries Retry-After between 1 and 60 seconds" },
	{ id: "R3", text: "two users are limited independently" },
	{
		id: "R4",
		text: "anonymous uploads are limited by IP, 5 per minute",
		inferred: { source: "upload.ts:31 · your earlier message" },
	},
];

const uploadLimitsBase = {
	id: "upload-limits",
	name: "upload-limits",
	title: "Per-user rate limit on POST /api/upload",
	repo: "scriptonia",
	branch: "relay/upload-limits",
	profile: { kind: "feature", difficulty: "hard" },
	requirements: UPLOAD_LIMITS_REQUIREMENTS,
} as const satisfies Partial<TaskView>;

const CODEX = {
	name: "codex",
	model: "gpt-6.1-sol",
	plan: { provider: "codex", name: "ChatGPT Pro" },
	sandbox: "a",
} as const;
const CLAUDE = {
	name: "claude",
	model: "opus-5.5",
	plan: { provider: "claude", name: "Claude Max" },
	sandbox: "b",
} as const;

/** C03: understood, requirements shown, waiting for Start. No agent has started. */
export const uploadLimitsUnderstood: TaskView = {
	...uploadLimitsBase,
	requirements: [...UPLOAD_LIMITS_REQUIREMENTS],
	state: "queued",
	arms: [],
	times: { createdAt: at(-1), updatedAt: at(-1) },
};

/** C04: both agents racing while the person keeps chatting. */
export const uploadLimitsRacing: TaskView = {
	...uploadLimitsBase,
	requirements: [...UPLOAD_LIMITS_REQUIREMENTS],
	state: "running",
	arms: [
		{
			...CODEX,
			step: { index: 4, of: 6, text: "running the API tests for R1–R3" },
			tokens: 31_200,
			usage5hPct: 4,
			change: { files: 2, added: 57, removed: 0 },
		},
		{
			...CLAUDE,
			step: { index: 3, of: 7, text: "writing the test for R2" },
			tokens: 27_900,
			usage5hPct: 5,
			change: { files: 1, added: 41, removed: 0 },
		},
	],
	times: { createdAt: at(-1), startedAt: at(0), updatedAt: at(4, 12) },
};

/** C06: claude parked a question; codex said done and is being verified. Nothing waits on the person. */
export const uploadLimitsQuestion: TaskView = {
	...uploadLimitsBase,
	requirements: [...UPLOAD_LIMITS_REQUIREMENTS],
	state: "needs-answer",
	phase: "said-done",
	arms: [
		{ ...CODEX, usage5hPct: 8, phase: "verifying", change: { files: 4, added: 72, removed: 2 } },
		{ ...CLAUDE, usage5hPct: 7, change: { files: 2, added: 63, removed: 0 } },
	],
	question: {
		text: "Can I run pnpm add -D ioredis-mock?",
		choices: [
			{ label: "No, use the Redis that's already in the sandbox", detail: "it picks up in ~1 minute" },
			{ label: "Allow ioredis-mock for this task only" },
			{ label: "No, and tell it what to do instead…", detail: "or just type below" },
			{ label: "Stop claude and let codex finish alone" },
		],
		recommended: 0,
		arm: "claude",
		askedAt: at(7),
		blockedBy: "never: add packages",
	},
	times: { createdAt: at(-1), startedAt: at(0), updatedAt: at(7, 41) },
};

const reproduce: ProofCheck = {
	name: "Reproduce",
	kind: "reproduce",
	passed: true,
	detail: "R1–R4 fail on main a41e1c",
};

/** codex's checks on commit a4c9e12, once all passed (C08). C07 shows them part way. */
const codexChecks: ProofCheck[] = [
	reproduce,
	{ name: "pnpm test", kind: "project", passed: true, detail: "exit 0 · 419 passed · 0 failed · 41.0s" },
	{ name: "lint · types", kind: "project", passed: true, detail: "exit 0 · clean" },
	{ name: "Test integrity", kind: "integrity", passed: true, detail: "0 existing tests changed, skipped or deleted" },
	{
		name: "R1",
		kind: "requirement",
		requirement: "R1",
		passed: true,
		detail: "429 on the 11th request",
		test: "upload.limit.test.ts › rejects the 11th request",
	},
	{
		name: "R2",
		kind: "requirement",
		requirement: "R2",
		passed: true,
		detail: "Retry-After between 1 and 60s",
		test: "upload.limit.test.ts › sets Retry-After",
	},
	{
		name: "R3",
		kind: "requirement",
		requirement: "R3",
		passed: true,
		detail: "users limited independently",
		test: "upload.limit.test.ts › limits users independently",
	},
	{
		name: "R4",
		kind: "requirement",
		requirement: "R4",
		passed: true,
		detail: "anonymous limited by IP",
		test: "upload.limit.test.ts › limits anonymous uploads by IP",
	},
	{ name: "Cross-review by opus-5.5", kind: "review", passed: true, detail: "would merge" },
];

/** C07: Relay verifying both final commits; it stops as soon as codex is proven. */
export const uploadLimitsVerifying: TaskView = {
	...uploadLimitsBase,
	requirements: [...UPLOAD_LIMITS_REQUIREMENTS],
	state: "running",
	phase: "verifying",
	arms: [
		{
			...CODEX,
			usage5hPct: 11,
			phase: "verifying",
			change: { files: 4, added: 74, removed: 2 },
			checks: [
				...codexChecks.slice(0, 7),
				{
					name: "R4",
					kind: "requirement",
					requirement: "R4",
					passed: null,
					detail: "Running tests › limits anonymous uploads by IP · 3s",
				},
				{ name: "Cross-review by opus-5.5", kind: "review", passed: null },
			],
		},
		{
			...CLAUDE,
			usage5hPct: 9,
			phase: "verifying",
			change: { files: 3, added: 71, removed: 0 },
			checks: [
				reproduce,
				{ name: "pnpm test", kind: "project", passed: null, detail: "302/418 passed · 0 failed · 31s" },
				{ name: "lint · types", kind: "project", passed: null },
				{ name: "Test integrity", kind: "integrity", passed: null },
				{ name: "R1–R4", kind: "requirement", passed: null },
				{ name: "Cross-review by gpt-6.1-sol", kind: "review", passed: null },
			],
		},
	],
	times: { createdAt: at(-1), startedAt: at(0), updatedAt: at(8, 2) },
};

const provenArms: TaskView["arms"] = [
	{
		...CODEX,
		usage5hPct: 11,
		change: { files: 4, added: 74, removed: 2 },
		ended: { ending: "finished", proven: true, picked: true, durationMs: 9 * MINUTE + 4000 },
	},
	{
		...CLAUDE,
		usage5hPct: 9,
		change: { files: 3, added: 71, removed: 0 },
		ended: { ending: "superseded", picked: false, why: "stopped when codex was proven · 1 of 7 checks done" },
		branch: "relay/upload-limits-claude",
	},
];

const provenProof = {
	by: "codex",
	commit: "a4c9e12",
	checks: codexChecks,
	notVerified: ["behaviour against your production Redis", "traffic above 50 requests/second"],
	testsTouched: 0,
	tests: { passed: 419, failed: 0, added: 4 },
	scope: { files: 4, added: 74, removed: 2, allInPlan: true, newPackages: 0 },
	review: { by: "opus-5.5", quote: "Clean, uses lib/redis as the lesson says. 60 could be a named constant." },
} as const;

/** C08: proven L1 by codex; PR #231 opened as a draft while CI runs. */
export const uploadLimitsProven: TaskView = {
	...uploadLimitsBase,
	requirements: [...UPLOAD_LIMITS_REQUIREMENTS],
	state: "proven",
	arms: provenArms,
	proof: { ...provenProof, level: "L1", checks: [...codexChecks], notVerified: [...provenProof.notVerified] },
	pullRequest: { number: 231, url: "https://github.com/scriptonia/scriptonia/pull/231", draft: true },
	times: { createdAt: at(-1), startedAt: at(0), updatedAt: at(9, 4), finishedAt: at(9, 4) },
};

/** C01, M02, 01: the same task once the person's CI passed: PR #231, proven L2, ready to merge. */
export const pr231: TaskView = {
	...uploadLimitsProven,
	proof: { ...provenProof, level: "L2", checks: [...codexChecks], notVerified: [...provenProof.notVerified] },
	pullRequest: { number: 231, url: "https://github.com/scriptonia/scriptonia/pull/231", draft: false },
	times: { ...uploadLimitsProven.times, updatedAt: at(12) },
};

/** C10: #214 stopped honestly. Relay's sandbox has no WebKit, so R1 could not be reproduced. */
export const issue214: TaskView = {
	id: "214",
	name: "#214",
	title: "Login loops on Safari",
	repo: "scriptonia",
	branch: "relay/214",
	state: "stopped",
	profile: { kind: "bug", difficulty: "medium" },
	requirements: [{ id: "R1", text: "logging in on Safari lands on the dashboard, not back on /login" }],
	arms: [
		{
			...CODEX,
			usage5hPct: 7,
			change: { files: 1, added: 3, removed: 1 },
			ended: { ending: "finished", proven: false, picked: false, why: "1 failed: reproduce R1" },
			branch: "relay/214-codex",
		},
		{
			...CLAUDE,
			usage5hPct: 8,
			change: { files: 2, added: 14, removed: 9 },
			ended: { ending: "finished", proven: false, picked: false, why: "1 failed: reproduce R1" },
			branch: "relay/214-claude",
		},
	],
	proof: {
		checks: [
			{
				name: "Reproduce",
				kind: "reproduce",
				passed: false,
				detail: "R1 has no failing test: no WebKit in the sandbox",
			},
			{ name: "pnpm test", kind: "project", passed: true, detail: "exit 0" },
		],
		notVerified: ["the Safari login loop itself"],
		testsTouched: 0,
	},
	stop: {
		cause: "Relay's sandbox has no WebKit, so R1 couldn't be reproduced",
		whose: "relay",
		next: "relay sandbox --add webkit && relay retry 214",
		branch: "relay/214-codex",
	},
	times: { createdAt: at(-2 * 24 * 60), startedAt: at(-60), updatedAt: at(-46), finishedAt: at(-46) },
};

/** 01, Main: #224 used its 25% of this Claude window; work saved, resumes at the 11:40 reset. */
export const issue224: TaskView = {
	id: "224",
	name: "#224",
	title: "CSV unicode",
	repo: "scriptonia",
	branch: "relay/224",
	state: "waiting",
	profile: { kind: "bug", difficulty: "medium" },
	requirements: [{ id: "R1", text: "a CSV export with non-ASCII names opens correctly in Excel" }],
	arms: [{ ...CLAUDE, sandbox: "a", usage5hPct: 25, change: { files: 2, added: 30, removed: 4 } }],
	resumesAt: CLAUDE_RESET,
	times: { createdAt: at(-120), startedAt: at(-90), updatedAt: at(-20) },
};

/** 09, D08, M02: #230 claude asks whether exported dates use UTC; parked at 4% of Claude. */
export const issue230: TaskView = {
	id: "230",
	name: "#230",
	title: "Export timezones",
	repo: "scriptonia",
	branch: "relay/230",
	state: "needs-answer",
	profile: { kind: "feature", difficulty: "medium" },
	requirements: [],
	arms: [{ ...CLAUDE, sandbox: "a", usage5hPct: 4 }],
	question: {
		text: "Should exported dates use UTC or the viewer's timezone?",
		choices: [{ label: "UTC" }, { label: "Viewer's timezone", detail: "Matches what each person sees on screen." }],
		arm: "claude",
		askedAt: at(-20),
	},
	times: { createdAt: at(-60), startedAt: at(-45), updatedAt: at(-20) },
};

/** M02: #229 codex has printed nothing for 1m30s; the spinner stops, the timer keeps counting. */
export const issue229: TaskView = {
	id: "229",
	name: "#229",
	title: "PDF render",
	repo: "scriptonia",
	branch: "relay/229",
	state: "running",
	phase: "stalled",
	requirements: [],
	arms: [{ ...CODEX, usage5hPct: 3, phase: "stalled" }],
	times: { createdAt: at(-10), startedAt: at(-5), updatedAt: at(-1, -30) },
};

/** Every sample, by the name screens and tests use. */
export const TASK_VIEWS = {
	uploadLimitsUnderstood,
	uploadLimitsRacing,
	uploadLimitsQuestion,
	uploadLimitsVerifying,
	uploadLimitsProven,
	pr231,
	issue214,
	issue224,
	issue230,
	issue229,
} as const satisfies Record<string, TaskView>;

/**
 * upload-limits from Start to PR #231 as a stream (C04 → C06 → C07 → C08), for screens that replay events. Applying
 * these in order to `uploadLimitsUnderstood` gives the facts of `uploadLimitsProven`.
 */
export const UPLOAD_LIMITS_EVENTS: TaskEvent[] = [
	{ type: "task.state", taskId: "upload-limits", at: at(0), state: "running" },
	{ type: "arm.started", taskId: "upload-limits", at: at(0), arm: { ...CODEX } },
	{ type: "arm.started", taskId: "upload-limits", at: at(0), arm: { ...CLAUDE } },
	{
		type: "arm.step",
		taskId: "upload-limits",
		at: at(4),
		arm: "codex",
		step: { index: 4, of: 6, text: "running the API tests for R1–R3" },
	},
	{ type: "arm.usage", taskId: "upload-limits", at: at(4, 12), arm: "codex", tokens: 31_200, usage5hPct: 4 },
	{ type: "task.question", taskId: "upload-limits", at: at(7), question: uploadLimitsQuestion.question! },
	{ type: "task.state", taskId: "upload-limits", at: at(7), state: "needs-answer" },
	{
		type: "arm.phase",
		taskId: "upload-limits",
		at: at(7, 2),
		arm: "codex",
		phase: "said-done",
		change: { files: 4, added: 74, removed: 2 },
	},
	{
		type: "task.answered",
		taskId: "upload-limits",
		at: at(7, 30),
		answer: "No, use the Redis that's already in the sandbox",
	},
	{
		type: "arm.phase",
		taskId: "upload-limits",
		at: at(7, 50),
		arm: "claude",
		phase: "said-done",
		change: { files: 3, added: 71, removed: 0 },
	},
	{ type: "task.state", taskId: "upload-limits", at: at(8), state: "running", phase: "verifying" },
	...codexChecks.map(
		(check, index): TaskEvent => ({
			type: "proof.check",
			taskId: "upload-limits",
			at: at(8, index * 5),
			arm: "codex",
			check,
		}),
	),
	{ type: "proof.check", taskId: "upload-limits", at: at(8, 41), arm: "claude", check: reproduce },
	{ type: "arm.ended", taskId: "upload-limits", at: at(9, 4), arm: "codex", ended: provenArms[0]!.ended! },
	{
		type: "arm.ended",
		taskId: "upload-limits",
		at: at(9, 4),
		arm: "claude",
		ended: provenArms[1]!.ended!,
		branch: "relay/upload-limits-claude",
	},
	{ type: "task.proven", taskId: "upload-limits", at: at(9, 4), proof: uploadLimitsProven.proof! },
	{ type: "task.pr", taskId: "upload-limits", at: at(9, 20), pullRequest: uploadLimitsProven.pullRequest! },
	{ type: "plan.usage", at: at(9, 30), usage: PLAN_USAGE[0]! },
	{ type: "plan.usage", at: at(9, 30), usage: PLAN_USAGE[1]! },
];
