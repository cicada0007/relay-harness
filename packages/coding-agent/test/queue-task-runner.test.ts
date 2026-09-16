/**
 * The queue's task runner driving real headless sessions against the faux provider, through the supervisor engine.
 *
 * A faux model cannot mark a goal complete, and a session keeps working toward an active goal, so these tasks carry
 * small turn budgets: each attempt ends when its turns are used up, and the supervisor verifies what it did (D-33).
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type AssistantMessage,
	type FauxProviderRegistration,
	type FauxResponseFactory,
	fauxAssistantMessage,
	fauxToolCall,
	registerFauxProvider,
} from "@relay/ai";
import { QueueStore, RunEventLog, type RunRequest, runSupervisor, type Task, type TaskRunner } from "@relay/supervisor";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ToolDefinition } from "../src/core/extensions/types.js";
import { IN_FLIGHT_TOOL_RESULT } from "../src/core/in-flight-tools.js";
import {
	AttemptSpend,
	buildAttemptPrompt,
	QUEUE_EVENT_CUSTOM_TYPE,
	QueueTaskRunner,
} from "../src/core/queue/task-runner.js";
import { VIABILITY_SYSTEM_PROMPT } from "../src/core/queue/unstick.js";
import { SessionManager } from "../src/core/session-manager.js";
import { readTurnCheckpoint } from "../src/core/turn-checkpoint.js";

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function pricedMessage(text: string, costUsd: number): AssistantMessage {
	const message = fauxAssistantMessage(text);
	return { ...message, usage: { ...message.usage, cost: { ...message.usage.cost, total: costUsd } } };
}

function replies(count: number, prefix = "working"): AssistantMessage[] {
	return Array.from({ length: count }, (_, index) => fauxAssistantMessage(`${prefix} ${index}`));
}

describe("QueueTaskRunner driving real headless sessions", () => {
	let root: string;
	let repo: string;
	let agentDir: string;
	let stateDir: string;
	let worktreesDir: string;
	let faux: FauxProviderRegistration;
	let store: QueueStore;

	beforeEach(async () => {
		root = mkdtempSync(join(tmpdir(), "queue-runner-"));
		repo = join(root, "repo");
		agentDir = join(root, "agent");
		stateDir = join(root, "state");
		worktreesDir = join(root, "worktrees");
		execFileSync("git", ["init", "-q", "-b", "main", repo]);
		git(repo, "config", "user.name", "Test");
		git(repo, "config", "user.email", "test@example.com");
		git(repo, "config", "commit.gpgsign", "false");
		writeFileSync(join(repo, "README.md"), "base\n");
		git(repo, "add", "README.md");
		git(repo, "commit", "-q", "-m", "base");

		faux = registerFauxProvider();
		const model = faux.getModel();
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(
			join(agentDir, "models.json"),
			JSON.stringify({
				providers: {
					[model.provider]: {
						baseUrl: model.baseUrl,
						api: faux.api,
						apiKey: "faux-key",
						models: [{ id: model.id }],
					},
				},
			}),
		);
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ retry: { enabled: false } }));
		store = await QueueStore.init(stateDir, {
			repo: { owner: "local", name: "repo", path: repo },
			baseBranch: "main",
		});
	});

	afterEach(() => {
		faux.unregister();
		rmSync(root, { recursive: true, force: true, maxRetries: 40, retryDelay: 50 });
	});

	// Scripted replies without tool calls read as idle turns (D-39), so stuck detection is on only in the tests about it.
	function createRunner(customTools?: ToolDefinition[], detectStuck = false): QueueTaskRunner {
		const model = faux.getModel();
		return new QueueTaskRunner({
			agentDir,
			sessionDir: join(stateDir, "sessions"),
			model: `${model.provider}/${model.id}`,
			limits: { gateRetries: 1 },
			detectStuck,
			...(customTools ? { customTools } : {}),
		});
	}

	/** Plain replies for the session, and `verdict` for each viability question, which it counts. */
	function scriptStuckSession(verdict: string): { questions: string[] } {
		const questions: string[] = [];
		const respond: FauxResponseFactory = (context) => {
			if (context.systemPrompt !== VIABILITY_SYSTEM_PROMPT) {
				return fauxAssistantMessage("I am still thinking about how to start.");
			}
			questions.push(JSON.stringify(context.messages));
			return fauxAssistantMessage(verdict);
		};
		faux.setResponses(Array.from({ length: 16 }, () => respond));
		return { questions };
	}

	const commands = (gates: string[]) => ({ initialize: [], maintenance: [], gates });

	function sessionFiles(): string[] {
		return readdirSync(join(stateDir, "sessions"), { recursive: true, encoding: "utf8" }).filter((path) =>
			path.endsWith(".jsonl"),
		);
	}

	it("works a task as the goal of a session in its worktree, stops at the turn budget, and verifies it", async () => {
		const model = faux.getModel();
		faux.setResponses([fauxAssistantMessage("The repository is healthy; nothing to change."), ...replies(4)]);
		const { task } = await store.addTask({
			title: "Confirm the repository is healthy",
			brief: "Confirm the repository is healthy",
			budgets: { turns: 2 },
		});
		const inner = createRunner();
		// D-34: a task must change something to be verified, so the session leaves a note behind.
		const runner: TaskRunner = {
			async run(request) {
				writeFileSync(join(request.cwd, "health.txt"), "healthy\n");
				return inner.run(request);
			},
		};

		expect(await inner.preflight(repo)).toBe(`${model.provider}/${model.id}`);
		const summary = await runSupervisor({ repo, store, runner, commands: commands(["true"]), worktreesDir });

		const [saved] = (await store.read()).tasks;
		expect(summary, saved?.lastFailure).toMatchObject({ verified: 1, parked: 0 });
		expect(saved?.history[0]?.turns).toBe(2);
		const transcript = readFileSync(saved?.sessionFile ?? "", "utf8");
		expect(transcript).toContain("Confirm the repository is healthy");
		expect(transcript).toContain(join(worktreesDir, task.id));
		expect(transcript).toContain("The repository is healthy");
		expect(transcript).toMatch(/thread_goal_state|goal_context/u);
	});

	it("resumes the same session on the second attempt, told why the first was not accepted", async () => {
		faux.setResponses(replies(12));
		await store.addTask({ title: "Create marker.txt", brief: "Create marker.txt", budgets: { turns: 2 } });
		const inner = createRunner();
		const requests: RunRequest[] = [];
		const runner: TaskRunner = {
			async run(request) {
				requests.push(request);
				writeFileSync(join(request.cwd, request.attempt === 2 ? "marker.txt" : "notes.txt"), "created\n");
				return inner.run(request);
			},
		};

		const summary = await runSupervisor({
			repo,
			store,
			runner,
			commands: commands(["test -f marker.txt || (echo marker.txt is missing; exit 4)"]),
			worktreesDir,
		});

		const [saved] = (await store.read()).tasks;
		expect(summary, saved?.lastFailure).toMatchObject({ verified: 1, retried: 1 });
		expect(requests).toHaveLength(2);
		expect(requests[1]?.task.sessionFile).toBe(saved?.sessionFile);
		expect(requests[1]?.retry?.failure).toContain("marker.txt is missing");
		expect(sessionFiles()).toHaveLength(1);
		const transcript = readFileSync(saved?.sessionFile ?? "", "utf8");
		expect(transcript).toContain("Attempt 2 of 2");
		expect(transcript).toContain("marker.txt is missing");
		expect(git(repo, "show", `${saved?.branch}:marker.txt`)).toBe("created");
	});

	it("stops a session at the end of the turn in which BLOCKED.md appears, and the task is parked with it", async () => {
		faux.setResponses(replies(10));
		await store.addTask({ title: "Cannot be done", brief: "Cannot be done", budgets: { turns: 8 } });
		const inner = createRunner();
		const runner: TaskRunner = {
			async run(request) {
				return inner.run({
					...request,
					onSessionFile: async (file) => {
						// Written once the session exists, as the session itself would write it.
						writeFileSync(join(request.cwd, "BLOCKED.md"), "# Blocked\n\nThe service cannot be reached.\n");
						await request.onSessionFile?.(file);
					},
				});
			},
		};

		const summary = await runSupervisor({ repo, store, runner, commands: commands(["true"]), worktreesDir });

		const [saved] = (await store.read()).tasks;
		expect(summary, saved?.lastFailure).toMatchObject({ parked: 1, retried: 0 });
		expect(saved?.history.map((entry) => [entry.outcome, entry.turns])).toEqual([["blocked", 1]]);
		expect(saved?.parkedReason).toContain("The agent reported it is blocked: The service cannot be reached.");
	});

	it("counts a failed model call as a failed attempt", async () => {
		faux.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "upstream exploded" }),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "upstream exploded" }),
		]);
		await store.addTask({ title: "Anything", brief: "Anything" });

		const summary = await runSupervisor({
			repo,
			store,
			runner: createRunner(),
			commands: commands(["true"]),
			worktreesDir,
		});

		expect(summary.parked).toBe(1);
		const [saved] = (await store.read()).tasks;
		expect(saved?.history.map((entry) => entry.outcome)).toEqual(["error", "error"]);
		expect(saved?.lastFailure).toContain("upstream exploded");
	});

	it("puts a task back without spending its attempt, and stops the run, at the provider's usage limit", async () => {
		// Retries on, as in a real run: a limit that lifts in 30 days is not waited for, so this does not hang.
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ retry: { enabled: true, baseDelayMs: 1 } }));
		const retryAt = Date.now() + 30 * 24 * 60 * 60 * 1000;
		const message = "You have hit your ChatGPT usage limit (free plan).";
		const limited: AssistantMessage = {
			...fauxAssistantMessage("", { stopReason: "error", errorMessage: message }),
			diagnostics: [{ type: "provider_stream_failure", timestamp: Date.now(), details: { kind: "quota", retryAt } }],
		};
		faux.setResponses([limited, fauxAssistantMessage("never reached")]);
		await store.addTask({ title: "First", brief: "First" });
		await store.addTask({ title: "Second", brief: "Second" });
		const events = new RunEventLog(join(root, "run"), "r1");

		const summary = await runSupervisor({
			repo,
			store,
			runner: createRunner(),
			commands: commands(["true"]),
			worktreesDir,
			events,
		});

		expect(summary).toMatchObject({
			verified: 0,
			parked: 0,
			interrupted: 1,
			stopReason: "provider_limit",
			providerLimit: { message, retryAt },
		});
		expect(faux.state.callCount).toBe(1);
		const [first, second] = (await store.read()).tasks;
		expect(first).toMatchObject({ status: "queued", attempts: 0 });
		expect(first?.history.map((entry) => entry.outcome)).toEqual(["interrupted"]);
		expect(second).toMatchObject({ status: "queued", attempts: 0, history: [] });
		const requeued = readFileSync(events.file, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as { type: string; reason?: string })
			.filter((event) => event.type === "task.requeued");
		expect(requeued).toEqual([expect.objectContaining({ reason: `the model provider's usage limit: ${message}` })]);
	});

	it("runs its sessions at the standard service tier, whatever /fast made the default", async () => {
		writeFileSync(
			join(agentDir, "settings.json"),
			JSON.stringify({ retry: { enabled: false }, defaultServiceTier: "priority" }),
		);
		faux.setResponses([fauxAssistantMessage("Nothing to change."), ...replies(2)]);
		await store.addTask({ title: "Anything", brief: "Anything", budgets: { turns: 1 } });

		await runSupervisor({ repo, store, runner: createRunner(), commands: commands(["true"]), worktreesDir });

		const [saved] = (await store.read()).tasks;
		const tiers = readFileSync(saved?.sessionFile ?? "", "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as { type: string; serviceTier?: string })
			.filter((entry) => entry.type === "service_tier_change")
			.map((entry) => entry.serviceTier);
		expect(tiers).toEqual(["default"]);
	});

	it("stops an attempt that reaches the task's spend budget and records what it spent", async () => {
		faux.setResponses([pricedMessage("Working on it.", 0.6), pricedMessage("Still working.", 0.6)]);
		await store.addTask({ title: "Spend too much", brief: "Spend too much", budgets: { usd: 0.5 } });

		const summary = await runSupervisor({
			repo,
			store,
			runner: createRunner(),
			commands: commands(["true"]),
			worktreesDir,
		});

		expect(summary.parked).toBe(1);
		expect(summary.costUsd).toBeCloseTo(1.2);
		const [saved] = (await store.read()).tasks;
		expect(saved?.lastFailure).toContain("reaching its limit of $0.50 per attempt");
		expect(saved?.history[0]?.costUsd).toBeCloseTo(0.6);
	});

	it("records queue state changes in the task's session as relay.queue entries", async () => {
		faux.setResponses(replies(4, "done"));
		await store.addTask({ title: "Leave a trail", brief: "Leave a trail", budgets: { turns: 1 } });
		const inner = createRunner();
		const runner: TaskRunner = {
			async run(request) {
				writeFileSync(join(request.cwd, "trail.txt"), "here\n");
				return inner.run(request);
			},
		};

		await runSupervisor({
			repo,
			store,
			runner,
			commands: commands(["true"]),
			worktreesDir,
			onTaskEvent: (task, event) => inner.recordTaskEvent(task, event),
		});

		const [saved] = (await store.read()).tasks;
		const entries = readFileSync(saved?.sessionFile ?? "", "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as { type: string; customType?: string; data?: { type?: string } });
		const queueEvents = entries.filter(
			(entry) => entry.type === "custom" && entry.customType === QUEUE_EVENT_CUSTOM_TYPE,
		);
		expect(saved?.status, saved?.lastFailure).toBe("verified");
		expect(queueEvents.map((entry) => entry.data?.type)).toContain("task.verified");
	});

	it("writes each tool call to the session before it runs, and a checkpoint after every turn (D-18)", async () => {
		const sessions = join(stateDir, "sessions");
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("look_for_call", {}, { id: "call-before-run" })], {
				stopReason: "toolUse",
			}),
			...replies(4),
		]);
		const { task } = await store.addTask({ title: "Look first", brief: "Look first", budgets: { turns: 2 } });
		const events = new RunEventLog(join(root, "run"), "r1");
		// While it runs, the tool looks for its own call in the session files, and leaves what it found in the worktree.
		const lookForCall: ToolDefinition = {
			name: "look_for_call",
			label: "Look for call",
			description: "Records which session files already hold this tool call.",
			parameters: Type.Object({}),
			execute: async (toolCallId) => {
				const found = readdirSync(sessions, { recursive: true, encoding: "utf8" })
					.map((path) => join(sessions, path))
					.filter((path) => path.endsWith(".jsonl") && readFileSync(path, "utf8").includes(toolCallId));
				writeFileSync(join(worktreesDir, task.id, "seen.txt"), `${found.join("\n")}\n`);
				return { content: [{ type: "text", text: `found ${found.length}` }], details: {} };
			},
		};

		const summary = await runSupervisor({
			repo,
			store,
			runner: createRunner([lookForCall]),
			commands: commands(["true"]),
			worktreesDir,
			events,
		});

		const [saved] = (await store.read()).tasks;
		expect(summary, saved?.lastFailure).toMatchObject({ verified: 1 });
		// The tool found its own call in the session file while it ran.
		expect(git(repo, "show", `${task.branch}:seen.txt`)).toContain(saved?.sessionFile ?? "no session file");
		expect(readTurnCheckpoint(saved?.sessionFile ?? "")).toMatchObject({ version: 1, attempt: 1, turns: 2 });
		const progress = readFileSync(events.file, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as { type: string; turn?: number; toolCalls?: number; changed?: boolean })
			.filter((event) => event.type === "attempt.progress");
		expect(progress.map((event) => [event.turn, event.toolCalls, event.changed])).toEqual([
			[1, 1, true],
			[2, 0, false],
		]);
	});

	it("resumes an attempt a stopped run cut short, with its budgets carried and the call left running closed (D-40)", async () => {
		const stop = new AbortController();
		// The run is stopped while the third model call streams, so it has used two or three of its eight turns.
		faux.setResponses([
			...replies(2),
			() => {
				stop.abort();
				return fauxAssistantMessage("stopping");
			},
			...replies(12, "resumed"),
		]);
		await store.addTask({ title: "Create marker.txt", brief: "Create marker.txt", budgets: { turns: 8 } });
		const inner = createRunner();
		const runner: TaskRunner = {
			async run(request) {
				writeFileSync(join(request.cwd, "marker.txt"), "created\n");
				return inner.run(request);
			},
		};

		const first = await runSupervisor({
			repo,
			store,
			runner,
			commands: commands(["true"]),
			worktreesDir,
			signal: stop.signal,
		});
		expect(first.interrupted).toBe(1);
		const [stopped] = (await store.read()).tasks;
		const carried = readTurnCheckpoint(stopped?.sessionFile ?? "");
		expect(carried?.attempt).toBe(1);
		// As if the run had died while this call ran: its message reached the session file, and its result never did.
		SessionManager.open(stopped?.sessionFile ?? "", join(stateDir, "sessions")).appendMessage(
			fauxAssistantMessage([fauxToolCall("bash", { command: "echo lost" }, { id: "call-lost" })], {
				stopReason: "toolUse",
			}),
		);

		const second = await runSupervisor({ repo, store, runner, commands: commands(["true"]), worktreesDir });

		const [saved] = (await store.read()).tasks;
		expect(second, saved?.lastFailure).toMatchObject({ verified: 1 });
		expect(saved?.attempts).toBe(1);
		expect(saved?.history.map((entry) => entry.outcome)).toEqual(["interrupted", "verified"]);
		expect(saved?.history.reduce((total, entry) => total + (entry.turns ?? 0), 0)).toBe(8);
		const transcript = readFileSync(saved?.sessionFile ?? "", "utf8");
		expect(transcript).toContain(`stopped part-way through attempt 1 of 2, after ${carried?.turns} of its 8 turns`);
		expect(transcript).toContain("One tool call was still running when it stopped");
		expect(transcript).toContain(IN_FLIGHT_TOOL_RESULT);
	});

	it("parks a task whose stuck session its own model judges cannot be finished (D-43)", async () => {
		const { questions } = scriptStuckSession(
			'{"viable": false, "reason": "The service it needs can never be reached.", "next_step": ""}',
		);
		await store.addTask({ title: "Fetch the greeting", brief: "Fetch the greeting", budgets: { turns: 10 } });

		const summary = await runSupervisor({
			repo,
			store,
			runner: createRunner(undefined, true),
			commands: commands(["true"]),
			worktreesDir,
		});

		const [saved] = (await store.read()).tasks;
		expect(summary, saved?.lastFailure).toMatchObject({ parked: 1, retried: 0 });
		expect(saved?.history.map((entry) => [entry.outcome, entry.turns])).toEqual([["stuck", 3]]);
		expect(saved?.parkedReason).toBe(
			"The agent was stuck and its model judged that the task cannot be finished: The service it needs can never be reached. (attempt 1 of 2)",
		);
		expect(questions).toHaveLength(1);
		expect(questions[0]).toContain("3 turns in a row without a tool call");
	});

	it("gives a stuck session its model thinks can finish one fresh start, and parks the task if it is stuck again (D-43)", async () => {
		const { questions } = scriptStuckSession(
			'{"viable": true, "reason": "It keeps restating its plan.", "next_step": "Write marker.txt and run the tests."}',
		);
		await store.addTask({ title: "Create marker.txt", brief: "Create marker.txt", budgets: { turns: 20 } });

		const summary = await runSupervisor({
			repo,
			store,
			runner: createRunner(undefined, true),
			commands: commands(["true"]),
			worktreesDir,
		});

		const [saved] = (await store.read()).tasks;
		expect(summary, saved?.lastFailure).toMatchObject({ parked: 1, retried: 0 });
		expect(questions).toHaveLength(1);
		expect(saved?.history.map((entry) => [entry.outcome, entry.turns])).toEqual([["stuck", 6]]);
		expect(saved?.parkedReason).toBe(
			"The agent was still stuck after a fresh start: 3 turns in a row without a tool call. (attempt 1 of 2)",
		);
		expect(sessionFiles()).toHaveLength(2);
		const fresh = readFileSync(saved?.sessionFile ?? "", "utf8");
		expect(fresh).toContain("An earlier session of this attempt got stuck (3 turns in a row without a tool call)");
		expect(fresh).toContain("Suggested next step: Write marker.txt and run the tests.");
		expect(readTurnCheckpoint(saved?.sessionFile ?? "")).toMatchObject({ attempt: 1, turns: 6, handoffs: 1 });
	});
});

