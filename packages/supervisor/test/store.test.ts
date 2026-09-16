import { spawn } from "node:child_process";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	acquireSupervisorLock,
	DEFAULT_TURN_BUDGET,
	MAX_ATTEMPTS,
	orderedTasks,
	QueueStore,
	runningSupervisorPid,
	slugify,
} from "../src/store.js";
import { localRepo, scratch } from "./helpers.js";

describe("QueueStore", () => {
	let dir: string;
	let store: QueueStore;

	beforeEach(async () => {
		dir = scratch("queue-store-");
		store = await QueueStore.init(dir, { repo: localRepo("/repo"), baseBranch: "main" });
	});

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	it("adds a queued task on relay/<slug> with two attempts and the default turn budget", async () => {
		const { task, created } = await store.addTask({
			title: "Fix the session expiry off-by-one",
			brief: "Fix the session expiry off-by-one\n\nUsers are logged out a minute early.",
		});

		expect(created).toBe(true);
		expect(task).toMatchObject({
			id: "t0001",
			slug: "fix-the-session-expiry-off-by-one",
			branch: "relay/fix-the-session-expiry-off-by-one",
			status: "queued",
			priority: "normal",
			source: { kind: "text" },
			attempts: 0,
			maxAttempts: MAX_ATTEMPTS,
			budgets: { turns: DEFAULT_TURN_BUDGET },
		});
		expect(MAX_ATTEMPTS).toBe(2);
	});

	it("assigns unique ids and slugs under concurrent writers", async () => {
		const added = await Promise.all(
			Array.from({ length: 20 }, () => store.addTask({ title: "Same title", brief: "Same title" })),
		);

		expect(new Set(added.map(({ task }) => task.id)).size).toBe(20);
		expect(new Set(added.map(({ task }) => task.slug)).size).toBe(20);
		expect((await store.read()).tasks).toHaveLength(20);
	});

	it("runs by priority, then by arrival", async () => {
		await store.addTask({ title: "normal first", brief: "a" });
		await store.addTask({ title: "low", brief: "b", priority: "low" });
		await store.addTask({ title: "high", brief: "c", priority: "high" });
		await store.addTask({ title: "normal second", brief: "d" });

		const claimed: string[] = [];
		for (let claim = await store.claimNext(); claim.task; claim = await store.claimNext()) {
			claimed.push(claim.task.title);
		}

		expect(claimed).toEqual(["high", "normal first", "normal second", "low"]);
		expect(orderedTasks((await store.read()).tasks).map((task) => task.title)).toEqual(claimed);
	});

	it("keeps a task's own turn and spend budgets, and refuses nonsense ones", async () => {
		const { task } = await store.addTask({ title: "budgeted", brief: "x", budgets: { turns: 12, usd: 1.5 } });
		expect(task.budgets).toEqual({ turns: 12, usd: 1.5 });

		await expect(store.addTask({ title: "bad", brief: "x", budgets: { turns: 0 } })).rejects.toThrow("turn budget");
		await expect(store.addTask({ title: "bad", brief: "x", budgets: { usd: -1 } })).rejects.toThrow("spend budget");
		await expect(store.addTask({ title: "  ", brief: " " })).rejects.toThrow("needs some text");
	});

	it("imports an issue once, and again only after it was removed", async () => {
		const source = {
			kind: "issue" as const,
			repo: "acme/app",
			number: 42,
			url: "https://github.com/acme/app/issues/42",
		};
		const first = await store.addTask({ title: "Issue 42", brief: "Issue 42", source });
		const again = await store.addTask({ title: "Issue 42 renamed", brief: "Issue 42", source });

		expect(again.created).toBe(false);
		expect(again.task.id).toBe(first.task.id);

		await store.removeTask(first.task.id);
		expect((await store.addTask({ title: "Issue 42", brief: "Issue 42", source })).created).toBe(true);
	});

	it("waits to run a dependent task until the task it builds on is verified", async () => {
		const upstream = (await store.addTask({ title: "upstream", brief: "a" })).task;
		await store.addTask({ title: "dependent", brief: "b", dependsOn: upstream.id, priority: "high" });

		expect((await store.claimNext()).task?.id).toBe(upstream.id);
		expect((await store.claimNext()).task).toBeUndefined();

		await store.update(upstream.id, (task) => {
			task.status = "verified";
		});
		expect((await store.claimNext()).task?.title).toBe("dependent");
	});

	it("parks every task down a chain whose upstream was parked, and names why", async () => {
		const a = (await store.addTask({ title: "a", brief: "a" })).task;
		const b = (await store.addTask({ title: "b", brief: "b", dependsOn: a.id })).task;
		await store.addTask({ title: "c", brief: "c", dependsOn: b.id });
		await store.update(a.id, (task) => {
			task.status = "parked";
		});

		const claim = await store.claimNext();

		expect(claim.task).toBeUndefined();
		expect(claim.parked.map((task) => [task.id, task.parkedReason])).toEqual([
			["t0002", "upstream t0001 parked"],
			["t0003", "upstream t0002 parked"],
		]);
	});

	it("refuses to build on an unknown or removed task", async () => {
		await expect(store.addTask({ title: "x", brief: "x", dependsOn: "t0099" })).rejects.toThrow(
			"Unknown task: t0099",
		);
		const removed = (await store.addTask({ title: "gone", brief: "gone" })).task;
		await store.removeTask(removed.id);
		await expect(store.addTask({ title: "x", brief: "x", dependsOn: removed.id })).rejects.toThrow("was removed");
	});

	it("removes a task by hand, but not one that is running", async () => {
		const { task } = await store.addTask({ title: "running", brief: "x" });
		await store.claimNext();

		await expect(store.removeTask(task.id)).rejects.toThrow("is running");
		await store.update(task.id, (current) => {
			current.status = "queued";
		});
		expect((await store.removeTask(task.id)).status).toBe("removed");
		await expect(store.removeTask(task.id)).rejects.toThrow("already removed");
	});

	it("puts tasks a dead run left running back in the queue, recording the lost attempt", async () => {
		await store.addTask({ title: "interrupted", brief: "x" });
		await store.claimNext();

		const recovered = await store.recoverInterrupted();

		expect(recovered.requeued).toHaveLength(1);
		expect(recovered.parked).toEqual([]);
		const [task] = (await store.read()).tasks;
		expect(task?.status).toBe("queued");
		expect(task?.attempts).toBe(0);
		expect(task?.recoveries).toBe(1);
		expect(task?.history.map((entry) => entry.outcome)).toEqual(["interrupted"]);
	});

	it("parks a task when a third run dies during the same attempt", async () => {
		await store.addTask({ title: "keeps stopping", brief: "x" });
		// Two dead runs are recovered (D-41).
		for (let run = 1; run <= 2; run++) {
			await store.claimNext();
			expect((await store.recoverInterrupted()).requeued).toHaveLength(1);
		}
		await store.claimNext();

		const recovered = await store.recoverInterrupted();

		expect(recovered.requeued).toEqual([]);
		expect(recovered.parked.map((task) => task.parkedReason)).toEqual(["runs stopped during attempt 1 3 times"]);
		const [task] = (await store.read()).tasks;
		expect(task?.status).toBe("parked");
		expect(task?.attempts).toBe(0);
		expect(task?.history.map((entry) => entry.outcome)).toEqual(["interrupted", "interrupted", "interrupted"]);
	});

	it("keeps its base branch when opened again, but follows the checkout if it moved", async () => {
		await store.addTask({ title: "kept", brief: "x" });

		const reopened = await QueueStore.init(dir, { repo: localRepo("/moved"), baseBranch: "develop" });
		const queue = await reopened.read();

		expect(queue.baseBranch).toBe("main");
		expect(queue.repo.path).toBe("/moved");
		expect(queue.tasks).toHaveLength(1);
	});

	it("claims nothing while paused, keeps what it had, and claims again once resumed (D-54)", async () => {
		await store.addTask({ title: "Waiting", brief: "Waiting" });

		const paused = await store.pause("  reviewing costs  ", 1_000);
		expect(paused).toEqual({ at: 1_000, reason: "reviewing costs" });
		// Pausing again keeps the first reason and time.
		expect(await store.pause("other", 2_000)).toEqual({ at: 1_000, reason: "reviewing costs" });

		const claim = await store.claimNext();
		expect(claim.task).toBeUndefined();
		expect(claim.paused).toEqual({ at: 1_000, reason: "reviewing costs" });
		expect((await store.read()).tasks[0]?.status).toBe("queued");

		expect(await store.resume()).toBe(true);
		expect(await store.resume()).toBe(false);
		expect((await store.claimNext()).task?.id).toBe("t0001");
	});

	it("gives a parked task one more attempt, with the person's note and raised budgets (D-54)", async () => {
		const { task } = await store.addTask({ title: "Flaky", brief: "Flaky", budgets: { turns: 10 } });
		await store.update(task.id, (current) => {
			current.status = "parked";
			current.attempts = 2;
			current.lastFailure = "npm test failed";
			current.parkedReason = "npm test failed (attempt 2 of 2)";
			current.finishedAt = 5;
			current.history.push({ attempt: 2, startedAt: 1, finishedAt: 5, outcome: "gate_failed" });
		});

		const retried = await store.retryTask(task.id, { note: "The fixture is fixed", budgets: { turns: 40, usd: 2 } });

		expect(retried).toMatchObject({ status: "queued", attempts: 2, maxAttempts: 3, budgets: { turns: 40, usd: 2 } });
		expect(retried.parkedReason).toBeUndefined();
		expect(retried.finishedAt).toBeUndefined();
		expect(retried.lastFailure).toBe("npm test failed\n\nA person sent the task back: The fixture is fixed");
		await expect(store.retryTask(task.id)).rejects.toThrow("only a parked task can be retried");
		await expect(store.retryTask(task.id, { budgets: { turns: 0 } })).rejects.toThrow("positive whole number");
	});

	it("tells a retried blocked task to delete its note, and will not retry what builds on a parked task", async () => {
		const { task: first } = await store.addTask({ title: "Blocked", brief: "Blocked" });
		const { task: second } = await store.addTask({ title: "After", brief: "After", dependsOn: first.id });
		for (const id of [first.id, second.id]) {
			await store.update(id, (current) => {
				current.status = "parked";
				current.attempts = 1;
				current.parkedReason = "The agent reported it is blocked: no staging key.";
				current.history.push({ attempt: 1, startedAt: 1, finishedAt: 2, outcome: "blocked" });
			});
		}

		await expect(store.retryTask(second.id)).rejects.toThrow(`builds on ${first.id}, which is parked`);
		const retried = await store.retryTask(first.id);
		expect(retried.lastFailure).toContain("Delete BLOCKED.md once what it asked for is resolved");
		expect(retried.maxAttempts).toBe(2);
	});

	it("changes the priority of a waiting task only", async () => {
		const { task } = await store.addTask({ title: "Later", brief: "Later" });
		expect((await store.setPriority(task.id, "high")).priority).toBe("high");
		await store.claimNext();
		await expect(store.setPriority(task.id, "low")).rejects.toThrow("only a waiting task's priority can change");
	});
});

