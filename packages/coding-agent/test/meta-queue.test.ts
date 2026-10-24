/**
 * D-98: parallel attempts in the queue. The switch, the parts' stand-ins and the registry, and the real supervisor
 * working a queue with the meta-harness on and off: each task's arms at once in worktrees of their own (scripted Relay
 * workers), the queue's own checks picking the first that passes, the picked change committed and verified on the
 * task's branch, and the pull request saying how it was chosen. Nothing here reaches a model, E2B or GitHub.
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type PublishContext,
	type PullRequestRef,
	pullRequestBody,
	type QueueCommands,
	QueueStore,
	RunEventLog,
	type RunRequest,
	type RunResult,
	runSupervisor,
	sendControl,
	type Task,
	type TaskPublisher,
	type TaskRunner,
} from "@relay/supervisor";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	MAX_META_ATTEMPTS,
	META_DEFAULT,
	type MetaContext,
	metaEnabled,
	metaParts,
	setMetaPart,
	standInRoute,
	standInUnderstand,
	standInVerify,
} from "../src/core/meta/parts.js";
import { MetaTaskRunner, type MetaTaskRunnerOptions, queueRunnerFor } from "../src/core/meta/queue-runner.js";
import type { ArmSpec, FinishedAttempt, MetaTask, PickResult, VerifierCheck } from "../src/core/meta/types.js";
import { SettingsManager } from "../src/core/settings-manager.js";

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

const META_TASK: MetaTask = {
	id: "t0001",
	repoDir: "/r",
	projectKey: "local/r",
	request: "Do it",
	baseCommit: "abc",
	budgetUsd: 3,
};

function context(extra: Partial<MetaContext> = {}): MetaContext {
	return {
		checks: ["npm test", "npm run lint"],
		e2b: false,
		queueChecks: async () => [],
		runArms: async () => [],
		...extra,
	};
}

function attempt(id: string, extra: Partial<FinishedAttempt> = {}): FinishedAttempt {
	return {
		arm: { id, harness: "relay", model: "default", strategy: "direct", budgetUsd: 1, where: "local" },
		worktree: `/w/${id}`,
		baseCommit: "abc",
		diff: `diff --git a/${id}.txt b/${id}.txt\n+++ b/${id}.txt\n`,
		steps: [],
		costUsd: 0.1,
		durationMs: 1000,
		ending: "finished",
		...extra,
	};
}

describe("the switch (D-98)", () => {
	it("is off unless RELAY_META turns it on", () => {
		expect(META_DEFAULT).toBe(false);
		expect(metaEnabled({})).toBe(false);
		for (const on of ["1", "true", "yes", "on", " ON "]) expect(metaEnabled({ RELAY_META: on })).toBe(true);
		for (const off of ["0", "false", "no", "off", "maybe"]) expect(metaEnabled({ RELAY_META: off })).toBe(false);
	});

	it("reads meta.attempts as a whole number from 1 to 5, and nothing else", () => {
		expect(SettingsManager.inMemory({}).getMetaAttempts()).toBeUndefined();
		expect(SettingsManager.inMemory({ meta: { attempts: 3 } }).getMetaAttempts()).toBe(3);
		for (const attempts of [0, 6, 2.5, -1]) {
			expect(SettingsManager.inMemory({ meta: { attempts } }).getMetaAttempts()).toBeUndefined();
		}
	});

	it("gives the queue its own runner and publisher, the very same, while it is off", () => {
		const runner: TaskRunner = { run: async () => ({}) };
		const publisher: TaskPublisher = { publish: async () => undefined };
		let asked = false;
		const off = queueRunnerFor({
			enabled: false,
			runner,
			publisher,
			meta: () => {
				asked = true;
				throw new Error("not while off");
			},
		});
		expect(off.runner).toBe(runner);
		expect(off.publisher).toBe(publisher);
		expect(off.meta).toBeUndefined();
		expect(asked).toBe(false);
	});
});

describe("the stand-in parts (D-98)", () => {
	afterEach(() => {
		setMetaPart("verify", undefined);
		setMetaPart("route", undefined);
	});

	it("understands a task as kind other, with the queue's difficulty and checks", async () => {
		expect(await standInUnderstand(context({ difficulty: "hard" }))(META_TASK)).toMatchObject({
			kind: "other",
			difficulty: "hard",
			runnable: { ok: true, checks: ["npm test", "npm run lint"] },
		});
		expect(await standInUnderstand(context({ checks: [] }))(META_TASK)).toMatchObject({
			difficulty: "medium",
			runnable: { ok: false, checks: [], why: "the queue has no checks here" },
		});
	});

	it("routes one Relay arm with the task's budget, or meta.attempts arms sharing it, where the queue's tasks work", async () => {
		const profile = await standInUnderstand(context())(META_TASK);
		const one = await standInRoute(context())(META_TASK, profile);
		expect(one.arms).toEqual([
			{ id: "a1", harness: "relay", model: "default", strategy: "direct", budgetUsd: 3, where: "local" },
		]);
		expect(one.budgetUsd).toBe(3);
		const three = await standInRoute(context({ attempts: 3, e2b: true }))(META_TASK, profile);
		expect(three.arms.map((arm) => [arm.id, arm.budgetUsd, arm.where])).toEqual([
			["a1", 1, "e2b"],
			["a2", 1, "e2b"],
			["a3", 1, "e2b"],
		]);
		expect(three.arms.reduce((sum, arm) => sum + arm.budgetUsd, 0)).toBeLessThanOrEqual(META_TASK.budgetUsd);
		const many = await standInRoute(context({ attempts: 40 }))(META_TASK, profile);
		expect(many.arms).toHaveLength(MAX_META_ATTEMPTS);
		const unlimited = await standInRoute(context())({ ...META_TASK, budgetUsd: Number.POSITIVE_INFINITY }, profile);
		expect(unlimited.arms[0]?.budgetUsd).toBe(Number.POSITIVE_INFINITY);
	});

	it("verifies the first attempt with a change whose queue checks pass, and passes over the rest", async () => {
		const checked: string[] = [];
		const verify = standInVerify(
			context({
				queueChecks: async (_task, each): Promise<VerifierCheck[]> => {
					checked.push(each.arm.id);
					const passed = each.arm.id !== "a4";
					return [{ name: "npm test", kind: "project", passed, detail: passed ? "exit 0" : "exit 1" }];
				},
			}),
		);
		const profile = await standInUnderstand(context())(META_TASK);
		const pick = await verify(META_TASK, profile, [
			attempt("a1", { ending: "failed", error: "Codex is not installed on this machine", diff: "" }),
			attempt("a2", { diff: "" }),
			attempt("a3", { diff: "diff --git a/BLOCKED.md b/BLOCKED.md\n+++ b/BLOCKED.md\n" }),
			attempt("a4"),
			attempt("a5", { ending: "stopped-at-budget" }),
			attempt("a6"),
		]);
		expect(checked).toEqual(["a4", "a5"]);
		expect(pick.picked).toBe("a5");
		expect(pick.repaired).toBe(false);
		expect(pick.costUsd).toBe(0);
		expect(pick.reason).toBe(
			"a5 is the first attempt whose change passed the project's checks (npm test); a1 failed: Codex is not installed on this machine; a2 changed nothing; a3 only wrote a BLOCKED.md; a4 did not pass `npm test`",
		);
		const none = await verify(META_TASK, profile, [attempt("a4"), attempt("a7", { ending: "timed-out" })]);
		expect(none.picked).toBeNull();
		expect(none.reason).toBe(
			"no attempt's change passed the project's checks: a4 did not pass `npm test`; a7 was stopped with the task",
		);
	});

	it("uses a part a builder set, and its stand-in again once it is taken away", async () => {
		const own: PickResult = { picked: "a2", checks: {}, repaired: true, reason: "the verifier's own", costUsd: 0.5 };
		setMetaPart("verify", () => async () => own);
		const profile = await standInUnderstand(context())(META_TASK);
		expect(await metaParts(context()).verify(META_TASK, profile, [])).toBe(own);
		setMetaPart("verify", undefined);
		expect((await metaParts(context()).verify(META_TASK, profile, [])).reason).toBe("no attempt was made");
		const runArms = async () => [];
		expect(metaParts(context({ runArms })).runArms).toBe(runArms);
	});
});

/** A Relay worker, scripted: it writes `answer.txt` in its worktree, once every arm has started. */
class ArmWorker implements TaskRunner {
	readonly requests: RunRequest[] = [];
	constructor(
		private readonly answer: string | ((request: RunRequest) => Promise<RunResult>),
		private readonly together?: { started: number; all: Promise<void>; arrive: () => void },
	) {}

