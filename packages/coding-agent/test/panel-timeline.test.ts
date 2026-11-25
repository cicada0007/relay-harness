/**
 * DASH-05: the run timeline, paged by the events endpoint and windowed in the page (DASHBOARD §9, §10, §11, §14).
 *
 * - Renderers: every event type the engine writes, enumerated from the code that writes it and from the report's own
 *   `describeEvent`, renders a line and its details in words, whole, partial or malformed, without throwing and without
 *   "undefined". A new type in the engine fails this file until it has a renderer and a sample here.
 * - The page's store: pages merge, turns fold across a page's edge, live records append, a gap or a log that started
 *   over is noticed, and an answer for a filter no longer shown is dropped.
 * - The endpoint: its cursors, filters, cap, turn lookup and counts, behind the panel's sign-in, over the records the
 *   panel already holds (no second read of the file).
 * - The page itself, the committed bundle in the headless harness: every type drawn as a line, and records pushed by
 *   the run's stream appended at the bottom.
 */

import {
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TimelineStore } from "../panel-client/src/timeline-store.js";
import type {
	PanelEvent,
	PanelIndexedEvent,
	PanelRunDetail,
	PanelRunEvents,
	PanelRunTail,
	PanelRunTasks,
} from "../src/panel/api-types.js";
import { eventsPage, eventsQueryOf, latestTurn } from "../src/panel/run-events.js";
import {
	describeEntry,
	describeEvent,
	EVENTS_PAGE,
	eventDetails,
	groupProgress,
	type TimelineDetail,
	type TimelineEntry,
	timelineMatcher,
} from "../src/panel/timeline.js";
import {
	fiveTaskQueueRun,
	type RunFixture,
	RunWriter,
	twoThousandTurnRun,
	writeQueue,
	writeReport,
	writeRunLog,
} from "./panel-fixtures.js";
import { dispatch, openPanel, type StubElement } from "./panel-headless.js";
import { get, getJson, startPanel, type TestPanel } from "./panel-test-server.js";

const TS = "2026-09-18T08:00:15.000Z";
const RUN = "20260918T080000Z-0001";

function at(type: string, fields: Record<string, unknown> = {}): PanelEvent {
	return { ts: TS, run: RUN, type, ...fields };
}

const onTask = { taskId: "t0001", attempt: 2 };

/**
 * One record of every type, with the fields its writer gives it: `supervisor.ts` (`emit`, `attemptFinished`,
 * `recordCheck`, `routeTask`, `reviewFields`), `task-runner.ts` and `consults.ts` (an attempt's own records),
 * `queue-command.ts` (the run's), and the panel's own spend records (`state.ts`), which never reach a run's log.
 */
