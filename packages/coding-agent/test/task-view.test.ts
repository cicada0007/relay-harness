/**
 * D-104: the task view every redesigned screen reads. Its types, the canvas samples as fixtures (all six states and
 * the three phases, one consistent set of numbers), the mapping from today's queue and meta-harness records, and a
 * plain-text rendering of each fixture, kept as a snapshot only to make the fixtures easy to read and diff.
 */

import type { Task, TaskLogEntry } from "@relay/supervisor";
import { describe, expect, expectTypeOf, it } from "vitest";
import { bestAttemptBranch } from "../src/core/meta/arms/kept.js";
import { armRows } from "../src/core/meta/arms/table.js";
import type { ArmOutcome, ArmSpec, VerifierCheck } from "../src/core/meta/types.js";
import type { PlanUsage as MeterPlanUsage } from "../src/core/plan-usage/types.js";
import {
	armName,
	type LoggedTaskEvent,
	modelId,
	stateOfStatus,
	taskViewFromRecords,
} from "../src/core/tasks/from-records.js";
import {
	type PlanUsage,
	TASK_STATE_ORDER,
	type TaskEvent,
	type TaskEventType,
	type TaskPhase,
	type TaskState,
	type TaskView,
} from "../src/core/tasks/view.js";
import { PLAN_USAGE, TASK_VIEWS, UPLOAD_LIMITS_EVENTS, uploadLimitsProven } from "./fixtures/task-views.js";

const ALL_STATES: TaskState[] = ["queued", "running", "waiting", "needs-answer", "stopped", "proven"];
/** The phases the canvas fixtures show. `models-failing` (25 Nov 2026) is the queue's own, tested with it. */
const CANVAS_PHASES: TaskPhase[] = ["said-done", "verifying", "stalled"];

describe("task view types", () => {
	it("names exactly six states and four phases", () => {
		expectTypeOf<TaskState>().toEqualTypeOf<
			"queued" | "running" | "waiting" | "needs-answer" | "stopped" | "proven"
		>();
		expectTypeOf<TaskPhase>().toEqualTypeOf<"said-done" | "verifying" | "stalled" | "models-failing">();
		expect([...TASK_STATE_ORDER].sort()).toEqual([...ALL_STATES].sort());
	});

	it("keeps the board's urgency order (M02)", () => {
		expect(TASK_STATE_ORDER).toEqual(["needs-answer", "stopped", "proven", "running", "waiting", "queued"]);
	});

	it("has the fields the spec names", () => {
		expectTypeOf<TaskView>().toHaveProperty("requirements").toEqualTypeOf<TaskView["requirements"]>();
		expectTypeOf<TaskView["arms"][number]>().toHaveProperty("usage5hPct").toEqualTypeOf<number | undefined>();
		expectTypeOf<NonNullable<TaskView["proof"]>["level"]>().toEqualTypeOf<"L1" | "L2" | "L3" | undefined>();
		expectTypeOf<NonNullable<TaskView["question"]>>().toHaveProperty("recommended");
		expectTypeOf<NonNullable<TaskView["stop"]>>().toHaveProperty("whose");
		expectTypeOf<PlanUsage>().toExtend<{
			provider: "claude" | "codex";
			fiveHourPct: number | undefined;
			weekPct: number | undefined;
		}>();
		// One definition (C-a): the plan meter's PlanUsage is this one.
		expectTypeOf<MeterPlanUsage>().toEqualTypeOf<PlanUsage>();
	});

	it("narrows a task event by its type", () => {
		const event = UPLOAD_LIMITS_EVENTS[0] as TaskEvent;
		if (event.type === "task.question") expectTypeOf(event.question.text).toBeString();
		if (event.type === "plan.usage") expectTypeOf(event).not.toHaveProperty("taskId");
		expectTypeOf<"task.state" | "arm.ended" | "plan.usage">().toExtend<TaskEventType>();
	});
});

