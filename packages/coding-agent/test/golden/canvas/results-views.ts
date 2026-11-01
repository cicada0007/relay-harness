/**
 * The canvas's own sample data for the result cards (C06–C10, T12–T22, P4, P5), as `TaskView`s: the names, numbers and
 * times each screen draws. Shared by the screens that draw the same task (C08 and T13, C10 and T15).
 */

import type { ArmView, ProofCheck, TaskView } from "../../../src/core/tasks/view.js";
import { at } from "./results-kit.js";

const R = [
	{ id: "R1", text: "429 on the 11th request" },
	{ id: "R2", text: "Retry-After between 1 and 60s" },
	{ id: "R3", text: "users limited independently" },
	{ id: "R4", text: "anonymous limited by IP" },
];

const TESTS = [
	"upload.limit.test.ts › rejects the 11th request",
	"upload.limit.test.ts › sets Retry-After",
	"upload.limit.test.ts › limits users independently",
	"upload.limit.test.ts › limits anonymous uploads by IP",
];

const provenChecks: ProofCheck[] = [
	{ name: "Reproduce", kind: "reproduce", passed: true, detail: "R1–R4 fail on main a41e1c" },
	{ name: "pnpm test", kind: "project", passed: true, detail: "exit 0 · 419 passed · 0 failed · 41.0s" },
	{ name: "lint", kind: "project", passed: true, detail: "exit 0" },
	{ name: "typecheck", kind: "project", passed: true, detail: "exit 0" },
	{ name: "Test integrity", kind: "integrity", passed: true, detail: "0 existing tests changed, skipped or deleted" },
	...R.map((requirement, index) => ({
		name: requirement.id,
		kind: "requirement" as const,
		passed: true,
		requirement: requirement.id,
		test: TESTS[index],
	})),
	{ name: "Cross-review by opus-5.5", kind: "review", passed: true },
];

const codexProven: ArmView = {
	name: "codex",
	model: "gpt-6.1-sol",
	sandbox: "a",
	plan: { provider: "codex" },
	usage5hPct: 11,
	change: { files: 4, added: 74, removed: 2 },
	saidDoneAt: at(7, 2),
	commit: "a4c9e12",
	ended: { ending: "finished", proven: true, picked: true, durationMs: 9 * 60_000 + 4_000 },
};

/** C08 · upload-limits proven L1 by codex, claude stopped when codex was proven. */
export const c08View: TaskView = {
	id: "t231",
	name: "upload-limits",
	title: "Per-user rate limit on POST /api/upload",
	repo: "scriptonia",
	branch: "relay/upload-limits",
	state: "proven",
	requirements: R,
	arms: [
		codexProven,
		{
			name: "claude",
			model: "opus-5.5",
			sandbox: "b",
			plan: { provider: "claude" },
			usage5hPct: 9,
			change: { files: 3, added: 71, removed: 0 },
			saidDoneAt: at(7, 50),
			branch: "relay/upload-limits-claude",
			checks: [
				{ name: "Reproduce", kind: "reproduce", passed: true },
				...Array.from({ length: 6 }, (_, index) => ({ name: `c${index}`, kind: "project" as const, passed: null })),
			],
			ended: { ending: "superseded", picked: false },
		},
	],
	proof: {
		level: "L1",
		by: "codex",
		commit: "a4c9e12",
		base: "a41e1c",
		checks: provenChecks,
		notVerified: ["behaviour against your production Redis", "traffic above 50 requests/second"],
		testsTouched: 0,
		tests: { passed: 419, failed: 0, added: 4 },
		scope: { files: 4, added: 74, removed: 2, allInPlan: true, newPackages: 0 },
		review: { by: "opus-5.5", quote: "Clean, uses lib/redis as the lesson says. 60 could be a named constant." },
		ci: { state: "pending", since: at(9, 23, 0) },
	},
	understandPct: 0.4,
	pullRequest: {
		number: 231,
		url: "https://github.com/scriptonia/scriptonia/pull/231",
		draft: true,
		title: "feat(api): per-user rate limit on POST /api/upload",
	},
	times: { createdAt: at(9, 10), startedAt: at(9, 14), updatedAt: at(9, 23, 4), finishedAt: at(9, 23, 4) },
};

