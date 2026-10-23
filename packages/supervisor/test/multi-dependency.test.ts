import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setUpChecksFor } from "../src/set-up-task.js";
import { dependsOnValue, QueueStore, upstreamsOf } from "../src/store.js";
import { type QueueCommands, runSupervisor } from "../src/supervisor.js";
import type { PublishContext, RunRequest, RunResult, Task, TaskPublisher, TaskRunner } from "../src/types.js";
import { branchBaseOf, taskBase } from "../src/upstreams.js";
import { git, initRepo, localRepo, scratch } from "./helpers.js";

/** D-97: a task may build on several tasks. Every rule of a single upstream (D-11, D-12, D-74, D-84, D-88) holds per upstream. */

async function setStatus(store: QueueStore, id: string, status: Task["status"], extra: Partial<Task> = {}) {
	await store.update(id, (task) => {
		task.status = status;
		Object.assign(task, extra);
	});
}

describe("upstreamsOf and dependsOnValue", () => {
	it("reads the string queue files have always held, a list, and nothing", () => {
		expect(upstreamsOf({})).toEqual([]);
		expect(upstreamsOf({ dependsOn: "t0001" })).toEqual(["t0001"]);
		expect(upstreamsOf({ dependsOn: ["t0001", "t0002", "t0001"] })).toEqual(["t0001", "t0002"]);
		// A file edited by hand: what is not an id is left out.
		expect(upstreamsOf({ dependsOn: ["t0001", 7, "", null] as unknown as string[] })).toEqual(["t0001"]);
	});

	it("keeps one upstream as a string and several as a list", () => {
		expect(dependsOnValue([])).toBeUndefined();
		expect(dependsOnValue(["t0001"])).toBe("t0001");
		expect(dependsOnValue(["t0001", "t0001"])).toBe("t0001");
		expect(dependsOnValue(["t0002", "t0001"])).toEqual(["t0002", "t0001"]);
	});
});