describe("canvas fixtures", () => {
	const views = Object.values(TASK_VIEWS);

	it("cover all six states and the canvas's three phases", () => {
		expect(new Set(views.map((view) => view.state))).toEqual(new Set(ALL_STATES));
		expect(new Set(views.flatMap((view) => (view.phase ? [view.phase] : [])))).toEqual(new Set(CANVAS_PHASES));
	});

	it("keep each optional block on its own state", () => {
		for (const view of views) {
			expect(view.question !== undefined, view.name).toBe(view.state === "needs-answer");
			expect(view.stop !== undefined, view.name).toBe(view.state === "stopped");
			if (view.state === "proven") expect(view.proof?.level, view.name).toBeDefined();
			if (view.state === "waiting") expect(view.resumesAt, view.name).toBeDefined();
			if (view.phase) expect(["running", "needs-answer"], view.name).toContain(view.state);
			view.requirements.forEach((requirement, index) => {
				expect(requirement.id).toBe(`R${index + 1}`);
			});
		}
	});

	it("use one set of numbers for upload-limits and #231", () => {
		const { pr231, uploadLimitsVerifying } = TASK_VIEWS;
		for (const view of [uploadLimitsProven, pr231]) {
			const [codex, claude] = view.arms;
			expect(codex?.usage5hPct).toBe(11);
			expect(claude?.usage5hPct).toBe(9);
			expect(codex?.ended?.picked).toBe(true);
			expect(claude?.ended?.ending).toBe("superseded");
			expect(view.proof?.scope).toMatchObject({ files: 4, added: 74, removed: 2 });
		}
		expect(uploadLimitsVerifying.arms.map((arm) => arm.usage5hPct)).toEqual([11, 9]);
		expect(uploadLimitsProven.proof?.level).toBe("L1");
		expect(pr231.proof?.level).toBe("L2");
		expect(TASK_VIEWS.issue224.resumesAt).toBe(PLAN_USAGE.find((usage) => usage.provider === "claude")?.resetsAt);
	});

	it("stream upload-limits in order, for one task", () => {
		const times = UPLOAD_LIMITS_EVENTS.map((event) => event.at);
		expect(times).toEqual([...times].sort((left, right) => left - right));
		for (const event of UPLOAD_LIMITS_EVENTS) {
			if (event.type !== "plan.usage") expect(event.taskId).toBe("upload-limits");
		}
		const proven = UPLOAD_LIMITS_EVENTS.find((event) => event.type === "task.proven");
		expect(proven?.type === "task.proven" && proven.proof).toEqual(uploadLimitsProven.proof);
	});

	it("render as plain text (a debugging aid, not a design)", () => {
		expect(
			Object.entries(TASK_VIEWS)
				.map(([key, view]) => `── ${key}\n${renderText(view)}`)
				.join("\n\n"),
		).toMatchSnapshot();
	});
});

const T0 = Date.UTC(2026, 9, 25, 9, 14);

function fakeTask(overrides: Partial<Task> = {}): Task {
	return {
		id: "upload-limits",
		slug: "upload-limits",
		title: "Per-user rate limit on POST /api/upload",
		brief: "10/min per user, 429 with retry-after, anonymous by IP",
		source: { kind: "text" },
		priority: "normal",
		seq: 1,
		status: "queued",
		attempts: 0,
		maxAttempts: 3,
		branch: "relay/upload-limits",
		budgets: { turns: 200 },
		history: [],
		createdAt: T0 - 60_000,
		updatedAt: T0 - 60_000,
		...overrides,
	};
}

const ROUTED_ARMS: ArmSpec[] = [
	{ id: "a1", harness: "codex", model: "openai-codex/gpt-6.1-sol", strategy: "direct", budgetUsd: 2, where: "local" },
	{ id: "a2", harness: "claude-code", model: "default", strategy: "reproduce-first", budgetUsd: 2, where: "local" },
];

