/**
 * D-107: Claude Code and Codex arms on the person's plan, with the fake `claude` and `codex` (fixtures/fake-harnesses.ts)
 * and a fake clock, so a wait for a 5-hour window's reset takes no time. Each arm stops at the task's share, pauses at a
 * plan limit with its work checkpointed on `relay/<task>-<arm>`, and goes on from there after the reset; never on
 * another model, and on dollars only with an API key. Last, the real supervisor works a task whose arm pauses and
 * resumes. Nothing here reaches a model, a plan, GitHub or a person's files.
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import {
	type PublishContext,
	type PullRequestRef,
	type QueueCommands,
	QueueStore,
	RunEventLog,
	type RunRequest,
	type RunResult,
	runSupervisor,
	type Task,
	type TaskPublisher,
	type TaskRunner,
} from "@relay/supervisor";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cliArmDriver } from "../src/core/meta/arms/cli-arm.js";
import { CLAUDE_CODE, CODEX } from "../src/core/meta/arms/harnesses.js";
import { createRunArms } from "../src/core/meta/arms/run-arms.js";
import { armRows } from "../src/core/meta/arms/table.js";
import { armBaseCommit } from "../src/core/meta/arms/worktrees.js";
import { setMetaPart } from "../src/core/meta/parts.js";
import { queueRunnerFor } from "../src/core/meta/queue-runner.js";
import type { ArmSpec, MetaTask, RoutePlan, TaskProfile } from "../src/core/meta/types.js";
import { PlanShares } from "../src/core/plan-usage/budget.js";
import type { PlanClock } from "../src/core/plan-usage/clock.js";
import { KeepAwake } from "../src/core/plan-usage/keep-awake.js";
import type { PlanWaitEvent } from "../src/core/plan-usage/plan-arm.js";
import { PlanUsageStore } from "../src/core/plan-usage/store.js";
import { readWaiting } from "../src/core/plan-usage/waiting.js";
import { installFakeHarnesses } from "./fixtures/fake-harnesses.js";

const HOUR = 60 * 60_000;

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

const PROFILE: TaskProfile = {
	kind: "other",
	difficulty: "medium",
	runnable: { ok: true, checks: ["test -f claude.txt"] },
	reason: "a test",
};

function arm(id: string, harness: ArmSpec["harness"], extra: Partial<ArmSpec> = {}): ArmSpec {
	return { id, harness, model: "default", strategy: "direct", budgetUsd: 1, where: "local", ...extra };
}

function plan(arms: ArmSpec[]): RoutePlan {
	return { arms, budgetUsd: arms.reduce((sum, each) => sum + each.budgetUsd, 0), reason: "a test" };
}

/** A clock whose waits end only when the test moves it on. */
class FakeClock implements PlanClock {
	time = Date.now();
	private readonly sleeps: Array<{ at: number; resolve: () => void }> = [];
	readonly asked: number[] = [];

	now(): number {
		return this.time;
	}

	sleepUntil(at: number, signal: AbortSignal): Promise<void> {
		this.asked.push(at);
		return new Promise((resolve, reject) => {
			if (signal.aborted) {
				reject(signal.reason);
				return;
			}
			this.sleeps.push({ at, resolve });
			signal.addEventListener("abort", () => reject(signal.reason), { once: true });
		});
	}