describe("QueueStore with several upstreams", () => {
	let dir: string;
	let store: QueueStore;

	beforeEach(async () => {
		dir = scratch("queue-multi-");
		store = await QueueStore.init(dir, { repo: localRepo("/repo"), baseBranch: "main" });
	});

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	it("stores several upstreams as a list, and one as before", async () => {
		const a = (await store.addTask({ title: "a", brief: "a" })).task;
		const b = (await store.addTask({ title: "b", brief: "b" })).task;
		const both = (await store.addTask({ title: "both", brief: "both", dependsOn: [a.id, b.id] })).task;
		const one = (await store.addTask({ title: "one", brief: "one", dependsOn: [a.id] })).task;
		const twice = (await store.addTask({ title: "twice", brief: "twice", dependsOn: [a.id, a.id] })).task;

		expect(both.dependsOn).toEqual([a.id, b.id]);
		expect(one.dependsOn).toBe(a.id);
		expect(twice.dependsOn).toBe(a.id);
		const saved = JSON.parse(readFileSync(join(dir, "queue.json"), "utf8")) as { tasks: Task[] };
		expect(saved.tasks.map((task) => task.dependsOn)).toEqual([undefined, undefined, [a.id, b.id], a.id, a.id]);
	});

	it("refuses to build on an unknown task or a removed one among several", async () => {
		const a = (await store.addTask({ title: "a", brief: "a" })).task;
		const gone = (await store.addTask({ title: "gone", brief: "gone" })).task;
		await store.removeTask(gone.id);

		await expect(store.addTask({ title: "x", brief: "x", dependsOn: [a.id, "t0099"] })).rejects.toThrow(
			"Unknown task: t0099",
		);
		await expect(store.addTask({ title: "x", brief: "x", dependsOn: [a.id, gone.id] })).rejects.toThrow(
			`Task ${gone.id} was removed`,
		);
		expect((await store.read()).tasks).toHaveLength(2);
	});

	it("waits until every task it builds on is verified", async () => {
		const a = (await store.addTask({ title: "a", brief: "a" })).task;
		const b = (await store.addTask({ title: "b", brief: "b" })).task;
		const both = (await store.addTask({ title: "both", brief: "both", dependsOn: [a.id, b.id], priority: "high" }))
			.task;

		expect((await store.claimNext()).task?.id).toBe(a.id);
		await setStatus(store, a.id, "verified");
		// One of two verified is not enough: b runs, then the task built on both.
		expect((await store.claimNext()).task?.id).toBe(b.id);
		expect((await store.claimNext()).task).toBeUndefined();
		await setStatus(store, b.id, "verified");
		expect((await store.claimNext()).task?.id).toBe(both.id);
	});

	it("parks a task when one task it builds on was parked by a person's chain, naming that one", async () => {
		const a = (await store.addTask({ title: "a", brief: "a" })).task;
		const b = (await store.addTask({ title: "b", brief: "b" })).task;
		const both = (await store.addTask({ title: "both", brief: "both", dependsOn: [a.id, b.id] })).task;
		const after = (await store.addTask({ title: "after", brief: "after", dependsOn: both.id })).task;
		await setStatus(store, a.id, "verified");
		await setStatus(store, b.id, "parked");

		const claim = await store.claimNext();

		expect(claim.task).toBeUndefined();
		expect(claim.rebased).toEqual([]);
		expect(claim.parked.map((task) => [task.id, task.parkedReason])).toEqual([
			[both.id, `upstream ${b.id} parked`],
			[after.id, `upstream ${both.id} parked`],
		]);
	});

	it("parks a task whose upstreams include a removed or a missing task", async () => {
		const a = (await store.addTask({ title: "a", brief: "a" })).task;
		const b = (await store.addTask({ title: "b", brief: "b" })).task;
		const removedOne = (await store.addTask({ title: "r", brief: "r", dependsOn: [a.id, b.id] })).task;
		const missingOne = (await store.addTask({ title: "m", brief: "m", dependsOn: [a.id, b.id] })).task;
		await store.removeTask(b.id);
		// A queue file edited by hand can name a task that is not there.
		await store.update(missingOne.id, (task) => {
			task.dependsOn = [a.id, "t0042"];
		});

		const claim = await store.claimNext();

		expect(claim.parked.map((task) => [task.id, task.parkedReason])).toEqual([
			[removedOne.id, `upstream ${b.id} removed`],
			[missingOne.id, "upstream t0042 is missing"],
		]);
		expect(claim.task?.id).toBe(a.id);
	});

	it("replaces a parked upstream of its own plan with what that task built on, and says which it passed over (D-74)", async () => {
		const a = (await store.addTask({ title: "a", brief: "a", planId: "p1" })).task;
		const b = (await store.addTask({ title: "b", brief: "b", dependsOn: a.id, planId: "p1" })).task;
		const x = (await store.addTask({ title: "x", brief: "x", planId: "p1" })).task;
		const c = (await store.addTask({ title: "c", brief: "c", dependsOn: [b.id, x.id], planId: "p1" })).task;
		await setStatus(store, a.id, "verified");
		await setStatus(store, b.id, "parked");
		await setStatus(store, x.id, "verified");

		const claim = await store.claimNext();

		expect(claim.parked).toEqual([]);
		expect(claim.rebased.map((task) => [task.id, task.dependsOn, task.passedOver])).toEqual([
			[c.id, [a.id, x.id], [b.id]],
		]);
		expect(claim.task?.id).toBe(c.id);
	});

	it("collapses to one upstream, or to the base, when the parked ones built on the same task or on nothing (D-74)", async () => {
		const a = (await store.addTask({ title: "a", brief: "a", planId: "p1" })).task;
		const b = (await store.addTask({ title: "b", brief: "b", dependsOn: a.id, planId: "p1" })).task;
		const c = (await store.addTask({ title: "c", brief: "c", dependsOn: [a.id, b.id], planId: "p1" })).task;
		const p = (await store.addTask({ title: "p", brief: "p", planId: "p2" })).task;
		const q = (await store.addTask({ title: "q", brief: "q", planId: "p2" })).task;
		const r = (await store.addTask({ title: "r", brief: "r", dependsOn: [p.id, q.id], planId: "p2" })).task;
		await setStatus(store, a.id, "verified");
		await setStatus(store, b.id, "parked");
		await setStatus(store, p.id, "parked");
		await setStatus(store, q.id, "parked");

		const claim = await store.claimNext();

		const rebased = new Map(claim.rebased.map((task) => [task.id, task]));
		expect(rebased.get(c.id)?.dependsOn).toBe(a.id);
		expect(rebased.get(c.id)?.passedOver).toEqual([b.id]);
		expect(rebased.get(r.id)?.dependsOn).toBeUndefined();
		expect(rebased.get(r.id)?.passedOver).toEqual([p.id, q.id]);
	});

	it("still parks a planned task when a parked upstream is outside its plan, whatever its other upstreams (D-74)", async () => {
		const outside = (await store.addTask({ title: "a person's task", brief: "o" })).task;
		const a = (await store.addTask({ title: "a", brief: "a", planId: "p1" })).task;
		const b = (await store.addTask({ title: "b", brief: "b", planId: "p1" })).task;
		const c = (await store.addTask({ title: "c", brief: "c", dependsOn: [b.id, outside.id], planId: "p1" })).task;
		await setStatus(store, a.id, "verified");
		await setStatus(store, b.id, "parked");
		await setStatus(store, outside.id, "parked");

		const claim = await store.claimNext();

		expect(claim.rebased).toEqual([]);
		expect(claim.parked.map((task) => [task.id, task.parkedReason])).toEqual([
			[c.id, `upstream ${outside.id} parked`],
		]);
	});

	it("waits for a parked set-up task (D-84) and for a task held for another release (D-88) among several", async () => {
		const setUp = (await store.addTask({ title: "set up", brief: "s", setsUp: true })).task;
		const held = (await store.addTask({ title: "held", brief: "h" })).task;
		const plain = (await store.addTask({ title: "plain", brief: "p" })).task;
		const onSetUp = (await store.addTask({ title: "on set-up", brief: "1", dependsOn: [plain.id, setUp.id] })).task;
		const onHeld = (await store.addTask({ title: "on held", brief: "2", dependsOn: [plain.id, held.id] })).task;
		await setStatus(store, setUp.id, "parked");
		await setStatus(store, plain.id, "verified");
		await store.update(held.id, (task) => {
			task.status = "parked";
			task.release = {
				id: "r1",
				version: "0.6.121",
				build: "release-0.6.121",
				catalog: { source: "bundled", pricesAsOf: "2026-10-01" },
				lessons: { count: 0, sha256: "x", hash: "sha256:x", mode: "on" },
				pinnedAt: 1,
				held: "Relay was updated",
			} as unknown as Task["release"];
		});

		const claim = await store.claimNext();

		expect(claim.parked).toEqual([]);
		expect(claim.rebased).toEqual([]);
		expect(claim.task).toBeUndefined();
		const queue = await store.read();
		expect(queue.tasks.find((task) => task.id === onSetUp.id)?.status).toBe("queued");
		expect(queue.tasks.find((task) => task.id === onHeld.id)?.status).toBe("queued");
	});

	it("will not retry a task while any task it builds on is set aside", async () => {
		const a = (await store.addTask({ title: "a", brief: "a" })).task;
		const b = (await store.addTask({ title: "b", brief: "b" })).task;
		const both = (await store.addTask({ title: "both", brief: "both", dependsOn: [a.id, b.id] })).task;
		await setStatus(store, a.id, "verified");
		await setStatus(store, b.id, "parked", { attempts: 2, parkedReason: "a check failed" });
		await setStatus(store, both.id, "parked", { attempts: 1, parkedReason: `upstream ${b.id} parked` });

		await expect(store.retryTask(both.id)).rejects.toThrow(`builds on ${b.id}, which is parked. Retry that first.`);
		await store.retryTask(b.id);
		await setStatus(store, b.id, "verified");
		expect((await store.retryTask(both.id)).status).toBe("queued");
	});

	it("rewires a task that built on a split task and another onto the split's last part, keeping the other", async () => {
		const other = (await store.addTask({ title: "other", brief: "other" })).task;
		const original = (await store.addTask({ title: "original", brief: "original" })).task;
		const after = (await store.addTask({ title: "after", brief: "after", dependsOn: [original.id, other.id] })).task;
		const first = (await store.addTask({ title: "first", brief: "first", dependsOn: [other.id, original.id] })).task;

		const parts = await store.splitTask(original.id, ["part one", "part two"]);

		const queue = await store.read();
		const last = parts.at(-1)?.id;
		expect(queue.tasks.find((task) => task.id === after.id)?.dependsOn).toEqual([last, other.id]);
		expect(queue.tasks.find((task) => task.id === first.id)?.dependsOn).toEqual([other.id, last]);
	});

	it("splits a task that built on several: its first part builds on all of them", async () => {
		const a = (await store.addTask({ title: "a", brief: "a" })).task;
		const b = (await store.addTask({ title: "b", brief: "b" })).task;
		const both = (await store.addTask({ title: "both", brief: "both", dependsOn: [a.id, b.id] })).task;

		const parts = await store.splitTask(both.id, ["one", "two"]);

		expect(parts.map((part) => part.dependsOn)).toEqual([[a.id, b.id], parts[0]?.id]);
	});

	it("finds the set-up task's checks down any of the tasks it builds on (D-84)", async () => {
		const setUp = (await store.addTask({ title: "set up", brief: "s", setsUp: true })).task;
		const plain = (await store.addTask({ title: "plain", brief: "p" })).task;
		const onIt = (await store.addTask({ title: "on it", brief: "o", dependsOn: setUp.id })).task;
		const both = (await store.addTask({ title: "both", brief: "b", dependsOn: [plain.id, onIt.id] })).task;
		const checks = {
			commit: "abc",
			initialize: ["npm ci"],
			maintenance: [],
			test: ["npm test"],
			lint: [],
			build: [],
			junit: {},
		};
		await setStatus(store, setUp.id, "verified", { setUpChecks: checks });

		const queue = await store.read();
		expect(setUpChecksFor(queue, queue.tasks.find((task) => task.id === both.id) as Task)).toEqual(checks);
	});
});