function routeEvent(attempt = 1): LoggedTaskEvent {
	return {
		type: "meta.route",
		taskId: "upload-limits",
		attempt,
		kind: "feature",
		difficulty: "hard",
		arms: ROUTED_ARMS,
		reason: "codex for features here, claude second for hard tasks",
	};
}

const CODEX_CHECKS: VerifierCheck[] = [
	{ name: "the reproducing test", kind: "reproduce", passed: true, detail: "failed on main, passes here" },
	{ name: "pnpm test", kind: "project", passed: true, detail: "exit 0" },
	{ name: "the 11th upload in 60s returns 429", kind: "requirement", passed: true, detail: "met" },
	{ name: "a 429 carries Retry-After", kind: "requirement", passed: true, detail: "met" },
	{ name: "cross-review", kind: "review", passed: true, detail: "would merge" },
];

function pickEvent(picked: string | null, kept?: string): LoggedTaskEvent {
	const attempts = [
		{
			arm: ROUTED_ARMS[0]!,
			worktree: "/w/a1",
			baseCommit: "a41e1c0",
			diff: "",
			steps: [],
			costUsd: 0.8,
			durationMs: 544_000,
			ending: "finished" as const,
		},
		{
			arm: ROUTED_ARMS[1]!,
			worktree: "/w/a2",
			baseCommit: "a41e1c0",
			diff: "",
			steps: [],
			costUsd: 0.7,
			durationMs: 470_000,
			ending: picked ? ("superseded" as const) : ("failed" as const),
			model: "anthropic/opus-5.5",
			...(picked ? {} : { error: "the reproducing test still fails" }),
		},
	];
	return {
		type: "meta.pick",
		taskId: "upload-limits",
		attempt: 1,
		picked,
		repaired: false,
		reason: picked ? "a1 is proven" : "no attempt is proven",
		attempts: armRows(attempts, picked),
		...(kept ? { kept } : {}),
	};
}

