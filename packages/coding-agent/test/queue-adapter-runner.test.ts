/**
 * The adapter's choices in a task's session (D-92): the sub-agent depth, the Decider's look at done, the request check
 * and a checked plan, each applied as the task's adaptation records it. Against the faux provider, from a session whose
 * goal is already complete, as a finished task's is.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type AssistantMessage,
	type Context,
	type FauxProviderRegistration,
	type FauxResponseFactory,
	fauxAssistantMessage,
	registerFauxProvider,
} from "@relay/ai";
import type { RunRequest, Task, TaskAdaptation, TaskEvent, TaskRoute } from "@relay/supervisor";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GOAL_STATE_CUSTOM_TYPE } from "../src/core/goals.js";
import { REQUEST_CHECK_SYSTEM_PROMPT } from "../src/core/queue/request-check.js";
import { DeciderBudget } from "../src/core/queue/router.js";
import { buildAttemptPrompt, checkedPlanText, QueueTaskRunner } from "../src/core/queue/task-runner.js";
import { SessionManager } from "../src/core/session-manager.js";

const PROVIDER = "faux-adapter";
const WORKER = `${PROVIDER}/worker`;
const DECIDER = `${PROVIDER}/decider`;
/** What a session's system prompt says only when it may start sub-agents. */
const DELEGATION = "A callable `rlm` is already in your global namespace";

const ROUTE: TaskRoute = {
	tier: "fast",
	row: "small-low-risk",
	reviewAtDone: false,
	model: WORKER,
	decider: DECIDER,
	policyVersion: "abc123def456",
	routedAt: 1,
};

function adaptation(overrides: Partial<TaskAdaptation> = {}): TaskAdaptation {
	return {
		tier: "fast",
		model: WORKER,
		plan: "single",
		subagentDepth: 2,
		checks: { requestCheck: true, deciderAtDone: true },
		reasons: { tier: "fast tier", plan: "single run", subagentDepth: "depth 2", checks: "both checks" },
		evidence: { kind: "code", source: "here", minSample: 5, tiers: {} },
		arch: { version: 3, hash: "a".repeat(64) },
		adaptedAt: 1,
		...overrides,
	};
}

function task(overrides: Partial<Task> = {}): Task {
	return {
		id: "t0001",
		slug: "add-repeat",
		title: "Add repeat",
		brief: "Add repeat(text, times) to src/strings.js.",
		doneCriteria: ["repeat('ab', 2) returns 'abab'"],
		source: { kind: "text" },
		priority: "normal",
		seq: 1,
		route: ROUTE,
		status: "running",
		attempts: 0,
		maxAttempts: 2,
		branch: "relay/add-repeat",
		budgets: { turns: 5 },
		history: [],
		createdAt: 0,
		updatedAt: 0,
		...overrides,
	};
}

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

