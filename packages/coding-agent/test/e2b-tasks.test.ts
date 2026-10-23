/**
 * D-89: queue tasks in E2B, against a fake E2B (`fixtures/fake-e2b.ts`) whose sandboxes are local folders running their
 * commands for real. Nothing here reaches E2B or spends anything. Covered: the switch and the key, the control plane
 * with the person's key, a task's sandbox from template to bring-back to kill, the kernel running there with no secret
 * in its environment, a gate there, a check in a fresh sandbox with its cost, and no sandbox left behind.
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type QueueCommands, QueueStore, type Task } from "@relay/supervisor";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ExtensionContext } from "../src/core/extensions/types.js";
import { SandboxCheckRunner } from "../src/core/sandbox/check-runner.js";
import { E2BApi } from "../src/core/sandbox/e2b-api.js";
import { DirectSandboxControl } from "../src/core/sandbox/e2b-control.js";
import { sandboxUsd } from "../src/core/sandbox/e2b-pricing.js";
import {
	E2B_TASKS_ENV,
	E2BTasks,
	e2bEstimateNote,
	e2bTasksEnabled,
	NO_E2B_KEY_NOTE,
	setUpE2BTasks,
} from "../src/core/sandbox/e2b-tasks.js";
import { E2BTaskSandbox } from "../src/core/sandbox/task-sandbox.js";
import { createIpythonToolDefinition, IpythonKernelProvisioner } from "../src/core/tools/ipython.js";
import { FAKE_E2B_API, FAKE_E2B_KEY, FakeE2BCloud, removeFakeCloud } from "./fixtures/fake-e2b.js";

const KERNEL = { identity: "sha256:test-runtime", tarball: async () => new TextEncoder().encode("runtime") };

function gitIn(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

describe("the switch and the key (D-89)", () => {
	it("is off unless RELAY_E2B_TASKS or the setting turns it on, and the variable wins", () => {
		expect(e2bTasksEnabled(undefined, {})).toBe(false);
		expect(e2bTasksEnabled(true, {})).toBe(true);
		expect(e2bTasksEnabled(undefined, { [E2B_TASKS_ENV]: "1" })).toBe(true);
		expect(e2bTasksEnabled(true, { [E2B_TASKS_ENV]: "0" })).toBe(false);
		expect(e2bTasksEnabled(false, { [E2B_TASKS_ENV]: "yes" })).toBe(false);
	});

	it("sets nothing up when off, and says one sentence and runs as before without a key", async () => {
		const input = {
			repo: "/r",
			repoKey: "k",
			queueDir: "/q",
			agentDir: mkdtempSync(join(tmpdir(), "e2b-agent-")),
			commands: { initialize: [], maintenance: [], gates: [] },
			secrets: [],
			kernel: KERNEL,
		};
		expect(await setUpE2BTasks({ ...input, enabled: false, env: { E2B_API_KEY: FAKE_E2B_KEY } })).toEqual({
			state: "off",
		});
		const keyless = await setUpE2BTasks({ ...input, enabled: true, env: {} });
		expect(keyless).toEqual(
			process.platform === "win32"
				? { state: "unavailable", note: expect.stringContaining("macOS or Linux") }
				: { state: "unavailable", note: NO_E2B_KEY_NOTE },
		);
		expect(NO_E2B_KEY_NOTE).toBe(
			"E2B is on for queue tasks, but no E2B key is set (E2B_API_KEY), so tasks run on this machine as before",
		);
	});

	it("estimates a run from the rate, and from this queue's verified tasks once there are three", () => {
		const task = (status: Task["status"], minutes: number): Task =>
			({
				status,
				history:
					minutes > 0 ? [{ attempt: 1, startedAt: 0, finishedAt: minutes * 60_000, outcome: "verified" }] : [],
			}) as unknown as Task;
		expect(e2bEstimateNote([task("queued", 0)])).toBe(
			"E2B bills each sandbox by the second, about $0.11 an hour a sandbox (2 vCPUs, 512 MB) by E2B's published prices",
		);
		const note = e2bEstimateNote([
			task("verified", 10),
			task("verified", 20),
			task("verified", 30),
			task("queued", 0),
			task("queued", 0),
		]);
		expect(note).toContain("2 waiting tasks at about 20 min each, the middle of the 3 this queue verified");
		expect(note).toContain(`comes to about $${sandboxUsd(2 * 20 * 60).toFixed(2)}, plus their checks`);
	});
});

describe("queue tasks in the person's E2B account (D-89)", () => {
	let root: string;
	let repo: string;
	let worktree: string;
	let agentDir: string;
	let cloud: FakeE2BCloud;
	let logs: string[];
	const commands: QueueCommands = {
		initialize: ["printf ready > .installed"],
		maintenance: ["printf yes > .maintained"],
		gates: ['test -f made.txt && test "$(cat .installed)" = ready'],
	};

	function api(): E2BApi {
		return new E2BApi({ key: FAKE_E2B_KEY, baseUrl: FAKE_E2B_API, fetch: cloud.fetch });
	}

	function tasks(): E2BTasks {
		return new E2BTasks({
			repo,
			repoKey: "repo-key",
			queueDir: join(root, "queue"),
			agentDir,
			commands,
			secrets: [],
			api: api(),
			kernel: KERNEL,
			fetch: cloud.fetch,
			log: (line) => logs.push(line),
		});
	}

	function liveList(): unknown[] {
		const file = join(agentDir, "e2b", "live.json");
		return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as unknown[]) : [];
	}

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "e2b-tasks-"));
		repo = join(root, "repo");
		agentDir = join(root, "agent");
		mkdirSync(agentDir);
		execFileSync("git", ["init", "-q", "-b", "main", repo]);
		gitIn(repo, "config", "user.name", "Test");
		gitIn(repo, "config", "user.email", "test@example.com");
		gitIn(repo, "config", "commit.gpgsign", "false");
		writeFileSync(join(repo, "README.md"), "base\n");
		writeFileSync(join(repo, ".gitignore"), ".installed\n.maintained\n");
		gitIn(repo, "add", "-A");
		gitIn(repo, "commit", "-q", "-m", "base");
		worktree = join(root, "queue", "worktrees", "t0001");
		gitIn(repo, "worktree", "add", "-q", "-b", "relay/t0001", worktree, "main");
		cloud = new FakeE2BCloud(join(root, "cloud"));
		logs = [];
	});

	afterEach(() => {
		cloud.stopAll();
		removeFakeCloud(root);
	});

	it("sends the person's key only to E2B's API, and says plainly when E2B refuses it", async () => {
		const wrong = new E2BApi({ key: "not-the-key", baseUrl: FAKE_E2B_API, fetch: cloud.fetch });
		await expect(wrong.createSandbox({ template: "base", timeoutSeconds: 60, metadata: {} })).rejects.toThrow(
			"creating a sandbox failed: E2B did not accept the key in E2B_API_KEY",
		);
		const sandbox = await api().createSandbox({ template: "base", timeoutSeconds: 60, metadata: { relay: "x" } });
		expect(sandbox.accessToken).toBe("envd-token-1");
		expect(cloud.apiCalls.every((call) => !JSON.stringify(call.body ?? {}).includes(FAKE_E2B_KEY))).toBe(true);
		expect(E2BApi.fromEnv({})).toBeUndefined();
		expect(E2BApi.fromEnv({ E2B_API_KEY: "  " })).toBeUndefined();
	});

	it("works a task attempt in its own sandbox, brings its work back after each cell, and kills it at the end", async () => {
		writeFileSync(join(worktree, "carried.txt"), "uncommitted work from an earlier run\n");
		const e2b = tasks();
		const sandbox = await e2b.open({
			task: { id: "t0001" } as Task,
			cwd: worktree,
			attempt: 1,
			gates: commands.gates,
			signal: new AbortController().signal,
		});
		const fake = cloud.sandboxes.get(sandbox.id);
		if (!fake) throw new Error("no sandbox");
		// From the template (built once, with `initialize` done), brought to the worktree as it is, `maintenance` run.
		expect(fake.template).toMatch(/^snap-/u);
		expect(readFileSync(join(fake.home, "repo", "carried.txt"), "utf8")).toBe(
			"uncommitted work from an earlier run\n",
		);
		expect(readFileSync(join(fake.home, "repo", ".installed"), "utf8")).toBe("ready");
		expect(readFileSync(join(fake.home, "repo", ".maintained"), "utf8")).toBe("yes");
		expect(sandbox.workspaceDir).toBe("/home/user/repo");

		// The kernel runs there, on Relay's variables only.
		const provisioner = new IpythonKernelProvisioner(worktree, {
			launcher: sandbox.kernel,
			afterCell: () => sandbox.syncWorkspace(),
			env: {
				RLM_DEPTH: "0",
				RLM_MAX_DEPTH: "2",
				RLM_SESSION_DIR: join(agentDir, "sessions", "s1"),
				RLM_HARNESS_STATE_DIR: join(agentDir, "sessions", "s1", "harness"),
				SERPER_API_KEY: "serper-secret",
				RELAY_CODING_AGENT_DIR: agentDir,
				OPENAI_API_KEY: "sk-secret",
			},
		});
		const tool = createIpythonToolDefinition(worktree, { provisioner });
		const result = await tool.execute(
			"call-1",
			{ code: "# write made.txt hello\n# write src/deep.ts x" },
			undefined,
			undefined,
			{} as ExtensionContext,
		);
		expect(JSON.stringify(result.content)).toContain("wrote made.txt");
		// Brought back to the worktree here right after the cell.
		expect(readFileSync(join(worktree, "made.txt"), "utf8")).toBe("hello\n");
		expect(readFileSync(join(worktree, "src", "deep.ts"), "utf8")).toBe("x\n");
		expect(existsSync(join(worktree, ".maintained"))).toBe(false);

		const kernelEnv = JSON.parse(readFileSync(join(fake.home, "kernel-env.json"), "utf8")) as Record<string, string>;
		expect(kernelEnv.RLM_DEPTH).toBe("0");
		expect(kernelEnv.RELAY_BASH_SHELL).toBe("/bin/bash");
		expect(kernelEnv.RLM_SESSION_DIR).toMatch(new RegExp(`^${fake.home}/\\.relay-task/rlm_session_dir-`, "u"));
		for (const name of ["SERPER_API_KEY", "RELAY_CODING_AGENT_DIR", "OPENAI_API_KEY", "RELAY_ENVIRONMENT_FILE"]) {
			expect(kernelEnv[name]).toBeUndefined();
		}
		const kernelStart = cloud.processes.find((process) => process.args.at(-1)?.includes("rlm.repl"));
		expect(Object.keys(kernelStart?.envs ?? {}).sort()).toEqual(
			[
				"PYTHONPATH",
				"PYTHONUNBUFFERED",
				"RELAY_BASH_SHELL",
				"RLM_DEPTH",
				"RLM_HARNESS_STATE_DIR",
				"RLM_MAX_DEPTH",
				"RLM_SESSION_DIR",
			].sort(),
		);

		// A gate runs there, where the install is.
		const gate = await sandbox.runGate(commands.gates[0] ?? "", { cwd: worktree, maxOutputChars: 4000 });
		expect(gate.status).toBe(0);

		await provisioner.dispose();
		const closed = await sandbox.close();
		expect(closed.synced).toBe(true);
		expect(closed.usd).toBeGreaterThanOrEqual(0);
		expect(fake.killed).toBe(true);
		// Every sandbox made is gone: the template's build, and the task's.
		expect([...cloud.sandboxes.values()].every((each) => each.killed)).toBe(true);
		expect(liveList()).toEqual([]);
		// Kept alive with a short timeout, never a long one.
		expect(fake.timeouts[0]).toBe(600);
	});

	it("kills the sandbox when the attempt cannot be set up there", async () => {
		const failing = new E2BTasks({
			repo,
			repoKey: "repo-key",
			queueDir: join(root, "queue"),
			agentDir,
			commands: { ...commands, maintenance: ["exit 3"] },
			secrets: [],
			api: api(),
			kernel: KERNEL,
			fetch: cloud.fetch,
		});
		await expect(
			failing.open({
				task: { id: "t0001" } as Task,
				cwd: worktree,
				attempt: 1,
				gates: [],
				signal: new AbortController().signal,
			}),
		).rejects.toThrow("`exit 3` failed in the task's sandbox");
		expect([...cloud.sandboxes.values()].every((each) => each.killed)).toBe(true);
		expect(liveList()).toEqual([]);
	});

	it("checks a commit in a fresh sandbox from the same template, and says what it cost", async () => {
		writeFileSync(join(worktree, "made.txt"), "hello\n");
		gitIn(worktree, "add", "made.txt");
		gitIn(worktree, "commit", "-q", "-m", "task");
		const head = gitIn(worktree, "rev-parse", "HEAD");
		const store = await QueueStore.init(join(root, "state"), {
			repo: { owner: "local", name: "repo", path: repo },
			baseBranch: "main",
		});
		const { task } = await store.addTask({ title: "Make a file", brief: "Make a file", budgets: { turns: 2 } });
		const result = await tasks().checks.check({ task, attempt: 1, head, base: "main", commands, timeoutMs: 60_000 });
		expect(result.fallback).toBeUndefined();
		expect(result.report.passed).toBe(true);
		expect(result.sandbox?.usd).toBeGreaterThanOrEqual(0);
		expect(result.sandbox?.quota).toBeUndefined();
		expect([...cloud.sandboxes.values()].every((each) => each.killed)).toBe(true);
	});

	it("builds a template once, keeps three per repository, and deletes the older snapshots", async () => {
		const control = new DirectSandboxControl({ api: api(), stateDir: join(agentDir, "e2b") });
		const keys = ["k1", "k2", "k3", "k4"];
		for (const key of keys) {
			const prepared = await control.prepareTemplate({ repo: "repo-key", key });
			if (prepared.state !== "build") throw new Error("expected a build");
			await control.templateReady(prepared.buildId, "abc");
		}
		expect(await control.prepareTemplate({ repo: "repo-key", key: "k4" })).toMatchObject({ state: "ready" });
		expect(cloud.snapshots.size).toBe(3);
		expect(
			cloud.apiCalls.filter((call) => call.method === "DELETE" && call.path.startsWith("/templates/")),
		).toHaveLength(1);
	});

	it("keeps a task's sandbox alive while it works, and its next run kills what a gone run left", async () => {
		const control = new DirectSandboxControl({ api: api(), stateDir: join(agentDir, "e2b"), extendEveryMs: 20 });
		const prepared = await control.prepareTemplate({ repo: "repo-key", key: "k" });
		if (prepared.state !== "build") throw new Error("expected a build");
		const template = await control.templateReady(prepared.buildId, "abc");
		const lease = await control.startTask({ repo: "repo-key", task: "t1", template: template.id });
		await new Promise((resolve) => setTimeout(resolve, 90));
		const fake = cloud.sandboxes.get(lease.id);
		expect(fake?.timeouts.length).toBeGreaterThan(1);
		const spent = await lease.finish();
		expect(spent.usd).toBe(sandboxUsd(spent.seconds, { cpuCount: 2, memoryMB: 1024 }));
		expect(await lease.finish()).toEqual(spent);
		const extended = fake?.timeouts.length ?? 0;
		await new Promise((resolve) => setTimeout(resolve, 60));
		expect(fake?.timeouts.length).toBe(extended);

		// A run that died left one listed: the next run kills it.
		const orphan = await api().createSandbox({ template: "base", timeoutSeconds: 600, metadata: {} });
		writeFileSync(
			join(agentDir, "e2b", "live.json"),
			JSON.stringify([{ sandboxId: orphan.sandboxId, pid: 2 ** 22 + 7, what: "task", startedAt: 0 }]),
		);
		expect(await control.killLeftovers()).toBe(1);
		expect(cloud.sandboxes.get(orphan.sandboxId)?.killed).toBe(true);
		expect(liveList()).toEqual([]);
	});

	it("opens a sandbox only for a worktree it can read, and the sandbox it opens has a template behind it", async () => {
		const opened = await E2BTaskSandbox.open({
			repo,
			worktree,
			taskId: "t0001",
			commands,
			template: (head) =>
				new SandboxCheckRunner({
					repo,
					worktreesDir: join(root, "queue", "worktrees"),
					repoKey: "repo-key",
					broker: new DirectSandboxControl({ api: api(), stateDir: join(agentDir, "e2b") }),
					kernel: KERNEL,
					secrets: [],
					fetch: cloud.fetch,
				}).templateFor({ head, commands, timeoutMs: 60_000 }),
			start: (template) =>
				new DirectSandboxControl({ api: api(), stateDir: join(agentDir, "e2b") }).startTask({
					repo: "repo-key",
					task: "t0001",
					template: template.id,
				}),
			fetch: cloud.fetch,
		});
		expect(opened.sandboxPath(join(worktree, "src", "a.ts"))).toBe("/home/user/repo/src/a.ts");
		expect(opened.sandboxPath("/elsewhere")).toBe("/home/user/repo");
		await opened.close();
	});
});
