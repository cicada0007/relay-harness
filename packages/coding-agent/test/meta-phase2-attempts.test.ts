/**
 * One attempt by default (D-116). In the 12-task benchmark almost every piece was rated hard, so the router's table
 * gave it two attempts at once: the second cost about 30% of the spend and was needed in at most 8 of 57 pieces. Now a
 * task starts one attempt, and the next one in its plan only after the one before it failed a check Relay ran itself,
 * one after another; a hard task's attempts go at once only when the person turned racing on (`meta.race`, the
 * founder's decision 17), and a person's own `meta.attempts` still means that many at once. The real supervisor and
 * meta runner, scripted workers, the queue's own checks; no model, no sandbox.
 */

import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	type QueueCommands,
	QueueStore,
	RunEventLog,
	type RunRequest,
	type RunResult,
	runSupervisor,
	type Task,
	type TaskRunner,
} from "@relay/supervisor";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setMetaPart, standInRoute } from "../src/core/meta/parts.js";
import { MetaTaskRunner, type MetaTaskRunnerOptions, racesAtOnce, whyNextArm } from "../src/core/meta/queue-runner.js";
import type { ArmSpec, FinishedAttempt, RoutePlan } from "../src/core/meta/types.js";
import { SettingsManager } from "../src/core/settings-manager.js";
import { type Kit, LOCKFILE_TEST, makeKit } from "./meta-phase2-kit.js";

const arm = (id: string, strategy: ArmSpec["strategy"] = "direct"): ArmSpec => ({
	id,
	harness: "relay",
	model: "default",
	strategy,
	budgetUsd: 1,
	where: "local",
});

/** The plan the router's table gives a hard task with one agent signed in: two attempts, going about it differently. */
const TWO_ARMS: RoutePlan = {
	arms: [arm("a1"), arm("a2", "plan-first")],
	budgetUsd: 3,
	reason: "A hard feature: two attempts.",
};

describe("which plans are worked at once, and what starts the next attempt", () => {
	it("races only a hard task with racing on, or a plan the person asked for at once", () => {
		expect(racesAtOnce(TWO_ARMS, { difficulty: "hard" }, false)).toBe(false);
		expect(racesAtOnce(TWO_ARMS, { difficulty: "hard" }, true)).toBe(true);
		expect(racesAtOnce(TWO_ARMS, { difficulty: "medium" }, true)).toBe(false);
		expect(racesAtOnce(TWO_ARMS, { difficulty: "easy" }, true)).toBe(false);
		expect(racesAtOnce({ ...TWO_ARMS, atOnce: true }, { difficulty: "easy" }, false)).toBe(true);
		expect(racesAtOnce({ ...TWO_ARMS, arms: [arm("a1")] }, { difficulty: "hard" }, true)).toBe(false);
	});

	it("marks the person's own meta.attempts as asked for at once, and one attempt as not", async () => {
		const route = (attempts?: number) =>
			standInRoute({
				checks: [],
				e2b: false,
				queueChecks: async () => [],
				runArms: async () => [],
				...(attempts === undefined ? {} : { attempts }),
			})(
				{ id: "t1", repoDir: "/r", projectKey: "l/r", request: "x", baseCommit: "abc", budgetUsd: 4 },
				{
					kind: "other",
					difficulty: "easy",
					runnable: { ok: true, checks: [] },
					reason: "",
				},
			);
		expect((await route(3)).atOnce).toBe(true);
		expect((await route()).atOnce).toBeUndefined();
	});

	it("reads meta.race from the settings, off unless it is true", () => {
		expect(SettingsManager.inMemory().getMetaRace()).toBe(false);
		expect(SettingsManager.inMemory({ meta: { race: true } }).getMetaRace()).toBe(true);
		expect(SettingsManager.inMemory({ meta: { race: "yes" as unknown as boolean } }).getMetaRace()).toBe(false);
	});

	it("starts the next attempt for a failed check of Relay's own, a failed arm or no change, and for nothing else", () => {
		const attempt = (extra: Partial<FinishedAttempt> = {}): FinishedAttempt => ({
			arm: arm("a1"),
			worktree: "/w",
			baseCommit: "abc",
			diff: "diff --git a/src/index.js b/src/index.js\n+x\n",
			steps: [],
			costUsd: 0.1,
			durationMs: 1,
			ending: "finished",
			...extra,
		});
		const verdict = (failed?: string[]) => ({
			armId: "a1",
			proven: false,
			reason: "",
			...(failed ? { failed } : {}),
		});
		expect(whyNextArm(attempt(), verdict(["`npm test`"]))).toBe("failed `npm test`");
		expect(whyNextArm(attempt(), verdict(["Test integrity"]))).toBe("failed Test integrity");
		expect(whyNextArm(attempt({ ending: "failed", error: "the session was stuck" }), undefined)).toBe(
			"failed (the session was stuck)",
		);
		expect(whyNextArm(attempt({ diff: "" }), verdict())).toBe("changed nothing");
		// Proven, or failing only what a repair try is for (a requirement, a reviewer): no second attempt.
		expect(whyNextArm(attempt(), { armId: "a1", proven: true, reason: "" })).toBeUndefined();
		expect(whyNextArm(attempt(), verdict())).toBeUndefined();
		// Not checked yet (no room in the budget while arms may still spend): the pick decides, with one attempt.
		expect(whyNextArm(attempt(), undefined)).toBeUndefined();
		// Blocked by something outside the repository, or stopped with the task: another attempt would meet the same.
		expect(
			whyNextArm(attempt({ diff: "diff --git a/BLOCKED.md b/BLOCKED.md\n+no key\n" }), verdict(["`npm test`"])),
		).toBeUndefined();
		expect(whyNextArm(attempt({ ending: "timed-out" }), verdict(["`npm test`"]))).toBeUndefined();
		expect(whyNextArm(attempt({ ending: "cancelled" }), verdict(["`npm test`"]))).toBeUndefined();
	});
});