describe("taskBase", () => {
	const queue = {
		baseBranch: "origin/main",
		tasks: [
			{ id: "t0001", branch: "relay/a" },
			{ id: "t0002", branch: "relay/b" },
			{ id: "t0003", branch: "relay/c" },
		] as Task[],
	};

	it("starts from the base, an upstream's branch, or a commit merging several", () => {
		expect(taskBase(queue, {})).toEqual({
			ref: "origin/main",
			pullRequestBase: "origin/main",
			words: "origin/main",
			fromQueueBase: true,
		});
		expect(taskBase(queue, { dependsOn: "t0002" })).toMatchObject({ ref: "relay/b", pullRequestBase: "relay/b" });
		expect(taskBase(queue, { dependsOn: ["t0001", "t0002", "t0003"] })).toEqual({
			pullRequestBase: "relay/a",
			words: "relay/a, relay/b and relay/c",
			toMerge: ["relay/a", "relay/b", "relay/c"],
			fromQueueBase: false,
		});
		expect(taskBase(queue, { dependsOn: ["t0001", "t0002"], mergedBase: "abc123" })).toMatchObject({
			ref: "abc123",
			pullRequestBase: "relay/a",
		});
		expect(branchBaseOf(queue, { dependsOn: ["t0001", "t0002"] })).toBe("origin/main");
	});
});