describe("slugify", () => {
	it("keeps lowercase ASCII words joined by hyphens", () => {
		expect(slugify("Fix the session expiry off-by-one!")).toBe("fix-the-session-expiry-off-by-one");
		expect(slugify("Café déjà vu")).toBe("cafe-deja-vu");
		expect(slugify("!!!")).toBe("");
	});

	it("cuts long titles at a word boundary", () => {
		const slug = slugify("Replace the hand rolled retry loop in the billing webhook handler with the shared helper");
		expect(slug.length).toBeLessThanOrEqual(40);
		expect(slug).toBe("replace-the-hand-rolled-retry-loop-in");
	});
});

describe("run lock", () => {
	let dir: string;

	beforeEach(() => {
		dir = scratch("queue-lock-");
	});

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	it("refuses a second live run on the same queue", async () => {
		const sleeper = spawn(process.execPath, ["-e", "setTimeout(() => {}, 10000)"]);
		try {
			writeFileSync(join(dir, "supervisor.pid"), `${sleeper.pid}\n`);
			await expect(acquireSupervisorLock(dir)).rejects.toThrow(`pid ${sleeper.pid}`);
			expect(await runningSupervisorPid(dir)).toBe(sleeper.pid);
		} finally {
			sleeper.kill();
		}
	});

	it("takes over a lock left by a dead run", async () => {
		writeFileSync(join(dir, "supervisor.pid"), "999999\n");
		expect(await runningSupervisorPid(dir)).toBeUndefined();

		const release = await acquireSupervisorLock(dir);
		expect(await runningSupervisorPid(dir)).toBe(process.pid);
		await release();

		expect(existsSync(join(dir, "supervisor.pid"))).toBe(false);
	});
});
