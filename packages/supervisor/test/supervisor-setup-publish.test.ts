import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ensureWorktree, pushBranch } from "../src/git.js";
import { QueueStore } from "../src/store.js";
import { runSupervisor } from "../src/supervisor.js";
import type { PullRequestRef, RunRequest, Task, TaskPublisher, TaskRunner } from "../src/types.js";

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function runnerFrom(script: (request: RunRequest) => void): TaskRunner {
	return {
		async run(request) {
			script(request);
			return {};
		},
	};
}

describe("worktree setup, remote bases, and publishing", () => {
	let root: string;
	let origin: string;
	let repo: string;
	let worktreesDir: string;
	let store: QueueStore;

	beforeEach(async () => {
		root = mkdtempSync(join(tmpdir(), "supervisor-publish-"));
		origin = join(root, "origin.git");
		repo = join(root, "clone");
		worktreesDir = join(root, "worktrees");
		const seed = join(root, "seed");
		execFileSync("git", ["init", "-q", "-b", "main", seed]);
		for (const dir of [seed]) {
			git(dir, "config", "user.name", "Test");
			git(dir, "config", "user.email", "test@example.com");
			git(dir, "config", "commit.gpgsign", "false");
		}
		writeFileSync(join(seed, "README.md"), "base\n");
		git(seed, "add", "README.md");
		git(seed, "commit", "-q", "-m", "base");
		execFileSync("git", ["clone", "-q", "--bare", seed, origin]);
		execFileSync("git", ["clone", "-q", origin, repo]);
		git(repo, "config", "user.name", "Test");
		git(repo, "config", "user.email", "test@example.com");
		git(repo, "config", "commit.gpgsign", "false");
		store = await QueueStore.init(join(root, "state"), { baseBranch: "origin/main" });
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	it("runs setup once in the task worktree and again in every clean checkout that verifies an attempt", async () => {
		const setupLog = join(root, "setup.log");
		await store.mutate((queue) => {
			queue.setup = ['basename "$PWD" >> "$SETUP_LOG"'];
		});
		await store.addTask({ prompt: "Needs setup", gates: ["test -f done.txt"], maxAttempts: 3 });
		const runner = runnerFrom(({ cwd, attempt }) => {
			writeFileSync(join(cwd, attempt === 1 ? "first.txt" : "done.txt"), "x\n");
		});

		const summary = await runSupervisor({ repo, store, runner, worktreesDir, env: { SETUP_LOG: setupLog } });

		expect(summary.done).toBe(1);
		expect(readFileSync(setupLog, "utf8").trim().split("\n")).toEqual(["t0001", "t0001.verify", "t0001.verify"]);
	});

	it("blocks a task whose worktree setup keeps failing without running the agent", async () => {
		await store.mutate((queue) => {
			queue.setup = ["echo cannot install; exit 9"];
		});
		await store.addTask({ prompt: "Broken setup", gates: ["true"], maxAttempts: 5 });
		let agentRuns = 0;
		const runner = runnerFrom(() => {
			agentRuns++;
		});

		const summary = await runSupervisor({ repo, store, runner, worktreesDir });

		expect(summary.blocked).toBe(1);
		expect(agentRuns).toBe(0);
		const [saved] = (await store.read()).tasks;
		expect(saved.history.map((entry) => entry.outcome)).toEqual(["error", "no_progress"]);
		expect(saved.lastFailure).toContain("Preparing the worktree failed");
		expect(saved.lastFailure).toContain("cannot install");
	});

	it("starts task branches from the fetched remote base", async () => {
		const upstream = join(root, "upstream");
		execFileSync("git", ["clone", "-q", origin, upstream]);
		git(upstream, "config", "user.name", "Test");
		git(upstream, "config", "user.email", "test@example.com");
		git(upstream, "config", "commit.gpgsign", "false");
		writeFileSync(join(upstream, "later.txt"), "pushed after the clone\n");
		git(upstream, "add", "later.txt");
		git(upstream, "commit", "-q", "-m", "later");
		git(upstream, "push", "-q", "origin", "main");

		const created = await ensureWorktree(repo, join(worktreesDir, "t0001"), "supervisor/t0001", "origin/main");

		expect(created).toBe(true);
		expect(existsSync(join(worktreesDir, "t0001", "later.txt"))).toBe(true);
		expect(await ensureWorktree(repo, join(worktreesDir, "t0001"), "supervisor/t0001", "origin/main")).toBe(false);
	});

	it("publishes done tasks with the final history and records the pull request", async () => {
		await store.addTask({ prompt: "Ship it", gates: ["test -f shipped.txt"] });
		const published: Array<{ task: Task; gates: string[] }> = [];
		const publisher: TaskPublisher = {
			async publish(task, gates): Promise<PullRequestRef> {
				await pushBranch(repo, task.branch);
				published.push({ task, gates });
				return { number: 12, url: "https://github.com/acme/app/pull/12" };
			},
		};
		const runner = runnerFrom(({ cwd }) => writeFileSync(join(cwd, "shipped.txt"), "yes\n"));

		const summary = await runSupervisor({ repo, store, runner, worktreesDir, publisher });

		expect(summary.done).toBe(1);
		const [saved] = (await store.read()).tasks;
		expect(saved.pullRequest).toEqual({ number: 12, url: "https://github.com/acme/app/pull/12" });
		expect(published[0].gates).toEqual(["test -f shipped.txt"]);
		expect(published[0].task.commit).toBe(saved.commit);
		expect(published[0].task.history.at(-1)?.outcome).toBe("passed");
		expect(git(origin, "rev-parse", "refs/heads/supervisor/t0001")).toBe(saved.commit);
	});

	it("publishes work the agent committed itself", async () => {
		await store.addTask({ prompt: "Commit it yourself", gates: ["test -f committed.txt"] });
		const published: Task[] = [];
		const publisher: TaskPublisher = {
			async publish(task): Promise<PullRequestRef> {
				await pushBranch(repo, task.branch);
				published.push(task);
				return { number: 7, url: "https://github.com/acme/app/pull/7" };
			},
		};
		const runner = runnerFrom(({ cwd }) => {
			writeFileSync(join(cwd, "committed.txt"), "yes\n");
			git(cwd, "add", "committed.txt");
			git(cwd, "commit", "-q", "-m", "the agent committed this");
		});

		await runSupervisor({ repo, store, runner, worktreesDir, publisher });

		const [saved] = (await store.read()).tasks;
		expect(saved.status).toBe("done");
		expect(saved.pullRequest?.number).toBe(7);
		expect(published).toHaveLength(1);
		expect(published[0].commit).toBe(saved.commit);
		expect(git(origin, "log", "-1", "--format=%s", "refs/heads/supervisor/t0001")).toBe("the agent committed this");
	});

	it("keeps a verified task done when publishing fails", async () => {
		await store.addTask({ prompt: "Offline", gates: ["test -f made.txt"] });
		const publisher: TaskPublisher = {
			async publish() {
				throw new Error("GitHub POST /repos/acme/app/pulls failed with 422");
			},
		};
		const runner = runnerFrom(({ cwd }) => writeFileSync(join(cwd, "made.txt"), "yes\n"));

		await runSupervisor({ repo, store, runner, worktreesDir, publisher });

		const [saved] = (await store.read()).tasks;
		expect(saved.status).toBe("done");
		expect(saved.commit).toBeDefined();
		expect(saved.pullRequest).toBeUndefined();
		expect(saved.publishError).toContain("422");
	});

	it("does not publish a task that passed without changes", async () => {
		await store.addTask({ prompt: "Already fine", gates: ["true"] });
		let calls = 0;
		const publisher: TaskPublisher = {
			async publish() {
				calls++;
				return undefined;
			},
		};

		await runSupervisor({ repo, store, runner: runnerFrom(() => {}), worktreesDir, publisher });

		expect(calls).toBe(0);
		expect((await store.read()).tasks[0].status).toBe("done");
	});
});
