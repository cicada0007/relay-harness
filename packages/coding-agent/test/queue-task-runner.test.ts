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
	fauxAssistantMessage,
	registerFauxProvider,
} from "@relay/ai";
import { QueueStore, type RunRequest, runSupervisor, type Task, type TaskRunner } from "@relay/supervisor";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	AttemptSpend,
	buildAttemptPrompt,
	QUEUE_EVENT_CUSTOM_TYPE,
	QueueTaskRunner,
} from "../src/core/queue/task-runner.js";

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

	function createRunner(): QueueTaskRunner {
		const model = faux.getModel();
		return new QueueTaskRunner({
			agentDir,
			sessionDir: join(stateDir, "sessions"),
			model: `${model.provider}/${model.id}`,
			limits: { gateRetries: 1 },
		});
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
