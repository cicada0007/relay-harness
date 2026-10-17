/**
 * The queue's task runner driving real headless sessions against the faux provider, through the supervisor engine.
 *
 * A faux model cannot mark a goal complete, and a session keeps working toward an active goal, so these tasks carry
 * small turn budgets: each attempt ends when its turns are used up, and the supervisor verifies what it did (D-33).
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type AssistantMessage,
	type FauxProviderRegistration,
	type FauxResponseFactory,
	fauxAssistantMessage,
	fauxToolCall,
	registerFauxProvider,
	type Usage,
} from "@relay/ai";
import {
	type AttemptProgress,
	addTokens,
	NO_TOKENS,
	pauseQueueNow,
	QueueStore,
	queueDirFor,
	RunEventLog,
	type RunRequest,
	readControl,
	resolveRepoIdentity,
	resumeQueueWork,
	runSupervisor,
	sendControl,
	type Task,
	type TaskRunner,
	type TokenBuckets,
	writePlanRecord,
} from "@relay/supervisor";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runQueueCommand, supervisorHome } from "../src/cli/queue-command.js";
import { ENV_AGENT_DIR } from "../src/config.js";
import type { ToolDefinition } from "../src/core/extensions/types.js";
import { IN_FLIGHT_TOOL_RESULT } from "../src/core/in-flight-tools.js";
import {
	AttemptSpend,
	buildAttemptPrompt,
	buildHandoffPrompt,
	type HandoffNote,
	QUEUE_EVENT_CUSTOM_TYPE,
	QueueTaskRunner,
} from "../src/core/queue/task-runner.js";
import { VIABILITY_SYSTEM_PROMPT } from "../src/core/queue/unstick.js";
import { SessionManager } from "../src/core/session-manager.js";
import { readTurnCheckpoint, writeTurnCheckpoint } from "../src/core/turn-checkpoint.js";

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function pricedMessage(text: string, costUsd: number): AssistantMessage {
	const message = fauxAssistantMessage(text);
	return { ...message, usage: { ...message.usage, cost: { ...message.usage.cost, total: costUsd } } };
}

function countedMessage(text: string, tokens: TokenBuckets): AssistantMessage {
	const message = fauxAssistantMessage(text);
	return { ...message, usage: { ...message.usage, ...tokens } };
}

/** What a session file's assistant messages used, by bucket: what its attempt's tokens must come to (DASH-07). */
function sessionTokens(sessionFile: string): TokenBuckets {
	let total: TokenBuckets = { ...NO_TOKENS };
	for (const line of readFileSync(sessionFile, "utf8").trim().split("\n")) {
		const entry = JSON.parse(line) as { type: string; message?: { role: string; usage?: Usage } };
		const usage = entry.type === "message" && entry.message?.role === "assistant" ? entry.message.usage : undefined;
		if (usage) {
			total = addTokens(total, {
				input: usage.input,
				output: usage.output,
				cacheRead: usage.cacheRead,
				cacheWrite: usage.cacheWrite,
			});
		}
	}
	return total;
}

function replies(count: number, prefix = "working"): AssistantMessage[] {
	return Array.from({ length: count }, (_, index) => fauxAssistantMessage(`${prefix} ${index}`));
}

