/**
 * D-98: parallel attempts in the queue. The switch, the parts' stand-ins and the registry, and the real supervisor
 * working a queue with the meta-harness on and off: each task's arms at once in worktrees of their own (scripted Relay
 * workers), the queue's own checks picking the first that passes, the picked change committed and verified on the
 * task's branch, and the pull request saying how it was chosen. Nothing here reaches a model, E2B or GitHub.
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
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
import { MetaTaskRunner, type MetaTaskRunnerOptions, queueRunnerFor, withPick } from "../src/core/meta/queue-runner.js";
import type { ArmSpec, FinishedAttempt, MetaTask, PickResult, VerifierCheck } from "../src/core/meta/types.js";
import { SettingsManager } from "../src/core/settings-manager.js";
import { installFakeHarnesses } from "./fixtures/fake-harnesses.js";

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
	it("is on unless RELAY_META turns it off (decision 10, 30 Oct 2026)", () => {
		expect(META_DEFAULT).toBe(true);
		expect(metaEnabled({})).toBe(true);
		for (const on of ["1", "true", "yes", "on", " ON "]) expect(metaEnabled({ RELAY_META: on })).toBe(true);
		for (const off of ["0", "false", "no", "off"]) expect(metaEnabled({ RELAY_META: off })).toBe(false);
		// A word that is neither yes nor no leaves it at its default.
		expect(metaEnabled({ RELAY_META: "maybe" })).toBe(true);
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
		setMetaPart("record", undefined);
		setMetaPart("route", undefined);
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
			// These runs verify with the stand-in, so the verifier's proof is off for them: the pull request says how the
			// change was chosen. Unset, the verifier is on with the meta-harness since decision 10 (30 Oct 2026).
			switches: { RELAY_META_VERIFY: "0" },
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
		const recorded: Array<{ attempts: FinishedAttempt[]; pick: PickResult }> = [];
		setMetaPart("record", () => async (_task, _profile, attempts, pick) => {
			recorded.push({ attempts, pick });
		});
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
		// D-98's amendment: what the arms did is written down for the router, each ending as the person stopped it.
		expect(recorded).toHaveLength(1);
		expect(recorded[0]?.attempts.map((attempt) => attempt.ending)).toEqual(["cancelled", "cancelled"]);
		expect(recorded[0]?.pick).toMatchObject({ picked: null, checks: {} });
		expect(recorded[0]?.pick.reason).toBe("a person cancelled the task before its attempts were checked");
		// A cancelled task's arms are gone.
		expect(existsSync(join(stateDir, "meta", "arms", "t0001"))).toBe(false);
	});

	/** A run the daemon stops once a1 has finished and been kept, while a2 still works. */
	async function stopMidTask(): Promise<string> {
		await store.addTask({ title: "Answer", brief: "Write 42 to answer.txt", budgets: { turns: 3, usd: 2 } });
		const kept = join(stateDir, "meta", "arms", "t0001");
		const stop = new AbortController();
		const first: Record<string, ArmWorker> = {
			a1: new ArmWorker("42"),
			a2: new ArmWorker(
				(request) =>
					new Promise<RunResult>((resolve) => {
						request.signal.addEventListener("abort", () => resolve({ error: "stopped" }));
						const watch = setInterval(() => {
							if (!existsSync(join(kept, "a1.json"))) return;
							clearInterval(watch);
							stop.abort();
						}, 20);
					}),
			),
		};
		const before = queueRunnerFor({
			enabled: true,
			runner: new ArmWorker("42"),
			meta: () => metaOptions((arm) => first[arm.id], { attempts: 2 }),
		});
		await runSupervisor({ repo, store, runner: before.runner, commands, worktreesDir, events, signal: stop.signal });
		return kept;
	}

	/** The run after it: a1 is not worked again, a2 is. */
	async function goOn(): Promise<{ second: Record<string, ArmWorker>; lines: string[]; task: Task | undefined }> {
		const second: Record<string, ArmWorker> = { a1: new ArmWorker("42"), a2: new ArmWorker("41") };
		const lines: string[] = [];
		const after = queueRunnerFor({
			enabled: true,
			runner: new ArmWorker("42"),
			meta: () => metaOptions((arm) => second[arm.id], { attempts: 2, log: (line) => lines.push(line) }),
		});
		const summary = await runSupervisor({ repo, store, runner: after.runner, commands, worktreesDir, events });
		expect(summary.verified).toBe(1);
		const [task] = (await store.read()).tasks;
		return { second, lines, task };
	}

	it("goes on with a task the run stopped in the middle of: the finished arm is kept, only the other starts again", async () => {
		const kept = await stopMidTask();
		const [stopped] = (await store.read()).tasks;
		expect(stopped?.status).toBe("queued");
		// Kept: a1's copy and what it left, and what the router said; a2's copy is gone.
		expect(existsSync(join(kept, "a1.json"))).toBe(true);
		expect(existsSync(join(kept, "a1", "answer.txt"))).toBe(true);
		expect(existsSync(join(kept, "plan.json"))).toBe(true);
		expect(existsSync(join(kept, "a2"))).toBe(false);
		expect(existsSync(join(kept, "a2.json"))).toBe(false);
		// What a1 spent is in the stopped attempt's record, and the kept arm says so.
		expect(stopped?.history.at(-1)?.costUsd).toBeCloseTo(0.2, 9);
		expect((JSON.parse(readFileSync(join(kept, "a1.json"), "utf8")) as { counted?: boolean }).counted).toBe(true);

		const { second, lines, task } = await goOn();
		expect(second.a1?.requests).toHaveLength(0);
		expect(second.a2?.requests).toHaveLength(1);
		expect(task?.status).toBe("verified");
		expect(git(repo, "show", `${task?.commit}:answer.txt`)).toBe("42");
		expect(lines).toContain("t0001 goes on with the attempts an earlier run of it started from the same commit");
		expect(lines.some((line) => line.includes("arm a1 (Relay, its own model) finished in an earlier run"))).toBe(
			true,
		);
		// What a1 spent was counted once, in the run it ran in.
		expect(task?.history.at(-1)?.costUsd).toBeCloseTo(0.2, 9);
		// Done, so the copies are gone.
		expect(existsSync(kept)).toBe(false);
		expect(git(repo, "worktree", "list")).not.toContain(join("meta", "arms"));
	});

	it("counts a kept arm's spend in the run that uses it when the run it ran in was killed before it could", async () => {
		const kept = await stopMidTask();
		// As a run killed outright leaves it: the arm kept, its spend never handed to the queue.
		const file = join(kept, "a1.json");
		const record = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
		delete record.counted;
		writeFileSync(file, JSON.stringify(record));
		const { second, task } = await goOn();
		expect(second.a1?.requests).toHaveLength(0);
		expect(task?.history.at(-1)?.costUsd).toBeCloseTo(0.4, 9);
	});

	it("keeps a paused task's finished arms for the run that resumes it, and records the pause for the router", async () => {
		const { task: added } = await store.addTask({
			title: "Answer",
			brief: "Write 42 to answer.txt",
			budgets: { turns: 3, usd: 2 },
		});
		const kept = join(stateDir, "meta", "arms", "t0001");
		let a2Calls = 0;
		const workers: Record<string, ArmWorker> = {
			a1: new ArmWorker("42"),
			a2: new ArmWorker(async (request) => {
				a2Calls++;
				if (a2Calls > 1) {
					writeFileSync(join(request.cwd, "answer.txt"), "41\n");
					return {};
				}
				return new Promise<RunResult>((resolve) => {
					request.signal.addEventListener("abort", () => resolve({ error: "stopped" }));
					const watch = setInterval(() => {
						if (!existsSync(join(kept, "a1.json"))) return;
						clearInterval(watch);
						void sendControl(stateDir, { action: "pause", taskId: added.id, reason: "lunch" });
					}, 20);
				});
			}),
		};
		const recorded: Array<FinishedAttempt["ending"][]> = [];
		setMetaPart("record", () => async (_task, _profile, attempts) => {
			recorded.push(attempts.map((attempt) => attempt.ending));
		});
		const worked = queueRunnerFor({
			enabled: true,
			runner: new ArmWorker("42"),
			meta: () => metaOptions((arm) => workers[arm.id], { attempts: 2, controlPollMs: 25 }),
		});
		await runSupervisor({ repo, store, runner: worked.runner, commands, worktreesDir, events });
		if ((await store.read()).tasks[0]?.status !== "verified") {
			await runSupervisor({ repo, store, runner: worked.runner, commands, worktreesDir, events });
		}
		const [task] = (await store.read()).tasks;
		expect(task?.status).toBe("verified");
		expect(git(repo, "show", `${task?.commit}:answer.txt`)).toBe("42");
		// a1 worked once, before the pause; a2 was started again.
		expect(workers.a1?.requests).toHaveLength(1);
		expect(a2Calls).toBe(2);
		// The paused run is written down as paused, every arm of it, so the router counts it neither way.
		expect(recorded[0]).toEqual(["paused", "paused"]);
		expect(recorded[1]).toEqual(["finished", "finished"]);
	});

	it("gives a Claude Code arm a person's message as one more round, through the control channel", async () => {
		const { task: added } = await store.addTask({
			title: "Answer",
			brief: "Write 42 to answer.txt",
			budgets: { turns: 3, usd: 2 },
		});
		const bin = join(root, "bin");
		const home = join(root, "home");
		mkdirSync(home, { recursive: true });
		installFakeHarnesses(bin);
		setMetaPart("route", () => async (task) => ({
			arms: [
				{ id: "a1", harness: "claude-code", model: "default", strategy: "direct", budgetUsd: 2, where: "local" },
			],
			budgetUsd: task.budgetUsd,
			reason: "one Claude Code arm, for the test",
		}));
		const prompts = join(home, "claude-prompts.jsonl");
		const steering = setInterval(() => {
			if (!existsSync(prompts)) return;
			clearInterval(steering);
			void sendControl(stateDir, { action: "message", taskId: added.id, text: "also leave a note" });
		}, 20);
		const worked = queueRunnerFor({
			enabled: true,
			runner: new ArmWorker("42"),
			meta: () =>
				metaOptions(() => undefined, {
					controlPollMs: 25,
					// E8: the fake reads what to do from FAKE_* variables, which the person's allow-list lets through.
					armEnv: ["FAKE_*"],
					env: {
						PATH: `${bin}${delimiter}${dirname(process.execPath)}${delimiter}/usr/bin${delimiter}/bin`,
						HOME: home,
						FAKE_CLAUDE_MODE: "file",
						FAKE_CLAUDE_FILE: "answer.txt",
						FAKE_CLAUDE_TEXT: "42\n",
						FAKE_CLAUDE_DELAY_MS: "1500",
					},
				}),
		});
		await runSupervisor({ repo, store, runner: worked.runner, commands, worktreesDir, events });
		clearInterval(steering);
		const [task] = (await store.read()).tasks;
		expect(task?.status).toBe("verified");
		const asked = readFileSync(prompts, "utf8")
			.trim()
			.split("\n")
			.map((line) => (JSON.parse(line) as { prompt: string }).prompt);
		expect(asked).toHaveLength(2);
		expect(asked[1]).toContain("A person watching the run says: also leave a note");
		// The round's work is in the change handed over, and the report's steering says it was given.
		expect(git(repo, "show", `${task?.commit}:steered.txt`)).toBe("steered");
		expect(loggedEvents()).toContainEqual(
			expect.objectContaining({ type: "control.applied", action: "message", text: "also leave a note", arm: "a1" }),
		);
	});

	it("counts an arm's E2B sandbox in the task's spend, and shows it on the task's report", async () => {
		await store.addTask({ title: "Answer", brief: "Write 42 to answer.txt", budgets: { turns: 3, usd: 2 } });
		// A Relay arm in E2B: its worker reports its sandbox as a queue attempt in E2B does (D-89).
		const inE2B = new ArmWorker(async (request) => {
			writeFileSync(join(request.cwd, "answer.txt"), "42\n");
			request.onEvent?.({ type: "attempt.sandbox", attempt: 1, sandboxId: "sbx-7", seconds: 600, usd: 0.05 });
			request.onCost?.(0.2);
			return {};
		});
		const publisher = new CapturingPublisher();
		const worked = queueRunnerFor({
			enabled: true,
			runner: new ArmWorker("42"),
			publisher,
			meta: () => metaOptions(() => inE2B),
		});
		await runSupervisor({
			repo,
			store,
			runner: worked.runner,
			commands,
			worktreesDir,
			events,
			publisher: worked.publisher as TaskPublisher,
		});
		const [task] = (await store.read()).tasks;
		expect(task?.status).toBe("verified");
		expect(task?.history.at(-1)?.costUsd).toBeCloseTo(0.25, 9);
		const sandbox = loggedEvents().find((event) => event.type === "attempt.sandbox");
		expect(sandbox).toMatchObject({ arm: "a1", inSpend: true, usd: 0.05 });
		const report = publisher.published[0]?.context.report ?? "";
		expect(report).toContain("| $0.25, $0.05 of it E2B |");
		expect(report).toContain("of which $0.05, for attempts worked at once, is in the spend above");
	});

	it("puts the table of attempts in the pull request itself when the report could not be written", () => {
		const picked = {
			pick: { picked: "a1", checks: {}, repaired: false, reason: "a1 passed", costUsd: 0 },
			attempts: [attempt("a1"), attempt("a2", { ending: "failed", error: "Codex is not installed" })],
		};
		const text = withPick(undefined, { title: "Answer" }, picked);
		expect(text).toContain("## How this change was chosen\n\na1 passed.");
		expect(text).toContain("| a1 (kept) | Relay |");
		expect(text).toContain(
			"| a2 | Relay | its own default | straight to the change | this machine | failed: Codex is not installed |",
		);
		// With the report's table, the reason alone.
		const withTable = withPick("# Report\n\n### Attempts at once\n\n| Attempt |\n", { title: "Answer" }, picked);
		expect(withTable.match(/\| Attempt \|/gu)).toHaveLength(1);
	});

	it("removes, as a run starts, the arms of a task that is no longer waiting or worked", async () => {
		await store.addTask({ title: "Answer", brief: "Write 42 to answer.txt", budgets: { turns: 3 } });
		const stray = join(stateDir, "meta", "arms", "t0042", "a1");
		mkdirSync(stray, { recursive: true });
		writeFileSync(`${stray}.json`, "{}\n");
		const worked = queueRunnerFor({
			enabled: true,
			runner: new ArmWorker("42"),
			meta: () => metaOptions(() => new ArmWorker("42")),
		});
		await runSupervisor({ repo, store, runner: worked.runner, commands, worktreesDir, events });
		expect(existsSync(join(stateDir, "meta", "arms", "t0042"))).toBe(false);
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