const SAMPLES: Record<string, PanelEvent> = {
	"run.started": at("run.started", {
		model: "p/worker",
		tiers: { decider: "p/decider", strong: "p/strong", fast: "p/fast" },
		policyVersion: 3,
		deciderBudgetUsd: 2,
		sandboxChecks: true,
		base: "origin/main",
		gates: ["npm test", "npm run lint"],
		until: "2026-09-18T20:00:00.000Z",
		spendCapUsd: 25,
		autonomy: "propose",
		ceilings: { maxUsdPerDay: 100 },
	}),
	"run.finished": at("run.finished", {
		verified: 3,
		parked: 1,
		retried: 2,
		interrupted: 0,
		cancelled: 1,
		costUsd: 4.2,
		stopReason: "spend_cap",
		ceiling: "the day's $100 ceiling",
	}),
	// D-115: the one check of a planned request's combined result against the whole request.
	"check.final": at("check.final", {
		planId: "plan-20261117T090000Z-ab12",
		request: "Extend the issue tracker.",
		met: 5,
		total: 6,
		unmet: [{ requirement: "cannot migrate issue #N: unknown priority P", problem: "the prefix is missing" }],
		unsure: 0,
		setAside: [],
		checker: "p/strong",
		costUsd: 0.004,
	}),
	"decider.replaced": at("decider.replaced", { from: "p/decider", to: "q/decider", reason: "403: model not allowed" }),
	"route.assigned": at("route.assigned", {
		tier: "strong",
		model: "p/strong",
		decider: "p/decider",
		row: "small-change",
		reviewAtDone: true,
		suggested: "fast",
		policyVersion: 3,
		profile: { size: "small", risk: "low" },
		costUsd: 0.01,
		note: "one file",
		taskId: "t0001",
	}),
	"attempt.started": at("attempt.started", {
		attempt: 2,
		branch: "relay/t0001",
		base: "origin/main",
		model: "p/strong",
		tier: "strong",
		taskId: "t0001",
	}),
	// DASH-11: the session file the attempt writes, which its line opens.
	"attempt.session": at("attempt.session", { sessionFile: "/tmp/queue/sessions/one.jsonl", ...onTask }),
	"attempt.progress": at("attempt.progress", { turn: 7, costUsd: 0.21, toolCalls: 3, changed: true, ...onTask }),
	"attempt.stuck": at("attempt.stuck", {
		signal: "repeated_error",
		detail: "the same test failed 4 times in a row",
		turn: 12,
		...onTask,
	}),
	"attempt.viability": at("attempt.viability", {
		viable: false,
		reason: "the API it needs does not exist",
		nextStep: "ask for the endpoint",
		...onTask,
	}),
	"attempt.handoff": at("attempt.handoff", { handoff: 1, turn: 12, ...onTask }),
	// E1: what the agent did as it did it, which the task's own log keeps too.
	"arm.command": at("arm.command", {
		actor: "relay",
		command: "npm test",
		exitCode: 0,
		summary: "3 passed",
		...onTask,
	}),
	"arm.edit": at("arm.edit", { actor: "relay", path: "src/a.ts", added: 2, removed: 1, ...onTask }),
	"arm.stalled": at("arm.stalled", { actor: "relay", quietMs: 90_000, ...onTask }),
	"arm.active": at("arm.active", { actor: "relay", quietMs: 95_000, ...onTask }),
	"models.failing": at("models.failing", {
		actor: "relay",
		who: "Relay's models",
		reason: "unreadable answers",
		...onTask,
	}),
	"models.answering": at("models.answering", { actor: "relay", failedMs: 80_000, ...onTask }),
	"attempt.said": at("attempt.said", { commit: "a4c9e12f00", diff: { files: 1, added: 2, deleted: 0 }, ...onTask }),
	"consult.request": at("consult.request", {
		reason: "check_failed_twice",
		turn: 9,
		detail: "npm test failed twice",
		...onTask,
	}),
	"consult.direction": at("consult.direction", {
		reason: "check_failed_twice",
		direction: "change_approach",
		instructions:
			"Stop patching the mock. The test fails because the upload handler never awaits the stream; await it, then run the test again.",
		decider: "p/decider",
		costUsd: 0.02,
		...onTask,
	}),
	"control.applied": at("control.applied", { commandId: "c-1", action: "budget", turns: 90, usd: 5, ...onTask }),
	"check.runner": at("check.runner", { kind: "ssh", target: "devbox", durationMs: 74_000, ...onTask }),
	"check.fallback": at("check.fallback", {
		attempt: 2,
		reason: "no sandbox minutes left today",
		quotaExhausted: true,
		taskId: "t0001",
	}),
	"attempt.sandbox": at("attempt.sandbox", { sandboxId: "sbx-9", seconds: 754, usd: 0.0228, ...onTask }),
	"check.sandbox": at("check.sandbox", {
		attempt: 2,
		sandboxId: "sbx-1",
		template: "node-22",
		minutes: 3,
		commands: [{ command: "npm test", exitCode: 0, timedOut: false, durationMs: 4000 }],
		artifacts: ["a1b2"],
		taskId: "t0001",
	}),
	"quota.tick": at("quota.tick", {
		attempt: 2,
		minutes: 3,
		taskMinutes: 3,
		taskLimit: 30,
		dayMinutes: 40,
		dayLimit: 300,
		taskId: "t0001",
	}),
	"check.tests": at("check.tests", {
		attempt: 2,
		command: "npm test",
		artifact: "artifacts/junit.xml",
		digest: "c3d4",
		tests: 120,
		failed: 2,
		skipped: 3,
		where: "sandbox sbx-1",
		taskId: "t0001",
	}),
	"setup.found": at("setup.found", {
		attempt: 1,
		commit: "0123456789abcdef0123456789abcdef01234567",
		initialize: [],
		test: ["npm run test"],
		lint: [],
		build: [],
	}),
	"check.artifact": at("check.artifact", {
		attempt: 2,
		command: "npx playwright test",
		kind: "trace",
		path: "test-results/trace.zip",
		digest: "e5f6",
		artifact: "artifacts/trace.zip",
		bytes: 1234,
		taskId: "t0001",
	}),
	"attempt.finished": at("attempt.finished", {
		attempt: 2,
		outcome: "gate_failed",
		startedAt: 1_758_182_400_000,
		finishedAt: 1_758_183_000_000,
		turns: 40,
		costUsd: 0.8,
		commit: "0123456789abcdef0123456789abcdef01234567",
		failingCommand: "npm test",
		budget: "turns",
		gates: [
			{ command: "npm test", exitCode: 1, timedOut: false, durationMs: 4000, where: "local, not sandboxed" },
			{ command: "npm run lint", exitCode: 0, timedOut: false, durationMs: 1500, where: "local, not sandboxed" },
		],
		detail: "npm test failed: upload.test.ts",
		taskId: "t0001",
	}),
	"task.verified": at("task.verified", {
		attempt: 2,
		commit: "0123456789abcdef0123456789abcdef01234567",
		taskId: "t0001",
	}),
	"task.parked": at("task.parked", {
		attempt: 2,
		outcome: "gate_failed",
		reason: "Attempt 2 of 2 was not verified: npm test failed\nupload.test.ts: expected 200, got 500",
		taskId: "t0001",
	}),
	"task.retry": at("task.retry", { attempt: 1, outcome: "gate_failed", failingCommand: "npm test", taskId: "t0001" }),
	"task.requeued": at("task.requeued", { reason: "a previous run stopped mid-attempt", taskId: "t0001" }),
	// D-74: the plan's task it was to build on was parked, so it builds on the one before that.
	"task.rebased": at("task.rebased", { passedOver: "t0002", dependsOn: "t0001", taskId: "t0003" }),
	// D-92: how the adapter fitted a task before its first attempt.
	"task.adapted": at("task.adapted", {
		tier: "strong",
		model: "p/strong",
		from: { tier: "fast", model: "p/fast" },
		plan: "checked",
		subagentDepth: 1,
		checks: { requestCheck: true, deciderAtDone: true },
		reasons: {
			tier: "strong tier: tasks like this passed 3 of 10 times on fast here",
			plan: "checked plan: tasks like this passed 3 of 10 times on fast here",
			subagentDepth: "sub-agents up to 2 deep: relay.arch's default",
			checks: "checks: the request check and the Decider's look at done: relay.arch's default",
		},
		arch: { version: 3, hash: "c".repeat(64) },
		taskId: "t0001",
	}),
	// D-88: the release a task was pinned to as its first attempt started, and a later attempt held for another.
	"release.pinned": at("release.pinned", {
		attempt: 1,
		releaseId: "0123456789ab",
		version: "0.6.121",
		build: "v0.6.121-3-g4eb70c6",
		catalog: { source: "bundled", pricesAsOf: "2026-10-01" },
		lessons: { count: 4, sha256: "a".repeat(64), hash: `sha256:${"b".repeat(64)}`, mode: "on" },
		model: "p/worker",
		taskId: "t0001",
	}),
	"release.held": at("release.held", {
		attempt: 2,
		reason:
			"it started on Relay 0.6.121 and this is Relay 0.6.122, so it waits rather than finish on a different version; `relay queue retry t0001` carries it on with 0.6.122",
		pinned: { version: "0.6.121", build: "release-0.6.121" },
		running: { version: "0.6.122", build: "release-0.6.122" },
		taskId: "t0001",
	}),
	// D-75: a claim of done checked against the request, which sent the work back.
	"request.check": at("request.check", {
		attempt: 1,
		turn: 9,
		unmet: [{ requirement: "prints `N not run`", problem: "It does not." }],
		costUsd: 0.002,
		taskId: "t0001",
	}),
	"task.interrupted": at("task.interrupted", { attempt: 2, taskId: "t0001" }),
	// DASH-10: a pause now stopped the attempt at the end of a turn; the next run resumes its session.
	"task.paused": at("task.paused", { attempt: 2, turns: 14, reason: "lunch", taskId: "t0001" }),
	"task.cancelled": at("task.cancelled", { attempt: 2, note: "not needed any more", taskId: "t0001" }),
	"review.final": at("review.final", {
		scope: "task",
		summary: "The fix is right; the retry flag is documented.",
		needsYou: ["Check the new flag's default"],
		changes: [{ path: "src/upload.ts", major: true, reason: "awaits the stream" }],
		decider: "p/decider",
		costUsd: 0.05,
		taskId: "t0001",
	}),
	"fix.tried": at("fix.tried", {
		attempt: 1,
		field: "test",
		command: "npm test",
		branch: "relay/t0002",
		commit: "89abcdef0123456789abcdef0123456789abcdef",
		outcome: "passed",
		exitCode: 0,
		durationMs: 9000,
		tests: { tests: 40, failed: 0, skipped: 0 },
		recorded: true,
		taskId: "t0002",
	}),
	"policy.block": at("policy.block", { command: "git push --force", taskId: "t0001" }),
	"plan.created": at("plan.created", { costUsd: 0.12, decider: "p/decider" }),
	"run.cost": at("run.cost", { costUsd: 1.5, model: "p/worker" }),
};

