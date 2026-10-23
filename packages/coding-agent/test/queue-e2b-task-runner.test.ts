/**
 * D-89: the queue's task runner with an attempt sandbox, driving real headless sessions against the faux provider. The
 * sandbox here is a stand-in whose kernel is a local fake that speaks the REPL protocol: what is checked is how the
 * runner and the session use a sandbox (its kernel, the bring-back after each cell, the prompt's working folder, its
 * close and cost at the end, however the attempt ends), not E2B itself, which `e2b-tasks.test.ts` covers.
 */

import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type FauxProviderRegistration,
	type FauxResponseFactory,
	fauxAssistantMessage,
	fauxToolCall,
	registerFauxProvider,
} from "@relay/ai";
import { QueueStore, type RunRequest, type Task, type TaskEvent } from "@relay/supervisor";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createAutonomousRuntimeState, refreshAutonomousQualityGates } from "../src/core/autonomous.js";
import type { KernelChildProcess } from "../src/core/kernel/shared.js";
import { QueueTaskRunner } from "../src/core/queue/task-runner.js";
import type { QueueTaskSandbox } from "../src/core/sandbox/task-sandbox.js";
import { FAKE_KERNEL } from "./fixtures/fake-e2b.js";

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

/** A sandbox that runs its kernel here, in the worktree, and counts what the runner and session ask of it. */
class StandInSandbox implements QueueTaskSandbox {
	readonly id = "sbx-standin";
	readonly workspaceDir = "/home/user/repo";
	syncs = 0;
	closes = 0;
	gates: string[] = [];
	launches: Array<Record<string, string>> = [];
	synced = true;
	readonly kernel;
	readonly runGate;

	constructor(
		private readonly worktree: string,
		kernelScript: string,
		home: string,
	) {
		this.kernel = {
			python: "/home/user/.relay-kernel/venv/bin/python",
			launch: (spec: { env: Record<string, string> }): KernelChildProcess => {
				this.launches.push(spec.env);
				return spawn(process.execPath, [kernelScript], {
					cwd: this.worktree,
					env: { PATH: process.env.PATH ?? "", HOME: home },
					stdio: ["pipe", "pipe", "pipe"],
				});
			},
		};
		this.runGate = async (command: string) => {
			this.gates.push(command);
			return { status: 0, signal: null, stdout: "", stderr: "", outputTruncated: false };
		};
	}

	async syncWorkspace(): Promise<void> {
		this.syncs++;
	}

	async close(): Promise<{ seconds: number; usd: number; synced: boolean; failure?: string }> {
		this.closes++;
		return this.synced
			? { seconds: 754, usd: 0.0228, synced: true }
			: { seconds: 60, usd: 0.0018, synced: false, failure: "the sandbox went away" };
	}
}