class ScriptedRunner implements TaskRunner {
	readonly requests: RunRequest[] = [];
	constructor(private readonly script: (request: RunRequest) => RunResult | Promise<RunResult>) {}
	async run(request: RunRequest): Promise<RunResult> {
		this.requests.push(request);
		return this.script(request);
	}
}

function commands(gates: string[]): QueueCommands {
	return { initialize: [], maintenance: [], gates };
}

describe("runSupervisor with a task that builds on several", () => {
	let root: string;
	let repo: string;
	let worktreesDir: string;
	let store: QueueStore;

	beforeEach(async () => {
		root = scratch("supervisor-multi-");
		repo = join(root, "repo");
		worktreesDir = join(root, "worktrees");
		initRepo(repo);
		store = await QueueStore.init(join(root, "state"), { repo: localRepo(repo), baseBranch: "main" });
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	it("starts from a commit merging both branches, counts only its own changes, and targets the first one's branch", async () => {
		const a = (await store.addTask({ title: "Add a", brief: "Add a" })).task;
		const b = (await store.addTask({ title: "Add b", brief: "Add b" })).task;
		const both = (await store.addTask({ title: "Add c", brief: "Add c", dependsOn: [a.id, b.id] })).task;
		const saw: Array<{ a: boolean; b: boolean }> = [];
		const runner = new ScriptedRunner(({ cwd, task }) => {
			if (task.id === both.id) saw.push({ a: existsSync(join(cwd, "a.txt")), b: existsSync(join(cwd, "b.txt")) });
			const name = task.title.slice(-1);
			writeFileSync(join(cwd, `${name}.txt`), `${name}\n`);
			return {};
		});
		const published: Array<{ task: Task; context: PublishContext }> = [];
		const publisher: TaskPublisher = {
			async publish(task, context) {
				published.push({ task, context });
				return { number: published.length, url: `https://github.com/acme/app/pull/${published.length}` };
			},
		};

		const summary = await runSupervisor({
			repo,
			store,
			runner,
			commands: commands(["ls *.txt > /dev/null"]),
			worktreesDir,
			publisher,
		});

		expect(summary.verified).toBe(3);
		expect(saw).toEqual([{ a: true, b: true }]);
		const saved = (await store.read()).tasks.find((task) => task.id === both.id);
		expect(saved?.mergedBase).toMatch(/^[0-9a-f]{40}$/u);
		// The merged commit has both upstream branches as parents, and the task's branch descends from it.
		const parents = git(repo, "rev-list", "--parents", "-n", "1", saved?.mergedBase ?? "")
			.split(" ")
			.slice(1);
		expect(parents).toEqual([git(repo, "rev-parse", "relay/add-a"), git(repo, "rev-parse", "relay/add-b")]);
		execFileSync("git", ["merge-base", "--is-ancestor", saved?.mergedBase ?? "", saved?.commit ?? ""], { cwd: repo });
		const mine = published.find((entry) => entry.task.id === both.id);
		expect(mine?.context.baseBranch).toBe("relay/add-a");
		expect(mine?.context.changedFiles).toEqual(["c.txt"]);
		const report = git(repo, "show", `${saved?.branch}:${saved?.reportPath}`);
		expect(report).toContain("- `c.txt`: added; docs");
		expect(report).not.toContain("`a.txt`");
		expect(report).not.toContain("`b.txt`");
	});

	it("sets a task aside at once, without spending an attempt, when the branches it builds on do not merge", async () => {
		const a = (await store.addTask({ title: "Write one", brief: "Write one" })).task;
		const b = (await store.addTask({ title: "Write two", brief: "Write two" })).task;
		const both = (await store.addTask({ title: "Read both", brief: "Read both", dependsOn: [a.id, b.id] })).task;
		const runner = new ScriptedRunner(({ cwd, task }) => {
			writeFileSync(join(cwd, "same.txt"), `${task.title}\n`);
			return {};
		});
		const lines: string[] = [];

		const summary = await runSupervisor({
			repo,
			store,
			runner,
			commands: commands(["test -f same.txt"]),
			worktreesDir,
			log: (line) => lines.push(line),
		});

		expect(summary).toMatchObject({ verified: 2, parked: 1 });
		expect(runner.requests.map((request) => request.task.id)).toEqual([a.id, b.id]);
		const saved = (await store.read()).tasks.find((task) => task.id === both.id);
		expect(saved).toMatchObject({ status: "parked", attempts: 0 });
		expect(saved?.mergedBase).toBeUndefined();
		expect(saved?.parkedReason).toBe(
			"it builds on relay/write-one and relay/write-two, which change the same lines, so it cannot start from all of them; merge one of them first",
		);
		expect(saved?.history.map((entry) => entry.outcome)).toEqual(["error"]);
		expect(
			lines.some((line) => line.includes(`${both.id} cannot start: relay/write-two does not merge cleanly`)),
		).toBe(true);
		expect(existsSync(join(worktreesDir, both.id))).toBe(false);
	});
});
