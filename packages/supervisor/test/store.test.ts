import { spawn } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	acquireSupervisorLock,
	commandToFix,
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

	it("has a planned task build on the task before its plan's parked one, and says which it passed over (D-74)", async () => {
		const a = (await store.addTask({ title: "a", brief: "a", planId: "p1" })).task;
		const b = (await store.addTask({ title: "b", brief: "b", dependsOn: a.id, planId: "p1" })).task;
		const c = (await store.addTask({ title: "c", brief: "c", dependsOn: b.id, planId: "p1" })).task;
		await store.update(a.id, (task) => {
			task.status = "verified";
		});
		await store.update(b.id, (task) => {
			task.status = "parked";
		});

		const claim = await store.claimNext();

		expect(claim.parked).toEqual([]);
		expect(claim.rebased.map((task) => [task.id, task.dependsOn, task.passedOver])).toEqual([[c.id, a.id, [b.id]]]);
		expect(claim.task?.id).toBe(c.id);
		expect(claim.task?.dependsOn).toBe(a.id);
	});

	it("starts a planned task from the base when every task before it in its plan was parked (D-74)", async () => {
		const a = (await store.addTask({ title: "a", brief: "a", planId: "p1" })).task;
		const b = (await store.addTask({ title: "b", brief: "b", dependsOn: a.id, planId: "p1" })).task;
		const c = (await store.addTask({ title: "c", brief: "c", dependsOn: b.id, planId: "p1" })).task;
		for (const id of [a.id, b.id]) {
			await store.update(id, (task) => {
				task.status = "parked";
			});
		}

		const claim = await store.claimNext();

		expect(claim.task?.id).toBe(c.id);
		expect(claim.task?.dependsOn).toBeUndefined();
		expect(claim.task?.passedOver).toEqual([b.id, a.id]);
		expect(claim.rebased.map((task) => task.id)).toEqual([c.id]);
	});

	it("still parks a planned task whose upstream a person chained, or that was removed (D-74)", async () => {
		const outside = (await store.addTask({ title: "a person's task", brief: "x" })).task;
		const planned = (await store.addTask({ title: "planned", brief: "y", dependsOn: outside.id, planId: "p1" })).task;
		const removed = (await store.addTask({ title: "removed", brief: "z", planId: "p2" })).task;
		const orphan = (await store.addTask({ title: "orphan", brief: "w", dependsOn: removed.id, planId: "p2" })).task;
		await store.update(outside.id, (task) => {
			task.status = "parked";
		});
		await store.removeTask(removed.id);

		const claim = await store.claimNext();

		expect(claim.rebased).toEqual([]);
		expect(claim.parked.map((task) => [task.id, task.parkedReason])).toEqual([
			[planned.id, `upstream ${outside.id} parked`],
			[orphan.id, `upstream ${removed.id} removed`],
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
		expect(recovered.parked.map((task) => task.parkedReason)).toEqual(["runs stopped during its first try 3 times"]);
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
		await expect(store.retryTask(task.id)).rejects.toThrow("only a task that was set aside can be retried");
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

	it("moves a queued task before another, taking its priority, and to the top or bottom", async () => {
		for (const title of ["a", "b", "c", "d"]) {
			await store.addTask({ title, brief: title });
		}
		const { task: urgent } = await store.addTask({ title: "urgent", brief: "urgent", priority: "high" });
		const order = async () =>
			orderedTasks((await store.read()).tasks)
				.filter((task) => task.status === "queued")
				.map((task) => task.title);

		const moved = await store.moveTask("t0004", { before: "t0002" }, 7);
		expect(moved).toMatchObject({ priority: "normal", updatedAt: 7 });
		expect(await order()).toEqual(["urgent", "a", "d", "b", "c"]);

		expect((await store.moveTask("t0001", { before: urgent.id })).priority).toBe("high");
		expect(await order()).toEqual(["a", "urgent", "d", "b", "c"]);

		await store.moveTask("t0003", { position: "top" });
		expect(await order()).toEqual(["a", "urgent", "c", "d", "b"]);
		await store.moveTask("t0003", { position: "bottom" });
		expect(await order()).toEqual(["a", "urgent", "d", "b", "c"]);

		// Moving into the same gap again and again, past what halving it can hold, still lands each time.
		for (let round = 0; round < 120; round++) {
			const id = round % 2 === 0 ? "t0003" : "t0004";
			await store.moveTask(id, { before: "t0002" });
			const titles = await order();
			expect(titles.at(-2)).toBe(id === "t0003" ? "c" : "d");
			expect(titles.at(-1)).toBe("b");
		}
		expect(await order()).toEqual(["a", "urgent", "c", "d", "b"]);

		await expect(store.moveTask("t0002", { before: "t0002" })).rejects.toThrow("cannot move before itself");
		await store.claimNext();
		await expect(store.moveTask("t0001", { position: "bottom" })).rejects.toThrow("only a queued task can move");
		await expect(store.moveTask("t0002", { before: "t0001" })).rejects.toThrow("only before a queued task");
	});

	it("changes the budgets of a queued, parked or running task, keeping what is not given", async () => {
		const { task } = await store.addTask({ title: "Budgeted", brief: "Budgeted", budgets: { turns: 10, usd: 1 } });

		expect((await store.setBudgets(task.id, { turns: 20 })).budgets).toEqual({ turns: 20, usd: 1 });
		await store.claimNext();
		expect((await store.setBudgets(task.id, { usd: 3 })).budgets).toEqual({ turns: 20, usd: 3 });

		await expect(store.setBudgets(task.id, {})).rejects.toThrow("Give a turn budget");
		await expect(store.setBudgets(task.id, { turns: 1.5 })).rejects.toThrow("positive whole number");
		await expect(store.setBudgets(task.id, { usd: 0 })).rejects.toThrow("positive number of US dollars");
		await store.update(task.id, (current) => {
			current.status = "verified";
		});
		await expect(store.setBudgets(task.id, { turns: 5 })).rejects.toThrow("is verified");
	});

	it("splits a waiting task into parts that run in order, and rewires what built on it", async () => {
		const { task: upstream } = await store.addTask({ title: "Upstream", brief: "Upstream" });
		const { task: original } = await store.addTask({
			title: "Build the export page",
			brief: "Build the export page\n\nWith CSV and JSON.",
			priority: "high",
			dependsOn: upstream.id,
			budgets: { turns: 30, usd: 2 },
		});
		const { task: after } = await store.addTask({
			title: "Document it",
			brief: "Document it",
			dependsOn: original.id,
		});

		const parts = await store.splitTask(original.id, ["Add the CSV export", " Add the JSON export "], 9);

		expect(parts.map((part) => [part.id, part.dependsOn, part.priority, part.splitFrom])).toEqual([
			["t0004", upstream.id, "high", original.id],
			["t0005", "t0004", "high", original.id],
		]);
		expect(parts[1]).toMatchObject({
			title: "Add the JSON export",
			slug: "add-the-json-export",
			branch: "relay/add-the-json-export",
			source: { kind: "text" },
			status: "queued",
			budgets: { turns: 30, usd: 2 },
			createdAt: 9,
		});
		expect(parts[1]?.brief).toBe(
			"Add the JSON export\n\nThis is part 2 of 2 of t0002: Build the export page, which a person split. Do only this part. The original brief:\n\n> Build the export page\n>\n> With CSV and JSON.",
		);
		const queue = await store.read();
		expect(queue.tasks.find((task) => task.id === original.id)).toMatchObject({
			status: "removed",
			removedReason: "split into t0004, t0005",
			finishedAt: 9,
		});
		expect(queue.tasks.find((task) => task.id === after.id)?.dependsOn).toBe("t0005");
		expect(queue.nextSeq).toBe(6);

		await expect(store.splitTask(after.id, ["only one"])).rejects.toThrow("at least two parts");
		await expect(store.splitTask(after.id, ["one", "  "])).rejects.toThrow("at least two parts");
		await expect(store.splitTask(original.id, ["x", "y"])).rejects.toThrow("only a task that is queued or set aside");
	});

	it("keeps the failing setup command a task was chosen to fix, and gives it to the last part of a split (REPO-06)", async () => {
		const { task } = await store.addTask({
			title: "Fix the 3 failing tests in 2 files",
			brief: "Fix them.",
			fixes: { field: "test", command: "npm test" },
		});
		const { task: plain } = await store.addTask({ title: "Plain", brief: "Plain" });

		expect(task.fixes).toEqual({ field: "test", command: "npm test" });
		expect(plain.fixes).toBeUndefined();
		expect((await store.read()).tasks[0]?.fixes).toEqual({ field: "test", command: "npm test" });
		await expect(
			store.addTask({ title: "x", brief: "x", fixes: { field: "initialize" as never, command: "npm ci" } }),
		).rejects.toThrow("A task can fix only a test, lint or build command.");
		await expect(store.addTask({ title: "x", brief: "x", fixes: { field: "test", command: " " } })).rejects.toThrow(
			"A task can fix only a test, lint or build command.",
		);

		// Only the last part has every part's work on its branch, which is where the whole command can pass.
		const parts = await store.splitTask(task.id, ["Fix the session tests", "Fix the cart test"]);
		expect(parts.map((part) => part.fixes)).toEqual([undefined, { field: "test", command: "npm test" }]);
	});

	it("reads a queue file written before tasks could fix a command, and works it as before (REPO-06)", async () => {
		const older = join(dir, "older");
		mkdirSync(older);
		// As relay 0.6.97 wrote it: no task has `fixes`.
		const task = {
			id: "t0001",
			slug: "fix-it",
			title: "Fix it",
			brief: "Fix it",
			source: { kind: "text" },
			priority: "normal",
			seq: 1,
			status: "queued",
			attempts: 0,
			maxAttempts: 2,
			branch: "relay/fix-it",
			budgets: { turns: 80 },
			history: [],
			createdAt: 1,
			updatedAt: 1,
		};
		writeFileSync(
			join(older, "queue.json"),
			`${JSON.stringify({ version: 2, repo: localRepo("/repo"), baseBranch: "main", nextSeq: 2, tasks: [task] }, null, "\t")}\n`,
		);

		const opened = await QueueStore.init(older, { repo: localRepo("/repo"), baseBranch: "main" });
		const claim = await opened.claimNext();

		expect(claim.task).toMatchObject({ id: "t0001", status: "running" });
		expect(claim.task?.fixes).toBeUndefined();
		expect(commandToFix(claim.task?.fixes)).toBeUndefined();
		const { task: added } = await opened.addTask({
			title: "Fix lint",
			brief: "Fix lint",
			fixes: { field: "lint", command: "npm run lint" },
		});
		expect(added).toMatchObject({ id: "t0002", fixes: { field: "lint", command: "npm run lint" } });
	});

	it("claims only the tasks a run may take, leaving the others queued as they were (REPO-12)", async () => {
		const plain = await store.addTask({ title: "Plain", brief: "Plain" });
		const fix = await store.addTask({ title: "Fix", brief: "Fix", fixes: { field: "test", command: "npm test" } });

		const claim = await store.claimNext(Date.now(), (task) => task.fixes !== undefined);
		const none = await store.claimNext(Date.now(), (task) => task.fixes !== undefined);

		expect(claim.task?.id).toBe(fix.task.id);
		expect(none.task).toBeUndefined();
		const saved = (await store.read()).tasks.find((task) => task.id === plain.task.id);
		expect(saved).toMatchObject({ status: "queued", attempts: 0, history: [] });
		expect(saved?.startedAt).toBeUndefined();
	});

	it("changes a waiting task's brief, keeping its title, and no other task's (REPO-12)", async () => {
		const { task } = await store.addTask({ title: "Write the changelog", brief: "Write the changelog" });
		const other = await store.addTask({ title: "Started", brief: "Started" });
		await store.update(other.task.id, (current) => {
			current.status = "running";
		});

		const edited = await store.setBrief(task.id, "  Write the changelog\n\nStart from 1.1.  ");

		expect(edited).toMatchObject({ title: "Write the changelog", brief: "Write the changelog\n\nStart from 1.1." });
		await expect(store.setBrief(task.id, "   ")).rejects.toThrow("A task needs some text.");
		await expect(store.setBrief(other.task.id, "Something else")).rejects.toThrow(
			`Task ${other.task.id} is running; only a queued task's brief can change.`,
		);
		expect((await store.read()).tasks.find((each) => each.id === other.task.id)?.brief).toBe("Started");
	});

	it("cancels a waiting task with the person's note, and refuses a running one", async () => {
		const { task: waiting } = await store.addTask({ title: "Waiting", brief: "Waiting" });
		const { task: running } = await store.addTask({ title: "Running", brief: "Running", priority: "high" });
		await store.claimNext();

		await expect(store.cancelTask(running.id)).rejects.toThrow("control channel");
		const cancelled = await store.cancelTask(waiting.id, "  not needed  ", 11);
		expect(cancelled).toMatchObject({
			status: "removed",
			removedReason: "cancelled by a person: not needed",
			finishedAt: 11,
		});
		await expect(store.cancelTask(waiting.id)).rejects.toThrow(
			"only a task that is queued or set aside can be cancelled",
		);
		const { task: plain } = await store.addTask({ title: "Plain", brief: "Plain" });
		expect((await store.cancelTask(plain.id)).removedReason).toBe("cancelled by a person");
	});

	it("keeps a quarantined queue paused until the quarantine is lifted", async () => {
		await store.addTask({ title: "Waiting", brief: "Waiting" });

		expect(await store.quarantine(" leaked a key ", 5)).toEqual({ at: 5, reason: "leaked a key" });
		expect(await store.quarantine("again", 6)).toEqual({ at: 5, reason: "leaked a key" });
		let queue = await store.read();
		expect(queue.paused).toEqual({ at: 5, reason: "Quarantined: leaked a key" });
		expect((await store.claimNext()).paused).toBeDefined();
		await expect(store.resume()).rejects.toThrow("The queue is quarantined. Lift the quarantine to resume it.");

		expect(await store.liftQuarantine()).toBe(true);
		queue = await store.read();
		expect(queue.quarantined).toBeUndefined();
		expect(queue.paused).toBeUndefined();
		expect(await store.liftQuarantine()).toBe(false);

		// A queue that is only paused stays paused.
		await store.pause("reviewing");
		expect(await store.liftQuarantine()).toBe(false);
		expect((await store.read()).paused?.reason).toBe("reviewing");
		expect(await store.quarantine(undefined, 8)).toEqual({ at: 8 });
		expect((await store.read()).paused?.reason).toBe("Quarantined");
	});

	it("sets the repository's ceilings, drops unset fields, and clears them", async () => {
		expect(
			await store.setPolicy({
				maxTurnsPerTask: 50,
				maxUsdPerTask: undefined,
				maxUsdPerDay: 20,
				autonomy: "propose",
			}),
		).toEqual({ maxTurnsPerTask: 50, maxUsdPerDay: 20, autonomy: "propose" });
		expect((await store.read()).policy).toEqual({ maxTurnsPerTask: 50, maxUsdPerDay: 20, autonomy: "propose" });

		await expect(store.setPolicy({ maxTurnsPerTask: 0 })).rejects.toThrow("turn ceiling");
		await expect(store.setPolicy({ maxUsdPerTask: Number.NaN })).rejects.toThrow("per-task spend ceiling");
		await expect(store.setPolicy({ maxUsdPerDay: -2 })).rejects.toThrow("daily spend ceiling");
		await expect(store.setPolicy({ autonomy: "yolo" as "merge" })).rejects.toThrow("Autonomy must be one of");
		expect((await store.read()).policy?.maxTurnsPerTask).toBe(50);

		expect(await store.setPolicy({})).toBeUndefined();
		expect((await store.read()).policy).toBeUndefined();
		await store.setPolicy({ maxUsdPerTask: 1 });
		expect(await store.setPolicy(undefined)).toBeUndefined();
		expect((await store.read()).policy).toBeUndefined();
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