/** Other shapes the same writers give: the other branches of each renderer. */
const VARIANTS: PanelEvent[] = [
	at("run.started", { model: "p/worker", base: "origin/main" }),
	at("run.started", { base: "origin/main" }),
	at("route.assigned", { tier: "fast", model: "p/fast", skipped: "budget", costUsd: 0, taskId: "t0002" }),
	at("attempt.finished", { attempt: 1, outcome: "verified", turns: 12, costUsd: 0.24, taskId: "t0002" }),
	// DASH-11: an attempt that goes on with the task's session names it.
	at("attempt.started", {
		...onTask,
		attempt: 3,
		branch: "relay/t0001",
		sessionFile: "/tmp/queue/sessions/one.jsonl",
	}),
	at("attempt.finished", { attempt: 1, outcome: "interrupted", costUsd: 0.1, taskId: "t0002" }),
	at("attempt.viability", { viable: true, reason: "one import away", ...onTask }),
	at("consult.request", { reason: "design_choice", turn: 3, skipped: "budget", ...onTask }),
	at("consult.direction", { reason: "stuck", decider: "p/decider", costUsd: 0, note: "no answer", ...onTask }),
	at("control.applied", { commandId: "c-2", action: "message", text: "use the new client", ...onTask }),
	at("control.applied", { commandId: "c-3", action: "cancel", note: "wrong task", ...onTask }),
	at("control.applied", { commandId: "c-4", action: "pause", ...onTask }),
	at("control.applied", { commandId: "c-5", action: "pause", turn: 14, reason: "lunch", ...onTask }),
	at("control.applied", { commandId: "c-6", action: "pause", atStart: true, reason: "lunch", ...onTask }),
	at("control.applied", { commandId: "c-7", action: "resume", cleared: true, ...onTask }),
	at("control.applied", { commandId: "c-8", action: "resume", ...onTask }),
	at("review.final", { scope: "run", summary: "Four verified.", needsYou: [], decider: "p/decider", costUsd: 0.05 }),
	at("review.final", { scope: "task", skipped: "budget", costUsd: 0, taskId: "t0003" }),
	at("fix.tried", {
		command: "npm run lint",
		branch: "relay/t0004",
		outcome: "failed",
		detail: "3 errors",
		taskId: "t0004",
	}),
	at("fix.tried", {
		command: "npm run lint",
		branch: "relay/t0004",
		outcome: "not tried",
		detail: "no branch",
		taskId: "t0004",
	}),
	at("task.verified", { attempt: 1, pullRequest: "https://github.com/acme/app/pull/7", taskId: "t0002" }),
	at("task.parked", { reason: "blocked: needs a key", outcome: "blocked", taskId: "t0005" }),
	at("check.runner", {
		kind: "github_actions",
		target: "relay-checks.yml",
		runUrl: "https://github.com/acme/app/actions/runs/7",
		durationMs: 95_000,
		...onTask,
	}),
	at("something.new", { detail: "a type this panel does not know" }),
];

/** What a line or a detail must never show. */
const BROKEN = /undefined|NaN|\[object Object\]|\bnull\b/u;

function detailText(blocks: TimelineDetail[]): string[] {
	return blocks.flatMap((block) => {
		switch (block.kind) {
			case "gates":
				return block.gates.flatMap((gate) => [gate.command, gate.took]);
			case "log":
			case "text":
				return [block.text];
			case "list":
				return [block.title, ...block.items];
			case "changes":
				return [block.title, ...block.items.flatMap((item) => [item.path, item.note])];
			default:
				return [];
		}
	});
}

function expectWords(line: string, what: string): void {
	expect(typeof line, what).toBe("string");
	expect(line.trim().length, what).toBeGreaterThan(0);
	expect(line, what).not.toMatch(BROKEN);
	expect(line, what).not.toMatch(/\(\)|:\s*$| {2}/u);
}

/** Every `type: "a.b"` the engine writes a record with, from the code that writes run logs. */
function writtenTypes(): Set<string> {
	const packages = fileURLToPath(new URL("../..", import.meta.url));
	const sources = [
		...tsFiles(join(packages, "supervisor", "src")).filter((file) => !file.includes(`${join("src", "report")}`)),
		...tsFiles(join(packages, "coding-agent", "src", "core", "queue")),
		join(packages, "coding-agent", "src", "cli", "queue-command.ts"),
	];
	const types = new Set<string>();
	for (const file of sources) {
		for (const match of readFileSync(file, "utf8").matchAll(/type: "([a-z]+(?:\.[a-z_]+)+)"/gu)) {
			if (match[1]) types.add(match[1]);
		}
	}
	return types;
}