/** T13 · the same task, as the wireframes draw it: #231, claude's proof failed on R4 after one repair. */
export const t13View: TaskView = {
	...c08View,
	name: "#231",
	arms: [
		codexProven,
		{
			name: "claude",
			model: "opus-5.5",
			sandbox: "b",
			plan: { provider: "claude" },
			usage5hPct: 9,
			saidDoneAt: at(7, 50),
			branch: "relay/upload-limits-claude",
			ended: { ending: "finished", proven: false, picked: false, why: "1 failing (R4) after one repair" },
		},
	],
	proof: {
		...c08View.proof!,
		notVerified: ["behaviour against your production Redis"],
		review: { by: "opus-5.5", quote: "clean; 60 could be a constant" },
	},
};

/** C10 · #214 stopped: Relay's sandbox has no WebKit, so R1 couldn't be reproduced. */
export const c10View: TaskView = {
	id: "t214",
	name: "#214",
	title: "Login loops on Safari",
	repo: "scriptonia",
	branch: "relay/214",
	state: "stopped",
	requirements: [
		{ id: "R1", text: "Safari keeps the session after login" },
		{ id: "R2", text: "no redirect loop after a token refresh" },
	],
	arms: [
		{
			name: "codex",
			model: "gpt-6.1-sol",
			sandbox: "a",
			plan: { provider: "codex" },
			usage5hPct: 7,
			change: { files: 1, added: 3, removed: 1 },
			summary: "set SameSite=None on the session cookie",
			repairs: 1,
			branch: "relay/214-codex",
			ended: { ending: "finished", proven: false, picked: false, why: "1 failed: reproduce R1" },
		},
		{
			name: "claude",
			model: "opus-5.5",
			sandbox: "b",
			plan: { provider: "claude" },
			usage5hPct: 8,
			change: { files: 2, added: 12, removed: 6 },
			summary: "reordered the redirect after token refresh",
			repairs: 1,
			branch: "relay/214-claude",
			retries: [
				{ provider: "Anthropic", error: "overloaded (529)", at: at(10, 42), waitMs: 8_000, attempt: 2, of: 10 },
			],
			ended: { ending: "finished", proven: false, picked: false, why: "1 failed: reproduce R1" },
		},
	],
	proof: {
		checks: [
			{ name: "Reproduce", kind: "reproduce", passed: false, requirement: "R1" },
			{ name: "pnpm test", kind: "project", passed: true, detail: "exit 0" },
		],
		notVerified: ["the Safari login loop itself"],
		testsTouched: 0,
		scope: { files: 3, added: 15, removed: 7, allInPlan: true, newPackages: 0 },
	},
	stop: {
		cause: "Relay's sandbox has no WebKit, so R1 couldn't be reproduced",
		whose: "relay",
		kind: "not-reproduced",
		missing: "WebKit",
		next: "relay sandbox --add webkit && relay retry 214",
		estimate: { setupMin: 2, runMin: 10, pct: 10, provider: "claude" },
		explain: ["Both changes look plausible, but a fix can't be shown to work without a failing test first."],
		branch: "relay/214-codex",
		branches: [
			{ arm: "codex", branch: "relay/214-codex" },
			{ arm: "claude", branch: "relay/214-claude" },
		],
	},
	times: { createdAt: at(10, 20), startedAt: at(10, 30), updatedAt: at(10, 44), finishedAt: at(10, 44) },
};

/** T15 · the same stop, as the wireframes draw it. */
export const t15View: TaskView = {
	...c10View,
	arms: [
		{
			...c10View.arms[0]!,
			usage5hPct: 6,
			summary: "changed cookie SameSite",
			ended: { ...c10View.arms[0]!.ended!, why: "could not reproduce R1" },
		},
		{
			...c10View.arms[1]!,
			usage5hPct: 8,
			summary: "changed redirect order",
			retries: [],
			ended: { ...c10View.arms[1]!.ended!, why: "could not reproduce R1" },
		},
	],
	stop: {
		...c10View.stop!,
		cause: "the snapshot has no WebKit, so the Safari login loop could not be reproduced. Without a failing test on main, neither fix can be shown to work, so Relay didn't open a PR.",
		next: "relay snapshot --add webkit && relay retry 214",
		short: "couldn't reproduce, no WebKit",
	},
	times: { createdAt: at(10, 20), startedAt: at(10, 30), updatedAt: at(10, 41, 32), finishedAt: at(10, 41, 32) },
};