describe("the verifier says which of Relay's own checks an attempt failed as its arm ends", () => {
	let kit: Kit;
	beforeEach(() => {
		kit = makeKit();
	});
	afterEach(() => kit.dispose());

	const check = async (files: Record<string, string>) => {
		const session = kit.verifier().start?.(kit.task(), kit.profile, { armsHeldUsd: () => 0 });
		if (!session) throw new Error("the verifier checks attempts as they end");
		return session.check(await kit.attempt(kit.arm("a1"), files));
	};

	it("names a failed project check and a weakened test, and nothing for a requirement not met", async () => {
		kit.machine.passes = () => false;
		expect((await check({ "src/index.js": "export const a = 1;\n" })).failed).toEqual(["`npm test`"]);
		kit.machine.passes = () => true;
		const weakened = LOCKFILE_TEST.replace('\tassert.throws(() => parseLockfile(""), LockfileError);\n', "");
		expect((await check({ "test/lockfile.test.js": weakened })).failed).toEqual(["Test integrity"]);
		kit.answers.verdicts = (_user, count) =>
			Array.from({ length: count }, () => ({ verdict: "not met" as const, evidence: "src/index.js does not" }));
		const soft = await check({ "src/index.js": "export const b = 2;\n" });
		expect(soft).toMatchObject({ proven: false });
		expect(soft.failed).toBeUndefined();
	});
});

