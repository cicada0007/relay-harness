/**
 * Pricing v5, step 5 (D-118): a Free task on Relay's models stops at $0.50 with its work kept. The queue's runner drives
 * a real headless session through the Relay provider (D-117) to a stand-in gateway on 127.0.0.1 (its fake, which answers
 * Converse frames, here with tool calls), so nothing is paid and nothing leaves the machine.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RelayModelsError, setBedrockProviderModule } from "@relay/ai";
import { QueueStore, runSupervisor } from "@relay/supervisor";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { bedrockProviderModule } from "../../ai/src/bedrock-provider.js";
import { type FakeAnswer, type FakeGateway, startFakeGateway } from "../../ai/test/relay-gateway-fake.js";
import type { ToolDefinition } from "../src/core/extensions/types.js";
import { taskSpendWords } from "../src/core/plan-usage/words.js";
import { QueueTaskRunner } from "../src/core/queue/task-runner.js";
import { parsePlan, writePlanCache } from "../src/core/relay-account/plan.js";
import { saveRelayAccount } from "../src/core/relay-account/store.js";
import { gatewayRefusalOf, RELAY_TASK_LIMIT_HEADER } from "../src/core/relay-credits/gateway.js";
import {
	NO_TASK_LIMIT_USD,
	readTaskLimitSetting,
	taskLimitUsd,
	taskLimitWords,
} from "../src/core/relay-credits/limits.js";
import {
	higherLimit,
	limitStopFor,
	planTaskLimitUsd,
	relayTaskLimit,
	spendLimitStop,
} from "../src/core/relay-credits/task-limit.js";
import { relayTaskHeaders, relayTaskKey } from "../src/core/relay-models/registry.js";
import { taskViewFromRecords } from "../src/core/tasks/from-records.js";
import { statusMoneyWords } from "../src/modes/interactive/relay-spend-status.js";

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

describe("the gateway's refusals", () => {
	it("are D-117's RelayModelsError, found in a typed error, in diagnostics or in an error's words", () => {
		const typed = new RelayModelsError({ code: "task_limit", spent: 0.5, limit: 0.5 });
		expect(gatewayRefusalOf({ error: typed })).toBe(typed);
		const fromDiagnostics = gatewayRefusalOf({
			diagnostics: [
				{
					type: "provider_stream_failure",
					details: { providerErrorType: "relay:task_limit", relay: { spent: 0.5, limit: 0.5 } },
				},
			],
		});
		expect(fromDiagnostics?.code).toBe("task_limit");
		expect(fromDiagnostics?.details).toMatchObject({ spent: 0.5, limit: 0.5 });
		const fromWords = gatewayRefusalOf({
			errorMessage: '402 {"code":"out_of_credits","balance":0,"refillsOn":"Dec 17"}',
		});
		expect(fromWords?.code).toBe("out_of_credits");
		expect(fromWords?.details.refillsOn).toBe("Dec 17");
		expect(gatewayRefusalOf({ errorMessage: "500 Internal Server Error" })).toBeUndefined();
	});

	it("tell the gateway the plan's limit, or the task's own when lower, with two decimals", () => {
		expect(relayTaskHeaders({ id: "t1" }, 0.5)).toEqual({ "x-relay-task": "t1", [RELAY_TASK_LIMIT_HEADER]: "0.50" });
		expect(relayTaskHeaders({ id: "t1", limitUsd: () => 4 }, 0.5)[RELAY_TASK_LIMIT_HEADER]).toBe("0.50");
		expect(relayTaskHeaders({ id: "t1", limitUsd: () => 0.2 }, 0.5)[RELAY_TASK_LIMIT_HEADER]).toBe("0.20");
		expect(relayTaskHeaders({ id: "t1" })).toEqual({ "x-relay-task": "t1" });
	});

	it("count each try of a task apart: the first under the task's id, each later one under its own key (20 Nov 2026)", () => {
		expect(relayTaskKey("t0001")).toBe("t0001");
		expect(relayTaskKey("t0001", 1)).toBe("t0001");
		expect(relayTaskKey("t0001", 2)).toBe("t0001.try2");
		expect(relayTaskHeaders({ id: "t0001", attempt: 3 }, 0.5)).toEqual({
			"x-relay-task": "t0001.try3",
			[RELAY_TASK_LIMIT_HEADER]: "0.50",
		});
		// The gateway takes [A-Za-z0-9_.:-], at most 120: a key it would refuse goes as the id, never as nothing.
		expect(relayTaskKey("x".repeat(118), 2)).toBe("x".repeat(118));
	});

	it("limits only Relay's models: the plan's, or the task's own when lower", () => {
		expect(relayTaskLimit({ provider: "anthropic", taskBudget: undefined, plan: "free" })).toBeUndefined();
		expect(relayTaskLimit({ provider: "relay", taskBudget: undefined, plan: "free" })).toBe(0.5);
		expect(relayTaskLimit({ provider: "relay", taskBudget: 0.2, plan: "free" })).toBe(0.2);
		expect(relayTaskLimit({ provider: "relay", taskBudget: 4, plan: "free" })).toBe(0.5);
		expect(relayTaskLimit({ provider: "relay", taskBudget: undefined, plan: "pro" })).toBe(5);
		expect(relayTaskLimit({ provider: "relay", taskBudget: undefined, plan: "team" })).toBe(10);
		expect(relayTaskLimit({ provider: "relay", taskBudget: undefined, plan: "pro", setting: 12 })).toBe(12);
		// Free's $0.50 is not the person's to change.
		expect(relayTaskLimit({ provider: "relay", taskBudget: undefined, plan: "free", setting: 12 })).toBe(0.5);
		// 23 Nov 2026: "off" on a paid plan is no limit, sent as the gateway's ceiling; Free keeps $0.50.
		expect(relayTaskLimit({ provider: "relay", taskBudget: undefined, plan: "pro", setting: "off" })).toBe(
			NO_TASK_LIMIT_USD,
		);
		expect(relayTaskLimit({ provider: "relay", taskBudget: undefined, plan: "free", setting: "off" })).toBe(0.5);
	});

	it("a task given its own limit from its stop keeps it above the plan's, on a paid plan only (23 Nov 2026)", () => {
		expect(relayTaskLimit({ provider: "relay", taskBudget: undefined, plan: "pro", taskLimit: 10 })).toBe(10);
		expect(relayTaskLimit({ provider: "relay", taskBudget: 10, plan: "pro", taskLimit: 10, setting: 3 })).toBe(10);
		expect(
			relayTaskLimit({ provider: "relay", taskBudget: undefined, plan: "team", taskLimit: NO_TASK_LIMIT_USD }),
		).toBe(NO_TASK_LIMIT_USD);
		// A share of the task (a meta-harness arm's budget) still holds below it.
		expect(relayTaskLimit({ provider: "relay", taskBudget: 4, plan: "pro", taskLimit: 10 })).toBe(4);
		expect(relayTaskLimit({ provider: "relay", taskBudget: undefined, plan: "free", taskLimit: 10 })).toBe(0.5);
		// The gateway is told the task's own limit, not the plan's, once the person gave it one.
		expect(relayTaskHeaders({ id: "t0001", limitUsd: () => 10, ownLimit: true }, 5)).toEqual({
			"x-relay-task": "t0001",
			[RELAY_TASK_LIMIT_HEADER]: "10.00",
		});
		expect(relayTaskHeaders({ id: "t0001", limitUsd: () => NO_TASK_LIMIT_USD, ownLimit: true }, 5)).toEqual({
			"x-relay-task": "t0001",
			[RELAY_TASK_LIMIT_HEADER]: "10000.00",
		});
		expect(relayTaskHeaders({ id: "t0001", limitUsd: () => 10 }, 5)).toEqual({
			"x-relay-task": "t0001",
			[RELAY_TASK_LIMIT_HEADER]: "5.00",
		});
	});

	it("reads credits.taskLimitUsd as dollars or off, and says no limit as no limit", () => {
		expect(readTaskLimitSetting(7.5)).toBe(7.5);
		expect(readTaskLimitSetting("off")).toBe("off");
		expect(readTaskLimitSetting(" None ")).toBe("off");
		expect(readTaskLimitSetting(0)).toBeUndefined();
		expect(readTaskLimitSetting("lots")).toBeUndefined();
		expect(taskLimitUsd("pro", "off")).toBe(NO_TASK_LIMIT_USD);
		expect(taskLimitUsd("team", 5000)).toBe(100);
		expect(taskLimitWords(NO_TASK_LIMIT_USD)).toBe("no limit");
		expect(taskLimitWords(5)).toBe("$5.00");
		expect(taskSpendWords(1.8, 5)).toBe("$1.80 of $5 this task");
		expect(taskSpendWords(0.123, 0.5)).toBe("$0.12 of $0.50 this task");
		expect(taskSpendWords(12, NO_TASK_LIMIT_USD)).toBe("$12.00 this task, no limit");
		expect(higherLimit(NO_TASK_LIMIT_USD, "pro")).toBe(NO_TASK_LIMIT_USD);
	});

	it("reads the setting's off from the global settings for every call", () => {
		const dir = mkdtempSync(join(tmpdir(), "relay-limit-off-"));
		try {
			writeFileSync(join(dir, "settings.json"), JSON.stringify({ credits: { taskLimitUsd: "off" } }));
			saveRelayAccount(
				{
					server: "https://relayevals.example",
					producerId: "producer:test",
					token: "account-token",
					githubLogin: "someone",
					linkedAt: "2026-11-23",
				},
				join(dir, "relay-account", "account.json"),
			);
			const plan = parsePlan({ plan: "pro" });
			if (!plan) throw new Error("plan");
			writePlanCache(
				{
					server: "https://relayevals.example",
					producerId: "producer:test",
					fetchedAt: new Date().toISOString(),
					plan,
				},
				join(dir, "plan.json"),
			);
			expect(planTaskLimitUsd(dir, Date.now())).toBe(NO_TASK_LIMIT_USD);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("words the stop with what was spent, where the work is and how to go on", () => {
		const free = spendLimitStop({ taskId: "t0001", branch: "relay/t0001", spent: 0.5, limit: 0.5, plan: "free" });
		expect(free.cause).toBe(
			"It reached its $0.50 spend limit on Relay's models (Free) after $0.50. Nothing past the limit was charged, and its work is kept on relay/t0001. Go on for another $0.50, or run it on your own Claude or ChatGPT plan for nothing (relay agents connects one). Free stops each task at $0.50; Pro and Team can raise it or take it off.",
		);
		expect(free.next).toBe("relay retry t0001");
		expect(free.limit).toEqual({ usd: 0.5, adjustable: false });
		const pro = spendLimitStop({ taskId: "t0002", branch: "relay/t0002", spent: 5.1, limit: 5, plan: "pro" });
		// `relay retry --limit` gives this task its own limit (23 Nov 2026); `relay queue budget` could not (a task's own
		// budget above the plan's limit is never used on Relay's models).
		expect(pro.next).toBe("relay retry t0002 --limit 10.00");
		expect(pro.cause).toContain(
			"Go on with the same limit, raise this task's to $10.00, or take its limit off; or run it on your own Claude or ChatGPT plan",
		);
		expect(pro.limit).toEqual({ usd: 5, adjustable: true });
		expect(pro.next).not.toContain("queue budget");
	});
});

describe("a Free task on Relay's models", () => {
	let root: string;
	let repo: string;
	let agentDir: string;
	let stateDir: string;
	let worktreesDir: string;
	let gateway: FakeGateway;
	let store: QueueStore;
	const saved: Record<string, string | undefined> = {};

	beforeEach(async () => {
		root = mkdtempSync(join(tmpdir(), "relay-limit-"));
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
		mkdirSync(join(agentDir, "relay-account"), { recursive: true });
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ retry: { enabled: false } }));
		// Signed in, on Free (no plan answer yet), with Relay's models on and the stand-in gateway as their service.
		writeFileSync(
			join(agentDir, "relay-account", "account.json"),
			JSON.stringify({
				server: "http://127.0.0.1:9",
				producerId: "producer:test",
				token: "stand-in",
				githubLogin: null,
			}),
		);
		gateway = await startFakeGateway();
		// As the single binary does: the Bedrock module the Relay provider is built over.
		setBedrockProviderModule(bedrockProviderModule);
		for (const [name, value] of [
			["RELAY_MODELS", "1"],
			["RELAY_MODELS_URL", gateway.base],
			["AWS_BEDROCK_FORCE_HTTP1", "1"],
		] as const) {
			saved[name] = process.env[name];
			process.env[name] = value;
		}
		store = await QueueStore.init(stateDir, {
			repo: { owner: "local", name: "repo", path: repo },
			baseBranch: "main",
		});
	});

	afterEach(async () => {
		for (const [name, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
		await gateway.close();
		rmSync(root, { recursive: true, force: true, maxRetries: 40, retryDelay: 50 });
	});

	/** The work a turn does: a file in the attempt's worktree. */
	const writeFile: ToolDefinition = {
		name: "write_file",
		label: "write_file",
		description: "Writes a file in the worktree.",
		parameters: Type.Object({ path: Type.String() }),
		execute: async (_id, params) => {
			const [worktree] = readdirSync(worktreesDir);
			writeFileSync(join(worktreesDir, worktree ?? "", (params as { path: string }).path), "kept\n");
			return { content: [{ type: "text", text: "written" }], details: {} };
		},
	};

	function runner(): QueueTaskRunner {
		return new QueueTaskRunner({
			agentDir,
			sessionDir: join(stateDir, "sessions"),
			model: "relay/glm-4.7",
			limits: { gateRetries: 1 },
			detectStuck: false,
			customTools: [writeFile],
		});
	}

	/**
	 * A turn that writes `path`, sending 48,000 prompt tokens and writing 1,900, as a long task's calls do through Bedrock
	 * with no caching: about $0.041 on GLM-4.7 ($0.75 and $2.75 a million), so the 13th call passes $0.50.
	 */
	const writes = (path: string): FakeAnswer => ({
		kind: "tool",
		name: "write_file",
		args: { path },
		input: 48_000,
		output: 1_900,
	});

	const limitHeaders = () =>
		gateway.requests.filter((request) => request.slug).map((request) => request.headers[RELAY_TASK_LIMIT_HEADER]);

	it("stops at $0.50, keeps the work on its branch, is not tried again, and says so", async () => {
		gateway.answer = (_slug, nth) => writes(`file-${nth + 1}.txt`);
		await store.addTask({ title: "Rate limit uploads", brief: "Rate limit uploads", budgets: { turns: 40 } });

		// The project's check fails, so nothing is proven: the stop is what parks it.
		const summary = await runSupervisor({
			repo,
			store,
			runner: runner(),
			commands: { initialize: [], maintenance: [], gates: ["false"] },
			worktreesDir,
		});

		const [task] = (await store.read()).tasks;
		expect(summary.parked).toBe(1);
		// One attempt, never a second on more money.
		expect(task?.attempts).toBe(1);
		expect(task?.history).toHaveLength(1);
		expect(task?.history[0]?.costUsd).toBeCloseTo(0.536, 2);
		expect(task?.stop).toMatchObject({ kind: "spend-limit", whose: "you", branch: task?.branch });
		expect(task?.stop?.cause).toContain("It reached its $0.50 spend limit on Relay's models (Free) after $0.54.");
		expect(task?.stop?.cause).toContain("run it on your own Claude or ChatGPT plan for nothing");
		expect(task?.stop?.next).toBe(`relay retry ${task?.id}`);
		// The work is kept, committed on the task's own branch. The turn that reached the limit ends the session before
		// its tool runs, and no turn comes after it.
		const files = git(repo, "ls-tree", "-r", "--name-only", task?.branch ?? "");
		expect(files).toContain("file-1.txt");
		expect(files).toContain("file-12.txt");
		expect(files).not.toContain("file-13.txt");
		// Every call told the gateway the task and the plan's limit (D-117's headers, D-118's limit), and none came after.
		expect(limitHeaders().length).toBe(13);
		expect(new Set(limitHeaders())).toEqual(new Set(["0.50"]));
		expect(gateway.requests.find((request) => request.slug)?.headers["x-relay-task"]).toBe(task?.id);
	});

	it("a change that passes its checks at the limit is still proven", async () => {
		gateway.answer = (_slug, nth) => writes(`file-${nth}.txt`);
		await store.addTask({ title: "Small fix", brief: "Small fix", budgets: { turns: 40 } });

		const summary = await runSupervisor({
			repo,
			store,
			runner: runner(),
			commands: { initialize: [], maintenance: [], gates: ["true"] },
			worktreesDir,
		});

		expect(summary.verified).toBe(1);
	});

	it("stops cleanly on the gateway's own task_limit, with the work kept", async () => {
		gateway.answer = (_slug, nth) =>
			nth === 0
				? { kind: "tool", name: "write_file", args: { path: "first.txt" }, input: 1_000 }
				: { kind: "error", status: 402, body: { code: "task_limit", spent: 0.5, limit: 0.5 } };
		await store.addTask({ title: "Big change", brief: "Big change", budgets: { turns: 10 } });

		await runSupervisor({
			repo,
			store,
			runner: runner(),
			commands: { initialize: [], maintenance: [], gates: ["false"] },
			worktreesDir,
		});

		const [task] = (await store.read()).tasks;
		expect(task?.attempts).toBe(1);
		expect(task?.stop).toMatchObject({ kind: "spend-limit" });
		expect(task?.stop?.cause).toContain("after $0.50");
		expect(git(repo, "ls-tree", "-r", "--name-only", task?.branch ?? "")).toContain("first.txt");
	});

	// 20 Nov 2026: the gateway keeps one spend total per `x-relay-task`. With the same key for every try, the stop's own
	// "Go on for another $0.50" (relay retry) was refused at once on Free. Each try now has its own key.
	it("goes on after the stop on a key of its own, so the retry gets its own $0.50", async () => {
		gateway.answer = (_slug, nth) =>
			nth === 0 || nth === 2
				? { kind: "tool", name: "write_file", args: { path: `try-${nth}.txt` }, input: 1_000 }
				: { kind: "error", status: 403, body: { code: "task_limit", spent: 0.5, limit: 0.5 } };
		await store.addTask({ title: "Go on", brief: "Go on", budgets: { turns: 10 } });
		const run = () =>
			runSupervisor({
				repo,
				store,
				runner: runner(),
				commands: { initialize: [], maintenance: [], gates: ["false"] },
				worktreesDir,
			});

		await run();
		const [first] = (await store.read()).tasks;
		expect(first?.stop).toMatchObject({ kind: "spend-limit", next: `relay retry ${first?.id}` });
		const firstKeys = gateway.requests.filter((request) => request.slug).map((each) => each.headers["x-relay-task"]);
		expect(new Set(firstKeys)).toEqual(new Set([first?.id]));

		await store.retryTask(first?.id ?? "");
		const before = gateway.requests.length;
		await run();
		const secondKeys = gateway.requests
			.slice(before)
			.filter((request) => request.slug)
			.map((each) => each.headers["x-relay-task"]);
		expect(secondKeys.length).toBeGreaterThan(0);
		expect(new Set(secondKeys)).toEqual(new Set([`${first?.id}.try2`]));
		// Still the plan's limit, now for this try.
		expect(
			new Set(
				gateway.requests
					.slice(before)
					.filter((request) => request.slug)
					.map((each) => each.headers[RELAY_TASK_LIMIT_HEADER]),
			),
		).toEqual(new Set(["0.50"]));
	});

	// 20 Nov 2026, the e2e run: the founder's daily cap was reached mid-task, the gateway answered 503 models_off to three
	// calls on three models, the task went back to the queue as "interrupted", and the chat said nothing.
	for (const code of ["models_off", "models_busy"] as const) {
		it(`waits, kept and untried, when Relay's models are paused (${code}), and says so and how to go on`, async () => {
			const back = "2026-11-21T00:00:00.000Z";
			gateway.answer = (_slug, nth) =>
				nth === 0
					? { kind: "tool", name: "write_file", args: { path: "first.txt" }, input: 1_000 }
					: {
							kind: "error",
							status: 503,
							body: { code, message: "Relay models are off right now.", resumes_at: back },
							headers: { "x-amzn-errortype": code },
						};
			await store.addTask({ title: "Paused", brief: "Paused", budgets: { turns: 10 } });
			await store.update((await store.read()).tasks[0]?.id ?? "", (task) => {
				task.route = { model: "relay/glm-4.7", tier: "standard" } as unknown as NonNullable<typeof task.route>;
			});

			const summary = await runSupervisor({
				repo,
				store,
				runner: runner(),
				commands: { initialize: [], maintenance: [], gates: ["false"] },
				worktreesDir,
			});

			const [task] = (await store.read()).tasks;
			expect(summary.stopReason).toBe("provider_limit");
			// One refused call: no other model of the tier asked, no retry.
			const refused = gateway.requests.filter((request) => request.slug).slice(1);
			expect(refused.map((each) => each.slug)).toEqual(["glm-4.7"]);
			// Kept in the queue, waiting, with no try spent and no stop: it goes on where it stopped.
			expect(task?.status).toBe("queued");
			expect(task?.stop).toBeUndefined();
			expect(task?.history.at(-1)?.outcome).toBe("interrupted");
			expect(task?.waiting).toMatchObject({
				provider: "relay",
				reason: "Relay's models are paused for today",
				resumesAt: Date.parse(back),
			});
			expect(task?.waiting?.next).toContain("Run it now on your own Claude or ChatGPT plan or key: `relay agents`");
			expect(task?.waiting?.next).toContain("`relay queue run`");
			// Routed again on its next run, so a plan connected meanwhile takes it.
			expect(task?.route).toBeUndefined();
			// The task's card in the chat: waiting for Relay's models, with the way on now.
			const view = taskViewFromRecords({ task: task!, repo: { name: "repo" } });
			expect(view.state).toBe("waiting");
			expect(view.resumesAt).toBe(Date.parse(back));
			expect(view.waitingFor).toBeUndefined();
			expect(view.relayPause).toMatchObject({ what: "Relay's models are paused for today" });
		});
	}

	it("an attempt that works a share of the task tells the gateway, and its stop, the task's whole limit", async () => {
		// The e2e of 20 Nov 2026: a meta-harness arm worked $0.40 of a $0.50 task (the rest went on reading the request),
		// and the stop said "its $0.40 spend limit … after $0.49" under a card that said "stops at $0.50".
		gateway.answer = (_slug, nth) =>
			nth === 0
				? { kind: "tool", name: "write_file", args: { path: "first.txt" }, input: 1_000 }
				: { kind: "error", status: 403, body: { code: "task_limit", spent: 0.49, limit: 0.5 } };
		await store.addTask({ title: "Add a modulo", brief: "Add a modulo", budgets: { turns: 10, usd: 0.5 } });
		const inner = runner();
		const share: Pick<QueueTaskRunner, "run"> = {
			run: (request) =>
				inner.run({
					...request,
					task: { ...request.task, budgets: { ...request.task.budgets, usd: 0.4 } },
					taskBudgetUsd: 0.5,
				}),
		};

		await runSupervisor({
			repo,
			store,
			runner: share as QueueTaskRunner,
			commands: { initialize: [], maintenance: [], gates: ["false"] },
			worktreesDir,
		});

		const [task] = (await store.read()).tasks;
		expect(new Set(limitHeaders())).toEqual(new Set(["0.50"]));
		expect(task?.stop?.cause).toContain("It reached its $0.50 spend limit on Relay's models (Free) after $0.49.");
		expect(task?.stop?.cause).not.toContain("$0.40");
	});

	// 23 Nov 2026: the chat's status line says "task $0.12 of $0.50" while a task works on Relay's models.
	it("says its spend and limit as it works, so the status line reads task $x of $0.50", async () => {
		gateway.answer = (_slug, nth) =>
			nth < 2
				? { kind: "tool", name: "write_file", args: { path: `step-${nth}.txt` }, input: 48_000, output: 1_900 }
				: { kind: "text", text: "done" };
		const { task: added } = await store.addTask({ title: "Spend", brief: "Spend", budgets: { turns: 10 } });
		const inner = runner();
		const progress: Array<{ costUsd: number; relayLimitUsd?: number }> = [];
		const watched: Pick<QueueTaskRunner, "run"> = {
			run: (request) =>
				inner.run({
					...request,
					onProgress: (update) => {
						progress.push(update);
						request.onProgress?.(update);
					},
				}),
		};
		await runSupervisor({
			repo,
			store,
			runner: watched as QueueTaskRunner,
			commands: { initialize: [], maintenance: [], gates: ["false"] },
			worktreesDir,
		});
		expect(progress.length).toBeGreaterThan(0);
		expect(new Set(progress.map((each) => each.relayLimitUsd))).toEqual(new Set([0.5]));
		const last = progress.at(-1)!;
		expect(last.costUsd).toBeGreaterThan(0);
		// The board reads the run log's progress while the task runs.
		const [task] = (await store.read()).tasks;
		const events = [
			{ type: "attempt.started", taskId: added.id, attempt: 1 },
			...progress.map((update) => ({ type: "attempt.progress", taskId: added.id, attempt: 1, ...update })),
		];
		const view = taskViewFromRecords({ task: { ...task!, status: "running" }, repo: { name: "repo" }, events });
		expect(view.relaySpend).toEqual({ usd: last.costUsd, limitUsd: 0.5 });
		const money = (views: (typeof view)[]) =>
			statusMoneyWords({ mode: "relay", views, balance: 9.55, sessionCostUsd: undefined });
		expect(money([view])).toBe(`$${last.costUsd.toFixed(2)} of $0.50 this task · $9.55 credits`);
		// Once it is not running, the line goes back to the credits alone.
		const ended = taskViewFromRecords({ task: task!, repo: { name: "repo" }, events });
		expect(ended.relaySpend).toBeUndefined();
		expect(money([ended])).toBe("$9.55 credits");
	});

	/** This machine's plan as the site last said it, for the account the suite signed in. */
	function onPlan(plan: "pro" | "team"): void {
		const parsed = parsePlan({ plan });
		if (!parsed) throw new Error("plan");
		writePlanCache(
			{
				server: "http://127.0.0.1:9",
				producerId: "producer:test",
				fetchedAt: new Date().toISOString(),
				plan: parsed,
			},
			join(agentDir, "plan.json"),
		);
	}

	it("on Pro, a task given its own limit from its stop tells the gateway that limit, above the plan's", async () => {
		onPlan("pro");
		gateway.answer = (_slug, nth) =>
			nth === 0
				? { kind: "tool", name: "write_file", args: { path: "first.txt" }, input: 1_000 }
				: { kind: "error", status: 403, body: { code: "task_limit", spent: 20, limit: 20 } };
		const { task: added } = await store.addTask({ title: "Raised", brief: "Raised", budgets: { turns: 10 } });
		await store.setRelayLimit(added.id, 20);
		await runSupervisor({
			repo,
			store,
			runner: runner(),
			commands: { initialize: [], maintenance: [], gates: ["false"] },
			worktreesDir,
		});
		const [task] = (await store.read()).tasks;
		expect(new Set(limitHeaders())).toEqual(new Set(["20.00"]));
		expect(task?.stop).toMatchObject({ kind: "spend-limit", limit: { usd: 20, adjustable: true } });
		expect(task?.stop?.next).toBe(`relay retry ${task?.id} --limit 40.00`);
	});

	it("on Team, credits.taskLimitUsd off is no limit: the gateway is told the most it takes", async () => {
		onPlan("team");
		writeFileSync(
			join(agentDir, "settings.json"),
			JSON.stringify({ retry: { enabled: false }, credits: { taskLimitUsd: "off" } }),
		);
		gateway.answer = (_slug, nth) =>
			nth === 0
				? { kind: "tool", name: "write_file", args: { path: "first.txt" }, input: 1_000 }
				: { kind: "text", text: "done" };
		await store.addTask({ title: "No limit", brief: "No limit", budgets: { turns: 10 } });
		await runSupervisor({
			repo,
			store,
			runner: runner(),
			commands: { initialize: [], maintenance: [], gates: ["false"] },
			worktreesDir,
		});
		expect(limitHeaders().length).toBeGreaterThan(0);
		expect(new Set(limitHeaders())).toEqual(new Set(["10000.00"]));
	});

	it("stops on out_of_credits with nothing charged and the work kept", async () => {
		gateway.answer = (_slug, nth) =>
			nth === 0
				? { kind: "tool", name: "write_file", args: { path: "first.txt" }, input: 1_000 }
				: { kind: "error", status: 402, body: { code: "out_of_credits", balance: 0, refillsOn: "Dec 17" } };
		await store.addTask({ title: "Out of money", brief: "Out of money", budgets: { turns: 10 } });

		await runSupervisor({
			repo,
			store,
			runner: runner(),
			commands: { initialize: [], maintenance: [], gates: ["false"] },
			worktreesDir,
		});

		const [task] = (await store.read()).tasks;
		expect(task?.attempts).toBe(1);
		expect(task?.stop).toMatchObject({ kind: "out-of-credits", next: `relay topup && relay retry ${task?.id}` });
		expect(task?.stop?.cause).toContain("Credits refill on Dec 17.");
		expect(git(repo, "ls-tree", "-r", "--name-only", task?.branch ?? "")).toContain("first.txt");
	});
});

describe("which limit stopped a try (25 Nov 2026)", () => {
	const base = { taskId: "t0001", branch: "relay/t0001-relay", plan: "pro" as const };
	it("names this run's cap when that is what stopped it, never the task's larger limit", () => {
		const stop = limitStopFor({ ...base, spent: 0.47, tryLimit: 0.47, taskLimit: 5, gatewaySaid: false });
		expect(stop.cause).toContain("It used the $0.47 this run of the queue could spend on it");
		expect(stop.cause).not.toContain("$5.00");
		expect(stop.kind).toBeUndefined();
		expect(stop.next).toBe("relay retry t0001");
	});
	it("names the task's limit when it was reached, or when the gateway said so", () => {
		expect(limitStopFor({ ...base, spent: 5, tryLimit: 5, taskLimit: 5, gatewaySaid: false }).kind).toBe(
			"spend-limit",
		);
		const said = limitStopFor({ ...base, spent: 0.2, tryLimit: 0.47, taskLimit: 5, gatewaySaid: true });
		expect(said.kind).toBe("spend-limit");
		expect(said.cause).toContain("$5.00");
	});
});