/** Every type the run report's `describeEvent` has words for. */
function reportTypes(): Set<string> {
	const file = fileURLToPath(new URL("../../supervisor/src/report/collect.ts", import.meta.url));
	const text = readFileSync(file, "utf8");
	const body = text.slice(text.indexOf("function describeEvent("));
	const end = body.indexOf("\n}\n");
	return new Set(
		[...body.slice(0, end).matchAll(/case "([a-z]+(?:\.[a-z_]+)+)"/gu)].flatMap((match) => match[1] ?? []),
	);
}

function tsFiles(dir: string): string[] {
	return readdirSync(dir).flatMap((name) => {
		const path = join(dir, name);
		if (statSync(path).isDirectory()) return tsFiles(path);
		return name.endsWith(".ts") ? [path] : [];
	});
}

describe("timeline renderers on every event type the engine writes", () => {
	const engine = new Set([...writtenTypes(), ...reportTypes()]);

	it("finds the engine's types, and has a sample of each", () => {
		// About twenty types (D-53): if this finds far fewer, the search above has stopped finding them.
		expect(engine.size).toBeGreaterThanOrEqual(25);
		expect([...engine].filter((type) => !(type in SAMPLES)).sort()).toEqual([]);
	});

	for (const [type, event] of Object.entries(SAMPLES)) {
		it(`describes ${type} in words of its own`, () => {
			const line = describeEvent(event);
			expectWords(line, type);
			// Not the fallback for a type it does not know.
			expect(line).not.toBe(type.replaceAll(".", " "));
			for (const text of detailText(eventDetails(event))) expectWords(text, `${type} details`);
		});

		it(`describes ${type} with none of its fields, or with fields of the wrong kind`, () => {
			const bare = { ts: TS, type };
			expectWords(describeEvent(bare), `${type} bare`);
			expect(eventDetails(bare)).toEqual([]);
			const odd: unknown[] = [null, 42, { nested: true }, [null, 1, "x", { path: 3 }], "", true];
			const wrong = Object.fromEntries(
				Object.keys(event)
					.filter((field) => field !== "ts" && field !== "type")
					.map((field, index) => [field, odd[index % odd.length]]),
			);
			const malformed = { ts: TS, type, ...wrong } as PanelEvent;
			expect(describeEvent(malformed), `${type} malformed`).not.toMatch(BROKEN);
			for (const text of detailText(eventDetails(malformed))) {
				expect(text, `${type} malformed details`).not.toMatch(BROKEN);
			}
		});
	}

	it("describes the other shapes the writers give", () => {
		for (const event of VARIANTS) {
			expectWords(describeEvent(event), `${event.type} ${JSON.stringify(event).slice(0, 80)}`);
			for (const text of detailText(eventDetails(event))) expectWords(text, `${event.type} details`);
		}
		expect(describeEvent(at("something.new"))).toBe("something new");
		expect(
			describeEvent(at("check.runner", { kind: "github_actions", target: "relay-checks.yml", durationMs: 95_000 })),
		).toBe("Checks ran on GitHub Actions (relay-checks.yml) in 1m 35s");
	});

	it("opens gates, logs, reviews and long directions under their lines", () => {
		const finished = eventDetails(SAMPLES["attempt.finished"] as PanelEvent);
		expect(finished).toEqual([
			{
				kind: "gates",
				gates: [
					{ command: "npm test", passed: false, took: "4s" },
					{ command: "npm run lint", passed: true, took: "2s" },
				],
			},
			{ kind: "log", text: "npm test failed: upload.test.ts" },
		]);
		expect(eventDetails(SAMPLES["review.final"] as PanelEvent).map((block) => block.kind)).toEqual([
			"text",
			"list",
			"changes",
		]);
		expect(eventDetails(SAMPLES["consult.direction"] as PanelEvent)).toHaveLength(1);
		expect(eventDetails(SAMPLES["task.parked"] as PanelEvent)).toEqual([
			{ kind: "log", text: (SAMPLES["task.parked"] as PanelEvent).reason },
		]);
	});

	it("folds consecutive turns of one attempt into one line, and no more", () => {
		const turn = (index: number, fields: Record<string, unknown>) => ({
			index,
			event: at("attempt.progress", { toolCalls: 1, costUsd: index / 100, ...fields }),
		});
		const records: PanelIndexedEvent[] = [
			turn(0, { turn: 1, taskId: "t1", attempt: 1 }),
			turn(1, { turn: 2, taskId: "t1", attempt: 1, changed: true }),
			turn(2, { turn: 1, taskId: "t1", attempt: 2 }),
			turn(3, { turn: 1, taskId: "t2", attempt: 1 }),
			{ index: 4, event: at("attempt.stuck", { taskId: "t2", attempt: 1 }) },
			turn(5, { turn: 2, taskId: "t2", attempt: 1 }),
		];
		const entries = groupProgress(records);
		expect(entries.map((entry) => [entry.first, entry.last])).toEqual([
			[0, 1],
			[2, 2],
			[3, 3],
			[4, 4],
			[5, 5],
		]);
		expect(describeEntry(entries[0] as TimelineEntry)).toBe(
			"Turns 1–2 · $0.01 so far · 2 tool calls · worktree changed",
		);
		expect(describeEntry(entries[1] as TimelineEntry)).toBe("Turn 1 · $0.02 so far · 1 tool calls");
	});

	it("searches the words the page shows, in any case", () => {
		const match = timelineMatcher({ q: "WORKTREE changed" });
		expect(match(SAMPLES["attempt.progress"] as PanelEvent)).toBe(true);
		expect(match(at("attempt.progress", { turn: 8, toolCalls: 1, costUsd: 0.1 }))).toBe(false);
		// The task a line names counts, and a run's own records pass any task.
		expect(timelineMatcher({ q: "t0001" })(SAMPLES["task.verified"] as PanelEvent)).toBe(true);
		expect(timelineMatcher({ task: "t0009" })(SAMPLES["run.finished"] as PanelEvent)).toBe(true);
		expect(timelineMatcher({ task: "t0009" })(SAMPLES["task.verified"] as PanelEvent)).toBe(false);
	});
});