describe("a queue task starts one attempt, and the next only after the first fails Relay's own checks", () => {
	let kit: Kit;
	let stateDir: string;
	let store: QueueStore;
	let events: RunEventLog;
	let lines: string[];
	let order: string[];
	const commands: QueueCommands = { initialize: [], maintenance: [], gates: ['test "$(cat answer.txt)" = 42'] };

	beforeEach(async () => {
		kit = makeKit();
		stateDir = join(kit.root, "state");
		store = await QueueStore.init(stateDir, {
			repo: { owner: "local", name: "tern", path: kit.repo },
			baseBranch: "main",
		});
		events = new RunEventLog(join(kit.root, "run"), "run-1");
		lines = [];
		order = [];
		setMetaPart("route", () => async () => TWO_ARMS);
	});
	afterEach(() => {
		setMetaPart("route", undefined);
		kit.dispose();
	});

	/** A scripted Relay worker for one arm: it writes its answer, or nothing for `null`, and says when it ran. */
	const worker = (
		id: string,
		answer: string | null,
		gate?: Promise<void>,
	): TaskRunner & { requests: RunRequest[] } => {
		const requests: RunRequest[] = [];
		return {
			requests,
			run: async (request: RunRequest): Promise<RunResult> => {
				requests.push(request);
				order.push(`${id} starts`);
				if (gate) await gate;
				if (answer !== null) writeFileSync(join(request.cwd, "answer.txt"), `${answer}\n`);
				request.onCost?.(0.2);
				order.push(`${id} ends`);
				return {};
			},
		};
	};

	const hard = {
		size: "L",
		risk: "high",
		kind: "code",
		crossFile: true,
		singleLanguage: true,
		testsExist: true,
	} as const;

	async function run(
		workers: Record<string, TaskRunner>,
		extra: Partial<MetaTaskRunnerOptions> = {},
		profile: Task["profile"] = hard,
	) {
		await store.addTask({
			title: "Answer",
			brief: "Write 42 to answer.txt",
			budgets: { turns: 3, usd: 3 },
			...(profile ? { profile } : {}),
		});
		const meta = new MetaTaskRunner({
			repo: kit.repo,
			projectKey: "local/tern",
			queueDir: stateDir,
			commands,
			fallback: { run: async () => ({ error: "the queue's own runner is not used here" }) },
			relayRunner: (spec) => workers[spec.id],
			worktreesDir: join(stateDir, "worktrees"),
			e2b: false,
			switches: { RELAY_META_VERIFY: "0" },
			log: (line) => lines.push(line),
			...extra,
		});
		const summary = await runSupervisor({
			repo: kit.repo,
			store,
			runner: meta,
			publisher: meta.publisher({
				publish: async () => ({ number: 7, url: "https://github.com/local/tern/pull/7" }),
			}),
			commands,
			worktreesDir: join(stateDir, "worktrees"),
			events,
		});
		const logged = readFileSync(events.file, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as { type: string; [key: string]: unknown });
		const [task] = (await store.read()).tasks;
		return { summary, logged, task };
	}

	it("never starts the second attempt of a hard task whose first passes, with racing off", async () => {
		const workers = { a1: worker("a1", "42"), a2: worker("a2", "42") };
		const { summary, logged, task } = await run(workers);

		expect(summary.verified).toBe(1);
		expect(order).toEqual(["a1 starts", "a1 ends"]);
		expect(workers.a2.requests).toHaveLength(0);
		// The route names the attempt that starts, and the one held back.
		const routes = logged.filter((event) => event.type === "meta.route");
		expect(routes).toHaveLength(1);
		expect((routes[0]?.arms as ArmSpec[]).map((spec) => spec.id)).toEqual(["a1"]);
		expect((routes[0]?.later as ArmSpec[]).map((spec) => spec.id)).toEqual(["a2"]);
		expect(routes[0]?.reason).toBe(
			"A hard feature: two attempts. Racing is off (meta.race), so one attempt starts, and the next only if it fails Relay's own checks.",
		);
		expect(lines).toContain(
			"t0001 works 1 attempt first: a1 Relay, its own model; then, only if it fails Relay's own checks: a2 Relay, its own model, plan-first (A hard feature: two attempts. Racing is off (meta.race), so one attempt starts, and the next only if it fails Relay's own checks.)",
		);
		expect(lines).toContain("t0001 starts no second attempt: a1 is proven");
		// An attempt that never started is not said to have been stopped.
		expect(lines.some((line) => line.includes("are stopped"))).toBe(false);
		expect(logged.find((event) => event.type === "meta.proven")).toMatchObject({ arm: "a1", stopped: [] });
		expect(logged.find((event) => event.type === "meta.pick")).toMatchObject({ picked: "a1" });
		expect((logged.find((event) => event.type === "meta.pick")?.attempts as unknown[]).length).toBe(1);
		// One attempt's spend, not two.
		expect(task?.history[0]?.costUsd).toBeCloseTo(0.2, 9);
	});

	it("starts the second attempt only after the first has ended and failed a check, and keeps the one that passes", async () => {
		const workers = { a1: worker("a1", "41"), a2: worker("a2", "42") };
		const { summary, logged, task } = await run(workers);

		expect(summary.verified).toBe(1);
		// One after another, never at once.
		expect(order).toEqual(["a1 starts", "a1 ends", "a2 starts", "a2 ends"]);
		expect(lines).toContain(
			't0001 starts a2 (Relay, its own model, plan-first), as a1 failed test "$(cat answer.txt)" = 42',
		);
		const routes = logged.filter((event) => event.type === "meta.route");
		expect(routes.map((event) => (event.arms as ArmSpec[]).map((spec) => spec.id))).toEqual([["a1"], ["a1", "a2"]]);
		expect(routes[1]).toMatchObject({
			next: true,
			reason: 'a2 starts, as a1 failed test "$(cat answer.txt)" = 42.',
		});
		expect(logged.find((event) => event.type === "meta.pick")).toMatchObject({ picked: "a2", inTurn: true });
		expect(task?.history[0]?.costUsd).toBeCloseTo(0.4, 9);
		// Each attempt had the share the router gave it: a second attempt never spends more than the plan allowed.
		expect(workers.a1.requests[0]?.task.budgets.usd).toBe(1);
		expect(workers.a2.requests[0]?.task.budgets.usd).toBe(1);
	});

	it("says in the task's report that the attempts went one after another", async () => {
		const { task } = await run({ a1: worker("a1", "41"), a2: worker("a2", "42") });
		const text = committedReport(kit, task);
		expect(text).toContain(
			"t0001 was worked by 2 attempts, one after another, each in its own copy of the repository: a later one started only because the one before it failed Relay's own checks, and a2's change was kept.",
		);
		expect(text).not.toContain("attempts at once, each");
	});

	it("starts the second attempt when the first changed nothing", async () => {
		const workers = { a1: worker("a1", null), a2: worker("a2", "42") };
		const { summary } = await run(workers);
		expect(summary.verified).toBe(1);
		expect(order).toEqual(["a1 starts", "a1 ends", "a2 starts", "a2 ends"]);
		expect(lines).toContain("t0001 starts a2 (Relay, its own model, plan-first), as a1 changed nothing");
	});

	it("works a hard task's attempts at once when racing is on, as before", async () => {
		let release!: () => void;
		const both = new Promise<void>((resolve) => {
			release = resolve;
		});
		// Neither goes on until both have started: proof they ran at once.
		const started = { count: 0 };
		const together = (id: string, answer: string): TaskRunner => {
			const inner = worker(id, answer, both);
			return {
				run: async (request) => {
					if (++started.count === 2) release();
					return inner.run(request);
				},
			};
		};
		const { summary, logged } = await run({ a1: together("a1", "41"), a2: together("a2", "42") }, { race: true });

		expect(summary.verified).toBe(1);
		expect(order.slice(0, 2).sort()).toEqual(["a1 starts", "a2 starts"]);
		const routes = logged.filter((event) => event.type === "meta.route");
		expect(routes).toHaveLength(1);
		expect((routes[0]?.arms as ArmSpec[]).map((spec) => spec.id)).toEqual(["a1", "a2"]);
		expect(routes[0]?.later).toBeUndefined();
		expect(lines.some((line) => line.startsWith("t0001 works 2 attempts at once: a1 Relay"))).toBe(true);
		expect(logged.find((event) => event.type === "meta.pick")).toMatchObject({ picked: "a2" });
		expect(logged.find((event) => event.type === "meta.pick")?.inTurn).toBeUndefined();
	});

	it("works a task that is not hard one attempt at a time even with racing on", async () => {
		const workers = { a1: worker("a1", "42"), a2: worker("a2", "42") };
		const { logged } = await run(workers, { race: true }, { ...hard, size: "M" });

		expect(order).toEqual(["a1 starts", "a1 ends"]);
		expect(workers.a2.requests).toHaveLength(0);
		expect(logged.find((event) => event.type === "meta.route")?.reason).toBe(
			"A hard feature: two attempts. Racing is on for hard tasks only, and this one is medium, so one attempt starts, and the next only if it fails Relay's own checks.",
		);
	});
});

/** The task's committed report, read from its branch. */
function committedReport(kit: Kit, task: Task | undefined): string {
	if (!task?.reportPath) return "";
	return execFileSync("git", ["show", `${task.branch}:${task.reportPath}`], { cwd: kit.repo, encoding: "utf8" });
}
