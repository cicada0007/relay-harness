/**
 * Consults of the Decider from a task's session (D-48), and the Decider's reviews (D-49), against the faux provider.
 *
 * A faux model cannot complete its goal, so the tests of a claim of done start from a session whose goal is already
 * complete: the session then ends when the worker stops and the gates pass, as a finished task's does.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type AssistantMessage,
	type Context,
	type FauxProviderRegistration,
	type FauxResponseFactory,
	fauxAssistantMessage,
	fauxToolCall,
	registerFauxProvider,
} from "@relay/ai";
import {
	DEFAULT_SUITABILITY,
	type RunRequest,
	type Task,
	type TaskEvent,
	type TaskProfile,
	type TaskRoute,
} from "@relay/supervisor";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.js";
import { defineTool, type ToolDefinition } from "../src/core/extensions/types.js";
import { GOAL_STATE_CUSTOM_TYPE } from "../src/core/goals.js";
import { ModelRegistry } from "../src/core/model-registry.js";
import {
	describeTaskChanges,
	overExpectedSize,
	repeatedGateFailure,
	sendBackText,
	steeringText,
	writeDeciderNote,
} from "../src/core/queue/consults.js";
import {
	buildRunReviewRequest,
	buildTaskReviewRequest,
	CONSULT_SYSTEM_PROMPT,
	RUN_REVIEW_SYSTEM_PROMPT,
	TASK_REVIEW_SYSTEM_PROMPT,
} from "../src/core/queue/decider.js";
import { QueueReviewer } from "../src/core/queue/reviewer.js";
import { DeciderBudget, type Routing } from "../src/core/queue/router.js";
import { QueueTaskRunner } from "../src/core/queue/task-runner.js";
import { SessionManager } from "../src/core/session-manager.js";

const PROVIDER = "faux-consult";
const WORKER = `${PROVIDER}/worker`;
const DECIDER = `${PROVIDER}/decider`;

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function priced(text: string, costUsd: number): AssistantMessage {
	const message = fauxAssistantMessage(text);
	return { ...message, usage: { ...message.usage, cost: { ...message.usage.cost, total: costUsd } } };
}

function direction(value: string, instructions = "", costUsd = 0.01): AssistantMessage {
	return priced(JSON.stringify({ direction: value, instructions }), costUsd);
}

const SMALL: TaskProfile = {
	size: "S",
	risk: "low",
	kind: "code",
	crossFile: false,
	singleLanguage: true,
	testsExist: true,
};

const ROUTE: TaskRoute = {
	tier: "fast",
	row: "small-low-risk",
	reviewAtDone: false,
	model: WORKER,
	decider: DECIDER,
	policyVersion: "abc123def456",
	routedAt: 1,
};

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
		profile: SMALL,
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

function text(context: Context): string {
	return JSON.stringify(context.messages);
}

describe("consults of the Decider from a task's session (D-48)", () => {
	let root: string;
	let repo: string;
	let agentDir: string;
	let sessions: string;
	let faux: FauxProviderRegistration;
	let events: TaskEvent[];
	let deciderCosts: number[];
	let deciderSeen: Context[];
	let workerSeen: Context[];

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "queue-consults-"));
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
		deciderCosts = [];
		deciderSeen = [];
		workerSeen = [];
	});

	afterEach(() => {
		faux.unregister();
		rmSync(root, { recursive: true, force: true, maxRetries: 40, retryDelay: 50 });
	});

	/** Every call goes to `worker` or `decider` by the model it was made on, and each side's contexts are kept. */
	function script(
		worker: (context: Context, call: number) => AssistantMessage | Promise<AssistantMessage>,
		decider: (context: Context, call: number) => AssistantMessage | Promise<AssistantMessage>,
	): void {
		faux.setResponses(
			Array.from(
				{ length: 40 },
				(): FauxResponseFactory => (context, _options, _state, model) => {
					if (model.id === "decider") {
						deciderSeen.push(context);
						return decider(context, deciderSeen.length);
					}
					workerSeen.push(context);
					return worker(context, workerSeen.length);
				},
			),
		);
	}

	function runner(
		budget = new DeciderBudget(undefined),
		detectStuck = false,
		extraTools: ToolDefinition[] = [],
	): QueueTaskRunner {
		return new QueueTaskRunner({
			agentDir,
			sessionDir: sessions,
			model: WORKER,
			detectStuck,
			limits: { gateRetries: 1 },
			decider: { model: DECIDER, budget },
			...(extraTools.length > 0 ? { customTools: extraTools } : {}),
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
			onDeciderCost: (costUsd) => deciderCosts.push(costUsd),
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

	const consultEvents = () =>
		events
			.filter((event) => event.type.startsWith("consult."))
			.map((event) => [event.type, event.reason, event.direction ?? event.skipped ?? null]);

	it("asks the Decider when the worker claims done, and goes on to verification when it says continue", async () => {
		script(
			() => fauxAssistantMessage("Done: repeat is in place."),
			() => direction("continue"),
		);
		const budget = new DeciderBudget(1);

		const result = await runner(budget).run(request(task({ sessionFile: finishedGoalSession() })));

		expect(result.error).toBeUndefined();
		expect(result.blocked).toBeUndefined();
		expect(result.stoppedAtTurnBudget).toBeUndefined();
		expect(consultEvents()).toEqual([
			["consult.request", "claimed_done", null],
			["consult.direction", "claimed_done", "continue"],
		]);
		expect(events.find((event) => event.type === "consult.direction")).toMatchObject({
			decider: DECIDER,
			costUsd: 0.01,
			// PRO-04: the consult's tokens by bucket, beside its spend.
			tokens: { input: expect.any(Number), output: expect.any(Number), cacheRead: 0, cacheWrite: 0 },
		});
		expect(
			(events.find((event) => event.type === "consult.direction")?.tokens as { output: number }).output,
		).toBeGreaterThan(0);
		expect(deciderCosts).toEqual([0.01]);
		expect(budget.spentUsd).toBeCloseTo(0.01);
		expect(deciderSeen[0]?.systemPrompt).toBe(CONSULT_SYSTEM_PROMPT);
		expect(text(deciderSeen[0] as Context)).toContain(
			"Why you are consulted: the worker says the task is done, and its checks pass.",
		);
		expect(text(deciderSeen[0] as Context)).toContain("Done when:\\n- repeat('ab', 2) returns 'abab'");
	});

	it("sends a claim of done back with the Decider's instructions, and stops the task when it escalates", async () => {
		script(
			() => fauxAssistantMessage("Done."),
			(_context, call) =>
				call === 1
					? direction("change_approach", "Add a test for empty text.")
					: direction("escalate", "Decide whether empty text is an error."),
		);

		const result = await runner().run(request(task({ sessionFile: finishedGoalSession() })));

		expect(result.blocked).toBe(true);
		expect(consultEvents()).toEqual([
			["consult.request", "claimed_done", null],
			["consult.direction", "claimed_done", "change_approach"],
			["consult.request", "claimed_done", null],
			["consult.direction", "claimed_done", "escalate"],
		]);
		expect(workerSeen.some((context) => text(context).includes("the Decider reviewed it and sent it back"))).toBe(
			true,
		);
		expect(workerSeen.some((context) => text(context).includes("Add a test for empty text."))).toBe(true);
		expect(readFileSync(join(repo, "BLOCKED.md"), "utf8")).toBe(
			"# Blocked\n\nThe Decider, consulted because the worker says the task is done, and its checks pass, sent this task to a person. Decide whether empty text is an error.\n",
		);
	});

	it("answers the worker's own question with the Decider's direction", async () => {
		script(
			(_context, call) =>
				call === 1
					? fauxAssistantMessage([fauxToolCall("ask_decider", { question: "Middleware or gateway?" })], {
							stopReason: "toolUse",
						})
					: fauxAssistantMessage("Working on it."),
			() => direction("continue", "Use middleware."),
		);

		const result = await runner().run(request(task({ budgets: { turns: 2 } })));

		expect(result.stoppedAtTurnBudget).toBe(true);
		expect(consultEvents()).toEqual([
			["consult.request", "design_choice", null],
			["consult.direction", "design_choice", "continue"],
		]);
		expect(events.find((event) => event.type === "consult.request")).toMatchObject({
			detail: "Middleware or gateway?",
		});
		expect(text(deciderSeen[0] as Context)).toContain("<question>\\nMiddleware or gateway?\\n</question>");
		expect(text(workerSeen[1] as Context)).toContain("The Decider says: Use middleware.");
	});

	it("asks the Decider about a stuck session, and ends the attempt with its words when it escalates", async () => {
		script(
			() => fauxAssistantMessage("I am still thinking about how to start."),
			() => direction("escalate", "The service cannot be reached; ask for access."),
		);

		const result = await runner(new DeciderBudget(undefined), true).run(request(task({ budgets: { turns: 10 } })));

		expect(result.stuck).toMatchObject({
			signal: "idle",
			reason: "a person must decide: The service cannot be reached; ask for access.",
			handoffs: 0,
		});
		expect(events.map((event) => event.type)).toContain("attempt.stuck");
		expect(events.map((event) => event.type)).not.toContain("attempt.viability");
		expect(consultEvents()).toEqual([
			["consult.request", "stuck", null],
			["consult.direction", "stuck", "escalate"],
		]);
		expect(text(deciderSeen[0] as Context)).toContain("Why you are consulted: the session looks stuck:");
	});

	it("consults the Decider once when the changes pass twice the expected size, and steers its direction in", async () => {
		let answered: () => void = () => {};
		const decided = new Promise<void>((resolve) => {
			answered = resolve;
		});
		const writeLines = defineTool({
			name: "write_lines",
			label: "Write lines",
			description: "Writes a long file.",
			parameters: Type.Object({}),
			async execute() {
				writeFileSync(join(repo, "generated.txt"), Array.from({ length: 400 }, () => "x").join("\n"));
				return { content: [{ type: "text", text: "wrote generated.txt" }], details: {} };
			},
		});
		script(
			async (_context, call) => {
				if (call === 1) {
					return fauxAssistantMessage([fauxToolCall("write_lines", {})], { stopReason: "toolUse" });
				}
				if (call === 2) {
					await decided;
					await new Promise((resolve) => setTimeout(resolve, 50));
				}
				return fauxAssistantMessage("Working on it.");
			},
			() => {
				setTimeout(answered, 0);
				return direction("change_approach", "Keep the change small and drop generated.txt.");
			},
		);

		const result = await runner(new DeciderBudget(undefined), false, [writeLines]).run(
			request(task({ budgets: { turns: 4 } })),
		);

		expect(result.stoppedAtTurnBudget).toBe(true);
		expect(consultEvents()).toEqual([
			["consult.request", "diff_size", null],
			["consult.direction", "diff_size", "change_approach"],
		]);
		expect(events.find((event) => event.type === "consult.request")).toMatchObject({ detail: "400 changed lines" });
		expect(text(deciderSeen[0] as Context)).toContain("over twice the 150 a task of size S should need");
		expect(
			workerSeen.some((context) =>
				text(context).includes("says to change approach: Keep the change small and drop generated.txt."),
			),
		).toBe(true);
	});

	it("logs a consult as skipped, and asks nothing, once the Decider budget is used up", async () => {
		script(
			() => fauxAssistantMessage("Done."),
			() => direction("escalate", "should not be asked"),
		);
		const budget = new DeciderBudget(0.01);
		budget.record(0.01, 1);

		const result = await runner(budget).run(request(task({ sessionFile: finishedGoalSession() })));

		expect(result.blocked).toBeUndefined();
		expect(consultEvents()).toEqual([["consult.request", "claimed_done", "budget"]]);
		expect(deciderSeen).toEqual([]);
		expect(deciderCosts).toEqual([]);
	});

	it("describes a task's changes against its base, counting new files", async () => {
		writeFileSync(join(repo, "README.md"), "base\nmore\nand more\n");
		writeFileSync(join(repo, "notes.txt"), "one\ntwo\nthree");

		const changes = await describeTaskChanges(repo, "main");

		expect(changes.changedLines).toBe(5);
		expect(changes.stat).toContain("README.md");
		// The queue commits the worktree itself, so the Decider is not told a new file still needs committing.
		expect(changes.stat).toContain(" notes.txt (new file)");
		expect(changes.stat).not.toContain("commit");
		expect(CONSULT_SYSTEM_PROMPT).toContain("never ask it to stage or commit anything");
		expect(await describeTaskChanges(join(root, "not-a-repo"), "main")).toEqual({
			stat: "unknown: git could not read the worktree",
			changedLines: 0,
		});
	});

	it("turns gate results, sizes and directions into what the session is told", async () => {
		expect(repeatedGateFailure(undefined)).toBeUndefined();
		expect(
			repeatedGateFailure({
				lastGateFailure: { command: "npm test", attempt: 1, exitText: "exited 1", output: "" },
			}),
		).toBeUndefined();
		expect(
			repeatedGateFailure({
				lastGateFailure: { command: "npm test", attempt: 2, exitText: "exited 1", output: "1 failing" },
			}),
		).toEqual({ command: "npm test", output: "`npm test` exited 1\n1 failing" });
		expect(overExpectedSize("S", 300)).toBe(false);
		expect(overExpectedSize("S", 301)).toBe(true);
		expect(overExpectedSize("L", 3001)).toBe(true);
		expect(steeringText({ direction: "continue", instructions: "" }, "x")).toBeUndefined();
		expect(steeringText({ direction: "continue", instructions: "Fine." }, "the check failed")).toBe(
			"The Decider, consulted because the check failed, says to carry on: Fine.",
		);
		expect(sendBackText({ direction: "change_approach", instructions: "Test it." })).toContain("\n\nTest it.\n\n");
		await writeDeciderNote(repo, { direction: "split", instructions: "1. Parse.\n2. Render." }, "the diff grew");
		expect(readFileSync(join(repo, "BLOCKED.md"), "utf8")).toBe(
			"# Blocked\n\nThe Decider, consulted because the diff grew, says this task should be split. 1. Parse.\n2. Render.\n\nAdd the parts with `relay queue plan` or `relay queue add`, then remove this task.\n",
		);
	});
});

describe("the Decider's reviews (D-49)", () => {
	const REVIEW_PROVIDER = "faux-review";
	let faux: FauxProviderRegistration;
	let registry: ModelRegistry;
	let seen: Context[];

	beforeEach(() => {
		faux = registerFauxProvider({ provider: REVIEW_PROVIDER, models: [{ id: "decider" }, { id: "worker" }] });
		faux.setResponses([]);
		const auth = AuthStorage.inMemory();
		auth.setRuntimeApiKey(REVIEW_PROVIDER, "faux-key");
		registry = ModelRegistry.inMemory(auth);
		registry.registerProvider(REVIEW_PROVIDER, {
			baseUrl: faux.getModel().baseUrl,
			apiKey: "faux-key",
			api: faux.api,
			models: faux.models.map((model) => ({
				id: model.id,
				name: model.name,
				api: model.api,
				reasoning: model.reasoning,
				input: model.input,
				cost: model.cost,
				contextWindow: model.contextWindow,
				maxTokens: model.maxTokens,
				baseUrl: model.baseUrl,
			})),
		});
		seen = [];
	});

	afterEach(() => {
		faux.unregister();
	});

	function routing(oneModel = false): Routing {
		const decider = `${REVIEW_PROVIDER}/decider`;
		const worker = `${REVIEW_PROVIDER}/worker`;
		return {
			policy: {
				tiers: { decider, strong: oneModel ? decider : worker, fast: oneModel ? decider : worker },
				suitability: DEFAULT_SUITABILITY,
				deciderShare: 0.15,
			},
			version: "abc123def456",
			priceWarnings: [],
			defaultModel: worker,
			unset: [],
			auto: [],
			oneModel,
			// The plan includes the router here: these cases are about what the
			// Decider does when it is consulted, not about who may consult it.
			routerWithoutPlan: false,
			ignoredTiers: false,
			registry,
			replaceDecider: async () => undefined,
		};
	}

	function answer(...replies: AssistantMessage[]): void {
		faux.setResponses(
			replies.map(
				(reply): FauxResponseFactory =>
					(context) => {
						seen.push(context);
						return reply;
					},
			),
		);
	}

	const verified = task({
		status: "verified",
		pullRequest: { number: 9, url: "https://github.com/acme/lib/pull/9" },
	});

	it("reviews a verified task: its summary, a call on every changed file, and what needs a person", async () => {
		answer(
			priced(
				JSON.stringify({
					summary: "Adds repeat and tests it.",
					changes: [
						{ path: "src/strings.js", major: true, reason: "new public function" },
						{ path: "test/strings.test.js", major: false, reason: "tests" },
					],
					needs_you: ["Confirm the name repeat."],
				}),
				0.02,
			),
		);
		const budget = new DeciderBudget(1);

		const outcome = await new QueueReviewer({ routing: routing(), budget }).reviewTask({
			task: verified,
			request: "Add string helpers.",
			changes: [
				{ path: "src/strings.js", status: "modified" },
				{ path: "test/strings.test.js", status: "modified" },
			],
			diff: "+export function repeat() {}",
		});

		expect(outcome).toEqual({
			review: {
				summary: "Adds repeat and tests it.",
				changes: [
					{ path: "src/strings.js", major: true, reason: "new public function" },
					{ path: "test/strings.test.js", major: false, reason: "tests" },
				],
				needsYou: ["Confirm the name repeat."],
			},
			decider: `${REVIEW_PROVIDER}/decider`,
			costUsd: 0.02,
			tokens: { input: expect.any(Number), output: expect.any(Number), cacheRead: 0, cacheWrite: 0 },
		});
		expect(outcome.tokens?.input).toBeGreaterThan(0);
		expect(budget.spentUsd).toBeCloseTo(0.02);
		expect(seen[0]?.systemPrompt).toBe(TASK_REVIEW_SYSTEM_PROMPT);
		const request = text(seen[0] as Context);
		expect(request).toContain("<request>\\nAdd string helpers.\\n</request>");
		expect(request).toContain('The task, t0001 \\"Add repeat\\"');
		expect(request).toContain("- src/strings.js (modified)");
		expect(request).toContain("<diff>\\n+export function repeat() {}\\n</diff>");
		expect(request).not.toContain("The other tasks planned");
	});

	it("shows a review a long request whole, cutting only past 200,000 characters", () => {
		const request = Array.from(
			{ length: 6 },
			(_, index) => `${index + 1}. Part ${index + 1}: ${"an exact behaviour to check. ".repeat(90).trim()}`,
		).join("\n");
		expect(request.length).toBeGreaterThan(14_000);

		expect(buildTaskReviewRequest({ task: verified, request, changes: [], diff: "" })).toContain(
			`<request>\n${request}\n</request>`,
		);
		expect(buildRunReviewRequest({ requests: [request], tasks: [] })).toContain(`<request>\n${request}\n</request>`);
		expect(buildTaskReviewRequest({ task: verified, request: "x".repeat(250_000), changes: [], diff: "" })).toContain(
			`<request>\n${"x".repeat(199_997)}...\n</request>`,
		);
	});

	it("tells a task's review what the other tasks planned from the request cover", async () => {
		answer(priced(JSON.stringify({ summary: "Adds repeat.", changes: [], needs_you: [] }), 0.01));

		await new QueueReviewer({ routing: routing(), budget: new DeciderBudget(undefined) }).reviewTask({
			task: verified,
			request: "Add string helpers.",
			plannedWith: [task({ id: "t0002", title: "Add pad", doneCriteria: ["pad pads", "pad is tested"] })],
			changes: [],
			diff: "",
		});

		expect(seen[0]?.systemPrompt).toContain("the parts they cover are theirs");
		expect(text(seen[0] as Context)).toContain(
			'The other tasks planned from this request, which cover the rest of it:\\n- t0002 \\"Add pad\\", done when: pad pads; pad is tested',
		);
	});

	it("reviews a finished run against its requests", async () => {
		answer(priced(JSON.stringify({ summary: "The run added repeat.", needs_you: [] }), 0.01));

		const outcome = await new QueueReviewer({ routing: routing(), budget: new DeciderBudget(undefined) }).reviewRun({
			requests: ["Add string helpers."],
			tasks: [{ task: verified, changes: [{ path: "src/strings.js", status: "modified" }], diff: "+repeat" }],
		});

		expect(outcome).toMatchObject({ review: { summary: "The run added repeat.", needsYou: [] }, costUsd: 0.01 });
		expect(seen[0]?.systemPrompt).toBe(RUN_REVIEW_SYSTEM_PROMPT);
		const request = text(seen[0] as Context);
		expect(request).toContain("Task t0001: Add repeat");
		expect(request).toContain("State: verified, pull request https://github.com/acme/lib/pull/9");
		expect(request).toContain("Changed files: src/strings.js");
		expect(request).not.toContain("Already under Needs you");
	});

	it("shows a run's review what each task's review already listed", async () => {
		answer(priced(JSON.stringify({ summary: "The run added repeat.", needs_you: [] }), 0.01));

		await new QueueReviewer({ routing: routing(), budget: new DeciderBudget(undefined) }).reviewRun({
			requests: ["Add string helpers."],
			tasks: [{ task: verified, changes: [], diff: "", needsYou: ["Confirm the name repeat."] }],
		});

		expect(text(seen[0] as Context)).toContain(
			"Already under Needs you, from the task reviews. Do not repeat these:\\n- t0001: Confirm the name repeat.",
		);
	});

	it("skips a review when every tier is one model or the budget is used up, and says why an answer was not used", async () => {
		const spent = new DeciderBudget(0.01);
		spent.record(0.02, 1);
		const input = { requests: ["x"], tasks: [] };

		expect(await new QueueReviewer({ routing: routing(true), budget: spent }).reviewRun(input)).toEqual({
			costUsd: 0,
			skipped: "one_model",
		});
		expect(await new QueueReviewer({ routing: routing(), budget: spent }).reviewRun(input)).toEqual({
			decider: `${REVIEW_PROVIDER}/decider`,
			costUsd: 0,
			skipped: "budget",
		});
		answer(fauxAssistantMessage("It went well."), fauxAssistantMessage(JSON.stringify({ summary: "" })));
		expect(
			await new QueueReviewer({ routing: routing(), budget: new DeciderBudget(undefined) }).reviewRun(input),
		).toMatchObject({
			costUsd: 0,
			skipped: "failed",
			note: 'its answer failed the check twice: "summary" must be 1 to 1500 characters.',
		});
	});
});