describe("taskViewFromRecords", () => {
	it("maps the supervisor's five statuses to the six states", () => {
		expect(stateOfStatus("queued")).toBe("queued");
		expect(stateOfStatus("running")).toBe("running");
		expect(stateOfStatus("verified")).toBe("proven");
		expect(stateOfStatus("parked")).toBe("stopped");
		expect(stateOfStatus("removed")).toBe("stopped");
	});

	it("names arms and models as rows show them", () => {
		expect(armName("claude-code")).toBe("claude");
		expect(armName("codex")).toBe("codex");
		expect(armName("relay")).toBe("relay");
		expect(armName("cli:aider")).toBe("aider");
		expect(modelId("openai-codex/gpt-6.1-sol")).toBe("gpt-6.1-sol");
		expect(modelId("default")).toBe("default");
	});

	it("views a queued text task with nothing else known", () => {
		const view = taskViewFromRecords({ task: fakeTask(), repo: { name: "scriptonia" } });
		expect(view).toEqual({
			id: "upload-limits",
			name: "upload-limits",
			title: "Per-user rate limit on POST /api/upload",
			repo: "scriptonia",
			branch: "relay/upload-limits",
			state: "queued",
			requirements: [],
			arms: [],
			times: { createdAt: T0 - 60_000, updatedAt: T0 - 60_000 },
		});
	});

	it("names an issue task by its number and takes the Decider's done criteria as requirements", () => {
		const view = taskViewFromRecords({
			task: fakeTask({
				id: "214",
				source: { kind: "issue", repo: "scriptonia/scriptonia", number: 214, url: "https://github.com/x/214" },
				doneCriteria: ["logging in on Safari lands on the dashboard", "no new packages"],
			}),
			repo: { name: "scriptonia" },
		});
		expect(view.name).toBe("#214");
		expect(view.requirements).toEqual([
			{ id: "R1", text: "logging in on Safari lands on the dashboard" },
			{ id: "R2", text: "no new packages" },
		]);
	});

	it("shows a running task's arms from the route, and verifying once Relay checks", () => {
		const task = fakeTask({ status: "running", startedAt: T0, updatedAt: T0 + 60_000 });
		const started = { type: "attempt.started", taskId: task.id, attempt: 1 };
		const working = taskViewFromRecords({ task, repo: { name: "scriptonia" }, events: [started, routeEvent()] });
		expect(working.state).toBe("running");
		expect(working.phase).toBeUndefined();
		expect(working.profile).toEqual({ kind: "feature", difficulty: "hard" });
		expect(working.arms).toEqual([
			{ name: "codex", model: "gpt-6.1-sol", sandbox: "a", plan: { provider: "codex" } },
			{ name: "claude", model: "default", sandbox: "b", plan: { provider: "claude" } },
		]);

		const proven = { type: "meta.proven", taskId: task.id, attempt: 1, arm: "a1", stopped: ["a2"], reason: "ok" };
		const verifying = taskViewFromRecords({
			task,
			repo: { name: "scriptonia" },
			events: [started, routeEvent(), proven],
		});
		expect(verifying.phase).toBe("verifying");
	});

	it("takes each arm's share of its plan's 5-hour window from the pick's rows (T13, T17)", () => {
		const task = fakeTask({ status: "running", startedAt: T0, updatedAt: T0 + 60_000 });
		const pick = {
			type: "meta.pick",
			taskId: task.id,
			picked: "a1",
			attempts: [
				{ arm: "a1", ending: "finished", picked: true, durationMs: 544_000, usage5hPct: 11 },
				{ arm: "a2", ending: "finished", picked: false, durationMs: 590_000, usage5hPct: 9 },
			],
		};
		const view = taskViewFromRecords({
			task,
			repo: { name: "scriptonia" },
			events: [{ type: "attempt.started", taskId: task.id, attempt: 1 }, routeEvent(), pick],
		});
		expect(view.arms.map((arm) => [arm.name, arm.usage5hPct])).toEqual([
			["codex", 11],
			["claude", 9],
		]);
	});

	it("keeps Relay's checks on each attempt from the task's log, for the verifying card's rows (C07, T12)", () => {
		const task = fakeTask({ status: "running", startedAt: T0, updatedAt: T0 + 60_000 });
		const line = (seq: number, draft: Record<string, unknown>) =>
			({ seq, taskId: task.id, at: T0 + seq * 1000, attempt: 1, ...draft }) as unknown as TaskLogEntry;
		const log = [
			line(1, { actor: "relay", kind: "state", state: "running" }),
			line(2, { actor: "codex", arm: "a1", kind: "start", model: "gpt-6.1-sol", sandbox: "a" }),
			line(3, { actor: "claude", arm: "a2", kind: "start", model: "opus-5.5", sandbox: "b" }),
			line(4, {
				actor: "relay",
				about: "codex",
				kind: "check",
				name: "Reproduce",
				check: "reproduce",
				passed: true,
			}),
			line(5, { actor: "relay", about: "codex", kind: "check", name: "pnpm test", check: "project", passed: null }),
		];
		const view = taskViewFromRecords({
			task,
			repo: { name: "scriptonia" },
			events: [{ type: "attempt.started", taskId: task.id, attempt: 1 }, routeEvent()],
			log,
		});
		const codex = view.arms.find((arm) => arm.name === "codex");
		expect(codex?.checks?.map((check) => [check.name, check.passed])).toEqual([
			["Reproduce", true],
			["pnpm test", null],
		]);
		expect(view.arms.find((arm) => arm.name === "claude")?.checks).toBeUndefined();
	});

	it("ignores another task's lines and lines that are not well formed", () => {
		const view = taskViewFromRecords({
			task: fakeTask({ status: "running" }),
			repo: { name: "scriptonia" },
			events: [
				{ ...routeEvent(), taskId: "other" },
				{ type: "meta.route", taskId: "upload-limits", arms: [{ id: 3 }, "x", null] },
			],
		});
		expect(view.arms).toEqual([]);
		expect(view.profile).toBeUndefined();
	});

	it("views a verified task as proven L1 with the verifier's checks, the picked arm and the race", () => {
		const outcomes: ArmOutcome[] = [
			{
				at: "2026-10-25T09:23:04Z",
				projectKey: "scriptonia",
				taskId: "upload-limits",
				kind: "feature",
				difficulty: "hard",
				arm: { ...ROUTED_ARMS[0]! },
				armId: "a1",
				ending: "finished",
				verified: true,
				proven: true,
				picked: true,
				costUsd: 0.8,
				durationMs: 544_000,
			},
			{
				at: "2026-10-25T09:23:04Z",
				projectKey: "other-project",
				taskId: "other",
				kind: "bug",
				difficulty: "easy",
				arm: { ...ROUTED_ARMS[1]! },
				armId: "a2",
				ending: "finished",
				verified: true,
				picked: true,
				costUsd: 0.1,
				durationMs: 1,
			},
		];
		const view = taskViewFromRecords({
			task: fakeTask({
				status: "verified",
				commit: "a4c9e12f00",
				pullRequest: { number: 231, url: "https://github.com/scriptonia/scriptonia/pull/231" },
				startedAt: T0,
				finishedAt: T0 + 544_000,
				updatedAt: T0 + 544_000,
				history: [
					{
						attempt: 1,
						startedAt: T0,
						finishedAt: T0 + 544_000,
						outcome: "verified",
						diff: { files: 4, added: 74, deleted: 2 },
					},
				],
			}),
			repo: { name: "scriptonia" },
			events: [routeEvent(), pickEvent("a1")],
			pick: { picked: "a1", checks: { a1: CODEX_CHECKS, a2: [CODEX_CHECKS[0]!] } },
			outcomes,
		});
		expect(view.state).toBe("proven");
		expect(view.phase).toBeUndefined();
		expect(view.requirements).toEqual([
			{ id: "R1", text: "the 11th upload in 60s returns 429" },
			{ id: "R2", text: "a 429 carries Retry-After" },
		]);
		expect(view.proof).toEqual({
			level: "L1",
			by: "codex",
			commit: "a4c9e12",
			checks: [
				{ name: "the reproducing test", kind: "reproduce", passed: true, detail: "failed on main, passes here" },
				{ name: "pnpm test", kind: "project", passed: true, detail: "exit 0" },
				{ name: "R1", kind: "requirement", passed: true, detail: "met", requirement: "R1" },
				{ name: "R2", kind: "requirement", passed: true, detail: "met", requirement: "R2" },
				{ name: "cross-review", kind: "review", passed: true, detail: "would merge" },
			],
			// E5: a proven task's pull request is at L1 until its CI is read; what L2 and L3 wait for is not verified yet.
			notVerified: ["your CI hasn't run yet (L2)", "your approval (L3)"],
			scope: { files: 4, added: 74, removed: 2 },
		});
		expect(view.arms.map((arm) => [arm.name, arm.model, arm.ended])).toEqual([
			["codex", "gpt-6.1-sol", { ending: "finished", picked: true, proven: true, durationMs: 544_000 }],
			// The outcome line of another task is ignored; a2's proof comes from its one passing check.
			["claude", "opus-5.5", { ending: "superseded", picked: false, proven: true, durationMs: 470_000 }],
		]);
		expect(view.pullRequest).toEqual({ number: 231, url: "https://github.com/scriptonia/scriptonia/pull/231" });
		expect(view.stop).toBeUndefined();
	});

	it("reads an attempt stopped when another was proven as not verified, never as failed (H5, C08, spec 1 Nov 2026)", () => {
		const line = (armId: string, extra: Partial<ArmOutcome>): ArmOutcome => ({
			at: "2026-10-25T09:23:04Z",
			projectKey: "scriptonia",
			taskId: "upload-limits",
			kind: "feature",
			difficulty: "hard",
			arm: { ...ROUTED_ARMS[armId === "a1" ? 0 : 1]! },
			armId,
			ending: "finished",
			verified: true,
			picked: false,
			costUsd: 0,
			durationMs: 1,
			...extra,
		});
		const records = (a2Checks: VerifierCheck[]) =>
			taskViewFromRecords({
				task: fakeTask({ status: "verified", commit: "a4c9e12f00" }),
				repo: { name: "scriptonia" },
				events: [routeEvent(), pickEvent("a1")],
				pick: { picked: "a1", checks: { a1: CODEX_CHECKS, a2: a2Checks } },
				outcomes: [
					line("a1", { proven: true, picked: true }),
					line("a2", { ending: "superseded", verified: false }),
				],
			});
		const stopped = records([CODEX_CHECKS[0]!, { ...CODEX_CHECKS[1]!, passed: null }]);
		const claude = stopped.arms.find((arm) => arm.name === "claude");
		expect(claude?.ended?.ending).toBe("superseded");
		expect(claude?.ended?.proven).toBeUndefined();
		// A check that ran and failed is a failure, even when the race then stopped it.
		const failed = records([{ ...CODEX_CHECKS[0]!, passed: false }]);
		expect(failed.arms.find((arm) => arm.name === "claude")?.ended?.proven).toBe(false);
	});

	it("reads the verifier's verdicts from the run's log once the runner no longer holds its pick (chat, relay status)", () => {
		const checks = {
			type: "meta.checks",
			taskId: "upload-limits",
			attempt: 1,
			checks: { a1: CODEX_CHECKS, a2: [{ ...CODEX_CHECKS[2]!, passed: false, detail: "not met" }, 7] },
		};
		// 20 Nov 2026: a reviewer's "pnpm test actually runs and passes" is not shown under a How that ran it, exit 0.
		const pick = {
			...pickEvent("a1"),
			notVerified: ["behaviour against your production Redis", "`pnpm test` actually runs and passes"],
		};
		const view = taskViewFromRecords({
			task: fakeTask({
				status: "verified",
				commit: "a4c9e12f00",
				doneCriteria: ["the 11th upload in 60s returns 429", "a 429 carries Retry-After"],
				pullRequest: { number: 231, url: "https://github.com/scriptonia/scriptonia/pull/231" },
			}),
			repo: { name: "scriptonia" },
			// No `pick`: a board read from disk has only what the run logged.
			events: [routeEvent(), checks, pick],
		});
		const requirementChecks = view.proof?.checks.filter((check) => check.kind === "requirement");
		expect(requirementChecks).toEqual([
			{ name: "R1", kind: "requirement", passed: true, detail: "met", requirement: "R1" },
			{ name: "R2", kind: "requirement", passed: true, detail: "met", requirement: "R2" },
		]);
		expect(view.proof?.by).toBe("codex");
		expect(view.proof?.notVerified).toEqual([
			"behaviour against your production Redis",
			"your CI hasn't run yet (L2)",
			"your approval (L3)",
		]);
		// a2's own verdict: its requirement failed, so it is not proven; a malformed check is skipped.
		expect(view.arms.find((arm) => arm.name === "claude")?.ended?.proven).toBe(false);
		// A run that has not picked yet gives no verdicts: the proof is the gates, as before.
		const verifying = taskViewFromRecords({
			task: fakeTask({ status: "running" }),
			repo: { name: "scriptonia" },
			events: [routeEvent(), checks],
		});
		expect(verifying.proof).toBeUndefined();
	});

	it("views a verified task without the meta-harness by the supervisor's own gates", () => {
		const view = taskViewFromRecords({
			task: fakeTask({
				status: "verified",
				history: [
					{
						attempt: 1,
						startedAt: T0,
						finishedAt: T0 + 1,
						outcome: "verified",
						gates: [
							{ command: "npm test", exitCode: 0, timedOut: false, durationMs: 4000 },
							{ command: "npm run lint", exitCode: 0, timedOut: false, durationMs: 900 },
						],
					},
				],
			}),
			repo: { name: "scriptonia" },
		});
		expect(view.proof).toEqual({
			level: "L1",
			checks: [
				{ name: "npm test", kind: "project", passed: true, detail: "exit 0" },
				{ name: "npm run lint", kind: "project", passed: true, detail: "exit 0" },
			],
			notVerified: [],
		});
	});

	it("views a parked task as stopped, with the kept best attempt's branch", () => {
		const view = taskViewFromRecords({
			task: fakeTask({ id: "214", status: "parked", parkedReason: "no attempt could be proven: R1 never failed" }),
			repo: { name: "scriptonia" },
			events: [routeEvent(), pickEvent(null, "the closest attempt is kept on relay/214/best-attempt")].map(
				(event) => ({
					...event,
					taskId: "214",
				}),
			),
		});
		expect(view.state).toBe("stopped");
		expect(view.stop).toEqual({
			cause: "no attempt could be proven: R1 never failed",
			branch: bestAttemptBranch("214"),
		});
		expect(view.proof).toBeUndefined();
		expect(view.arms[1]?.ended).toEqual({
			ending: "failed",
			picked: false,
			why: "the reproducing test still fails",
			durationMs: 470_000,
		});
	});

	it("views a removed task as stopped by the person", () => {
		const view = taskViewFromRecords({
			task: fakeTask({ status: "removed", removedReason: "cancelled: not needed" }),
			repo: { name: "scriptonia" },
		});
		expect(view.stop).toEqual({ cause: "cancelled: not needed", whose: "you" });
	});

	it("fills nothing today's records cannot say", () => {
		const view = taskViewFromRecords({
			task: fakeTask({ status: "running" }),
			repo: { name: "scriptonia" },
			events: [routeEvent()],
		});
		// E2 plan usage, E1 steps and tokens, E7 questions, E3 resume time.
		expect(
			view.arms.every((arm) => arm.usage5hPct === undefined && arm.step === undefined && arm.tokens === undefined),
		).toBe(true);
		expect(view.question).toBeUndefined();
		expect(view.resumesAt).toBeUndefined();
	});
});

