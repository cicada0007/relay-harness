/**
 * The request check (D-75): a claim of done is checked against the request by the task's own model, which can send the
 * work back. Against the faux provider, from a session whose goal is already complete, as a finished task's is.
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
import type { RunRequest, Task, TaskEvent } from "@relay/supervisor";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GOAL_STATE_CUSTOM_TYPE } from "../src/core/goals.js";
import {
	buildRequestCheckRequest,
	checkUnmet,
	describeTaskDiff,
	MAX_UNMET,
	REQUEST_CHECK_SYSTEM_PROMPT,
	requestSendBackText,
} from "../src/core/queue/request-check.js";
import { QueueTaskRunner } from "../src/core/queue/task-runner.js";
import { SessionManager } from "../src/core/session-manager.js";

const PROVIDER = "faux-request-check";
const WORKER = `${PROVIDER}/worker`;

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function priced(text: string, costUsd: number): AssistantMessage {
	const message = fauxAssistantMessage(text);
	return { ...message, usage: { ...message.usage, cost: { ...message.usage.cost, total: costUsd } } };
}

function task(overrides: Partial<Task> = {}): Task {
	return {
		id: "t0002",
		slug: "add-summary",
		title: "Add the summary line",
		brief: "Print a summary line after the build.",
		doneCriteria: ["The summary counts what was built"],
		source: { kind: "text" },
		priority: "normal",
		seq: 2,
		status: "running",
		attempts: 0,
		maxAttempts: 2,
		branch: "relay/add-summary",
		budgets: { turns: 6 },
		history: [],
		createdAt: 0,
		updatedAt: 0,
		...overrides,
	};
}

const REQUEST = [
	"1. Add `build --keep-going`.",
	"2. After the build, print `Built N, failed M, N not run` exactly.",
].join("\n");

function initRepo(dir: string): void {
	execFileSync("git", ["init", "-q", "-b", "main", dir]);
	git(dir, "config", "user.name", "Test");
	git(dir, "config", "user.email", "test@example.com");
	git(dir, "config", "commit.gpgsign", "false");
	writeFileSync(join(dir, "README.md"), "base\n");
	git(dir, "add", "README.md");
	git(dir, "commit", "-q", "-m", "base");
}

describe("the request check's parts", () => {
	let repo: string;

	beforeEach(() => {
		repo = mkdtempSync(join(tmpdir(), "request-check-diff-"));
		initRepo(repo);
	});

	afterEach(() => {
		rmSync(repo, { recursive: true, force: true });
	});

	it("reads the task's changes with new files, leaves out lock files, and leaves the index alone", async () => {
		writeFileSync(join(repo, "README.md"), "base\nchanged\n");
		mkdirSync(join(repo, "src"));
		writeFileSync(join(repo, "src", "summary.js"), "export const summary = 1;\n");
		writeFileSync(join(repo, "package-lock.json"), '{"lockfileVersion": 3}\n');
		const statusBefore = git(repo, "status", "--porcelain");

		const diff = await describeTaskDiff(repo, "main");

		expect(diff).toContain("+changed");
		expect(diff).toContain("src/summary.js");
		expect(diff).toContain("+export const summary = 1;");
		expect(diff).not.toContain("lockfileVersion");
		// The code comes first, then docs, then tests, so a diff cut short keeps the code.
		expect(diff.indexOf("src/summary.js")).toBeLessThan(diff.indexOf("README.md"));
		expect(git(repo, "status", "--porcelain")).toBe(statusBefore);
		expect(git(repo, "diff", "--cached", "--name-only")).toBe("");
	});

	it("puts tests after the code and the docs", async () => {
		mkdirSync(join(repo, "test"));
		writeFileSync(join(repo, "test", "a.test.js"), "test\n");
		writeFileSync(join(repo, "b.js"), "code\n");
		writeFileSync(join(repo, "README.md"), "base\ndocs\n");

		const diff = await describeTaskDiff(repo, "main");

		const order = ["b.js", "README.md", "test/a.test.js"].map((file) => diff.indexOf(`diff --git a/${file}`));
		expect(order.every((at) => at >= 0)).toBe(true);
		expect([...order].sort((x, y) => x - y)).toEqual(order);
	});

	it("cuts a long diff and says how much is left out", async () => {
		writeFileSync(join(repo, "big.txt"), "x".repeat(5_000));

		const diff = await describeTaskDiff(repo, "main", 1_000);

		expect(diff.length).toBeLessThan(1_200);
		expect(diff).toMatch(/\[\d+ more characters of the diff are left out\]$/u);
	});

	it("is empty when nothing changed", async () => {
		expect(await describeTaskDiff(repo, "main")).toBe("");
	});

	it("keeps the details an answer says are not met, and refuses one it cannot read", () => {
		const detail = (verdict: string, problem = "") => ({ requirement: " `N not run` ", verdict, problem });
		expect(checkUnmet({ details: [] })).toEqual({ ok: true, value: [] });
		expect(checkUnmet({ details: [detail("met"), detail("unsure"), detail("Not met", "It is missing.")] })).toEqual({
			ok: true,
			value: [{ requirement: "`N not run`", problem: "It is missing." }],
		});
		const many = Array.from({ length: MAX_UNMET + 3 }, () => detail("not met", "p"));
		const kept = checkUnmet({ details: many });
		expect(kept.ok && kept.value.length).toBe(MAX_UNMET);
		expect(checkUnmet({ unmet: [] }).ok).toBe(false);
		expect(checkUnmet({ details: [{ requirement: "x", verdict: "maybe" }] }).ok).toBe(false);
		expect(checkUnmet({ details: [detail("not met")] }).ok).toBe(false);
	});

	it("shows the request, the task, the plan's other tasks and the diff", () => {
		const text = buildRequestCheckRequest({
			request: REQUEST,
			task: task(),
			plannedWith: [{ id: "t0001", title: "Add keep-going", doneCriteria: ["--keep-going builds the rest"] }],
			diff: "diff --git a/src/build.js b/src/build.js",
		});

		expect(text).toContain(`The request:\n<request>\n${REQUEST}\n</request>`);
		expect(text).toContain('The task, t0002 "Add the summary line":\n<task>\nPrint a summary line after the build.');
		expect(text).toContain(
			'The other tasks planned from this request, which cover the rest of it:\n- t0001 "Add keep-going", done when: --keep-going builds the rest',
		);
		expect(text).toContain("<diff>\ndiff --git a/src/build.js b/src/build.js\n</diff>");
		expect(
			buildRequestCheckRequest({
				request: "Print a summary line after the build.",
				task: task({ doneCriteria: [] }),
				diff: "",
			}),
		).not.toContain("<task>");
	});

	it("sends the work back with the request's words and what to do with each", () => {
		const text = requestSendBackText([
			{ requirement: "`Built N, failed M, N not run`", problem: "The summary leaves out the not-run count." },
		]);

		expect(text).toContain('- "`Built N, failed M, N not run`": The summary leaves out the not-run count.');
		expect(text).toContain("Where they already meet it, change nothing for it.");
	});
});

describe("the request check in a task's session (D-75)", () => {
	let root: string;
	let repo: string;
	let agentDir: string;
	let sessions: string;
	let faux: FauxProviderRegistration;
	let events: TaskEvent[];
	let checksSeen: Context[];
	let workerSeen: Context[];
	let costs: number[];

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "request-check-"));
		repo = join(root, "repo");
		agentDir = join(root, "agent");
		sessions = join(root, "sessions");
		initRepo(repo);
		faux = registerFauxProvider({ provider: PROVIDER, models: [{ id: "worker" }] });
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(
			join(agentDir, "models.json"),
			JSON.stringify({
				providers: {
					[PROVIDER]: {
						baseUrl: faux.getModel().baseUrl,
						api: faux.api,
						apiKey: "faux-key",
						models: [{ id: "worker" }],
					},
				},
			}),
		);
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ retry: { enabled: false } }));
		events = [];
		checksSeen = [];
		workerSeen = [];
		costs = [];
	});

	afterEach(() => {
		faux.unregister();
		rmSync(root, { recursive: true, force: true, maxRetries: 40, retryDelay: 50 });
	});

	/** The worker's turns and the checks both run on the task's model; the check is told apart by its system prompt. */
	function script(check: (call: number) => AssistantMessage): void {
		faux.setResponses(
			Array.from(
				{ length: 30 },
				(): FauxResponseFactory => (context) => {
					if (context.systemPrompt === REQUEST_CHECK_SYSTEM_PROMPT) {
						checksSeen.push(context);
						return check(checksSeen.length);
					}
					workerSeen.push(context);
					return fauxAssistantMessage("Done: the summary is printed.");
				},
			),
		);
	}

	function runner(requestCheck?: boolean): QueueTaskRunner {
		return new QueueTaskRunner({
			agentDir,
			sessionDir: sessions,
			model: WORKER,
			detectStuck: false,
			limits: { gateRetries: 1 },
			...(requestCheck === undefined ? {} : { requestCheck }),
		});
	}

	function request(forTask: Task): RunRequest {
		return {
			task: forTask,
			cwd: repo,
			attempt: 1,
			gates: ["true"],
			base: "main",
			planRequest: REQUEST,
			plannedWith: [task({ id: "t0001", title: "Add keep-going", doneCriteria: ["--keep-going builds the rest"] })],
			signal: new AbortController().signal,
			onEvent: (event) => events.push(event),
			onCost: (costUsd) => costs.push(costUsd),
		};
	}

	/** A session whose goal is already complete, so it ends when the worker stops and the gates pass. */
	function finishedGoalSession(): string {
		const manager = SessionManager.create(repo, sessions);
		manager.appendCustomEntry(GOAL_STATE_CUSTOM_TYPE, {
			active: false,
			status: "complete",
			goalId: "goal-1",
			objective: "Add the summary line",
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

	const checkEvents = () =>
		events
			.filter((event) => event.type === "request.check")
			.map((event) => [(event.unmet as unknown[]).length, event.note ?? null]);

	it("sends a claim of done back with the details it misses, then lets the fixed work go on", async () => {
		writeFileSync(join(repo, "summary.js"), "console.log('Built ' + built + ', failed ' + failed);\n");
		script((call) =>
			priced(
				JSON.stringify({
					details: [
						{ requirement: "Add `build --keep-going`.", verdict: "met" },
						{
							requirement: "print `Built N, failed M, N not run` exactly",
							verdict: call === 1 ? "not met" : "met",
							problem: "The summary leaves out the not-run count.",
						},
					],
				}),
				0.02,
			),
		);

		const result = await runner().run(request(task({ sessionFile: finishedGoalSession() })));

		expect(result.error).toBeUndefined();
		expect(result.blocked).toBeUndefined();
		expect(checkEvents()).toEqual([
			[1, null],
			[0, null],
		]);
		expect(checksSeen).toHaveLength(2);
		const shown = JSON.stringify(checksSeen[0]?.messages);
		expect(shown).toContain("N not run");
		expect(shown).toContain("summary.js");
		expect(shown).toContain('t0001 \\"Add keep-going\\"');
		expect(
			workerSeen.some((context) =>
				JSON.stringify(context.messages).includes("a check of your changes against the request found details"),
			),
		).toBe(true);
		// The checks ran on the task's model, so they count toward the attempt's spend.
		expect(costs.reduce((sum, cost) => sum + cost, 0)).toBeCloseTo(0.04);
	});

	it("checks at most twice in an attempt", async () => {
		writeFileSync(join(repo, "summary.js"), "console.log('built');\n");
		script(() =>
			priced(
				JSON.stringify({ details: [{ requirement: "N not run", verdict: "not met", problem: "Missing." }] }),
				0,
			),
		);

		const result = await runner().run(request(task({ sessionFile: finishedGoalSession() })));

		expect(result.error).toBeUndefined();
		expect(checksSeen).toHaveLength(2);
		expect(checkEvents()).toEqual([
			[1, null],
			[1, null],
		]);
	});

	it("lets the work go on when the check's answer cannot be used", async () => {
		writeFileSync(join(repo, "summary.js"), "console.log('built');\n");
		script(() => fauxAssistantMessage("I think it is fine."));

		const result = await runner().run(request(task({ sessionFile: finishedGoalSession() })));

		expect(result.error).toBeUndefined();
		expect(checksSeen).toHaveLength(2);
		expect(checkEvents()).toEqual([[0, expect.stringContaining("its answer failed the check twice")]]);
		expect(workerSeen.some((context) => JSON.stringify(context.messages).includes("a check of your changes"))).toBe(
			false,
		);
	});

	it("does not check a task that changed nothing, or when it is turned off", async () => {
		script(() => priced(JSON.stringify({ details: [] }), 0));

		await runner().run(request(task({ sessionFile: finishedGoalSession() })));
		writeFileSync(join(repo, "summary.js"), "console.log('built');\n");
		await runner(false).run(request(task({ sessionFile: finishedGoalSession() })));

		expect(checksSeen).toHaveLength(0);
		expect(checkEvents()).toEqual([]);
	});
});