describe("QueueTaskRunner with an attempt sandbox (D-89)", () => {
	let root: string;
	let repo: string;
	let worktree: string;
	let agentDir: string;
	let stateDir: string;
	let faux: FauxProviderRegistration;
	let store: QueueStore;
	let kernelScript: string;

	beforeEach(async () => {
		root = mkdtempSync(join(tmpdir(), "queue-e2b-runner-"));
		repo = join(root, "repo");
		agentDir = join(root, "agent");
		stateDir = join(root, "state");
		execFileSync("git", ["init", "-q", "-b", "main", repo]);
		git(repo, "config", "user.name", "Test");
		git(repo, "config", "user.email", "test@example.com");
		git(repo, "config", "commit.gpgsign", "false");
		writeFileSync(join(repo, "README.md"), "base\n");
		git(repo, "add", "README.md");
		git(repo, "commit", "-q", "-m", "base");
		worktree = join(root, "worktrees", "t0001");
		git(repo, "worktree", "add", "-q", "-b", "relay/t0001", worktree, "main");
		kernelScript = join(root, "fake-kernel.cjs");
		writeFileSync(kernelScript, FAKE_KERNEL);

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

	function runner(taskSandbox: (request: RunRequest) => Promise<QueueTaskSandbox>, logs: string[]): QueueTaskRunner {
		const model = faux.getModel();
		return new QueueTaskRunner({
			agentDir,
			sessionDir: join(stateDir, "sessions"),
			model: `${model.provider}/${model.id}`,
			limits: { gateRetries: 1 },
			detectStuck: false,
			requestCheck: false,
			taskSandbox,
			log: (line) => logs.push(line),
		});
	}

	async function request(task: Task, events: TaskEvent[], costs: number[]): Promise<RunRequest> {
		return {
			task,
			cwd: worktree,
			attempt: 1,
			gates: ["npm test"],
			base: "main",
			signal: new AbortController().signal,
			onEvent: (event) => events.push(event),
			onCost: (cost) => costs.push(cost),
		};
	}

	it("works the attempt in its sandbox: kernel there, a bring-back after each cell, its path in the prompt, closed once", async () => {
		const sandbox = new StandInSandbox(worktree, kernelScript, root);
		const prompts: string[] = [];
		const systemPrompts: string[] = [];
		const capture =
			(reply: ReturnType<typeof fauxAssistantMessage>): FauxResponseFactory =>
			(context) => {
				systemPrompts.push(context.systemPrompt ?? "");
				prompts.push(
					context.messages
						.filter((message) => message.role === "user")
						.map((message) =>
							typeof message.content === "string"
								? message.content
								: message.content.map((part) => ("text" in part ? part.text : "")).join(""),
						)
						.join("\n"),
				);
				return reply;
			};
		faux.setResponses([
			capture(
				fauxAssistantMessage([fauxToolCall("ipython", { code: "# write made.txt from the sandbox" })], {
					stopReason: "toolUse",
				}),
			),
			capture(fauxAssistantMessage("done")),
			capture(fauxAssistantMessage("still done")),
		]);
		const { task } = await store.addTask({ title: "Make a file", brief: "Make a file", budgets: { turns: 2 } });
		const events: TaskEvent[] = [];
		const costs: number[] = [];
		const logs: string[] = [];
		let opened = 0;
		const result = await runner(async () => {
			opened++;
			return sandbox;
		}, logs).run(await request(task, events, costs));

		expect(result.error).toBeUndefined();
		expect(opened).toBe(1);
		expect(sandbox.closes).toBe(1);
		expect(sandbox.launches.length).toBeGreaterThan(0);
		// The session's kernel got Relay's variables, and no key: the websearch key and Relay's folder stay here.
		for (const env of sandbox.launches) {
			expect(env.RELAY_CODING_AGENT_DIR).toBeUndefined();
			expect(env.SERPER_API_KEY).toBeUndefined();
			expect(env.RELAY_ENVIRONMENT_FILE).toBeUndefined();
			expect(env.RLM_DEPTH).toBe("0");
		}
		expect(sandbox.syncs).toBeGreaterThanOrEqual(1);
		expect(readFileSync(join(worktree, "made.txt"), "utf8")).toBe("from the sandbox\n");
		expect(prompts[0]).toContain("Work only in /home/user/repo.");
		expect(prompts[0]).not.toContain(worktree);
		expect(systemPrompts[0]).toContain("/home/user/repo");
		expect(events).toContainEqual(
			expect.objectContaining({
				type: "attempt.sandbox",
				attempt: 1,
				sandboxId: "sbx-standin",
				seconds: 754,
				usd: 0.0228,
			}),
		);
		expect(logs).toContain("t0001 its E2B sandbox sbx-standin ran 13 min, about $0.02 at E2B's prices");
		expect(costs).toHaveLength(1);
	});

	it("does not pass work it could not bring back as whole", async () => {
		const sandbox = new StandInSandbox(worktree, kernelScript, root);
		sandbox.synced = false;
		faux.setResponses([fauxAssistantMessage("done"), fauxAssistantMessage("still done")]);
		const { task } = await store.addTask({ title: "Look", brief: "Look", budgets: { turns: 1 } });
		const result = await runner(async () => sandbox, []).run(await request(task, [], []));
		expect(result.error).toBe("the work in its E2B sandbox could not all be brought back: the sandbox went away");
		expect(sandbox.closes).toBe(1);
	});

	it("ends the attempt in plain words when its sandbox cannot be had, without a session", async () => {
		faux.setResponses([fauxAssistantMessage("never asked")]);
		const { task } = await store.addTask({ title: "Look", brief: "Look", budgets: { turns: 1 } });
		const costs: number[] = [];
		const result = await runner(async () => {
			throw new Error("E2B refused: no capacity");
		}, []).run(await request(task, [], costs));
		expect(result.error).toBe("E2B could not start this task's sandbox: E2B refused: no capacity");
		expect(result.sessionFile).toBeUndefined();
		expect(costs).toEqual([0]);
		expect(existsSync(join(worktree, "made.txt"))).toBe(false);
	});

	it("closes the sandbox when the attempt is stopped", async () => {
		const sandbox = new StandInSandbox(worktree, kernelScript, root);
		const controller = new AbortController();
		faux.setResponses([
			async () => {
				controller.abort();
				await new Promise((resolve) => setTimeout(resolve, 20));
				return fauxAssistantMessage("stopped");
			},
		]);
		const { task } = await store.addTask({ title: "Look", brief: "Look", budgets: { turns: 3 } });
		const base = await request(task, [], []);
		await runner(async () => sandbox, [])
			.run({ ...base, signal: controller.signal })
			.catch(() => undefined);
		expect(sandbox.closes).toBe(1);
	});
});

describe("autonomous gates with a runner (D-89)", () => {
	it("run where the runner says, and pass or fail on its exit", async () => {
		const root = mkdtempSync(join(tmpdir(), "e2b-gates-"));
		try {
			execFileSync("git", ["init", "-q", root]);
			const state = createAutonomousRuntimeState({
				enabled: true,
				gates: { commands: ["npm test"], maxRetries: 2, timeoutMs: 1000 },
			});
			const ran: Array<{ command: string; cwd: string }> = [];
			let status = 0;
			const runGate = async (command: string, options: { cwd: string }) => {
				ran.push({ command, cwd: options.cwd });
				return { status, signal: null, stdout: "out", stderr: "", outputTruncated: false };
			};
			expect(await refreshAutonomousQualityGates(state, { cwd: root, runGate })).toBe("passed");
			status = 1;
			writeFileSync(join(root, "changed.txt"), "x\n");
			expect(await refreshAutonomousQualityGates(state, { cwd: root, runGate })).toBe("failed");
			expect(ran).toEqual([
				{ command: "npm test", cwd: root },
				{ command: "npm test", cwd: root },
			]);
			expect(state.lastGateFailure?.output).toBe("out");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