	async run(request: RunRequest): Promise<RunResult> {
		this.requests.push(request);
		if (this.together) {
			this.together.arrive();
			await this.together.all;
		}
		if (typeof this.answer !== "string") return this.answer(request);
		writeFileSync(join(request.cwd, "answer.txt"), `${this.answer}\n`);
		request.onCost?.(0.2);
		return {};
	}
}

/** Resolves once `count` arms have arrived: proof they ran at once, since none goes on before the others start. */
function barrier(count: number): { started: number; all: Promise<void>; arrive: () => void } {
	let release!: () => void;
	const state = {
		started: 0,
		all: new Promise<void>((resolve) => {
			release = resolve;
		}),
		arrive: () => {
			state.started++;
			if (state.started >= count) release();
		},
	};
	return state;
}

class CapturingPublisher implements TaskPublisher {
	readonly published: Array<{ task: Task; context: PublishContext }> = [];
	async publish(task: Task, context: PublishContext): Promise<PullRequestRef> {
		this.published.push({ task, context });
		return { number: 7, url: "https://github.com/local/repo/pull/7" };
	}
}

describe("queue tasks with the meta-harness on and off (D-98)", () => {
	let root: string;
	let repo: string;
	let stateDir: string;
	let worktreesDir: string;
	let store: QueueStore;
	let events: RunEventLog;
	const commands: QueueCommands = { initialize: [], maintenance: [], gates: ['test "$(cat answer.txt)" = 42'] };

	beforeEach(async () => {
		root = mkdtempSync(join(tmpdir(), "meta-queue-"));
		repo = join(root, "repo");
		stateDir = join(root, "state");
		worktreesDir = join(stateDir, "worktrees");
		execFileSync("git", ["init", "-q", "-b", "main", repo]);
		git(repo, "config", "user.name", "Test");
		git(repo, "config", "user.email", "test@example.com");
		git(repo, "config", "commit.gpgsign", "false");
		writeFileSync(join(repo, "README.md"), "base\n");
		git(repo, "add", "-A");
		git(repo, "commit", "-q", "-m", "base");
		store = await QueueStore.init(stateDir, {
			repo: { owner: "local", name: "repo", path: repo },
			baseBranch: "main",
		});
		events = new RunEventLog(join(root, "run"), "run-1");
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
	});

	function metaOptions(
		relayRunner: MetaTaskRunnerOptions["relayRunner"],
		extra: Partial<MetaTaskRunnerOptions> = {},
	): Omit<MetaTaskRunnerOptions, "fallback"> {
		return {
			repo,
			projectKey: "local/repo",
			queueDir: stateDir,
			commands,
			relayRunner,
			worktreesDir,
			e2b: false,
			...extra,
		};
	}

	function loggedEvents(): Array<{ type: string; [key: string]: unknown }> {
		return readFileSync(events.file, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as { type: string });
	}

	it("on: works a task's arms at once, keeps the first that passes the checks, and says so in the pull request", async () => {
		await store.addTask({ title: "Answer", brief: "Write 42 to answer.txt", budgets: { turns: 3, usd: 2 } });
		const plain = new ArmWorker("42");
		const together = barrier(2);
		const workers: Record<string, ArmWorker> = {
			a1: new ArmWorker("41", together),
			a2: new ArmWorker("42", together),
		};
		const publisher = new CapturingPublisher();
		const lines: string[] = [];
		const worked = queueRunnerFor({
			enabled: true,
			runner: plain,
			publisher,
			meta: () => metaOptions((arm: ArmSpec) => workers[arm.id], { attempts: 2, log: (line) => lines.push(line) }),
		});
		const summary = await runSupervisor({
			repo,
			store,
			runner: worked.runner,
			commands,
			worktreesDir,
			events,
			...(worked.publisher ? { publisher: worked.publisher } : {}),
		});
		expect(summary.verified).toBe(1);
		expect(plain.requests).toHaveLength(0);
		expect(together.started).toBe(2);
		// Each arm in a worktree of its own, never the task's, with an equal share of its budget.
		const [first, second] = [workers.a1?.requests[0], workers.a2?.requests[0]];
		expect(first?.cwd).not.toBe(second?.cwd);
		expect(first?.cwd).not.toBe(join(worktreesDir, "t0001"));
		expect(first?.task.budgets.usd).toBe(1);
		// The picked change is the task's commit, verified by the queue.
		const [task] = (await store.read()).tasks;
		expect(task?.status).toBe("verified");
		expect(git(repo, "show", `${task?.commit}:answer.txt`)).toBe("42");
		expect(task?.history[0]?.costUsd).toBeCloseTo(0.4, 9);
		// The pull request says how the change was chosen, and the report has a row for each attempt.
		const report = publisher.published[0]?.context.report ?? "";
		expect(report).toContain("## How this change was chosen");
		expect(report).toContain(
			'a2 is the first attempt whose change passed the project\'s checks (test "$(cat answer.txt)" = 42); a1 did not pass `test "$(cat answer.txt)" = 42`.',
		);
		expect(report).toContain(
			"### Attempts at once\n\nt0001 was worked by 2 attempts at once, each in its own copy of the repository, and a2's change was kept.",
		);
		expect(report).toContain("| Attempt | Harness | Model | How it worked | Where | Ended | Cost | Time |");
		expect(report).toMatch(
			/\| a1 \| Relay \| its own default \| straight to the change \| this machine \| finished \| \$0\.20 \| \d+ s \|/u,
		);
		expect(report).toMatch(
			/\| a2 \(kept\) \| Relay \| its own default \| straight to the change \| this machine \| finished \| \$0\.20 \|/u,
		);
		// Said once: the report's table, not the lines it replaced.
		expect(report).not.toContain("- a2 (kept)");
		// The task's committed report has the same table.
		const [verifiedTask] = (await store.read()).tasks;
		const committed = git(repo, "show", `${verifiedTask?.branch}:${verifiedTask?.reportPath}`);
		expect(committed).toContain("### Attempts at once");
		const body = pullRequestBody(
			publisher.published[0]?.task as Task,
			publisher.published[0]?.context as PublishContext,
		);
		expect(body).toContain("## How this change was chosen");
		expect(worked.meta?.pickFor("t0001")?.picked).toBe("a2");
		// The run's log has what was routed and picked; the arms' worktrees are gone.
		const logged = loggedEvents();
		expect(logged.find((event) => event.type === "meta.route")).toMatchObject({
			reason: expect.stringContaining("2 Relay attempts"),
		});
		expect(logged.find((event) => event.type === "meta.pick")).toMatchObject({ picked: "a2" });
		expect(
			lines.some((line) => line.startsWith("t0001 works 2 attempts at once: a1 Relay, its own model; a2 Relay")),
		).toBe(true);
		expect(existsSync(join(stateDir, "meta", "arms", "t0001"))).toBe(false);
		expect(git(repo, "worktree", "list")).not.toContain(join("meta", "arms"));
	});

	it("off: the queue's own runner works the task, and the pull request is as it was", async () => {
		await store.addTask({ title: "Answer", brief: "Write 42 to answer.txt", budgets: { turns: 3 } });
		const plain = new ArmWorker("42");
		const publisher = new CapturingPublisher();
		const worked = queueRunnerFor({
			enabled: false,
			runner: plain,
			publisher,
			meta: () => {
				throw new Error("not while off");
			},
		});
		const summary = await runSupervisor({
			repo,
			store,
			runner: worked.runner,
			commands,
			worktreesDir,
			events,
			...(worked.publisher ? { publisher: worked.publisher } : {}),
		});
		expect(summary.verified).toBe(1);
		expect(plain.requests).toHaveLength(1);
		expect(plain.requests[0]?.cwd).toBe(join(worktreesDir, "t0001"));
		expect(publisher.published[0]?.context.report ?? "").not.toContain("How this change was chosen");
		expect(loggedEvents().some((event) => event.type.startsWith("meta."))).toBe(false);
		expect(existsSync(join(stateDir, "meta"))).toBe(false);
	});

	it("ends the attempt with the verifier's reason when no arm's change passes, and parks the task in the end", async () => {
		await store.addTask({ title: "Answer", brief: "Write 42 to answer.txt", budgets: { turns: 3 } });
		const worked = queueRunnerFor({
			enabled: true,
			runner: new ArmWorker("42"),
			meta: () => metaOptions(() => new ArmWorker("41")),
		});
		const summary = await runSupervisor({ repo, store, runner: worked.runner, commands, worktreesDir, events });
		expect(summary.verified).toBe(0);
		const [task] = (await store.read()).tasks;
		expect(task?.status).toBe("parked");
		expect(task?.history[0]?.outcome).toBe("error");
		expect(task?.history[0]?.detail).toContain(
			"no attempt was good enough to hand over: no attempt's change passed the project's checks: a1 did not pass",
		);
	});

	it("brings a BLOCKED.md the arms left, so the queue handles it as any blocked attempt", async () => {
		await store.addTask({ title: "Answer", brief: "Write 42 to answer.txt", budgets: { turns: 3 } });
		const blocked = new ArmWorker(async (request) => {
			writeFileSync(join(request.cwd, "BLOCKED.md"), "# Blocked\n\nThe service's key is missing.\n");
			return { blocked: true };
		});
		const worked = queueRunnerFor({
			enabled: true,
			runner: new ArmWorker("42"),
			meta: () => metaOptions(() => blocked),
		});
		await runSupervisor({ repo, store, runner: worked.runner, commands, worktreesDir, events });
		const [task] = (await store.read()).tasks;
		expect(task?.history.map((record) => record.outcome)).toEqual(["blocked", "blocked"]);
		expect(task?.status).toBe("parked");
		expect(task?.parkedReason).toContain("The service's key is missing.");
	});

	it("stops every arm when a person cancels the task, and the queue takes it off", async () => {
		const { task } = await store.addTask({ title: "Answer", brief: "Write 42 to answer.txt", budgets: { turns: 3 } });
		writeFileSync(join(stateDir, "supervisor.pid"), `${process.pid}\n`);
		const stopped: string[] = [];
		let started = 0;
		const waiting = (id: string) =>
			new ArmWorker(
				(request) =>
					new Promise<RunResult>((resolve) => {
						request.signal.addEventListener("abort", () => {
							stopped.push(id);
							resolve({ error: "stopped" });
						});
						// Once both arms are working, the person cancels.
						started++;
						if (started === 2)
							void sendControl(stateDir, { action: "cancel", taskId: task.id, note: "not needed now" });
					}),
			);
		const workers: Record<string, ArmWorker> = { a1: waiting("a1"), a2: waiting("a2") };
		const worked = queueRunnerFor({
			enabled: true,
			runner: new ArmWorker("42"),
			meta: () => metaOptions((arm) => workers[arm.id], { attempts: 2, controlPollMs: 25 }),
		});
		await runSupervisor({ repo, store, runner: worked.runner, commands, worktreesDir, events });
		expect(stopped.sort()).toEqual(["a1", "a2"]);
		const [after] = (await store.read()).tasks;
		expect(after?.status).toBe("removed");
		expect(after?.removedReason).toContain("not needed now");
	});

	it("works a task the queue has no checks for with the queue's own runner, as before", async () => {
		const plain = new ArmWorker("42");
		const runner = new MetaTaskRunner({ ...metaOptions(() => undefined), fallback: plain });
		const { task } = await store.addTask({ title: "Set up", brief: "Set up the project", budgets: { turns: 3 } });
		const result = await runner.run({
			task,
			cwd: repo,
			attempt: 1,
			gates: [],
			signal: new AbortController().signal,
		});
		expect(result).toEqual({});
		expect(plain.requests).toHaveLength(1);
	});
});