const GLYPH: Record<TaskState, string> = {
	queued: "○",
	running: "⠹",
	waiting: "◷",
	"needs-answer": "?",
	stopped: "✗",
	proven: "✓",
};

const PHASE_WORDS: Record<TaskPhase, string> = {
	"said-done": "said done · not verified yet",
	verifying: "verifying",
	stalled: "no output",
	"models-failing": "the models aren't answering",
};

const mark = (passed: boolean | null) => (passed === true ? "✓" : passed === false ? "✗" : "○");
const hhmm = (ms: number) => new Date(ms).toISOString().slice(11, 16);

/** Every field of a view as plain lines, for the snapshot: a debugging aid only, never what a screen shows. */
function renderText(view: TaskView): string {
	const lines = [
		`${GLYPH[view.state]} ${view.name}  ${view.title}  [${view.state}${view.phase ? ` · ${PHASE_WORDS[view.phase]}` : ""}]`,
		`  ${view.repo} ⎇ ${view.branch}${view.profile ? ` · ${view.profile.kind} · ${view.profile.difficulty}` : ""}`,
	];
	for (const requirement of view.requirements) {
		lines.push(
			`  ${requirement.id}  ${requirement.text}${requirement.inferred ? `  (from ${requirement.inferred.source})` : ""}`,
		);
	}
	for (const arm of view.arms) {
		const facts = [
			`${arm.name} ${arm.model}`,
			arm.plan ? `${arm.plan.name ?? arm.plan.provider} plan` : undefined,
			`sandbox ${arm.sandbox}`,
			arm.usage5hPct === undefined ? undefined : `${arm.usage5hPct}% of 5h`,
			arm.tokens === undefined ? undefined : `${arm.tokens} tok`,
			arm.step ? `plan ${arm.step.index}/${arm.step.of} · ${arm.step.text}` : undefined,
			arm.phase ? PHASE_WORDS[arm.phase] : undefined,
			arm.change ? `${arm.change.files} files +${arm.change.added} −${arm.change.removed}` : undefined,
			arm.ended
				? `ended ${arm.ended.ending}${arm.ended.picked ? " · picked" : ""}${arm.ended.proven === undefined ? "" : arm.ended.proven ? " · proven" : " · not proven"}${arm.ended.why ? ` · ${arm.ended.why}` : ""}`
				: undefined,
			arm.branch ? `branch ${arm.branch}` : undefined,
		];
		lines.push(`  arm  ${facts.filter(Boolean).join(" · ")}`);
		for (const check of arm.checks ?? [])
			lines.push(`         ${mark(check.passed)} ${check.name}${check.detail ? `  ${check.detail}` : ""}`);
	}
	if (view.question) {
		const { question } = view;
		lines.push(
			`  ? ${question.arm ?? "an agent"}: "${question.text}"${question.blockedBy ? `  blocked by ${question.blockedBy}` : ""}`,
		);
		question.choices.forEach((choice, index) => {
			lines.push(
				`    ${index + 1}. ${choice.label}${choice.detail ? `  ${choice.detail}` : ""}${question.recommended === index ? "  (recommended)" : ""}`,
			);
		});
	}
	if (view.proof) {
		const { proof } = view;
		lines.push(
			`  proof ${proof.level ?? "none"}${proof.by ? ` by ${proof.by}` : ""}${proof.commit ? ` on ${proof.commit}` : ""}${proof.testsTouched === undefined ? "" : ` · ${proof.testsTouched} existing tests touched`}`,
		);
		if (proof.tests)
			lines.push(
				`    tests ${proof.tests.passed} passed · ${proof.tests.failed} failed · ${proof.tests.added ?? 0} new`,
			);
		for (const check of proof.checks) {
			lines.push(
				`    ${mark(check.passed)} ${check.name}${check.detail ? `  ${check.detail}` : ""}${check.test ? `  → ${check.test}` : ""}`,
			);
		}
		for (const item of proof.notVerified) lines.push(`    not verified: ${item}`);
		if (proof.scope) {
			const { scope } = proof;
			lines.push(
				`    scope ${scope.files} files +${scope.added} −${scope.removed}${scope.allInPlan ? " · all in the plan" : ""}${scope.newPackages === undefined ? "" : ` · ${scope.newPackages} new packages`}`,
			);
		}
		if (proof.review) lines.push(`    review ${proof.review.by}: "${proof.review.quote}"`);
	}
	if (view.stop) {
		const { stop } = view;
		lines.push(`  stop  ${stop.cause}${stop.whose ? ` · whose: ${stop.whose}` : ""}`);
		if (stop.next) lines.push(`    next: ${stop.next}`);
		if (stop.branch) lines.push(`    closest work: ${stop.branch}`);
	}
	if (view.pullRequest) lines.push(`  PR #${view.pullRequest.number}${view.pullRequest.draft ? " · draft" : ""}`);
	if (view.resumesAt !== undefined) lines.push(`  resumes ${hhmm(view.resumesAt)}`);
	lines.push(
		`  times created ${hhmm(view.times.createdAt)}${view.times.startedAt === undefined ? "" : ` · started ${hhmm(view.times.startedAt)}`} · updated ${hhmm(view.times.updatedAt)}${view.times.finishedAt === undefined ? "" : ` · finished ${hhmm(view.times.finishedAt)}`}`,
	);
	return lines.join("\n");
}