describe("the attempt prompt", () => {
	const task: Task = {
		id: "t0001",
		slug: "fix-login",
		title: "Fix login",
		brief: "Fix login\n\nThe login form rejects valid emails.",
		source: { kind: "text" },
		priority: "normal",
		seq: 1,
		status: "running",
		attempts: 1,
		maxAttempts: 2,
		branch: "relay/fix-login",
		budgets: { turns: 80 },
		history: [],
		createdAt: 0,
		updatedAt: 0,
	};
	const request: RunRequest = {
		task,
		cwd: "/work/t0001",
		attempt: 2,
		gates: ["npm test", "npm run lint"],
		retry: {
			failure: "Gate `npm test` exited 1 in a clean checkout of commit abc.",
			failingCommand: "npm test",
			changedFiles: ["src/login.ts"],
		},
		signal: new AbortController().signal,
	};

	it("gives a second attempt the failure, the failing command and the files changed so far", () => {
		const prompt = buildAttemptPrompt(request, true);

		expect(prompt).toContain("Attempt 2 of 2 for this task.");
		expect(prompt).toContain("<failure>\nGate `npm test` exited 1 in a clean checkout of commit abc.\n</failure>");
		expect(prompt).toContain("Change only what `npm test` needs to pass.");
		expect(prompt).toContain("- src/login.ts");
		expect(prompt).toContain("- `npm test`\n- `npm run lint`");
	});

	it("tells a resumed attempt that the run stopped, what was left running, and how the worktree moved", () => {
		const prompt = buildAttemptPrompt(request, true, {
			turns: 12,
			closedToolCalls: 2,
			drift: "HEAD moved from aaaaaaaaaaaa to bbbbbbbbbbbb after the last completed turn.",
		});

		expect(prompt).toContain(
			"The run working this queue stopped part-way through attempt 2 of 2, after 12 of its 80 turns. This session continues that attempt.",
		);
		expect(prompt).toContain("2 tool calls were still running when it stopped");
		expect(prompt).toContain("HEAD moved from aaaaaaaaaaaa to bbbbbbbbbbbb");
		expect(prompt).not.toContain("Attempt 2 of 2 for this task.");
		expect(prompt).toContain("<failure>");
	});

	it("gives a first attempt the task, the worktree and the gates, with no failure", () => {
		const prompt = buildAttemptPrompt({ ...request, attempt: 1, retry: undefined }, false);

		expect(prompt).toContain("<task>\nFix login\n\nThe login form rejects valid emails.\n</task>");
		expect(prompt).toContain("Work only in /work/t0001. It is an isolated git worktree on branch relay/fix-login.");
		expect(prompt).not.toContain("<failure>");
	});
});

describe("AttemptSpend", () => {
	it("counts usage a subagent adds to the launching message after it ended, once per message", () => {
		const spend = new AttemptSpend();
		const launcher = pricedMessage("launch", 0.25);
		spend.add(launcher);
		spend.add(pricedMessage("other", 0.5));
		spend.add(launcher);

		launcher.usage.cost.total += 1;

		expect(spend.costUsd).toBeCloseTo(1.75);
	});

	it("ignores a cost that is not a number", () => {
		const spend = new AttemptSpend();
		spend.add(pricedMessage("nan", Number.NaN));
		spend.add(pricedMessage("ok", 0.1));

		expect(spend.costUsd).toBeCloseTo(0.1);
	});
});