/** Replies that take as long as a short model call, so a command read after one turn lands before the next ends. */
function slowReplies(messages: AssistantMessage[], delayMs = 150): FauxResponseFactory[] {
	return messages.map((message) => async () => {
		await new Promise((resolve) => setTimeout(resolve, delayMs));
		return message;
	});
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
		leaveTerminal?.();
		leaveTerminal = undefined;
		faux.unregister();
		rmSync(root, { recursive: true, force: true, maxRetries: 40, retryDelay: 50 });
	});

	/** Undoes `terminalQueue` after the test. */
	let leaveTerminal: (() => void) | undefined;

	/**
	 * The queue `relay queue` opens for this repository, under this test's agent directory, so a test can pause and
	 * resume it as a person does from the terminal. A live run is working it: this process stands in for that run.
	 */
	async function terminalQueue(): Promise<{ dir: string; queue: QueueStore }> {
		const previousAgentDir = process.env[ENV_AGENT_DIR];
		process.env[ENV_AGENT_DIR] = agentDir;
		const quiet = vi.spyOn(console, "log").mockImplementation(() => {});
		leaveTerminal = () => {
			quiet.mockRestore();
			if (previousAgentDir === undefined) delete process.env[ENV_AGENT_DIR];
			else process.env[ENV_AGENT_DIR] = previousAgentDir;
		};
		const identity = await resolveRepoIdentity(repo);
		const dir = queueDirFor(supervisorHome(), identity);
		const queue = await QueueStore.init(dir, { repo: identity, baseBranch: "main" });
		writeFileSync(join(dir, "supervisor.pid"), `${process.pid}\n`);
		return { dir, queue };
	}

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

	/** A runner that follows the queue's control channel, from before the test sends anything. */
	function controlledRunner(extra: { ceilings?: () => { turns?: number; usd?: number } } = {}): QueueTaskRunner {
		const model = faux.getModel();
		return new QueueTaskRunner({
			agentDir,
			sessionDir: join(stateDir, "sessions"),
			model: `${model.provider}/${model.id}`,
			limits: { gateRetries: 1 },
			detectStuck: false,
			controlDir: stateDir,
			controlSince: 0,
			...extra,
		});
	}

	/** Leaves a file in the worktree, so the attempt has something to verify, then runs `inner`. */
	function leavingNote(inner: TaskRunner): TaskRunner & { requests: RunRequest[] } {
		const requests: RunRequest[] = [];
		return {
			requests,
			async run(request) {
				requests.push(request);
				writeFileSync(join(request.cwd, `${request.task.id}.txt`), "note\n");
				return inner.run(request);
			},
		};
	}

	function loggedEvents(events: RunEventLog): Array<{ type: string; taskId?: string; [key: string]: unknown }> {
		return readFileSync(events.file, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as { type: string; taskId?: string });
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

	it("shows a planned task's session the whole request it was planned from, once across its attempts", async () => {
		faux.setResponses(replies(12));
		const request = [
			"1. Create marker.txt holding exactly `ready`.",
			"2. Create notes.txt listing what changed.",
		].join("\n");
		await writePlanRecord(stateDir, {
			id: "plan-20261015T100000Z-abcd",
			createdAt: 0,
			prompt: request,
			decider: "faux/decider",
			costUsd: 0,
			calls: 1,
			taskIds: ["t0001"],
		});
		await store.addTask({
			title: "Create marker.txt",
			brief: "Create marker.txt, part 1.",
			planId: "plan-20261015T100000Z-abcd",
			budgets: { turns: 2 },
		});
		const inner = createRunner();
		const runner: TaskRunner = {
			async run(sent) {
				writeFileSync(join(sent.cwd, sent.attempt === 2 ? "marker.txt" : "notes.txt"), "ready\n");
				return inner.run(sent);
			},
		};

		const summary = await runSupervisor({
			repo,
			store,
			runner,
			commands: commands(["test -f marker.txt"]),
			worktreesDir,
		});

		const [saved] = (await store.read()).tasks;
		expect(summary, saved?.lastFailure).toMatchObject({ verified: 1, retried: 1 });
		const transcript = readFileSync(saved?.sessionFile ?? "", "utf8");
		expect(transcript).toContain(JSON.stringify(`<request>\n${request}\n</request>`).slice(1, -1));
		expect(transcript).toContain("Attempt 2 of 2");
		expect(transcript.split("This task is one part of the request below.")).toHaveLength(2);
	});

	it("stops a session at the end of the turn in which BLOCKED.md appears, and parks the task when its retry is blocked too", async () => {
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
		// D-74: the first report gets the second attempt, which is told what BLOCKED.md is for; the second parks it.
		expect(summary, saved?.lastFailure).toMatchObject({ parked: 1, retried: 1 });
		expect(saved?.history.map((entry) => [entry.outcome, entry.turns])).toEqual([
			["blocked", 1],
			["blocked", 1],
		]);
		expect(saved?.parkedReason).toContain("The agent reported it is blocked: The service cannot be reached.");
		expect(readFileSync(saved?.sessionFile ?? "", "utf8")).toContain(
			"Your BLOCKED.md was taken out of the branch, and this attempt is your second look.",
		);
	});

	it("fails an attempt pinned to a model that cannot run before any model call, never on another model", async () => {
		const savedKey = process.env.MISTRAL_API_KEY;
		delete process.env.MISTRAL_API_KEY;
		try {
			faux.setResponses(replies(4));
			await store.addTask({ title: "Anything", brief: "Anything" });
			const runner = new QueueTaskRunner({
				agentDir,
				sessionDir: join(stateDir, "sessions"),
				model: "mistral/devstral-medium-latest",
				limits: { gateRetries: 1 },
				detectStuck: false,
			});
			const refusal = "No model with credentials for mistral/devstral-medium-latest";
			await expect(runner.preflight(repo)).rejects.toThrow(refusal);

			const summary = await runSupervisor({
				repo,
				store,
				runner: leavingNote(runner),
				commands: commands(["true"]),
				worktreesDir,
			});

			expect(summary.verified).toBe(0);
			const [saved] = (await store.read()).tasks;
			expect(saved?.lastFailure).toContain(refusal);
			expect(faux.getPendingResponseCount()).toBe(4);
		} finally {
			if (savedKey !== undefined) process.env.MISTRAL_API_KEY = savedKey;
		}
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

	it("steers a person's message into the session, and keeps a command for another task until that task runs", async () => {
		faux.setResponses(replies(6));
		await store.addTask({ title: "First", brief: "First", budgets: { turns: 1 } });
		await store.addTask({ title: "Second", brief: "Second", budgets: { turns: 1 } });
		await sendControl(stateDir, { action: "message", taskId: "t0002", text: "Use the v2 API." });
		await sendControl(stateDir, { action: "message", taskId: "t0001", text: "Keep it small." });
		const events = new RunEventLog(join(root, "run"), "r1");
		const runner = leavingNote(controlledRunner());

		const summary = await runSupervisor({ repo, store, runner, commands: commands(["true"]), worktreesDir, events });

		const [first, second] = (await store.read()).tasks;
		expect(summary, first?.lastFailure).toMatchObject({ verified: 2 });
		expect(readFileSync(first?.sessionFile ?? "", "utf8")).toContain(
			"A person watching the run says: Keep it small.",
		);
		const secondTranscript = readFileSync(second?.sessionFile ?? "", "utf8");
		expect(secondTranscript).toContain("A person watching the run says: Use the v2 API.");
		expect(secondTranscript).not.toContain("Keep it small.");
		const applied = loggedEvents(events).filter((event) => event.type === "control.applied");
		expect(applied.map((event) => [event.taskId, event.action, event.text, event.attempt])).toEqual([
			["t0001", "message", "Keep it small.", 1],
			["t0002", "message", "Use the v2 API.", 1],
		]);
	});

	it("steers a message sent mid-attempt into the running session", async () => {
		faux.setResponses([
			async () => {
				await sendControl(stateDir, { action: "message", taskId: "t0001", text: "Also update the changelog." });
				return fauxAssistantMessage("first turn");
			},
			...slowReplies(replies(6)),
		]);
		await store.addTask({ title: "Steer me", brief: "Steer me", budgets: { turns: 3 } });
		const events = new RunEventLog(join(root, "run"), "r1");

		const summary = await runSupervisor({
			repo,
			store,
			runner: leavingNote(controlledRunner()),
			commands: commands(["true"]),
			worktreesDir,
			events,
		});

		const [saved] = (await store.read()).tasks;
		expect(summary, saved?.lastFailure).toMatchObject({ verified: 1 });
		expect(saved?.history[0]?.turns).toBe(3);
		expect(readFileSync(saved?.sessionFile ?? "", "utf8")).toContain(
			"A person watching the run says: Also update the changelog.",
		);
		expect(loggedEvents(events).filter((event) => event.type === "control.applied")).toEqual([
			expect.objectContaining({ action: "message", text: "Also update the changelog.", taskId: "t0001" }),
		]);
	});

	it("raises a live attempt's turn budget, even as the old one runs out", async () => {
		faux.setResponses([
			async () => {
				await sendControl(stateDir, { action: "budget", taskId: "t0001", turns: 3 });
				return fauxAssistantMessage("first turn");
			},
			...replies(8),
		]);
		await store.addTask({ title: "Needs more turns", brief: "Needs more turns", budgets: { turns: 1 } });
		const events = new RunEventLog(join(root, "run"), "r1");
		const runner = leavingNote(controlledRunner());

		const summary = await runSupervisor({ repo, store, runner, commands: commands(["true"]), worktreesDir, events });

		const [saved] = (await store.read()).tasks;
		expect(summary, saved?.lastFailure).toMatchObject({ verified: 1 });
		expect(saved?.history.map((entry) => [entry.outcome, entry.turns, entry.budget])).toEqual([
			["verified", 3, "turns"],
		]);
		expect(runner.requests[0]?.task.budgets).toEqual({ turns: 3 });
		// Read as the last turn of the old budget ends, the raise is settled before that budget is checked, so the
		// session is never stopped and told to carry on: it just goes on (DASH-10 reads the channel in step with turns).
		expect(readFileSync(saved?.sessionFile ?? "", "utf8")).not.toContain("A person raised");
		expect(loggedEvents(events).find((event) => event.type === "control.applied")).toMatchObject({
			action: "budget",
			turns: 3,
			taskId: "t0001",
		});
	});

	it("stops an attempt whose spend budget a person lowered below what it has spent", async () => {
		faux.setResponses([
			async () => {
				await sendControl(stateDir, { action: "budget", taskId: "t0001", usd: 0.3 });
				return pricedMessage("Working on it.", 0.4);
			},
			...slowReplies(Array.from({ length: 12 }, () => pricedMessage("Still working.", 0.4))),
		]);
		await store.addTask({ title: "Spend less", brief: "Spend less", budgets: { turns: 6, usd: 5 } });

		const summary = await runSupervisor({
			repo,
			store,
			runner: leavingNote(controlledRunner()),
			commands: commands(["true"]),
			worktreesDir,
		});

		// The command changes the live attempt only; the next attempt runs on the task's own $5.
		const [saved] = (await store.read()).tasks;
		expect(summary, saved?.lastFailure).toMatchObject({ retried: 1, verified: 1 });
		expect(saved?.history[0]).toMatchObject({ outcome: "error", budget: "spend" });
		expect(saved?.history[0]?.detail).toContain("reaching its limit of $0.30 per attempt");
		expect(saved?.history[0]?.turns).toBeLessThanOrEqual(2);
		expect(saved?.budgets).toEqual({ turns: 6, usd: 5 });
	});

	it("cancels a live attempt at a person's request, and the task is taken off the queue", async () => {
		faux.setResponses([
			fauxAssistantMessage("first turn"),
			async () => {
				await sendControl(stateDir, { action: "cancel", taskId: "t0001", note: "Wrong approach." });
				return fauxAssistantMessage("second turn");
			},
			...slowReplies(replies(10)),
		]);
		const { task } = await store.addTask({ title: "Cancel me", brief: "Cancel me", budgets: { turns: 10 } });
		const events = new RunEventLog(join(root, "run"), "r1");
		const runner = leavingNote(controlledRunner());

		const summary = await runSupervisor({ repo, store, runner, commands: commands(["true"]), worktreesDir, events });

		const [saved] = (await store.read()).tasks;
		expect(summary).toMatchObject({ cancelled: 1, parked: 0, verified: 0 });
		expect(saved).toMatchObject({ status: "removed", removedReason: "cancelled by a person: Wrong approach." });
		expect(saved?.history.map((entry) => entry.outcome)).toEqual(["interrupted"]);
		expect(saved?.history[0]?.turns).toBeGreaterThanOrEqual(2);
		expect(saved?.history[0]?.turns).toBeLessThanOrEqual(3);
		expect(readFileSync(join(worktreesDir, task.id, `${task.id}.txt`), "utf8")).toBe("note\n");
		const types = loggedEvents(events).map((event) => event.type);
		expect(types).toContain("control.applied");
		expect(types.at(-1)).toBe("task.cancelled");
	});

	it("cancels before the first model call when the command was sent before the session started", async () => {
		faux.setResponses(replies(4));
		await store.addTask({ title: "Never mind", brief: "Never mind", budgets: { turns: 3 } });
		await sendControl(stateDir, { action: "cancel", taskId: "t0001" });

		const summary = await runSupervisor({
			repo,
			store,
			runner: leavingNote(controlledRunner()),
			commands: commands(["true"]),
			worktreesDir,
		});

		expect(summary).toMatchObject({ cancelled: 1 });
		expect(faux.state.callCount).toBe(0);
		const [saved] = (await store.read()).tasks;
		expect(saved).toMatchObject({ status: "removed", removedReason: "cancelled by a person" });
		expect(saved?.history[0]).toMatchObject({ outcome: "interrupted", turns: 0 });
	});

	/**
	 * A tool the scripted model calls in one turn: it does `during` while the turn is under way, takes a moment as a real
	 * tool would, and leaves `file` in the worktree once it has finished.
	 */
	function stepTool(name: string, file: string, during: () => Promise<void> = async () => {}): ToolDefinition {
		return {
			name,
			label: name,
			description: `Does one step of the task and writes ${file}.`,
			parameters: Type.Object({}),
			execute: async () => {
				await during();
				await new Promise((resolve) => setTimeout(resolve, 100));
				const [worktree] = readdirSync(worktreesDir);
				writeFileSync(join(worktreesDir, worktree ?? "", file), "done\n");
				return { content: [{ type: "text", text: `wrote ${file}` }], details: {} };
			},
		};
	}

	function toolTurn(name: string, id: string): AssistantMessage {
		return fauxAssistantMessage([fauxToolCall(name, {}, { id })], { stopReason: "toolUse" });
	}

	it("lets an attempt whose last turn is under way when a pause arrives finish and be verified (DASH-10)", async () => {
		// The pause lands while the model is writing its final answer, a turn with no tool: that turn may be its last, so
		// the attempt is not sent back to be resumed with nothing left to do. The queue is paused all the same, so the run
		// stops before the next task.
		const { task } = await store.addTask({ title: "Nearly done", brief: "Nearly done", budgets: { turns: 4 } });
		writeFileSync(join(stateDir, "supervisor.pid"), `${process.pid}\n`);
		faux.setResponses([
			async () => {
				await pauseQueueNow(store, "lunch");
				return fauxAssistantMessage("all done");
			},
			...replies(6, "more"),
		]);
		const model = faux.getModel();
		const runner = new QueueTaskRunner({
			agentDir,
			sessionDir: join(stateDir, "sessions"),
			model: `${model.provider}/${model.id}`,
			limits: { gateRetries: 1 },
			detectStuck: false,
			controlDir: stateDir,
			controlSince: 0,
		});

		const result = await runSupervisor({
			repo,
			store,
			runner: leavingNote(runner),
			commands: commands(["true"]),
			worktreesDir,
		});

		expect(result.verified).toBe(1);
		expect(result.paused ?? 0).toBe(0);
		const [done] = (await store.read()).tasks;
		expect(done?.id).toBe(task.id);
		expect(done?.status).toBe("verified");
		expect(done?.history.some((entry) => entry.detail?.startsWith("paused by a person"))).toBe(false);
	});

	it("drains with relay queue pause: the running attempt is sent nothing, finishes and is verified (DASH-10)", async () => {
		const { dir, queue } = await terminalQueue();
		faux.setResponses([
			// `relay queue pause` is typed while this turn's tool runs: a drain, as the queue page's Drain, Pause all and a
			// remote `queue.pause` are. The queue pauses, and nothing goes on the control channel.
			toolTurn("drained_step", "call-drained"),
			// So the turns after it run as they would have: the tool after the drain runs too.
			...slowReplies([toolTurn("after_drain", "call-after")]),
			...replies(6, "finishing"),
		]);
		const { task } = await queue.addTask({ title: "Finish me", brief: "Finish me", budgets: { turns: 3 } });
		await queue.addTask({ title: "Waiting", brief: "Waiting" });
		const drainedStep = stepTool("drained_step", "step.txt", async () => {
			expect(await runQueueCommand(["pause", "lunch"], repo)).toBe(0);
		});
		const afterDrain = stepTool("after_drain", "after-drain.txt");
		const model = faux.getModel();
		const events = new RunEventLog(join(root, "run"), "r1");

		const summary = await runSupervisor({
			repo,
			store: queue,
			runner: new QueueTaskRunner({
				agentDir,
				sessionDir: join(stateDir, "sessions"),
				model: `${model.provider}/${model.id}`,
				limits: { gateRetries: 1 },
				detectStuck: false,
				controlDir: dir,
				controlSince: 0,
				customTools: [drainedStep, afterDrain],
			}),
			commands: commands(["true"]),
			worktreesDir,
			events,
		});

		// The attempt ran to its end and was verified; then the run found the queue paused and took no new task.
		const [done, waiting] = (await queue.read()).tasks;
		expect(summary, done?.lastFailure).toMatchObject({ verified: 1, interrupted: 0, stopReason: "paused" });
		expect(summary.paused).toBeUndefined();
		expect(done?.id).toBe(task.id);
		expect(done?.history.map((entry) => [entry.outcome, entry.turns])).toEqual([["verified", 3]]);
		expect(git(repo, "show", `${done?.branch}:after-drain.txt`)).toBe("done");
		expect(waiting?.status).toBe("queued");
		expect((await queue.read()).paused?.reason).toBe("lunch");
		// Nothing was sent to the attempt, and nothing paused it.
		expect(await readControl(dir)).toEqual([]);
		expect(
			loggedEvents(events).some((event) => event.type === "control.applied" || event.type === "task.paused"),
		).toBe(false);
	});

	it("pauses a live attempt at the end of its turn, keeps its session, and the next run resumes it (DASH-10)", async () => {
		faux.setResponses([
			fauxAssistantMessage("first turn"),
			// The queue is paused now while this turn's tool runs, as the run page's Pause and `relay queue pause --now` do:
			// pauseQueueNow sends the attempt a pause because a run is working it.
			toolTurn("paused_step", "call-paused"),
			// Taken as the pause stops the session: its tool must never run.
			...slowReplies([toolTurn("after_pause", "call-after")]),
			...replies(8, "resumed"),
		]);
		const { task } = await store.addTask({ title: "Pause me", brief: "Pause me", budgets: { turns: 4 } });
		// A live run: this process stands in for the one the CLI would have locked the queue with.
		writeFileSync(join(stateDir, "supervisor.pid"), `${process.pid}\n`);
		const pausedStep = stepTool("paused_step", "step.txt", async () => {
			const { commands: sent } = await pauseQueueNow(store, "lunch");
			expect(sent.map((command) => [command.action, command.taskId])).toEqual([["pause", task.id]]);
		});
		const afterPause = stepTool("after_pause", "after-pause.txt");
		const model = faux.getModel();
		const runnerAt = (since: number) =>
			new QueueTaskRunner({
				agentDir,
				sessionDir: join(stateDir, "sessions"),
				model: `${model.provider}/${model.id}`,
				limits: { gateRetries: 1 },
				detectStuck: false,
				controlDir: stateDir,
				controlSince: since,
				customTools: [pausedStep, afterPause],
			});
		const events = new RunEventLog(join(root, "run"), "r1");

		const first = await runSupervisor({
			repo,
			store,
			runner: runnerAt(0),
			commands: commands(["true"]),
			worktreesDir,
			events,
		});

		// The attempt went back to the queue without spending itself, and the run stopped at the paused queue.
		expect(first).toMatchObject({ paused: 1, interrupted: 1, verified: 0, parked: 0, stopReason: "paused" });
		const [paused] = (await store.read()).tasks;
		expect(paused).toMatchObject({ status: "queued", attempts: 0 });
		expect(paused?.history.map((entry) => [entry.outcome, entry.turns, entry.detail])).toEqual([
			["interrupted", 2, "paused by a person: lunch"],
		]);
		// Not mid-turn: the turn it was paused in finished its tool, and the turn after never ran one.
		const worktree = join(worktreesDir, task.id);
		expect(readFileSync(join(worktree, "step.txt"), "utf8")).toBe("done\n");
		expect(existsSync(join(worktree, "after-pause.txt"))).toBe(false);
		// Not mid-checkpoint: the checkpoint of the turn it stopped at was on disk before the task went back.
		const sessionFile = paused?.sessionFile ?? "";
		expect(readTurnCheckpoint(sessionFile)).toMatchObject({ attempt: 1, turns: 2 });
		const logged = loggedEvents(events);
		expect(logged.find((event) => event.type === "control.applied")).toMatchObject({
			action: "pause",
			turn: 2,
			reason: "lunch",
			taskId: task.id,
		});
		expect(logged.filter((event) => event.type === "task.paused")).toEqual([
			expect.objectContaining({ attempt: 1, turns: 2, reason: "lunch" }),
		]);

		// Resumed, with no run working the queue: nothing is sent, and the next run picks the attempt up.
		expect(await resumeQueueWork(store)).toEqual({ resumed: true, commands: [] });
		rmSync(join(stateDir, "supervisor.pid"));
		const second = await runSupervisor({
			repo,
			store,
			runner: leavingNote(runnerAt(Date.now())),
			commands: commands(["true"]),
			worktreesDir,
		});

		const [resumed] = (await store.read()).tasks;
		expect(second, resumed?.lastFailure).toMatchObject({ verified: 1 });
		// The same attempt, in the same session, with the two turns before the pause counted against its four.
		expect(resumed?.attempts).toBe(1);
		expect(resumed?.sessionFile).toBe(sessionFile);
		expect(sessionFiles()).toHaveLength(1);
		expect(resumed?.history.map((entry) => [entry.outcome, entry.attempt, entry.turns])).toEqual([
			["interrupted", 1, 2],
			["verified", 1, 2],
		]);
		expect(readFileSync(sessionFile, "utf8")).toContain(
			"stopped part-way through attempt 1 of 2, after 2 of its 4 turns. This session continues that attempt.",
		);
	});

	it("pauses now with relay queue pause --now: the attempt stops at its turn's end, and the next run resumes it (DASH-10)", async () => {
		const { dir, queue } = await terminalQueue();
		faux.setResponses([
			// `relay queue pause --now` is typed while this turn's tool runs.
			toolTurn("paused_step", "call-paused"),
			...slowReplies([toolTurn("after_pause", "call-after")]),
			...replies(8, "resumed"),
		]);
		const { task } = await queue.addTask({ title: "Pause me", brief: "Pause me", budgets: { turns: 4 } });
		const pausedStep = stepTool("paused_step", "step.txt", async () => {
			expect(await runQueueCommand(["pause", "--now", "lunch"], repo)).toBe(0);
		});
		const afterPause = stepTool("after_pause", "after-pause.txt");
		const model = faux.getModel();
		const runnerAt = (since: number) =>
			new QueueTaskRunner({
				agentDir,
				sessionDir: join(stateDir, "sessions"),
				model: `${model.provider}/${model.id}`,
				limits: { gateRetries: 1 },
				detectStuck: false,
				controlDir: dir,
				controlSince: since,
				customTools: [pausedStep, afterPause],
			});

		const first = await runSupervisor({
			repo,
			store: queue,
			runner: runnerAt(0),
			commands: commands(["true"]),
			worktreesDir,
		});

		expect(first).toMatchObject({ paused: 1, interrupted: 1, verified: 0, stopReason: "paused" });
		const [paused] = (await queue.read()).tasks;
		expect(paused).toMatchObject({ status: "queued", attempts: 0 });
		expect(paused?.history.map((entry) => [entry.outcome, entry.turns, entry.detail])).toEqual([
			["interrupted", 1, "paused by a person: lunch"],
		]);
		// At the end of the turn: its tool finished, and the next turn's never ran.
		expect(readFileSync(join(worktreesDir, task.id, "step.txt"), "utf8")).toBe("done\n");
		expect(existsSync(join(worktreesDir, task.id, "after-pause.txt"))).toBe(false);

		// The run is gone; `relay queue resume` sends nothing, and the next run resumes the same session.
		rmSync(join(dir, "supervisor.pid"));
		expect(await runQueueCommand(["resume"], repo)).toBe(0);
		expect((await readControl(dir)).map((command) => command.action)).toEqual(["pause"]);
		const second = await runSupervisor({
			repo,
			store: queue,
			runner: leavingNote(runnerAt(Date.now())),
			commands: commands(["true"]),
			worktreesDir,
		});
		const [resumed] = (await queue.read()).tasks;
		expect(second, resumed?.lastFailure).toMatchObject({ verified: 1 });
		expect(resumed?.attempts).toBe(1);
		expect(resumed?.sessionFile).toBe(paused?.sessionFile);
		expect(readFileSync(resumed?.sessionFile ?? "", "utf8")).toContain(
			"stopped part-way through attempt 1 of 2, after 1 of its 4 turns. This session continues that attempt.",
		);
	});

	it("stops an attempt paused while it was being prepared before its session makes a call (DASH-10)", async () => {
		faux.setResponses([toolTurn("never_step", "call-never"), ...replies(4)]);
		const { task } = await store.addTask({ title: "Paused early", brief: "Paused early", budgets: { turns: 3 } });
		writeFileSync(join(stateDir, "supervisor.pid"), `${process.pid}\n`);
		const neverStep = stepTool("never_step", "never.txt");
		const model = faux.getModel();
		const inner = new QueueTaskRunner({
			agentDir,
			sessionDir: join(stateDir, "sessions"),
			model: `${model.provider}/${model.id}`,
			limits: { gateRetries: 1 },
			detectStuck: false,
			controlDir: stateDir,
			controlSince: 0,
			customTools: [neverStep],
		});
		// The pause lands while the attempt is being prepared: the task is running, its session not yet started.
		const runner: TaskRunner = {
			async run(request) {
				await pauseQueueNow(store, "before it starts");
				return inner.run(request);
			},
		};
		const events = new RunEventLog(join(root, "run"), "r1");

		const summary = await runSupervisor({ repo, store, runner, commands: commands(["true"]), worktreesDir, events });

		expect(summary).toMatchObject({ paused: 1, interrupted: 1, verified: 0, stopReason: "paused" });
		const [saved] = (await store.read()).tasks;
		expect(saved).toMatchObject({ status: "queued", attempts: 0 });
		expect(saved?.history.map((entry) => [entry.outcome, entry.turns])).toEqual([["interrupted", 0]]);
		// No turn ran after the pause: the scripted first turn's tool never wrote its file.
		expect(existsSync(join(worktreesDir, task.id, "never.txt"))).toBe(false);
		expect(loggedEvents(events).find((event) => event.type === "control.applied")).toMatchObject({
			action: "pause",
			atStart: true,
			turn: 0,
			reason: "before it starts",
		});
	});

	it("goes on when a resume reaches the attempt before the turn it was paused in ends (DASH-10)", async () => {
		faux.setResponses([toolTurn("changed_mind", "call-changed"), ...slowReplies(replies(6))]);
		const { task } = await store.addTask({ title: "Keep going", brief: "Keep going", budgets: { turns: 3 } });
		writeFileSync(join(stateDir, "supervisor.pid"), `${process.pid}\n`);
		const changedMind = stepTool("changed_mind", "step.txt", async () => {
			await pauseQueueNow(store, "a moment");
			const { commands: sent } = await resumeQueueWork(store);
			expect(sent.map((command) => [command.action, command.taskId])).toEqual([["resume", task.id]]);
		});
		const model = faux.getModel();
		const events = new RunEventLog(join(root, "run"), "r1");

		const summary = await runSupervisor({
			repo,
			store,
			runner: new QueueTaskRunner({
				agentDir,
				sessionDir: join(stateDir, "sessions"),
				model: `${model.provider}/${model.id}`,
				limits: { gateRetries: 1 },
				detectStuck: false,
				controlDir: stateDir,
				controlSince: 0,
				customTools: [changedMind],
			}),
			commands: commands(["true"]),
			worktreesDir,
			events,
		});

		const [saved] = (await store.read()).tasks;
		expect(summary, saved?.lastFailure).toMatchObject({ verified: 1, stopReason: "drained" });
		expect(summary.paused).toBeUndefined();
		expect(saved?.history.map((entry) => [entry.outcome, entry.turns])).toEqual([["verified", 3]]);
		const applied = loggedEvents(events).filter((event) => event.type === "control.applied");
		expect(applied.map((event) => [event.action, event.cleared])).toEqual([["resume", true]]);
		expect(loggedEvents(events).some((event) => event.type === "task.paused")).toBe(false);
	});

	it("holds an attempt's budgets to the ceilings in force when it starts (D-56)", async () => {
		faux.setResponses(replies(8));
		await store.addTask({ title: "Big budget", brief: "Big budget", budgets: { turns: 6 } });
		const runner = leavingNote(controlledRunner({ ceilings: () => ({ turns: 2, usd: 1.5 }) }));

		const summary = await runSupervisor({ repo, store, runner, commands: commands(["true"]), worktreesDir });

		const [saved] = (await store.read()).tasks;
		expect(summary, saved?.lastFailure).toMatchObject({ verified: 1 });
		expect(saved?.history[0]?.turns).toBe(2);
		expect(runner.requests[0]?.task.budgets).toEqual({ turns: 2, usd: 1.5 });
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

	it("counts the attempt's tokens by bucket from its session's messages, on each turn's progress, its checkpoint and its record (DASH-07)", async () => {
		faux.setResponses(replies(6));
		await store.addTask({ title: "Create marker.txt", brief: "Create marker.txt", budgets: { turns: 3 } });
		const events = new RunEventLog(join(root, "run"), "r1");

		const summary = await runSupervisor({
			repo,
			store,
			runner: leavingNote(createRunner()),
			commands: commands(["true"]),
			worktreesDir,
			events,
		});

		const [saved] = (await store.read()).tasks;
		expect(summary, saved?.lastFailure).toMatchObject({ verified: 1 });
		const used = sessionTokens(saved?.sessionFile ?? "");
		// The faux provider counts tokens from the text, so every turn read and wrote some.
		expect(used.input + used.cacheRead + used.cacheWrite).toBeGreaterThan(0);
		expect(used.output).toBeGreaterThan(0);
		const logged = loggedEvents(events);
		const progress = logged.filter((event) => event.type === "attempt.progress").map((event) => event.tokens);
		expect(progress).toHaveLength(3);
		// Running totals: no bucket ever goes down, and the last turn's is the attempt's.
		for (let turn = 1; turn < progress.length; turn++) {
			const before = progress[turn - 1] as TokenBuckets;
			const after = progress[turn] as TokenBuckets;
			expect(after.input + after.output + after.cacheRead + after.cacheWrite).toBeGreaterThan(
				before.input + before.output + before.cacheRead + before.cacheWrite,
			);
		}
		expect(progress.at(-1)).toEqual(used);
		expect(logged.filter((event) => event.type === "attempt.finished").map((event) => event.tokens)).toEqual([used]);
		expect(saved?.history.map((entry) => entry.tokens)).toEqual([used]);
		expect(readTurnCheckpoint(saved?.sessionFile ?? "")?.tokens).toEqual(used);
	});

	it("carries a resumed attempt's tokens from its checkpoint, and leaves them unknown when the checkpoint has none (DASH-07)", async () => {
		faux.setResponses(replies(8));
		await store.addTask({ title: "Create marker.txt", brief: "Create marker.txt", budgets: { turns: 1 } });
		// One turn leaves a session and its checkpoint, as a run that stopped would.
		await runSupervisor({
			repo,
			store,
			runner: leavingNote(createRunner()),
			commands: commands(["true"]),
			worktreesDir,
		});
		const [first] = (await store.read()).tasks;
		const sessionFile = first?.sessionFile ?? "";
		const checkpoint = readTurnCheckpoint(sessionFile);
		if (!first || !checkpoint) throw new Error("The first run left no session or checkpoint.");
		const runner = createRunner();
		const resume = async (tokens: TokenBuckets | undefined) => {
			// The checkpoint as a stopped run left it: with the tokens given, or written before tokens were recorded.
			writeTurnCheckpoint(sessionFile, { ...checkpoint, tokens });
			const progress: AttemptProgress[] = [];
			let reported: TokenBuckets | undefined;
			const result = await runner.run({
				task: { ...first, budgets: { turns: 2 } },
				cwd: repo,
				attempt: 1,
				gates: ["true"],
				signal: new AbortController().signal,
				onProgress: (update) => progress.push(update),
				onCost: (_costUsd, used) => {
					reported = used;
				},
			});
			return { result, progress, reported: reported ?? { ...NO_TOKENS } };
		};

		const carried = { input: 1_000, output: 100, cacheRead: 5_000, cacheWrite: 200 };
		const known = await resume(carried);
		expect(known.result.resumed).toMatchObject({ turns: 1, tokens: carried });
		expect(known.progress.map((update) => update.turn)).toEqual([2]);
		// The turn after the resume counts on from the checkpoint; the run reports only its own.
		expect(known.progress[0]?.tokens).toEqual(addTokens(carried, known.reported));
		expect(known.reported.input + known.reported.cacheRead + known.reported.cacheWrite).toBeGreaterThan(0);
		expect(readTurnCheckpoint(sessionFile)?.tokens).toEqual(known.progress[0]?.tokens);

		const unknown = await resume(undefined);
		expect(unknown.result.resumed).toEqual({ turns: 1, costUsd: checkpoint.costUsd });
		expect(unknown.progress.map((update) => update.turn)).toEqual([2]);
		expect(unknown.progress[0]).not.toHaveProperty("tokens");
		// The run still says what it used itself, and the unknown carries on to the next checkpoint.
		expect(unknown.reported.input + unknown.reported.cacheRead + unknown.reported.cacheWrite).toBeGreaterThan(0);
		expect(readTurnCheckpoint(sessionFile)).not.toHaveProperty("tokens");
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

	const planRequest = [
		"1. The login form accepts every valid email, plus addresses.",
		"2. A rejected email shows exactly: `Enter a valid email address.`",
	].join("\n");
	const handoff: HandoffNote = {
		finding: { signal: "idle", turn: 3, detail: "3 turns in a row without a tool call" },
		answer: { viable: true, reason: "it can", nextStep: "Run the tests." },
		turns: 3,
		worktreeChanges: "(none)",
		recentTurns: [],
	};

	it("gives a planned task's first prompt and a handoff's the whole request before the task", () => {
		const first = { ...request, attempt: 1, retry: undefined, planRequest: `${planRequest}\n` };
		for (const prompt of [buildAttemptPrompt(first, false), buildHandoffPrompt(first, handoff)]) {
			const block = `This task is one part of the request below. Do only this task's part, and where the request states exact behaviour, wording, formats or examples for it, follow the request exactly.\n<request>\n${planRequest}\n</request>\n\n<task>\nFix login`;
			expect(prompt).toContain(block);
			expect(prompt.indexOf("<request>")).toBeLessThan(prompt.indexOf("<task>"));
		}
	});

	it("leaves the request out of a resumed prompt, of a task without a plan, and of a task whose brief is the request", () => {
		expect(buildAttemptPrompt({ ...request, planRequest }, true)).not.toContain("<request>");
		const unplanned = { ...request, attempt: 1, retry: undefined };
		expect(buildAttemptPrompt(unplanned, false)).not.toContain("<request>");
		expect(buildHandoffPrompt(unplanned, handoff)).not.toContain("<request>");
		expect(buildAttemptPrompt({ ...unplanned, planRequest: `  ${task.brief}\n` }, false)).not.toContain("<request>");
	});

	it("tells a first attempt that BLOCKED.md is for what is outside the repository", () => {
		const prompt = buildAttemptPrompt({ ...request, attempt: 1, retry: undefined }, false);

		expect(prompt).toContain("If something outside the repository blocks you, such as a missing credential");
		expect(prompt).toContain(
			"A conflict with the repository's own code or tests is part of the task, not a blocker.",
		);
	});

	it("gives the attempt after a blocked one the note and what BLOCKED.md is for, not a narrower brief (D-74)", () => {
		const blocked: RunRequest = {
			...request,
			retry: {
				failure: "The agent reported it is blocked: The request conflicts with test/login.test.ts.",
				changedFiles: [],
				blockedNoteRemoved: true,
			},
		};

		const prompt = buildAttemptPrompt(blocked, true);

		expect(prompt).toContain(
			"Attempt 1 reported it was blocked:\n<failure>\nThe agent reported it is blocked: The request conflicts with test/login.test.ts.\n</failure>",
		);
		expect(prompt).toContain("Your BLOCKED.md was taken out of the branch, and this attempt is your second look.");
		expect(prompt).toContain(
			"read the request again for the reading under which it and the existing tests both hold",
		);
		expect(prompt).not.toContain("Change only what");
		expect(prompt).not.toContain("the changes of a parked task");
		expect(buildAttemptPrompt({ ...blocked, passedOver: [{ id: "t0002", title: "Add b" }] }, true)).toContain(
			"or the changes of a parked task it was planned to build on.",
		);
	});

	it("tells a task that builds past a parked task of its plan that those changes are missing (D-74)", () => {
		const first = {
			...request,
			attempt: 1,
			retry: undefined,
			passedOver: [{ id: "t0002", title: "Add the parser" }],
		};
		const text =
			'This task was planned to build on task t0002 "Add the parser", which was parked without being finished. Its changes are not in your branch.';
		for (const prompt of [buildAttemptPrompt(first, false), buildHandoffPrompt(first, handoff)]) {
			expect(prompt).toContain(text);
			expect(prompt).toContain("If this task cannot be done without its changes, write BLOCKED.md");
		}
		expect(
			buildAttemptPrompt(
				{
					...first,
					passedOver: [
						{ id: "t0003", title: "Add c" },
						{ id: "t0002", title: "Add b" },
					],
				},
				false,
			),
		).toContain('planned to build on tasks t0003 "Add c" and t0002 "Add b", which were parked');
		expect(buildAttemptPrompt({ ...first, passedOver: undefined }, false)).not.toContain("planned to build on");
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

	it("counts tokens by bucket once per message, a subagent's added after the message ended included (DASH-07)", () => {
		const spend = new AttemptSpend();
		const launcher = countedMessage("launch", { input: 100, output: 20, cacheRead: 1_000, cacheWrite: 300 });
		spend.add(launcher);
		spend.add(countedMessage("other", { input: 5, output: 1, cacheRead: 0, cacheWrite: 0 }));
		spend.add(launcher);
		// A subagent's usage lands on the message that launched it (attributeChildUsage in agent-session.ts).
		launcher.usage.input += 40;
		launcher.usage.cacheWrite += 60;

		expect(spend.tokens).toEqual({ input: 145, output: 21, cacheRead: 1_000, cacheWrite: 360 });
		// A count that is not a number adds nothing.
		spend.add(countedMessage("bad", { input: Number.NaN, output: -3, cacheRead: 2, cacheWrite: 0 }));
		expect(spend.tokens).toEqual({ input: 145, output: 21, cacheRead: 1_002, cacheWrite: 360 });
	});
});