/** A stand-in for the events endpoint over a fixed log, answering by the server's own rule. */
function pagedLog(events: PanelEvent[], generation = 0) {
	const log = { events, generation };
	const asked: string[] = [];
	return {
		log,
		asked,
		fetch: async (query: string): Promise<PanelRunEvents> => {
			asked.push(query);
			return eventsPage(log, eventsQueryOf(new URLSearchParams(query)));
		},
	};
}

function indexed(events: readonly PanelEvent[]): PanelIndexedEvent[] {
	return events.map((event, index) => ({ index, event }));
}

describe("the page's timeline store", () => {
	it("loads the newest page, then older ones, and folds a run of turns split by a page's edge into one line", async () => {
		const { events } = twoThousandTurnRun();
		const source = pagedLog(events);
		const store = new TimelineStore(source.fetch);
		await store.open({});
		expect(store.records).toHaveLength(EVENTS_PAGE);
		expect(store.start).toBe(events.length - EVENTS_PAGE);
		expect(store.earlier).toBe(events.length - EVENTS_PAGE);
		expect(store.next).toBe(events.length);
		// The newest page starts inside the second session's turns: one line from its first turn.
		const firstTurn = (store.entries[0]?.turns?.[0]?.turn ?? 0) as number;
		expect(describeEntry(store.entries[0] as TimelineEntry)).toMatch(/^Turns \d+–2000 /u);
		const linesBefore = store.entries.length;
		await store.older();
		expect(store.records).toHaveLength(2 * EVENTS_PAGE);
		// The same line, now from 200 turns earlier: not a second line at the page's edge.
		expect(store.entries).toHaveLength(linesBefore);
		expect(store.entries[0]?.turns?.[0]?.turn).toBe(firstTurn - EVENTS_PAGE);
		while (!store.complete) {
			await store.older();
			for (const [left, right] of store.entries.slice(1).map((entry, at) => [store.entries[at], entry])) {
				const sameAttempt =
					left?.turns &&
					right?.turns &&
					left.event.taskId === right.event.taskId &&
					left.event.attempt === right.event.attempt;
				expect(sameAttempt, "two lines for one run of turns").toBeFalsy();
			}
		}
		expect(store.records).toEqual(indexed(events));
		expect(store.entries).toEqual(groupProgress(indexed(events)));
		expect(store.entries.map(describeEntry)).toEqual([
			expect.stringMatching(/^Run started/u),
			"Attempt 1 started on relay/t0001",
			expect.stringMatching(/^Turns 1–1000 /u),
			expect.stringMatching(/^Looked stuck/u),
			"Its model said the task can still be finished",
			"Started a fresh session",
			expect.stringMatching(/^Turns 1001–2000 /u),
			expect.stringMatching(/^Attempt 1 ended: verified, 2000 turns/u),
			"Verified",
			expect.stringMatching(/^Run finished/u),
		]);
		// Every page asked for was one the server would cap: 200 records at most.
		expect(source.asked.every((query) => !query.includes("limit="))).toBe(true);
	});

	it("pages a filter by the server's rule, and counts every type whatever the filter", async () => {
		const { events } = twoThousandTurnRun();
		const store = new TimelineStore(pagedLog(events).fetch);
		await store.open({ types: ["attempt.stuck", "attempt.handoff"] });
		expect(store.records.map((record) => record.event.type)).toEqual(["attempt.stuck", "attempt.handoff"]);
		expect(store.complete).toBe(true);
		expect(store.types).toMatchObject({ "attempt.progress": 2000, "attempt.stuck": 1, "run.finished": 1 });
		// Turn 7, 14, … changed the worktree: 285 of 2,000 turns.
		await store.open({ q: "worktree changed" });
		expect(store.records).toHaveLength(EVENTS_PAGE);
		expect(store.earlier).toBe(285 - EVENTS_PAGE);
		await store.older();
		expect(store.records).toHaveLength(285);
		expect(store.complete).toBe(true);
		expect(store.records.every((record) => record.event.changed === true)).toBe(true);
	});

	it("appends what the stream pushes, and notices a gap and a log that started over", async () => {
		const { events } = twoThousandTurnRun();
		const log = pagedLog(events.slice(0, 1_000));
		const store = new TimelineStore(log.fetch);
		await store.open({});
		const tail = (from: number, to: number, generation = 0) => ({
			events: events.slice(from, to),
			from,
			next: to,
			generation,
		});
		expect(store.apply(tail(1_000, 1_010))).toBe("taken");
		expect(store.next).toBe(1_010);
		expect(store.records.at(-1)?.index).toBe(1_009);
		// Overlap with what it has is taken once.
		expect(store.apply(tail(1_005, 1_020))).toBe("taken");
		expect(store.records.map((record) => record.index)).toEqual(
			Array.from({ length: EVENTS_PAGE + 20 }, (_, at) => 800 + at),
		);
		expect(store.types["attempt.stuck"]).toBe(1);
		// 998 turns on the page's log, then turns 999 and 1,000, a fresh session, and 15 more turns.
		expect(store.types["attempt.progress"]).toBe(998 + 2 + 15);
		expect(store.apply(tail(1_030, 1_040))).toBe("gap");
		expect(store.apply(tail(1_020, 1_030, 1))).toBe("restart");
		// A filtered page takes only what its filter keeps.
		await store.open({ types: ["attempt.handoff"] });
		expect(store.apply(tail(1_000, 1_020))).toBe("taken");
		expect(store.records.map((record) => record.event.type)).toEqual(["attempt.handoff"]);
		expect(store.types["attempt.handoff"]).toBe(1);
	});

	it("finds a turn it holds, and asks where one it does not hold is", async () => {
		const { events } = twoThousandTurnRun();
		const store = new TimelineStore(pagedLog(events).fetch);
		await store.open({});
		// Turn 1,990 is on the newest page; turn 5 is not.
		expect(store.findTurn(1_990)).toBe(events.findIndex((event) => event.turn === 1_990));
		expect(store.findTurn(5)).toBeUndefined();
		const page = await store.older({ turn: 5 });
		expect(page?.turnIndex).toBe(events.findIndex((event) => event.turn === 5));
		expect(latestTurn(events, 5)).toBe(page?.turnIndex);
		expect(latestTurn(events, 5, "t9999")).toBeUndefined();
	});

	it("says so when the stream brought records past a new filter's page while it was on its way", async () => {
		const { events } = twoThousandTurnRun();
		const log = { events: events.slice(0, 1_000), generation: 0 };
		let hold: Promise<void> | undefined;
		const store = new TimelineStore(async (query) => {
			// The page is the log as the server read it when asked, answered after the stream has spoken.
			const page = eventsPage(log, eventsQueryOf(new URLSearchParams(query)));
			await hold;
			return page;
		});
		expect(await store.open({})).toBe(false);
		let release = () => {};
		hold = new Promise<void>((resolve) => {
			release = resolve;
		});
		const reopening = store.open({ types: ["attempt.progress"] });
		// Records 1,000 to 1,009 arrive on the stream while the filtered page is on its way; its answer ends at 1,000.
		expect(store.apply({ events: events.slice(1_000, 1_010), from: 1_000, next: 1_010, generation: 0 })).toBe(
			"taken",
		);
		release();
		expect(await reopening).toBe(true);
		expect(store.next).toBe(1_000);
		// Asking from `next` then brings them: the page's catch-up.
		expect(store.apply({ events: events.slice(1_000, 1_010), from: 1_000, next: 1_010, generation: 0 })).toBe(
			"taken",
		);
		const pushedTurns = events.slice(1_000, 1_010).filter((event) => event.type === "attempt.progress");
		expect(pushedTurns.length).toBeGreaterThan(0);
		expect(store.records.filter((record) => record.index >= 1_000).map((record) => record.event)).toEqual(
			pushedTurns,
		);
		// A page that is not behind what was heard says nothing more is needed.
		hold = undefined;
		log.events = events.slice(0, 1_010);
		expect(await store.open({})).toBe(false);
	});

	it("drops an answer for a filter it has left, and one page is asked for at a time", async () => {
		const { events } = twoThousandTurnRun();
		const log = { events, generation: 0 };
		const waiting: Array<() => void> = [];
		let asked = 0;
		const store = new TimelineStore(async (query) => {
			asked++;
			await new Promise<void>((resolve) => waiting.push(resolve));
			return eventsPage(log, eventsQueryOf(new URLSearchParams(query)));
		});
		/** Lets every answer asked for so far go, once the store has had its turn to ask. */
		const release = async () => {
			await new Promise((resolve) => setTimeout(resolve, 5));
			for (const resume of waiting.splice(0)) resume();
		};
		const first = store.open({ types: ["attempt.stuck"] });
		const second = store.open({ types: ["attempt.handoff"] });
		await release();
		await Promise.all([first, second]);
		expect(store.records.map((record) => record.event.type)).toEqual(["attempt.handoff"]);
		expect(store.filter.types).toEqual(["attempt.handoff"]);
		const opening = store.open({});
		await release();
		await opening;
		const before = asked;
		const pages = [store.older(), store.older(), store.older()];
		await release();
		await Promise.all(pages);
		expect(asked - before).toBe(1);
		expect(store.records).toHaveLength(2 * EVENTS_PAGE);
	});
});