	/** Settles once something waits, with when it waits for. */
	async waiting(timeoutMs = 20_000): Promise<number> {
		const until = Date.now() + timeoutMs;
		while (Date.now() < until) {
			const next = this.sleeps[0];
			if (next) return next.at;
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		throw new Error("nothing waited");
	}

	advanceTo(at: number): void {
		this.time = at;
		for (const sleep of this.sleeps.splice(0)) {
			if (sleep.at <= at) sleep.resolve();
			else this.sleeps.push(sleep);
		}
	}
}

describe("arms on the person's plan (D-107)", () => {
	let root: string;
	let repo: string;
	let home: string;
	let bin: string;
	let worktree: string;
	let task: MetaTask;
	let store: PlanUsageStore;
	let clock: FakeClock;

	beforeEach(async () => {
		root = mkdtempSync(join(tmpdir(), "plan-arms-"));
		repo = join(root, "repo");
		home = join(root, "home");
		bin = join(root, "bin");
		mkdirSync(home, { recursive: true });
		installFakeHarnesses(bin);
		execFileSync("git", ["init", "-q", "-b", "main", repo]);
		git(repo, "config", "user.name", "Test");
		git(repo, "config", "user.email", "test@example.com");
		git(repo, "config", "commit.gpgsign", "false");
		writeFileSync(join(repo, "README.md"), "base\n");
		git(repo, "add", "-A");
		git(repo, "commit", "-q", "-m", "base");
		worktree = join(root, "queue", "worktrees", "t0001");
		git(repo, "worktree", "add", "-q", "-b", "relay/t0001", worktree, "main");
		task = {
			id: "t0001",
			repoDir: repo,
			projectKey: "local/repo",
			request: "Write the files",
			baseCommit: await armBaseCommit(worktree),
			budgetUsd: 3,
		};
		store = new PlanUsageStore(join(root, "agent"), { cacheMs: 0 });
		clock = new FakeClock();
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
	});

	function personEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
		return {
			PATH: `${bin}${delimiter}${dirname(process.execPath)}${delimiter}/usr/bin${delimiter}/bin`,
			HOME: home,
			CODEX_HOME: join(home, ".codex"),
			...extra,
		};
	}

	function runArmsOnPlan(env: NodeJS.ProcessEnv, waits: PlanWaitEvent[] = [], lines: string[] = []) {
		const options = {
			env,
			log: (line: string) => lines.push(line),
			plan: {
				store,
				shares: new PlanShares(),
				clock,
				codexPollMs: 20,
				graceMs: 60_000,
				onWait: (event: PlanWaitEvent) => waits.push(event),
			},
		};
		return createRunArms({
			dir: join(root, "queue", "meta", "arms"),
			drivers: {
				// E8: the fakes read what to do from FAKE_* variables, which the arm's clean environment lets through here.
				"claude-code": cliArmDriver({ harness: CLAUDE_CODE, allowEnv: ["FAKE_*"], ...options }),
				codex: cliArmDriver({ harness: CODEX, allowEnv: ["FAKE_*"], ...options }),
			},
		});
	}

	function calls(): Array<{ prompt: string; args: string[] }> {
		return readFileSync(join(home, "claude-plan-prompts.jsonl"), "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as { prompt: string; args: string[] });
	}

	it("pauses Claude Code at its plan's limit with its work checkpointed, and goes on from it after the reset", async () => {
		const resetsAt = Math.round((clock.time + 3 * HOUR) / 1000) * 1000;
		const waits: PlanWaitEvent[] = [];
		const lines: string[] = [];
		const running = runArmsOnPlan(
			personEnv({ FAKE_CLAUDE_MODE: "limit", FAKE_CLAUDE_RESETS_AT: String(resetsAt / 1000) }),
			waits,
			lines,
		)(task, PROFILE, plan([arm("a1", "claude-code")]));

		// It waits for the reset and a minute more, its work on relay/t0001-a1, the meter at 100%.
		expect(await clock.waiting()).toBe(resetsAt + 60_000);
		expect(waits).toEqual([
			expect.objectContaining({
				taskId: "t0001",
				armId: "a1",
				provider: "claude",
				resetsAt,
				branch: "relay/t0001-a1",
			}),
		]);
		expect(git(repo, "show", "relay/t0001-a1:half.txt")).toBe("half done");
		expect(git(repo, "rev-parse", "relay/t0001-a1^")).toBe(task.baseCommit);
		expect(store.latest("claude")).toMatchObject({ fiveHourPct: 100, weekPct: 64, resetsAt });
		expect(
			lines.some(
				(line) =>
					line.includes("reached its plan's limit after") && line.includes("checkpointed on relay/t0001-a1"),
			),
		).toBe(true);

		clock.advanceTo(resetsAt + 60_000);
		const [attempt] = await running;
		expect(attempt?.ending).toBe("finished");
		expect(attempt?.error).toBeUndefined();
		// It went on in the same copy: nothing lost, nothing redone.
		expect(attempt?.diff).toContain("+++ b/half.txt");
		expect(attempt?.diff).toContain("+++ b/claude.txt");
		expect(readFileSync(join(attempt?.worktree ?? "", "claude.txt"), "utf8")).toBe("from claude, after the reset\n");
		expect(attempt?.steps.map((step) => step.call.split("\n")[0])).toEqual([
			"Write half.txt (10 characters):",
			"Write claude.txt (12 characters):",
		]);
		const [first, second] = calls();
		expect(first?.args).not.toContain("--max-budget-usd");
		expect(second?.prompt).toContain("Pick up from there");
		expect(second?.prompt).toContain("relay/t0001-a1");
		expect(waits.at(-1)).toMatchObject({ armId: "a1", resetsAt: undefined });
		// The new window's reading replaced the full one.
		expect(store.latest("claude")).toMatchObject({ fiveHourPct: 5, resetsAt: resetsAt + 5 * HOUR });
	});

	it("stops Claude Code once the task has used its 25% of the 5-hour window, and keeps what it did", async () => {
		const lines: string[] = [];
		const resetsAt = Math.round((clock.time + 3 * HOUR) / 1000);
		const [attempt] = await runArmsOnPlan(
			personEnv({ FAKE_CLAUDE_MODE: "usage", FAKE_CLAUDE_RESETS_AT: String(resetsAt) }),
			[],
			lines,
		)(task, PROFILE, plan([arm("a1", "claude-code")]));
		expect(attempt?.ending).toBe("stopped-at-budget");
		// T13, T17: what the task used of the window is kept with the attempt, for its rows and /why.
		expect(attempt?.planUsedPct).toBe(30);
		expect(armRows([attempt!], null)[0]?.usage5hPct).toBe(30);
		expect(attempt?.diff).toContain("+++ b/claude.txt");
		expect(lines).toContain(
			"t0001 arm a1 (Claude Code) is stopped: the task used 30% of your Claude 5-hour window, and a task pauses at 25% of a 5-hour window",
		);
		expect(store.latest("claude")?.fiveHourPct).toBe(40);
	});

	it("does not start into the week Relay keeps for the person", async () => {
		store.record({ provider: "claude", fiveHourPct: 10, weekPct: 85, resetsAt: clock.time + HOUR, at: clock.time });
		const [attempt] = await runArmsOnPlan(personEnv({ FAKE_CLAUDE_MODE: "limit" }))(
			task,
			PROFILE,
			plan([arm("a1", "claude-code")]),
		);
		expect(attempt?.ending).toBe("stopped-at-budget");
		expect(attempt?.error).toBe("your Claude plan's week is at 85%, and Relay keeps 20% of each week for you");
		expect(existsSync(join(home, "claude-plan-prompts.jsonl"))).toBe(false);
	});

	it("never goes on with a weaker model: a move to another model waits for the plan's reset instead", async () => {
		const resetsAt = Math.round((clock.time + 30 * HOUR) / 1000) * 1000;
		const waits: PlanWaitEvent[] = [];
		const stop = new AbortController();
		const running = runArmsOnPlan(
			personEnv({ FAKE_CLAUDE_MODE: "switch", FAKE_CLAUDE_RESETS_AT: String(resetsAt / 1000) }),
			waits,
		)(task, PROFILE, plan([arm("a1", "claude-code")]), stop.signal);
		expect(await clock.waiting()).toBe(resetsAt + 60_000);
		expect(waits[0]?.reason).toBe(
			"Claude Code moved from claude-opus-5-5 to claude-sonnet-5-5; Relay never falls back to another model, so it waits for the plan's reset",
		);
		expect(git(repo, "show", "relay/t0001-a1:claude.txt")).toBe("from opus");
		// A stop ends the wait at once; the work stays on its branch.
		stop.abort();
		const [attempt] = await running;
		expect(attempt?.ending).toBe("timed-out");
		expect(attempt?.error).toContain("its work is kept on relay/t0001-a1");
	});

	it("runs on dollars, with --max-budget-usd, when Claude Code pays with an API key", async () => {
		const [attempt] = await runArmsOnPlan(personEnv({ FAKE_CLAUDE_API_KEY_SOURCE: "ANTHROPIC_API_KEY" }))(
			task,
			PROFILE,
			plan([arm("a1", "claude-code")]),
		);
		expect(attempt?.ending).toBe("finished");
		const call = JSON.parse(readFileSync(join(home, "claude-call.json"), "utf8")) as { args: string[] };
		expect(call.args.slice(-2)).toEqual(["--max-budget-usd", "1.00"]);
	});

	it("reads Codex's plan from its own session file, pauses at its limit and goes on after the reset", async () => {
		const target = new Date(clock.time + 2 * HOUR);
		target.setSeconds(0, 0);
		const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
		const hours = target.getHours() % 12 || 12;
		const said = `${months[target.getMonth()]} ${target.getDate()}th, ${target.getFullYear()} ${hours}:${String(target.getMinutes()).padStart(2, "0")} ${target.getHours() < 12 ? "AM" : "PM"}`;
		const waits: PlanWaitEvent[] = [];
		const running = runArmsOnPlan(
			personEnv({
				FAKE_CODEX_MODE: "limit",
				FAKE_CODEX_TRY_AGAIN: said,
				FAKE_CODEX_RESETS_AT: String(Math.round(target.getTime() / 1000)),
			}),
			waits,
		)(task, PROFILE, plan([arm("a1", "codex")]));
		expect(await clock.waiting()).toBe(target.getTime() + 60_000);
		expect(waits[0]).toMatchObject({ provider: "codex", resetsAt: target.getTime() });
		expect(store.latest("codex")).toMatchObject({ fiveHourPct: 100, weekPct: 30 });
		const first = JSON.parse(readFileSync(join(home, "codex-call.json"), "utf8")) as { args: string[] };
		// On a plan, Codex keeps its session file: that is where it says its windows.
		expect(first.args).not.toContain("--ephemeral");
		// And it is sandboxed as off the plan (E8): no network and no web search.
		expect(first.args).toContain("sandbox_workspace_write.network_access=false");
		expect(first.args).toContain('web_search="disabled"');
		expect(git(repo, "show", "relay/t0001-a1:half.txt")).toBe("half done");
		clock.advanceTo(target.getTime() + 60_000);
		const [attempt] = await running;
		expect(attempt?.ending).toBe("finished");
		expect(attempt?.diff).toContain("+++ b/codex.txt");
		expect(attempt?.diff).toContain("+++ b/half.txt");
		expect(store.latest("codex")?.fiveHourPct).toBe(7);
	});
});

/** A Relay worker that is never asked: every arm here is Claude Code. */
class NeverAsked implements TaskRunner {
	async run(_request: RunRequest): Promise<RunResult> {
		throw new Error("not asked");
	}
}

class CapturingPublisher implements TaskPublisher {
	readonly published: Array<{ task: Task; context: PublishContext }> = [];
	async publish(task: Task, context: PublishContext): Promise<PullRequestRef | undefined> {
		this.published.push({ task, context });
		return undefined;
	}
}

describe("a queue task that waits for its plan's reset, under the real supervisor (D-107)", () => {
	let root: string;
	let repo: string;
	let home: string;
	let bin: string;
	let stateDir: string;
	let events: RunEventLog;
	const commands: QueueCommands = {
		initialize: [],
		maintenance: [],
		gates: ["test -f claude.txt && test -f half.txt"],
	};

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "plan-queue-"));
		repo = join(root, "repo");
		home = join(root, "home");
		bin = join(root, "bin");
		stateDir = join(root, "state");
		mkdirSync(home, { recursive: true });
		installFakeHarnesses(bin);
		execFileSync("git", ["init", "-q", "-b", "main", repo]);
		git(repo, "config", "user.name", "Test");
		git(repo, "config", "user.email", "test@example.com");
		git(repo, "config", "commit.gpgsign", "false");
		writeFileSync(join(repo, "README.md"), "base\n");
		git(repo, "add", "-A");
		git(repo, "commit", "-q", "-m", "base");
		events = new RunEventLog(join(root, "run"), "run-1");
		setMetaPart("route", () => async (metaTask) => ({
			arms: [arm("a1", "claude-code", { budgetUsd: 2 })],
			budgetUsd: metaTask.budgetUsd,
			reason: "one Claude Code arm, for the test",
		}));
	});

	afterEach(() => {
		setMetaPart("route", undefined);
		rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
	});

	function logged(): Array<{ type: string; [key: string]: unknown }> {
		if (!existsSync(events.file)) return [];
		return readFileSync(events.file, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as { type: string });
	}

	it("pauses the task at the limit, keeps the machine awake while it waits, and resumes it on its own after the reset", async () => {
		const store = await QueueStore.init(stateDir, {
			repo: { owner: "local", name: "repo", path: repo },
			baseBranch: "main",
		});
		await store.addTask({ title: "Write the files", brief: "Write claude.txt", budgets: { turns: 3 } });
		const clock = new FakeClock();
		const resetsAt = Math.round((clock.time + 4 * HOUR) / 1000) * 1000;
		const meter = new PlanUsageStore(join(root, "agent"), { cacheMs: 0 });
		let held = 0;
		const awake = new KeepAwake({
			command: { command: "caffeinate", args: ["-i"] },
			spawner: { start: () => ({ pid: 1, stop: () => held-- }) },
		});
		const acquire = awake.acquire.bind(awake);
		const keepAwake = {
			acquire: () => {
				held++;
				return acquire();
			},
		};
		const env: NodeJS.ProcessEnv = {
			PATH: `${bin}${delimiter}${dirname(process.execPath)}${delimiter}/usr/bin${delimiter}/bin`,
			HOME: home,
			FAKE_CLAUDE_MODE: "limit",
			FAKE_CLAUDE_RESETS_AT: String(resetsAt / 1000),
		};
		const publisher = new CapturingPublisher();
		const worked = queueRunnerFor({
			enabled: true,
			runner: new NeverAsked(),
			publisher,
			meta: () => ({
				repo,
				projectKey: "local/repo",
				queueDir: stateDir,
				commands,
				relayRunner: () => new NeverAsked(),
				worktreesDir: join(stateDir, "worktrees"),
				e2b: false,
				env,
				armEnv: ["FAKE_*"],
				plan: { store: meter, shares: new PlanShares(), clock, graceMs: 60_000 },
				keepAwake,
			}),
		});
		const summary = runSupervisor({
			repo,
			store,
			runner: worked.runner,
			commands,
			worktreesDir: join(stateDir, "worktrees"),
			events,
			...(worked.publisher ? { publisher: worked.publisher } : {}),
		});

		// Paused: the task waits for the reset, its note and the run's log say so, the machine is held awake.
		expect(await clock.waiting()).toBe(resetsAt + 60_000);
		const deadline = Date.now() + 5_000;
		while (!logged().some((event) => event.type === "task.waiting") && Date.now() < deadline) {
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		expect(logged().find((event) => event.type === "meta.waiting")).toMatchObject({
			arm: "a1",
			provider: "claude",
			resetsAt: new Date(resetsAt).toISOString(),
			branch: "relay/t0001-a1",
		});
		expect(logged().find((event) => event.type === "task.waiting")).toMatchObject({
			resetsAt: new Date(resetsAt).toISOString(),
		});
		expect(readWaiting(stateDir)).toEqual([
			expect.objectContaining({
				taskId: "t0001",
				waiting: true,
				resetsAt,
				arms: [expect.objectContaining({ armId: "a1" })],
			}),
		]);
		expect(awake.active).toBe(true);
		expect((await store.read()).tasks[0]?.status).toBe("running");
		expect(meter.latest("claude")?.fiveHourPct).toBe(100);

		// The reset: it goes on by itself, from its checkpoint, and is verified.
		clock.advanceTo(resetsAt + 60_000);
		const done = await summary;
		expect(done.verified).toBe(1);
		const [verified] = (await store.read()).tasks;
		expect(verified?.status).toBe("verified");
		expect(git(repo, "show", `${verified?.commit}:half.txt`)).toBe("half done");
		expect(git(repo, "show", `${verified?.commit}:claude.txt`)).toBe("from claude, after the reset");
		expect(logged().some((event) => event.type === "meta.resumed")).toBe(true);
		expect(readWaiting(stateDir)).toEqual([]);
		expect(awake.active).toBe(false);
		expect(held).toBe(0);
	});
});