/** P5 · #224 stopped: the clean fix needs a package the rules don't allow. */
export const p5View: TaskView = {
	id: "t224",
	name: "#224",
	title: "CSV export drops unicode",
	repo: "scriptonia",
	branch: "relay/224",
	state: "stopped",
	requirements: [{ id: "R1", text: "an export keeps unicode names" }],
	arms: [
		{
			name: "claude",
			model: "opus-5.5",
			sandbox: "a",
			plan: { provider: "claude" },
			usage5hPct: 9,
			branch: "relay/224",
			ended: { ending: "finished", picked: false },
		},
	],
	stop: {
		cause: "needs a package your rules don't allow",
		whose: "you",
		kind: "needs-package",
		package: { name: "iconv-lite", facts: "[license · size · weekly downloads, read from the registry]" },
		explain: [
			`The bug is real: Relay's new test shows an export with "Zoë" comes out as "Zo?" on main.`,
			"The clean fix needs iconv-lite, a new package. Rather than hand-write a decoder or",
			"weaken the test, it stopped and didn't open a PR.",
		],
		kept: "failing test + fix",
		branch: "relay/224",
		estimate: { runMin: 6, pct: 4, provider: "claude" },
	},
	times: { createdAt: at(20, 50), startedAt: at(21, 0), updatedAt: at(21, 24), finishedAt: at(21, 24) },
};

const C07_R = [
	{ id: "R1", text: "429 on the 11th request" },
	{ id: "R2", text: "Retry-After 1–60s" },
	{ id: "R3", text: "users limited independently" },
	{ id: "R4", text: "anonymous limited by IP" },
];