describe("GET queues/<key>/runs/<id>/events and …/tasks", () => {
	let root: string;
	let home: string;
	let server: TestPanel;
	const long = twoThousandTurnRun();
	const queue = fiveTaskQueueRun();

	const path = (fixture: RunFixture, rest = "") => {
		const [owner, name] = fixture.queueKey.split("/");
		return `/api/queues/${owner}/${name}/runs/${fixture.runId}${rest}`;
	};
	const events = (fixture: RunFixture, query = "") =>
		getJson<PanelRunEvents>(server.port, server.cookie, path(fixture, `/events${query ? `?${query}` : ""}`));

	beforeAll(async () => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "relay-panel-timeline-")));
		home = join(root, "agent", "supervisor");
		for (const fixture of [long, queue]) {
			await writeQueue(home, root, fixture);
			writeRunLog(join(home, fixture.queueKey), fixture.runId, fixture.events);
			writeReport(join(home, fixture.queueKey), fixture.runId);
		}
		server = await startPanel(root, home);
	}, 60_000);

	afterAll(async () => {
		await server?.panel.close();
		rmSync(root, { recursive: true, force: true });
	});

	it("answers the newest page, older pages below an index, and newer pages above one", async () => {
		const total = long.events.length;
		const newest = await events(long);
		expect(newest.records.map((record) => record.index)).toEqual(
			Array.from({ length: EVENTS_PAGE }, (_, at) => total - EVENTS_PAGE + at),
		);
		expect(newest.records.map((record) => record.event)).toEqual(long.events.slice(total - EVENTS_PAGE));
		expect(newest).toMatchObject({ next: total, generation: 0, earlier: total - EVENTS_PAGE, later: 0 });
		expect(newest.types).toEqual({
			"run.started": 1,
			"attempt.started": 1,
			"attempt.progress": 2_000,
			"attempt.stuck": 1,
			"attempt.viability": 1,
			"attempt.handoff": 1,
			"attempt.finished": 1,
			"task.verified": 1,
			"run.finished": 1,
		});
		const below = await events(long, "before=100");
		expect(below.records.map((record) => record.index)).toEqual(Array.from({ length: 100 }, (_, at) => at));
		expect(below).toMatchObject({ earlier: 0, later: total - 100 });
		const above = await events(long, "after=99&limit=50");
		expect(above.records.map((record) => record.index)).toEqual(Array.from({ length: 50 }, (_, at) => 100 + at));
		expect(above).toMatchObject({ earlier: 100, later: total - 150 });
		const between = await events(long, "after=9&before=15");
		expect(between.records.map((record) => record.index)).toEqual([10, 11, 12, 13, 14]);
		expect(await events(long, "before=0")).toMatchObject({ records: [], earlier: 0, later: total });
		expect(await events(long, `after=${total - 1}`)).toMatchObject({ records: [], earlier: total, later: 0 });
	});

	it("caps a page at 200 records", async () => {
		expect((await events(long, "limit=5000")).records).toHaveLength(EVENTS_PAGE);
		expect((await events(long, "after=-1&limit=201")).records).toHaveLength(EVENTS_PAGE);
		expect((await events(long, "limit=0")).records).toHaveLength(0);
	});

	it("keeps the types, task and words asked for, and counts the rest either side", async () => {
		const handoffs = await events(long, "type=attempt.stuck,attempt.handoff");
		expect(handoffs.records.map((record) => record.event.type)).toEqual(["attempt.stuck", "attempt.handoff"]);
		expect(handoffs).toMatchObject({ earlier: 0, later: 0 });
		const repeated = await events(long, "type=attempt.stuck&type=attempt.handoff");
		expect(repeated.records).toEqual(handoffs.records);
		// One task's records, and the run's own, which name none.
		const t0003 = await events(queue, "task=t0003");
		expect(new Set(t0003.records.map((record) => record.event.taskId ?? "run"))).toEqual(new Set(["t0003", "run"]));
		expect(t0003.records).toHaveLength(
			queue.events.filter((event) => !event.taskId || event.taskId === "t0003").length,
		);
		// The words the page shows: the parked task, the run's last line and the review that names it.
		const parked = await events(queue, `q=${encodeURIComponent("PARKED")}`);
		expect(parked.records.map((record) => describeEvent(record.event))).toEqual([
			expect.stringMatching(/^Parked: Attempt 2 of 2/u),
			expect.stringMatching(/^Run reviewed by the Decider: Four tasks verified; the parked one/u),
			expect.stringMatching(/^Run finished: 4 verified, 1 parked/u),
		]);
		const changed = await events(long, "q=worktree+changed&before=1000");
		expect(changed.records.every((record) => record.event.changed === true && record.index < 1_000)).toBe(true);
		expect(changed.earlier + changed.records.length).toBe(Math.floor(998 / 7));
	});

	it("says where a turn is, in the latest attempt that reached it", async () => {
		const found = await events(long, "turn=1000&limit=0");
		expect(found.turnIndex).toBe(1_001);
		expect((await events(long, "turn=2001&limit=0")).turnIndex).toBeUndefined();
		// t0003 had two attempts; turn 10 of the second is the one found.
		const retried = await events(queue, "turn=10&task=t0003&limit=0");
		expect(queue.events[retried.turnIndex ?? -1]).toMatchObject({ type: "attempt.progress", turn: 10, attempt: 2 });
		expect((await events(queue, "turn=10&task=t0002&limit=0")).turnIndex).toBeUndefined();
	});

	it("refuses what it cannot read, a run it does not hold, and a browser without the panel's sign-in", async () => {
		for (const query of ["after=abc", "before=-1", "after=-2", "limit=-1", "turn=0", "type=Bad%20Type"]) {
			const reply = await get(server.port, server.cookie, path(long, `/events?${query}`));
			expect(reply.status, query).toBe(400);
		}
		const missing = { ...long, runId: "20260918T080000Z-none" };
		expect((await get(server.port, server.cookie, path(missing, "/events"))).status).toBe(404);
		expect((await get(server.port, server.cookie, path(missing, "/tasks"))).status).toBe(404);
		expect((await get(server.port, server.cookie, path(long, "/events/more"))).status).toBe(404);
		for (const rest of ["/events", "/tasks"]) {
			const signedOut = await get(server.port, "", path(long, rest));
			expect(signedOut.status, rest).toBe(401);
			expect(signedOut.text).not.toContain("attempt.progress");
			expect((await get(server.port, "relay_panel=forged", path(long, rest))).status, rest).toBe(401);
		}
	});

	it("pages the records the panel holds, without reading the log again", async () => {
		const file = join(home, long.queueKey, "runs", long.runId, "events.jsonl");
		// A modification time a stamp can give back exactly.
		const stamp = new Date(Date.UTC(2026, 8, 18, 9, 0, 0));
		utimesSync(file, stamp, stamp);
		const before = await events(long, "before=1");
		expect(before.records[0]?.event).toEqual(long.events[0]);
		// The same bytes but one, the same size, the same file and the same times: only a read would see the change.
		const bytes = readFileSync(file, "utf8");
		writeFileSync(file, bytes.replace('"base":"origin/main"', '"base":"origin/next"'));
		utimesSync(file, stamp, stamp);
		expect(statSync(file).size).toBe(Buffer.byteLength(bytes));
		const after = await events(long, "before=1");
		expect(after.records[0]?.event.base).toBe("origin/main");
		// Put back as it was, so the file and what the panel holds agree again.
		writeFileSync(file, bytes);
		utimesSync(file, stamp, stamp);
	});

	it("sums each task's turns, attempts and end for the Tasks tab", async () => {
		const { tasks } = await getJson<PanelRunTasks>(server.port, server.cookie, path(queue, "/tasks"));
		expect(Object.keys(tasks).sort()).toEqual(["t0001", "t0002", "t0003", "t0004", "t0005"]);
		expect(tasks.t0003).toMatchObject({ attempts: 2, turns: 15, outcome: "gate_failed", bound: [] });
		expect(tasks.t0001).toMatchObject({ attempts: 1, turns: 12, outcome: "verified" });
	});
});