describe("the adapter's choices in a task's session (D-92)", () => {
	let root: string;
	let repo: string;
	let agentDir: string;
	let sessions: string;
	let faux: FauxProviderRegistration;
	let events: TaskEvent[];
	let workerSeen: Context[];
	let deciderSeen: Context[];
	let checksSeen: Context[];

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "queue-adapter-"));
		repo = join(root, "repo");
		agentDir = join(root, "agent");
		sessions = join(root, "sessions");
		execFileSync("git", ["init", "-q", "-b", "main", repo]);
		git(repo, "config", "user.name", "Test");
		git(repo, "config", "user.email", "test@example.com");
		git(repo, "config", "commit.gpgsign", "false");
		writeFileSync(join(repo, "README.md"), "base\n");
		git(repo, "add", "README.md");
		git(repo, "commit", "-q", "-m", "base");
		faux = registerFauxProvider({ provider: PROVIDER, models: [{ id: "worker" }, { id: "decider" }] });
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(
			join(agentDir, "models.json"),
			JSON.stringify({
				providers: {
					[PROVIDER]: {
						baseUrl: faux.getModel().baseUrl,
						api: faux.api,
						apiKey: "faux-key",
						models: [{ id: "worker" }, { id: "decider" }],
					},
				},
			}),
		);
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ retry: { enabled: false } }));
		events = [];
		workerSeen = [];
		deciderSeen = [];
		checksSeen = [];
		faux.setResponses(
			Array.from(
				{ length: 40 },
				(): FauxResponseFactory => (context, _options, _state, model) => {
					if (model.id === "decider") {
						deciderSeen.push(context);
						return fauxAssistantMessage(JSON.stringify({ direction: "continue", instructions: "" }));
					}
					if (context.systemPrompt === REQUEST_CHECK_SYSTEM_PROMPT) {
						checksSeen.push(context);
						return fauxAssistantMessage(JSON.stringify({ details: [{ requirement: "repeat", verdict: "met" }] }));
					}
					workerSeen.push(context);
					return fauxAssistantMessage("Done: repeat is in place.") as AssistantMessage;
				},
			),
		);
	});

	afterEach(() => {
		faux.unregister();
		rmSync(root, { recursive: true, force: true, maxRetries: 40, retryDelay: 50 });
	});

	function runner(withDecider: boolean): QueueTaskRunner {
		return new QueueTaskRunner({
			agentDir,
			sessionDir: sessions,
			model: WORKER,
			detectStuck: false,
			limits: { gateRetries: 1 },
			...(withDecider ? { decider: { model: DECIDER, budget: new DeciderBudget(undefined) } } : {}),
		});
	}

	function request(forTask: Task): RunRequest {
		return {
			task: forTask,
			cwd: repo,
			attempt: 1,
			gates: ["true"],
			base: "main",
			signal: new AbortController().signal,
			onEvent: (event) => events.push(event),
		};
	}

	/** A session whose goal is already complete, so it ends when the worker stops and the gates pass. */
	function finishedGoalSession(): string {
		const manager = SessionManager.create(repo, sessions);
		manager.appendCustomEntry(GOAL_STATE_CUSTOM_TYPE, {
			active: false,
			status: "complete",
			goalId: "goal-1",
			objective: "Add repeat",
			tokensUsed: 0,
			timeUsedSeconds: 0,
			continuationsUsed: 1,
			lastReason: "Goal achieved",
		});
		manager.flushNow();
		const file = manager.getSessionFile();
		if (!file) throw new Error("no session file");
		return file;
	}

	const types = () => events.map((event) => `${event.type}${event.reason ? `:${event.reason}` : ""}`);

	it("asks the Decider at done while the adaptation keeps its look, and not once it leaves it out", async () => {
		const kept = await runner(true).run(
			request(task({ sessionFile: finishedGoalSession(), adaptation: adaptation() })),
		);
		expect(kept.error).toBeUndefined();
		expect(types()).toContain("consult.request:claimed_done");
		expect(deciderSeen.length).toBeGreaterThan(0);

		events = [];
		deciderSeen = [];
		const skipped = await runner(true).run(
			request(
				task({
					sessionFile: finishedGoalSession(),
					adaptation: adaptation({ checks: { requestCheck: true, deciderAtDone: false } }),
				}),
			),
		);
		expect(skipped.error).toBeUndefined();
		expect(skipped.blocked).toBeUndefined();
		expect(types()).not.toContain("consult.request:claimed_done");
		expect(deciderSeen).toEqual([]);
	});

	it("runs the request check unless the adaptation leaves it out", async () => {
		writeFileSync(join(repo, "strings.js"), "export const repeat = (t, n) => t.repeat(n);\n");
		await runner(false).run(request(task({ sessionFile: finishedGoalSession(), adaptation: adaptation() })));
		expect(types()).toContain("request.check");
		expect(checksSeen).toHaveLength(1);

		events = [];
		checksSeen = [];
		await runner(false).run(
			request(
				task({
					sessionFile: finishedGoalSession(),
					adaptation: adaptation({ checks: { requestCheck: false, deciderAtDone: false } }),
				}),
			),
		);
		expect(types()).not.toContain("request.check");
		expect(checksSeen).toEqual([]);
	});

	it("gives the session the adapter's sub-agent depth", async () => {
		await runner(false).run(request(task({ sessionFile: finishedGoalSession(), adaptation: adaptation() })));
		expect(workerSeen[0]?.systemPrompt).toContain(DELEGATION);

		workerSeen = [];
		await runner(false).run(
			request(task({ sessionFile: finishedGoalSession(), adaptation: adaptation({ subagentDepth: 0 }) })),
		);
		expect(workerSeen.length).toBeGreaterThan(0);
		expect(workerSeen[0]?.systemPrompt).not.toContain(DELEGATION);
	});
});

describe("a checked plan in a task's first prompt (D-92)", () => {
	const base = (forTask: Task): RunRequest => ({
		task: forTask,
		cwd: "/work",
		attempt: 1,
		gates: ["npm test"],
		signal: new AbortController().signal,
	});

	it("tells the worker to plan first and check the plan, with the Decider when it can ask one", () => {
		const checked = task({ adaptation: adaptation({ plan: "checked" }) });

		const withDecider = buildAttemptPrompt(base(checked), false, undefined, { canAskDecider: true });
		const alone = buildAttemptPrompt(base(checked), false, undefined, { canAskDecider: false });

		expect(withDecider).toContain(checkedPlanText(true));
		expect(withDecider).toContain("ask the Decider with ask_decider whether the plan does what the task asks");
		expect(alone).toContain(checkedPlanText(false));
		expect(alone).toContain("check the plan against every done-criterion yourself");
		// The plan comes before the rules the attempt ends with.
		expect(withDecider.indexOf("Plan first.")).toBeLessThan(withDecider.indexOf("Run the gates yourself"));
	});

	it("says nothing of a plan for a single run, a task the adapter never saw, or a resumed session", () => {
		const single = buildAttemptPrompt(base(task({ adaptation: adaptation() })), false, undefined, {
			canAskDecider: true,
		});
		const unadapted = buildAttemptPrompt(base(task()), false);
		const resumed = buildAttemptPrompt(base(task({ adaptation: adaptation({ plan: "checked" }) })), true);

		for (const prompt of [single, unadapted, resumed]) expect(prompt).not.toContain("Plan first.");
		expect(single).toBe(buildAttemptPrompt(base(task()), false));
	});
});