/** C07 · upload-limits verifying: codex 7 of 9 checks done, claude 1 of 7. */
export const c07View: TaskView = {
	id: "t231",
	name: "upload-limits",
	title: "Per-user rate limit on POST /api/upload",
	repo: "scriptonia",
	branch: "relay/upload-limits",
	state: "running",
	phase: "verifying",
	requirements: C07_R,
	arms: [
		{
			name: "codex",
			model: "gpt-6.1-sol",
			sandbox: "a",
			plan: { provider: "codex" },
			usage5hPct: 11,
			commit: "a4c9e12",
			change: { files: 4, added: 74, removed: 2 },
			saidDoneAt: at(7, 2),
			phase: "verifying",
			checks: [
				{ name: "Reproduce", kind: "reproduce", passed: true, detail: "R1–R4 fail on main a41e1c" },
				{ name: "pnpm test", kind: "project", passed: true, detail: "exit 0 · 419 passed · 0 failed · 41.0s" },
				{ name: "lint · types", kind: "project", passed: true, detail: "exit 0 · clean" },
				{
					name: "Test integrity",
					kind: "integrity",
					passed: true,
					detail: "0 existing tests changed, skipped or deleted",
				},
				{ name: "R1", kind: "requirement", requirement: "R1", passed: true },
				{ name: "R2", kind: "requirement", requirement: "R2", passed: true },
				{ name: "R3", kind: "requirement", requirement: "R3", passed: true },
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
			name: "claude",
			model: "opus-5.5",
			sandbox: "b",
			plan: { provider: "claude" },
			usage5hPct: 9,
			commit: "7b31d08",
			change: { files: 3, added: 71, removed: 0 },
			saidDoneAt: at(7, 50),
			phase: "verifying",
			checks: [
				{ name: "Reproduce", kind: "reproduce", passed: true, detail: "R1–R4 fail on main a41e1c" },
				{ name: "pnpm test", kind: "project", passed: null, detail: "302/418 passed · 0 failed · 31s" },
				{ name: "lint · types", kind: "project", passed: null },
				{ name: "Test integrity", kind: "integrity", passed: null },
				{ name: "R1–R4", kind: "requirement", passed: null },
				{ name: "Cross-review by gpt-6.1-sol", kind: "review", passed: null },
				{ name: "One repair, if anything fails", kind: "review", passed: null },
			],
		},
	],
	verifyingSince: at(9, 23, 0),
	times: { createdAt: at(9, 10), startedAt: at(9, 14), updatedAt: at(9, 24) },
};

/** T12 · the same moment, as the wireframes draw it. */
export const t12View: TaskView = {
	...c07View,
	requirements: [
		{ id: "R1", text: "11th upload in 60s from one user gets a 429" },
		{ id: "R2", text: "the 429 says when to retry" },
		{ id: "R3", text: "one user doesn't block another" },
		{ id: "R4", text: "6th anonymous upload in 60s from one IP" },
	],
	snapshot: "snap_9f2c",
	arms: [
		{
			...c07View.arms[0]!,
			usage5hPct: 8,
			checks: [
				{ name: "Reproduce", kind: "reproduce", passed: true },
				{ name: "pnpm test", kind: "project", passed: null, detail: "running" },
				{ name: "lint", kind: "project", passed: true },
				{ name: "typecheck", kind: "project", passed: true },
				{ name: "Test integrity", kind: "integrity", passed: true },
				{ name: "R1", kind: "requirement", requirement: "R1", passed: true },
				{ name: "R2", kind: "requirement", requirement: "R2", passed: true },
				{ name: "R3", kind: "requirement", requirement: "R3", passed: true },
				{
					name: "R4",
					kind: "requirement",
					requirement: "R4",
					passed: null,
					detail: "running",
					test: "upload.limit.test.ts › anonymous",
				},
				{ name: "Cross-review by opus-5.5", kind: "review", passed: null },
			],
		},
		{
			...c07View.arms[1]!,
			usage5hPct: 13,
			checks: [
				{ name: "Reproduce", kind: "reproduce", passed: true },
				{ name: "lint", kind: "project", passed: null, detail: "running" },
				{ name: "Cross-review by gpt-6.1-sol", kind: "review", passed: null },
			],
		},
	],
	proof: {
		checks: [],
		notVerified: [],
		base: "a41e1c",
		tests: { passed: 302, failed: 0, total: 419 },
		testsTouched: 0,
	},
	verifyingSince: at(9, 22, 58),
	times: { createdAt: at(9, 10), startedAt: at(9, 16), updatedAt: at(9, 24) },
};

/** T21 · stream-exports: claude reached the Claude Max limit after 14m; codex is verifying. */
export const t21View: TaskView = {
	id: "t224",
	name: "stream-exports",
	title: "Stream large exports instead of buffering them in memory",
	repo: "scriptonia",
	branch: "relay/stream-exports",
	state: "waiting",
	requirements: [
		{ id: "R1", text: "exports stream" },
		{ id: "R2", text: "memory stays flat" },
		{ id: "R3", text: "same CSV" },
	],
	arms: [
		{
			name: "claude",
			model: "opus-5.5",
			sandbox: "b",
			plan: { provider: "claude" },
			change: { files: 3, added: 40, removed: 6 },
			branch: "relay/stream-exports-claude",
		},
		{
			name: "codex",
			model: "gpt-6.1-sol",
			sandbox: "a",
			plan: { provider: "codex" },
			usage5hPct: 12,
			phase: "verifying",
		},
	],
	resumesAt: at(21, 0),
	waitingFor: "claude",
	limit: {
		atStartPct: 83,
		taskPct: 17,
		weekPct: 64,
		afterMs: 14 * 60_000,
		plan: "Claude Max",
		before: "your own Claude Code session",
	},
	verifyingSince: at(10, 15, 0),
	times: { createdAt: at(10, 0), startedAt: at(10, 2), updatedAt: at(10, 16) },
};

/** T22 · export-dates: three tests fail on main after the lockfile changed. */
export const t22View: TaskView = {
	id: "t240",
	name: "export-dates",
	title: "Retry export jobs on storage timeouts, not just on 5xx",
	repo: "scriptonia",
	branch: "relay/export-dates",
	state: "stopped",
	requirements: [],
	arms: [],
	stop: {
		cause: "3 tests fail on your main, before any agent ran",
		whose: "repo",
		kind: "red-main",
		next: "relay snapshot --allow-failing && relay retry export-dates",
		mainRed: {
			command: "pnpm test",
			commit: "7c09d2",
			failing: [
				"tests/auth.spec.ts › refreshes an expired session",
				"tests/auth.spec.ts › rejects a revoked token",
				"tests/auth.spec.ts › signs out on every device",
			],
		},
		steps: [
			{ name: "install", ms: 44_000, passed: true },
			{ name: "test", ms: 63_000, passed: false, detail: "pnpm test · 7c09d2 · exit 1 · 118 passed · 3 failed" },
			{ name: "build", passed: null },
		],
		errors: [
			"TypeError: cookies() is not a function",
			"TypeError: cookies() is not a function",
			"TypeError: cookies() is not a function",
		],
		changedIn: "the lockfile changed in a41e1c → 7c09d2",
		notes: [
			"All three started failing with the lockfile change: next 15.3 → 16.0 in 7c09d2.",
			"None of them touch the export worker, so allowing them wouldn't hide anything this task changes.",
		],
	},
	times: { createdAt: at(11, 0), updatedAt: at(11, 3) },
};

/** The canvas's own sample: claude asks to add ioredis-mock; codex keeps going. */
export const c06View: TaskView = {
	id: "t231",
	name: "upload-limits",
	title: "Per-user rate limit on POST /api/upload",
	repo: "scriptonia",
	branch: "relay/upload-limits",
	state: "needs-answer",
	phase: "verifying",
	requirements: ["R1", "R2", "R3", "R4"].map((id) => ({ id, text: id })),
	arms: [
		{ name: "claude", model: "opus-5.5", sandbox: "b", plan: { provider: "claude" }, usage5hPct: 7 },
		{
			name: "codex",
			model: "gpt-6.1-sol",
			sandbox: "a",
			plan: { provider: "codex" },
			usage5hPct: 8,
			phase: "said-done",
		},
	],
	question: {
		text: "Can I run pnpm add -D ioredis-mock?",
		arm: "claude",
		askedAt: at(9, 21),
		command: "pnpm add -D ioredis-mock",
		blockedBy: "never: add packages",
		before: "it writes the limit tests",
		effect: "Dev dependency only. Would change package.json and pnpm-lock.yaml.",
		reason: "mock Redis in the limit tests",
		meanwhile: "codex wrote the same tests against the Redis already in its sandbox, without a new package.",
		recommended: 0,
		choices: [
			{ label: "No, use the Redis that's already in the sandbox", detail: "it picks up in ~1 minute" },
			{ label: "Allow ioredis-mock for this task only" },
			{ label: "No, and tell it what to do instead…" },
			{ label: "Stop claude and let codex finish alone" },
		],
	},
	times: { createdAt: at(9, 10), startedAt: at(9, 14), updatedAt: at(9, 21) },
};

/** P4 · PR #231 proven L2 after the person's CI passed: check the proof, then merge. */
export const p4View: TaskView = {
	...c08View,
	requirements: [
		{ id: "R1", text: "11th upload in a minute gets a 429" },
		{ id: "R2", text: "the 429 says when to retry" },
		{ id: "R3", text: "one user doesn't block another" },
		{ id: "R4", text: "anonymous uploads limited by IP" },
	],
	arms: [
		{ ...codexProven, ended: { ending: "finished", proven: true, picked: false } },
		{
			name: "claude",
			model: "opus-5.5",
			sandbox: "b",
			plan: { provider: "claude" },
			ended: { ending: "finished", proven: true, picked: true },
		},
	],
	proof: {
		level: "L2",
		by: "claude",
		commit: "a4c9e12",
		checks: [
			{ name: "pnpm test", kind: "project", passed: true },
			{ name: "pnpm lint", kind: "project", passed: true },
			{ name: "pnpm typecheck", kind: "project", passed: true },
			...R.map((requirement, index) => ({
				name: requirement.id,
				kind: "requirement" as const,
				passed: true,
				requirement: requirement.id,
				test: TESTS[index],
			})),
		],
		notVerified: [
			"behaviour against your production Redis",
			"traffic above 50 requests/second",
			"your approval (L3)",
		],
		testsTouched: 0,
		tests: { passed: 14, failed: 0, added: 4 },
		scope: { files: 4, added: 74, removed: 2, allInPlan: true, newPackages: 0 },
		ci: { state: "passed" },
		pickReason: "claude's diff was smaller",
		approver: "@api-team",
		flag: {
			file: "src/middleware/rateLimit.ts",
			line: 16,
			// The flagged line's own text, a template literal in the code it comes from.
			// biome-ignore lint/suspicious/noTemplateCurlyInString: this is source text shown on screen, not a template.
			text: "const { count, retryAfter } = await hit(`rl:${id}`, 60)",
			token: "60",
			before: 15,
			after: 22,
			change: { added: 41, removed: 2 },
			note: "The 60-second window is hard-coded. Your other limits live in config/limits.ts.",
			suggestion: "move it to config/limits.ts",
		},
	},
};