describe("the run page draws every type and follows the run's stream", () => {
	let root: string;
	let home: string;
	let server: TestPanel;
	const QUEUE = "local/every-type";
	const RUN_ID = "20260918T080000Z-type";
	const hash = `#/queues/local/every-type/runs/${RUN_ID}`;
	const records = [
		...Object.values(SAMPLES).filter((event) => event.type !== "plan.created" && event.type !== "run.cost"),
		...VARIANTS,
	].map((event) => ({ ...event, run: RUN_ID }));

	beforeAll(async () => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "relay-panel-types-")));
		home = join(root, "agent", "supervisor");
		const writer = new RunWriter(RUN_ID).task("t0001", "Fix the upload", { turns: 80 });
		await writeQueue(home, root, { ...writer.fixture("every type", QUEUE), events: records });
		writeRunLog(join(home, QUEUE), RUN_ID, records);
		server = await startPanel(root, home);
	}, 60_000);

	afterAll(async () => {
		await server?.panel.close();
		rmSync(root, { recursive: true, force: true });
	});

	it("draws one line in words for every record, and opens their details", async () => {
		const page = await openPanel({
			port: server.port,
			cookie: server.cookie,
			hash,
			ready: (view) => view.findAll((element) => element.className === "timeline").length === 1,
		});
		try {
			await page.idle();
			// The page draws the lines in view and a margin: the newest ones, then the oldest once scrolled to the top.
			const drawn = new Map<number, StubElement>();
			const collect = () => {
				for (const line of timelineLines(page.view)) drawn.set(Number(line.getAttribute("data-first")), line);
			};
			collect();
			const pane = page.view.findAll((element) => element.className === "timeline-pane")[0];
			if (!pane) throw new Error("No timeline pane.");
			(pane as StubElement & { scrollTop: number }).scrollTop = 0;
			dispatch(pane, "scroll");
			collect();
			// No two records in a row are turns of one attempt, so every record is a line of its own.
			expect([...drawn.keys()].sort((left, right) => left - right)).toEqual(records.map((_, at) => at));
			for (const [at, line] of drawn) {
				const record = records[at] as PanelEvent;
				// A turn on its own is a run of one turn, and gets that line's words.
				const [entry] = groupProgress([{ index: at, event: record }]);
				expect(line.textContent, record.type).toContain(describeEntry(entry as TimelineEntry));
				expect(line.textContent, record.type).not.toMatch(BROKEN);
				const details = line.findAll((element) => element.tagName === "DETAILS");
				expect(details.length, record.type).toBe(!entry?.turns && eventDetails(record).length > 0 ? 1 : 0);
				for (const text of detailText(eventDetails(record)))
					expect(line.textContent).toContain(text.split("\n")[0]);
			}
			expect(page.view.textContent).not.toMatch(BROKEN);
		} finally {
			page.close();
		}
	}, 30_000);

	it("appends the records the run's stream pushes, at the bottom", async () => {
		const page = await openPanel({
			port: server.port,
			cookie: server.cookie,
			hash,
			ready: (view) => view.findAll((element) => element.className === "timeline").length === 1,
		});
		try {
			await page.idle();
			const stream = page.sources.at(-1);
			expect(stream?.path).toBe(`queues/local/every-type/runs/${RUN_ID}/stream?from=${records.length}`);
			const detail = await getJson<PanelRunDetail>(
				server.port,
				server.cookie,
				`/api/queues/local/every-type/runs/${RUN_ID}?from=${records.length}`,
			);
			const pushed: PanelRunTail = {
				...detail,
				from: records.length,
				events: [
					at("attempt.progress", { turn: 41, costUsd: 0.9, toolCalls: 2, ...onTask }),
					at("attempt.progress", { turn: 42, costUsd: 1, toolCalls: 1, ...onTask }),
				],
				next: records.length + 2,
			};
			stream?.send("records", JSON.stringify(pushed));
			await page.idle();
			const lines = timelineLines(page.view);
			expect(lines.at(-1)?.textContent).toContain("Turns 41–42 · $1.00 so far · 3 tool calls");
			expect(lines.at(-1)?.getAttribute("data-first")).toBe(String(records.length));
			expect(lines.at(-2)?.textContent).toContain("something new");
			// Its chip counts them too.
			const chip = page.view.findAll((element) => element.getAttribute("data-type") === "attempt.progress")[0];
			expect(chip?.textContent).toBe(`attempt progress · ${3}`);
		} finally {
			page.close();
		}
	}, 30_000);
});

