import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { acquireSupervisorLock, QueueStore } from "../src/store.js";
import { runSupervisor } from "../src/supervisor.js";
import type { RunRequest, RunResult, TaskRunner } from "../src/types.js";

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

class ScriptedRunner implements TaskRunner {
	readonly requests: RunRequest[] = [];
	constructor(private readonly script: (request: RunRequest) => RunResult | Promise<RunResult>) {}
	async run(request: RunRequest): Promise<RunResult> {
		this.requests.push(request);
		return this.script(request);
	}
}

describe("supervisor", () => {
	let root: string;
	let repo: string;
	let worktreesDir: string;
	let store: QueueStore;

	beforeEach(async () => {
		root = mkdtempSync(join(tmpdir(), "supervisor-test-"));
		repo = join(root, "repo");
		worktreesDir = join(root, "worktrees");
		execFileSync("git", ["init", "-q", "-b", "main", repo]);
		git(repo, "config", "user.name", "Test");
		git(repo, "config", "user.email", "test@example.com");
		git(repo, "config", "commit.gpgsign", "false");
		writeFileSync(join(repo, "README.md"), "base\n");
		git(repo, "add", "README.md");
		git(repo, "commit", "-q", "-m", "base");
		store = await QueueStore.init(join(root, "state"), { baseBranch: "main" });
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	it("runs a task in its own worktree, verifies it with gates, and commits it to the task branch", async () => {
		const task = await store.addTask({ prompt: "Create done.txt", gates: ["test -f done.txt"] });
		const runner = new ScriptedRunner(({ cwd }) => {
			writeFileSync(join(cwd, "done.txt"), "ok\n");
			return { sessionFile: "/sessions/a.jsonl" };
		});

		const summary = await runSupervisor({ repo, store, runner, worktreesDir });

		expect(summary).toEqual({ done: 1, blocked: 0, retried: 0, interrupted: 0, costUsd: 0 });
		const [saved] = (await store.read()).tasks;
		expect(saved.status).toBe("done");
		expect(saved.attempts).toBe(1);
		expect(saved.sessionFile).toBe("/sessions/a.jsonl");
		expect(saved.commit).toBe(git(repo, "rev-parse", task.branch));
		expect(git(repo, "show", `${task.branch}:done.txt`)).toBe("ok");
		expect(runner.requests[0].cwd).toBe(join(worktreesDir, task.id));
		expect(existsSync(join(worktreesDir, task.id))).toBe(false);
		expect(existsSync(join(repo, "done.txt"))).toBe(false);
	});

	it("feeds gate output back to the next attempt and succeeds on retry", async () => {
		await store.addTask({
			prompt: "Make the gate pass",
			gates: ["test -f done.txt || (echo missing done.txt; exit 3)"],
		});
		const runner = new ScriptedRunner(({ cwd, attempt }) => {
			writeFileSync(join(cwd, attempt === 1 ? "partial.txt" : "done.txt"), `attempt ${attempt}\n`);
			return {};
		});

		const summary = await runSupervisor({ repo, store, runner, worktreesDir });

		expect(summary.done).toBe(1);
		expect(summary.retried).toBe(1);
		expect(runner.requests).toHaveLength(2);
		expect(runner.requests[0].feedback).toBeUndefined();
		expect(runner.requests[1].feedback).toContain("exited 3");
		expect(runner.requests[1].feedback).toContain("missing done.txt");
		const [saved] = (await store.read()).tasks;
		expect(saved.history.map((entry) => entry.outcome)).toEqual(["gate_failed", "passed"]);
		expect(git(repo, "show", `${saved.branch}:partial.txt`)).toBe("attempt 1");
	});

	it("blocks a task when its attempt budget is exhausted and keeps the worktree for inspection", async () => {
		const task = await store.addTask({ prompt: "Impossible", gates: ["false"], maxAttempts: 2 });
		const runner = new ScriptedRunner(({ cwd, attempt }) => {
			writeFileSync(join(cwd, `try-${attempt}.txt`), "x\n");
			return {};
		});

		const summary = await runSupervisor({ repo, store, runner, worktreesDir });

		expect(summary).toEqual({ done: 0, blocked: 1, retried: 1, interrupted: 0, costUsd: 0 });
		const [saved] = (await store.read()).tasks;
		expect(saved.status).toBe("blocked");
		expect(saved.attempts).toBe(2);
		expect(saved.lastFailure).toContain("Gate `false` exited 1");
		expect(existsSync(join(worktreesDir, task.id, "try-2.txt"))).toBe(true);
	});

	it("stops retrying when two consecutive attempts change nothing", async () => {
		await store.addTask({ prompt: "Stuck", gates: ["false"], maxAttempts: 10 });
		const runner = new ScriptedRunner(() => ({}));

		const summary = await runSupervisor({ repo, store, runner, worktreesDir });

		expect(summary.blocked).toBe(1);
		expect(runner.requests).toHaveLength(2);
		const [saved] = (await store.read()).tasks;
		expect(saved.history.map((entry) => entry.outcome)).toEqual(["gate_failed", "no_progress"]);
	});

	it("treats a runner error as a failed attempt", async () => {
		await store.addTask({ prompt: "Crashy", gates: ["true"], maxAttempts: 1 });
		const runner = new ScriptedRunner(() => ({ error: "provider unavailable" }));

		await runSupervisor({ repo, store, runner, worktreesDir });

		const [saved] = (await store.read()).tasks;
		expect(saved.status).toBe("blocked");
		expect(saved.lastFailure).toContain("provider unavailable");
	});

	it("never marks a task done without gates", async () => {
		await store.addTask({ prompt: "No verification" });
		const runner = new ScriptedRunner(() => ({}));

		const summary = await runSupervisor({ repo, store, runner, worktreesDir });

		expect(summary.blocked).toBe(1);
		expect(runner.requests).toHaveLength(0);
		expect((await store.read()).tasks[0].lastFailure).toContain("No gates configured");
	});

	it("uses the queue default gates when a task has none", async () => {
		await store.mutate((queue) => {
			queue.defaultGates = ["test -f done.txt"];
		});
		await store.addTask({ prompt: "Uses defaults" });
		const runner = new ScriptedRunner(({ cwd, gates }) => {
			expect(gates).toEqual(["test -f done.txt"]);
			writeFileSync(join(cwd, "done.txt"), "ok\n");
			return {};
		});

		expect((await runSupervisor({ repo, store, runner, worktreesDir })).done).toBe(1);
	});

	it("recovers tasks a dead supervisor left running", async () => {
		const task = await store.addTask({ prompt: "Recover me", gates: ["test -f done.txt"] });
		await store.claimNext();
		const runner = new ScriptedRunner(({ cwd }) => {
			writeFileSync(join(cwd, "done.txt"), "ok\n");
			return {};
		});

		await runSupervisor({ repo, store, runner, worktreesDir });

		const saved = (await store.read()).tasks.find((candidate) => candidate.id === task.id);
		expect(saved?.status).toBe("done");
		expect(saved?.attempts).toBe(1);
		expect(saved?.history.map((entry) => entry.outcome)).toEqual(["interrupted", "passed"]);
	});

	it("returns an aborted attempt to the queue without spending its budget", async () => {
		await store.addTask({ prompt: "Long task", gates: ["true"] });
		const controller = new AbortController();
		const runner = new ScriptedRunner(({ signal }) => {
			controller.abort();
			signal.throwIfAborted();
			return {};
		});

		const summary = await runSupervisor({ repo, store, runner, worktreesDir, signal: controller.signal });

		expect(summary.interrupted).toBe(1);
		const [saved] = (await store.read()).tasks;
		expect(saved.status).toBe("pending");
		expect(saved.attempts).toBe(0);
	});

	it("runs tasks concurrently in separate worktrees", async () => {
		for (const name of ["a", "b", "c"]) {
			await store.addTask({ prompt: `Create ${name}`, gates: [`test -f ${name}.txt`] });
		}
		let active = 0;
		let maxActive = 0;
		const runner = new ScriptedRunner(async ({ cwd, task }) => {
			active++;
			maxActive = Math.max(maxActive, active);
			await new Promise((resolve) => setTimeout(resolve, 50));
			const name = task.prompt.slice(-1);
			writeFileSync(join(cwd, `${name}.txt`), `${name}\n`);
			active--;
			return {};
		});

		const summary = await runSupervisor({ repo, store, runner, worktreesDir, concurrency: 3 });

		expect(summary.done).toBe(3);
		expect(maxActive).toBeGreaterThan(1);
		expect(new Set((await store.read()).tasks.map((task) => task.commit)).size).toBe(3);
	});

	it("verifies only committed work, so a file git ignores cannot make the gates pass", async () => {
		writeFileSync(join(repo, ".gitignore"), "generated.txt\n");
		git(repo, "add", ".gitignore");
		git(repo, "commit", "-q", "-m", "ignore generated.txt");
		await store.addTask({ prompt: "Generate the file", gates: ["test -f generated.txt"], maxAttempts: 1 });
		const runner = new ScriptedRunner(({ cwd }) => {
			writeFileSync(join(cwd, "generated.txt"), "only in this worktree\n");
			return {};
		});

		const summary = await runSupervisor({ repo, store, runner, worktreesDir });

		expect(summary.blocked).toBe(1);
		const [saved] = (await store.read()).tasks;
		expect(saved.lastFailure).toContain("clean checkout");
		expect(saved.lastFailure).toContain("Gate `test -f generated.txt` exited 1");
		expect(existsSync(join(worktreesDir, `${saved.id}.verify`))).toBe(false);
	});

	it("keeps the work on the task branch when the agent switches branches", async () => {
		await store.addTask({ prompt: "Wander off", gates: ["test -f wandered.txt"] });
		const runner = new ScriptedRunner(({ cwd }) => {
			git(cwd, "checkout", "-q", "-b", "elsewhere");
			writeFileSync(join(cwd, "wandered.txt"), "x\n");
			return {};
		});

		const summary = await runSupervisor({ repo, store, runner, worktreesDir });

		expect(summary.done).toBe(1);
		const [saved] = (await store.read()).tasks;
		expect(saved.commit).toBe(git(repo, "rev-parse", saved.branch));
		expect(git(repo, "show", `${saved.branch}:wandered.txt`)).toBe("x");
	});

	it("never blocks a task early for failed agent runs that changed nothing", async () => {
		await store.addTask({ prompt: "Provider outage", gates: ["true"], maxAttempts: 3 });
		const runner = new ScriptedRunner(() => ({ error: "overloaded" }));

		const summary = await runSupervisor({ repo, store, runner, worktreesDir });

		expect(summary).toEqual({ done: 0, blocked: 1, retried: 2, interrupted: 0, costUsd: 0 });
		const [saved] = (await store.read()).tasks;
		expect(saved.history.map((entry) => entry.outcome)).toEqual(["error", "error", "error"]);
	});

	it("stops an agent run that outlives its attempt time and counts the attempt as failed", async () => {
		await store.addTask({ prompt: "Hangs", gates: ["true"], maxAttempts: 1 });
		const runner = new ScriptedRunner(
			({ signal }) =>
				new Promise<RunResult>((_resolve, reject) => {
					signal.addEventListener("abort", () => reject(signal.reason), { once: true });
				}),
		);

		const summary = await runSupervisor({ repo, store, runner, worktreesDir, attemptTimeoutMs: 50 });

		expect(summary).toEqual({ done: 0, blocked: 1, retried: 0, interrupted: 0, costUsd: 0 });
		const [saved] = (await store.read()).tasks;
		expect(saved.history.map((entry) => entry.outcome)).toEqual(["error"]);
		expect(saved.lastFailure).toContain("did not finish within");
	});

	it("saves the session file as soon as the runner reports it, so a stopped attempt resumes that session", async () => {
		await store.addTask({ prompt: "Long task", gates: ["true"] });
		const controller = new AbortController();
		const runner = new ScriptedRunner(async ({ signal, onSessionFile }) => {
			await onSessionFile?.("/sessions/early.jsonl");
			controller.abort();
			signal.throwIfAborted();
			return {};
		});

		const summary = await runSupervisor({ repo, store, runner, worktreesDir, signal: controller.signal });

		expect(summary.interrupted).toBe(1);
		const [saved] = (await store.read()).tasks;
		expect(saved.status).toBe("pending");
		expect(saved.sessionFile).toBe("/sessions/early.jsonl");
	});
});

describe("QueueStore", () => {
	let dir: string;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "supervisor-store-"));
	});

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	it("assigns unique ids under concurrent writers", async () => {
		const store = await QueueStore.init(dir, { baseBranch: "main" });
		const tasks = await Promise.all(
			Array.from({ length: 20 }, (_, index) => store.addTask({ prompt: `task ${index}`, gates: ["true"] })),
		);
		expect(new Set(tasks.map((task) => task.id)).size).toBe(20);
		expect((await store.read()).tasks).toHaveLength(20);
	});

	it("requeues a blocked task with a fresh attempt budget", async () => {
		const store = await QueueStore.init(dir, { baseBranch: "main" });
		const task = await store.addTask({ prompt: "retry me", gates: ["true"] });
		await store.update(task.id, (current) => {
			current.status = "blocked";
			current.attempts = 4;
		});
		const requeued = await store.requeue(task.id);
		expect(requeued.status).toBe("pending");
		expect(requeued.attempts).toBe(0);
	});

	it("refuses a second live supervisor on the same queue", async () => {
		const sleeper = spawn(process.execPath, ["-e", "setTimeout(() => {}, 10000)"]);
		try {
			writeFileSync(join(dir, "supervisor.pid"), `${sleeper.pid}\n`);
			await expect(acquireSupervisorLock(dir)).rejects.toThrow(`pid ${sleeper.pid}`);
		} finally {
			sleeper.kill();
		}
	});

	it("takes over a lock left by a dead supervisor", async () => {
		writeFileSync(join(dir, "supervisor.pid"), "999999\n");
		const release = await acquireSupervisorLock(dir);
		await release();
		expect(existsSync(join(dir, "supervisor.pid"))).toBe(false);
	});
});