/** The timeline's lines the page has drawn, oldest first. */
function timelineLines(view: StubElement): StubElement[] {
	return view.findAll((element) => element.tagName === "LI" && element.className.split(" ").includes("event"));
}

describe("the run page when a page finds the log started over", () => {
	let root: string;
	let home: string;
	let server: TestPanel;
	const QUEUE = "local/started-over";
	const RUN_ID = "20260918T080000Z-over";
	const hash = `#/queues/local/started-over/runs/${RUN_ID}`;
	/** A log of `count` records after its start, each with words that say which log it is. */
	const logOf = (word: string, model: string, count: number): PanelEvent[] =>
		[
			at("run.started", { model, base: "origin/main" }),
			...Array.from({ length: count }, (_, turn) =>
				at("task.requeued", { reason: `${word} ${turn}`, taskId: "t0001" }),
			),
		].map((event) => ({ ...event, run: RUN_ID }));

	beforeAll(async () => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "relay-panel-over-")));
		home = join(root, "agent", "supervisor");
		const writer = new RunWriter(RUN_ID).task("t0001", "Fix the upload", { turns: 80 });
		const events = logOf("first", "p/worker", 400);
		await writeQueue(home, root, { ...writer.fixture("started over", QUEUE), events });
		writeRunLog(join(home, QUEUE), RUN_ID, events);
		server = await startPanel(root, home);
	}, 60_000);

	afterAll(async () => {
		await server?.panel.close();
		rmSync(root, { recursive: true, force: true });
	});

	it("draws the new log's records, never the old lines kept at the same indexes", async () => {
		const page = await openPanel({
			port: server.port,
			cookie: server.cookie,
			hash,
			ready: (view) => view.findAll((element) => element.className === "timeline").length === 1,
		});
		try {
			await page.idle();
			expect(timelineLines(page.view).at(-1)?.textContent).toContain("first 399");
			// The log is written again from the start, with other records at the same indexes.
			writeRunLog(join(home, QUEUE), RUN_ID, logOf("second", "p/other", 450));
			// Scrolling to the top asks for the page below the newest: its answer is from the new log.
			const pane = page.view.findAll((element) => element.className === "timeline-pane")[0];
			if (!pane) throw new Error("No timeline pane.");
			(pane as StubElement & { scrollTop: number }).scrollTop = 0;
			dispatch(pane, "scroll");
			await page.idle();
			const lines = timelineLines(page.view);
			expect(lines.length).toBeGreaterThan(0);
			for (const line of lines) expect(line.textContent).not.toContain("first ");
			expect(lines.at(-1)?.textContent).toContain("second 449");
		} finally {
			page.close();
		}
	}, 30_000);
});
