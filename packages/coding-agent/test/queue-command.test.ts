/**
 * `relay queue add`, `list` and `rm` against a real repository, with the agent directory redirected to a scratch
 * folder so the queue never lands in this machine's config. `run` is covered by the engine's own tests and by
 * queue-task-runner.test.ts; here only its argument checks are.
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	DEFAULT_SUITABILITY,
	type ModelPolicy,
	orderedTasks,
	type PlannedTask,
	QueueStore,
	queueDirFor,
	readControl,
	readPlanRecord,
	resolveRepoIdentity,
} from "@relay/supervisor";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { formatCommandHelp } from "../src/cli/command-registry.js";
import { handlePublicCommand } from "../src/cli/public-command.js";
import {
	addPlannedTasks,
	formatPlan,
	parseUntil,
	priorityFromLabels,
	runQueueCommand,
	supervisorHome,
} from "../src/cli/queue-command.js";
import { ENV_AGENT_DIR } from "../src/config.js";
import { writeOrgPolicy } from "../src/core/queue/policy.js";

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

describe("parseUntil", () => {
	const now = new Date(2026, 8, 15, 22, 0, 0, 0);

	it("reads a time of day as the next time it comes round", () => {
		expect(parseUntil("07:00", now)).toBe(new Date(2026, 8, 16, 7, 0, 0, 0).getTime());
		expect(parseUntil("23:30", now)).toBe(new Date(2026, 8, 15, 23, 30, 0, 0).getTime());
	});

	it("reads a duration from now", () => {
		expect(parseUntil("8h", now)).toBe(now.getTime() + 8 * 3_600_000);
		expect(parseUntil("90m", now)).toBe(now.getTime() + 90 * 60_000);
	});

	it("reads a future date and time", () => {
		expect(parseUntil("2026-09-16T07:00", now)).toBe(Date.parse("2026-09-16T07:00"));
	});

	it("refuses anything else, and a time already past", () => {
		for (const bad of ["tomorrow", "0h", "25:00", "2026-09-14T07:00", ""]) {
			expect(() => parseUntil(bad, now), bad).toThrow("--until takes");
		}
	});
});

describe("priorityFromLabels", () => {
	it("reads priority:high and priority:low, and defaults to normal", () => {
		expect(priorityFromLabels(["bug", "Priority:High"])).toBe("high");
		expect(priorityFromLabels(["priority:low"])).toBe("low");
		expect(priorityFromLabels(["bug"])).toBe("normal");
	});
});

describe("relay queue add, list and rm", () => {
	let root: string;
	let repo: string;
	let previousAgentDir: string | undefined;
	let logSpy: MockInstance<typeof console.log>;

	const printed = () => logSpy.mock.calls.map((call) => call.map(String).join(" ")).join("\n");

	beforeEach(() => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "relay-queue-command-")));
		repo = join(root, "repo");
		execFileSync("git", ["init", "-q", "-b", "main", repo]);
		git(repo, "config", "user.name", "Test");
		git(repo, "config", "user.email", "test@example.com");
		writeFileSync(join(repo, "README.md"), "base\n");
		git(repo, "add", "README.md");
		git(repo, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "base");
		previousAgentDir = process.env[ENV_AGENT_DIR];
		process.env[ENV_AGENT_DIR] = join(root, "agent");
		logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
	});

	afterEach(() => {
		logSpy.mockRestore();
		if (previousAgentDir === undefined) delete process.env[ENV_AGENT_DIR];
		else process.env[ENV_AGENT_DIR] = previousAgentDir;
		rmSync(root, { recursive: true, force: true });
	});

	it("adds tasks to a queue kept under the agent directory, and lists them in the order they run", async () => {
		expect(await runQueueCommand(["add", "Fix", "the", "flaky", "login", "test"], repo)).toBe(0);
		expect(
			await runQueueCommand(["add", "Upgrade the date library", "--priority", "high", "--turns", "12"], repo),
		).toBe(0);
		expect(await runQueueCommand(["add", "Document the new flag", "--after", "t0001"], repo)).toBe(0);

		expect(printed()).toContain("t0001  queued  normal  Fix the flaky login test");
		expect(printed()).toContain("t0003  queued  normal  Document the new flag  (after t0001)");

		const identity = await resolveRepoIdentity(repo);
		expect(existsSync(join(queueDirFor(supervisorHome(), identity), "queue.json"))).toBe(true);
		expect(supervisorHome()).toBe(join(root, "agent", "supervisor"));
		expect(existsSync(join(repo, ".relay"))).toBe(false);

		logSpy.mockClear();
		expect(await runQueueCommand(["list", "--json"], repo)).toBe(0);
		const listing = JSON.parse(printed()) as {
			baseBranch: string;
			running: number | null;
			tasks: Array<{ id: string; budgets: { turns: number }; dependsOn?: string; branch: string }>;
		};
		expect(listing.baseBranch).toBe("main");
		expect(listing.running).toBeNull();
		expect(listing.tasks.map((task) => task.id)).toEqual(["t0002", "t0001", "t0003"]);
		expect(listing.tasks[0]?.budgets.turns).toBe(12);
		expect(listing.tasks[0]?.branch).toBe("relay/upgrade-the-date-library");
		expect(listing.tasks[2]?.dependsOn).toBe("t0001");

		logSpy.mockClear();
		expect(await runQueueCommand(["list"], repo)).toBe(0);
		const table = printed();
		// Where, as the status line says it: the repository's name and branch, never local/<name>-<hash> (25 Nov 2026).
		expect(table.split("\n")[0]).toBe("repo · main · not running");
		expect(table).not.toContain(`${identity.owner}/`);
		expect(table.indexOf("t0002")).toBeLessThan(table.indexOf("t0001"));
		expect(table).toContain("after t0001");
		expect(table).toMatch(/^id\s+status\s+priority\s+tries\s+task$/mu);
		expect(table).toMatch(/^t0001\s+queued\s+normal\s+0 of 2 tries\s+Fix the flaky login test/mu);
		expect(table).toContain("3 tasks: 3 queued");

		// The tier each task was routed to only with --verbose.
		logSpy.mockClear();
		expect(await runQueueCommand(["list", "--verbose"], repo)).toBe(0);
		const verbose = printed();
		expect(verbose).toMatch(/^id\s+status\s+priority\s+tier\s+tries\s+task$/mu);
		expect(verbose).toMatch(/^t0001\s+queued\s+normal\s+–\s+0 of 2 tries\s+Fix the flaky login test/mu);

		// One word for a state in `relay queue list` and `relay status` (§6): working, done, needs you, queued.
		const store = new QueueStore(queueDirFor(supervisorHome(), identity));
		await store.update("t0001", (task) => {
			task.status = "parked";
			task.parkedReason = "a check failed";
		});
		await store.update("t0002", (task) => {
			task.status = "verified";
		});
		logSpy.mockClear();
		expect(await runQueueCommand(["list"], repo)).toBe(0);
		const words = printed();
		expect(words).toMatch(/^t0001\s+needs you\s+normal\s+0 of 2 tries\s+Fix the flaky login test/mu);
		expect(words).toMatch(/^t0002\s+done\s+high\s/mu);
		expect(words).toContain("3 tasks: 1 done, 1 needs you, 1 queued");
		expect(words).not.toContain("set aside");
	});

	it("takes a task off the queue, and leaves it out of the list", async () => {
		await runQueueCommand(["add", "Remove me"], repo);
		logSpy.mockClear();

		expect(await runQueueCommand(["rm", "t0001"], repo)).toBe(0);
		expect(printed()).toContain("t0001 removed  Remove me");

		logSpy.mockClear();
		await runQueueCommand(["list"], repo);
		expect(printed()).toContain("No tasks.");
		await expect(runQueueCommand(["rm", "t0001"], repo)).rejects.toThrow("already removed");
	});

	it("pauses and resumes the queue, changes a priority, retries a parked task, and stops no run when none works it (D-54)", async () => {
		await runQueueCommand(["add", "First task"], repo);
		await runQueueCommand(["add", "Second task"], repo);
		const identity = await resolveRepoIdentity(repo);
		const store = new QueueStore(queueDirFor(supervisorHome(), identity));
		logSpy.mockClear();

		expect(await runQueueCommand(["pause", "reviewing", "spend"], repo)).toBe(0);
		expect(printed()).toContain("Queue paused: reviewing spend.");
		expect((await store.read()).paused?.reason).toBe("reviewing spend");
		expect(await runQueueCommand(["resume"], repo)).toBe(0);
		expect(printed()).toContain("Queue resumed.");
		expect((await store.read()).paused).toBeUndefined();
		expect(await runQueueCommand(["resume"], repo)).toBe(0);
		expect(printed()).toContain("The queue was not paused.");

		expect(await runQueueCommand(["priority", "t0002", "high"], repo)).toBe(0);
		expect(printed()).toContain("t0002 priority high  Second task");
		await expect(runQueueCommand(["priority", "t0002", "urgent"], repo)).rejects.toThrow();

		await store.update("t0001", (task) => {
			task.status = "parked";
			task.attempts = 2;
			task.lastFailure = "npm test failed";
			task.parkedReason = "npm test failed (attempt 2 of 2)";
		});
		expect(await runQueueCommand(["retry", "t0001", "--turns", "30", "--note", "fixed the fixture"], repo)).toBe(0);
		expect(printed()).toContain("t0001 back in the queue for its third try  First task");
		const retried = (await store.read()).tasks.find((task) => task.id === "t0001");
		expect(retried).toMatchObject({ status: "queued", maxAttempts: 3, budgets: { turns: 30 } });
		await expect(runQueueCommand(["retry"], repo)).rejects.toThrow("Usage: relay queue retry");

		expect(await runQueueCommand(["stop"], repo)).toBe(0);
		expect(printed()).toContain("No run is working this queue.");
	});

	it("drains by default and pauses now with --now, and a resume sends a resume only after --now (DASH-10)", async () => {
		await runQueueCommand(["add", "First task"], repo);
		await runQueueCommand(["add", "Second task"], repo);
		const identity = await resolveRepoIdentity(repo);
		const dir = queueDirFor(supervisorHome(), identity);
		const store = new QueueStore(dir);
		const control = async () => (await readControl(dir)).map((command) => [command.action, command.taskId]);
		// With no run working the queue, --now has no attempt to stop: it pauses the queue only.
		logSpy.mockClear();
		expect(await runQueueCommand(["pause", "--now"], repo)).toBe(0);
		expect(printed()).toContain(
			"No run is working it, so no attempt had to stop. No task starts until it is resumed.",
		);
		expect(await runQueueCommand(["resume"], repo)).toBe(0);
		expect(await control()).toEqual([]);

		await store.update("t0001", (task) => {
			task.status = "running";
			task.startedAt = Date.now() - 1_000;
		});
		// A live run working t0001: this process stands in for it.
		writeFileSync(join(dir, "supervisor.pid"), `${process.pid}\n`);

		// The default is a drain, as before: the attempt is sent nothing, finishes, and reads messages to its end.
		logSpy.mockClear();
		expect(await runQueueCommand(["pause", "lunch"], repo)).toBe(0);
		expect(printed()).toContain("Queue paused: lunch. A run working it finishes its current attempts, then stops.");
		expect((await store.read()).paused?.reason).toBe("lunch");
		expect(await control()).toEqual([]);
		expect(await runQueueCommand(["message", "t0001", "use the fixture"], repo)).toBe(0);
		logSpy.mockClear();
		expect(await runQueueCommand(["resume"], repo)).toBe(0);
		expect(printed()).toContain(`Queue resumed. The run working it (pid ${process.pid}) goes on.`);
		expect(await control()).toEqual([["message", "t0001"]]);

		// --now pauses the queue and sends the attempt a pause: it stops at the end of its turn.
		logSpy.mockClear();
		expect(await runQueueCommand(["pause", "--now", "lunch"], repo)).toBe(0);
		expect(printed()).toContain(
			"Queue paused: lunch. The running attempt (t0001) stops at the end of the current turn and goes back to the queue; the next run resumes its session.",
		);
		expect((await store.read()).paused?.reason).toBe("lunch");
		// The attempt stops at the end of this turn, before it would read a message: refused, not lost.
		await expect(runQueueCommand(["message", "t0001", "use the fixture"], repo)).rejects.toThrow(
			"t0001 is pausing: it stops at the end of its turn before reading the message.",
		);
		logSpy.mockClear();
		expect(await runQueueCommand(["resume"], repo)).toBe(0);
		expect(printed()).toContain(
			`Queue resumed. The run working it (pid ${process.pid}) goes on, and t0001 does not pause.`,
		);
		expect(await control()).toEqual([
			["message", "t0001"],
			["pause", "t0001"],
			["resume", "t0001"],
		]);
		expect((await store.read()).paused).toBeUndefined();
		expect(formatCommandHelp(["queue", "pause"])).toContain("--now");
	});

	it("moves, re-budgets, splits and cancels waiting tasks, and messages only a running one", async () => {
		await runQueueCommand(["add", "First task"], repo);
		await runQueueCommand(["add", "Second task", "--usd", "2"], repo);
		await runQueueCommand(["add", "Third task"], repo);
		const identity = await resolveRepoIdentity(repo);
		const store = new QueueStore(queueDirFor(supervisorHome(), identity));
		const order = async () =>
			orderedTasks((await store.read()).tasks)
				.filter((task) => task.status === "queued")
				.map((task) => task.id);
		logSpy.mockClear();

		expect(await runQueueCommand(["move", "t0003", "--before", "t0001"], repo)).toBe(0);
		expect(printed()).toContain("t0003 moved before t0001 of the normal priority tasks  Third task");
		expect(await order()).toEqual(["t0003", "t0001", "t0002"]);
		expect(await runQueueCommand(["move", "t0003", "--bottom"], repo)).toBe(0);
		expect(await order()).toEqual(["t0001", "t0002", "t0003"]);
		await expect(runQueueCommand(["move", "t0001"], repo)).rejects.toThrow("Usage: relay queue move");
		await expect(runQueueCommand(["move", "t0001", "--top", "--bottom"], repo)).rejects.toThrow("Usage");

		expect(await runQueueCommand(["budget", "t0002", "--turns", "40"], repo)).toBe(0);
		expect(printed()).toContain("t0002 budgets: 40 turns and $2.00 per attempt  Second task");
		await expect(runQueueCommand(["budget", "t0002"], repo)).rejects.toThrow("Usage: relay queue budget");
		await expect(runQueueCommand(["budget", "t0002", "--usd", "0"], repo)).rejects.toThrow("--usd takes");

		expect(await runQueueCommand(["split", "t0001", "Write the parser", "Wire it in"], repo)).toBe(0);
		expect(printed()).toContain("t0001 split into t0004, t0005, which run in this order:");
		expect(printed()).toContain("  t0005  queued  normal  Wire it in  (after t0004)");
		await expect(runQueueCommand(["split", "t0002", "only one"], repo)).rejects.toThrow("Usage: relay queue split");

		expect(await runQueueCommand(["cancel", "t0002", "--note", "not needed"], repo)).toBe(0);
		expect(printed()).toContain("t0002 cancelled by a person: not needed  Second task");
		expect((await store.read()).tasks.find((task) => task.id === "t0002")?.status).toBe("removed");

		await expect(runQueueCommand(["message", "t0003", "hello"], repo)).rejects.toThrow(
			"is not running in a live run",
		);
		await expect(runQueueCommand(["message", "t0003"], repo)).rejects.toThrow("Usage: relay queue message");
		await store.update("t0003", (task) => {
			task.status = "running";
		});
		// Marked running, but no run is alive to read a command.
		await expect(runQueueCommand(["cancel", "t0003"], repo)).rejects.toThrow("no run is working the queue");
	});

	it("holds budgets to the organization's and the repository's ceilings, and shows which sets each (D-56)", async () => {
		await writeOrgPolicy({ maxTurnsPerTask: 50, maxUsdPerTask: 3 }, join(root, "agent"));
		await runQueueCommand(["add", "Small task", "--turns", "20"], repo);
		const identity = await resolveRepoIdentity(repo);
		const store = new QueueStore(queueDirFor(supervisorHome(), identity));
		logSpy.mockClear();

		await expect(runQueueCommand(["add", "Big task", "--turns", "60"], repo)).rejects.toThrow(
			"The turn budget 60 is above your limit on this computer of 50. Give 50 or fewer, or raise the limit with `relay policy --turns <n>`, or the spending limit in /settings.",
		);
		await expect(runQueueCommand(["add", "Pricey task", "--usd", "5"], repo)).rejects.toThrow(
			"The spend budget of $5.00 is above your limit on this computer of $3.00 per task.",
		);
		await expect(runQueueCommand(["plan", "Split this up", "--turns", "60"], repo)).rejects.toThrow(
			"above your limit on this computer of 50",
		);

		expect(await runQueueCommand(["policy", "--turns", "30", "--day-usd", "10"], repo)).toBe(0);
		expect(printed()).toContain("Saved the repository's ceilings.");
		expect(printed()).toMatch(/^ {2}turns per task\s+30 \(repository\)$/mu);
		expect(printed()).toMatch(/^ {2}spend per task\s+\$3\.00 \(this computer\)$/mu);
		expect(printed()).toMatch(/^ {2}spend per day\s+\$10\.00 \(repository\)$/mu);
		expect(printed()).toMatch(/^ {2}autonomy\s+deliver \(default\)$/mu);
		expect((await store.read()).policy).toEqual({ maxTurnsPerTask: 30, maxUsdPerDay: 10 });

		await expect(runQueueCommand(["budget", "t0001", "--turns", "40"], repo)).rejects.toThrow(
			"above this repository's limit of 30. Give 30 or fewer, or raise the limit with `relay queue policy --turns <n>`.",
		);
		await expect(runQueueCommand(["retry", "t0001", "--turns", "40"], repo)).rejects.toThrow(
			"above this repository's limit of 30",
		);
		await expect(runQueueCommand(["policy", "--turns", "80"], repo)).rejects.toThrow(
			"The repository's turn ceiling of 80 turns is above your limit on this computer of 50 turns.",
		);
		await expect(runQueueCommand(["policy", "--autonomy", "merge"], repo)).rejects.toThrow("not enforced yet");
		await expect(runQueueCommand(["policy", "--autonomy", "yolo"], repo)).rejects.toThrow("--autonomy takes");
		await expect(runQueueCommand(["policy", "--clear", "--turns", "5"], repo)).rejects.toThrow("not both");

		expect(await runQueueCommand(["policy", "--autonomy", "propose"], repo)).toBe(0);
		expect((await store.read()).policy).toEqual({ maxTurnsPerTask: 30, maxUsdPerDay: 10, autonomy: "propose" });
		expect(await runQueueCommand(["policy", "--clear"], repo)).toBe(0);
		expect((await store.read()).policy).toBeUndefined();
		logSpy.mockClear();
		expect(await runQueueCommand(["policy"], repo)).toBe(0);
		expect(printed()).toMatch(/^ {2}turns per task\s+50 \(this computer\)$/mu);
		expect(printed()).toMatch(/^ {2}spend per day\s+none$/mu);
	});

	it("quarantines a queue so it cannot be resumed or run, and prunes its old history (D-56)", async () => {
		await runQueueCommand(["add", "First task"], repo);
		const identity = await resolveRepoIdentity(repo);
		const dir = queueDirFor(supervisorHome(), identity);
		const store = new QueueStore(dir);
		logSpy.mockClear();

		expect(await runQueueCommand(["quarantine", "leaked", "a", "key"], repo)).toBe(0);
		expect(printed()).toContain("Queue quarantined: leaked a key.");
		expect((await store.read()).quarantined?.reason).toBe("leaked a key");
		await expect(runQueueCommand(["resume"], repo)).rejects.toThrow("The queue is quarantined.");
		await expect(runQueueCommand(["run"], repo)).rejects.toThrow(
			"The queue is quarantined (leaked a key), so it cannot run.",
		);
		await expect(runQueueCommand(["run", "--unattended"], repo)).rejects.toThrow("quarantined");
		expect(await runQueueCommand(["unquarantine"], repo)).toBe(0);
		expect(printed()).toContain("Quarantine lifted.");
		expect(await runQueueCommand(["unquarantine"], repo)).toBe(0);
		expect(printed()).toContain("The queue was not quarantined.");
		expect((await store.read()).paused).toBeUndefined();

		await expect(runQueueCommand(["prune"], repo)).rejects.toThrow("Give --days <n>");
		const longAgo = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString();
		for (const runId of ["20260101T000000Z-aaaa", "20260102T000000Z-bbbb"]) {
			mkdirSync(join(dir, "runs", runId), { recursive: true });
			writeFileSync(
				join(dir, "runs", runId, "events.jsonl"),
				`${JSON.stringify({ ts: longAgo, type: "run.finished" })}\n`,
			);
		}
		logSpy.mockClear();
		expect(await runQueueCommand(["prune", "--days", "30", "--dry-run"], repo)).toBe(0);
		expect(printed()).toMatch(
			/^Would delete 1 run, 0 run reports and 0 task sessions older than 30 days, freeing \d+ B\.$/mu,
		);
		expect(existsSync(join(dir, "runs", "20260101T000000Z-aaaa"))).toBe(true);
		await writeOrgPolicy({ retentionDays: 30 }, join(root, "agent"));
		expect(await runQueueCommand(["prune"], repo)).toBe(0);
		expect(printed()).toMatch(/^Deleted 1 run, .* older than 30 days, which freed \d+ B\.$/mu);
		expect(existsSync(join(dir, "runs", "20260101T000000Z-aaaa"))).toBe(false);
		expect(existsSync(join(dir, "runs", "20260102T000000Z-bbbb"))).toBe(true);
	});

	it("refuses to import an issue from a repository whose origin is not GitHub", async () => {
		await expect(runQueueCommand(["add", "#12"], repo)).rejects.toThrow("origin is not a GitHub repository");
		await expect(runQueueCommand(["add", "--from-label", "relay"], repo)).rejects.toThrow(
			"origin is not a GitHub repository",
		);
	});

	it("checks its arguments before touching the queue", async () => {
		await expect(runQueueCommand(["add"], repo)).rejects.toThrow("Usage: relay queue add");
		await expect(runQueueCommand(["add", "text", "--from-label", "relay"], repo)).rejects.toThrow(
			"not more than one",
		);
		await expect(runQueueCommand(["add", "text", "--priority", "urgent"], repo)).rejects.toThrow(
			"--priority takes high, normal or low",
		);
		await expect(runQueueCommand(["add", "text", "--turns", "0"], repo)).rejects.toThrow("--turns takes");
		await expect(runQueueCommand(["run", "--until", "someday"], repo)).rejects.toThrow("--until takes");
		await expect(runQueueCommand(["run", "--spend-cap", "0"], repo)).rejects.toThrow("--spend-cap takes");
		await expect(runQueueCommand(["list", "--loud"], repo)).rejects.toThrow();
		await expect(runQueueCommand(["plan"], repo)).rejects.toThrow("Usage: relay queue plan");
		await expect(runQueueCommand(["plan", "text", "--file", "request.md"], repo)).rejects.toThrow("not both");
		await expect(runQueueCommand(["plan", "text", "--priority", "urgent"], repo)).rejects.toThrow(
			"--priority takes high, normal or low",
		);
		expect(existsSync(join(root, "agent", "supervisor"))).toBe(false);
	});

	it("adds a plan's tasks in order, each building on the task its plan names, and keeps the plan (D-47)", async () => {
		const identity = await resolveRepoIdentity(repo);
		const dir = queueDirFor(supervisorHome(), identity);
		const store = await QueueStore.init(dir, { repo: identity, baseBranch: "main" });
		await store.addTask({ title: "Groundwork", brief: "Groundwork" });
		const profile = {
			size: "S" as const,
			risk: "low" as const,
			kind: "code" as const,
			crossFile: false,
			singleLanguage: true,
			testsExist: true,
		};
		const tasks: PlannedTask[] = [
			{
				key: "a",
				title: "Add repeat",
				brief: "Add repeat.",
				files: ["src/strings.js"],
				doneCriteria: ["it repeats"],
				profile,
				suggestedTier: "fast",
			},
			{
				key: "b",
				title: "Document repeat",
				brief: "Describe repeat in docs/strings.md.",
				dependsOn: "a",
				files: ["docs/strings.md"],
				doneCriteria: ["docs/strings.md mentions repeat"],
				profile: { ...profile, kind: "research" },
				suggestedTier: "fast",
			},
			{
				key: "c",
				title: "Harden auth",
				brief: "Harden auth.",
				files: ["src/auth.js"],
				doneCriteria: ["tokens expire"],
				profile: { ...profile, risk: "high" },
				suggestedTier: "fast",
			},
		];
		const now = Date.parse("2026-09-16T10:00:00Z");

		const added = await addPlannedTasks({
			store,
			dir,
			request: "Add repeat, document it, and harden auth.",
			decider: "faux/decider",
			tasks,
			costUsd: 0.04,
			tokens: { input: 12_000, output: 1_500, cacheRead: 0, cacheWrite: 0 },
			calls: 1,
			after: "t0001",
			priority: "high",
			turns: 20,
			now,
		});

		expect(added.planId).toMatch(/^plan-20260916T100000Z-[0-9a-f]{4}$/u);
		expect([...added.ids]).toEqual([
			["a", "t0002"],
			["b", "t0003"],
			["c", "t0004"],
		]);
		const saved = (await store.read()).tasks.slice(1);
		expect(saved.map((task) => [task.id, task.dependsOn, task.priority, task.budgets.turns, task.planId])).toEqual([
			["t0002", "t0001", "high", 20, added.planId],
			["t0003", "t0002", "high", 20, added.planId],
			["t0004", "t0001", "high", 20, added.planId],
		]);
		expect(saved[1]).toMatchObject({
			doneCriteria: ["docs/strings.md mentions repeat"],
			profile: { kind: "research" },
			suggestedTier: "fast",
		});
		expect(saved.every((task) => task.route === undefined)).toBe(true);
		expect(await readPlanRecord(dir, added.planId)).toEqual({
			id: added.planId,
			createdAt: now,
			prompt: "Add repeat, document it, and harden auth.",
			decider: "faux/decider",
			costUsd: 0.04,
			// PRO-04: the planning calls' tokens, for the Router page's comparison at list prices.
			tokens: { input: 12_000, output: 1_500, cacheRead: 0, cacheWrite: 0 },
			calls: 1,
			taskIds: ["t0002", "t0003", "t0004"],
		});
		expect(added.path).toBe(join(dir, "plans", `${added.planId}.json`));

		const policy: ModelPolicy = {
			tiers: { decider: "faux/decider", strong: "faux/strong", fast: "faux/fast" },
			suitability: DEFAULT_SUITABILITY,
			deciderShare: 0.15,
		};
		// The tier and routing row are shown only with --verbose.
		expect(formatPlan(tasks, policy, added.ids, "t0001", true)).toEqual([
			"  t0002  Add repeat",
			"      fast tier, faux/fast (row small-low-risk), after t0001",
			"      size S, low risk, code, one file, one language, with tests",
			"      done when: it repeats",
			"  t0003  Document repeat",
			"      fast tier, faux/fast (row research), after t0002",
			"      size S, low risk, research, one file, one language, with tests",
			"      done when: docs/strings.md mentions repeat",
			"  t0004  Harden auth",
			"      strong tier, faux/strong (row high-risk), after t0001",
			"      size S, high risk, code, one file, one language, with tests",
			"      done when: tokens expire",
		]);
		expect(formatPlan(tasks.slice(0, 2), policy, new Map(), undefined, true)).toContain(
			"      fast tier, faux/fast (row research), after a",
		);
		expect(formatPlan(tasks, policy, added.ids, "t0001").filter((line) => line.includes("after"))).toEqual([
			"      on faux/fast, after t0001",
			"      on faux/fast, after t0002",
			"      on faux/strong, after t0001",
		]);
		// D-62: a task the plan's check put after another says why.
		const [first, second] = tasks;
		if (!first || !second) throw new Error("the plan has two tasks");
		const chained: PlannedTask[] = [
			first,
			{ ...second, chainedFor: ["public/app.js", "README.md"] },
			{ ...second, key: "d", dependsOn: "b", chainedFor: [] },
		];
		expect(formatPlan(chained, policy, new Map(), undefined, true).filter((line) => line.includes("after"))).toEqual([
			"      fast tier, faux/fast (row research), after a (it also changes public/app.js, README.md)",
			"      fast tier, faux/fast (row research), after b (the plan is one line, so every branch merges cleanly)",
		]);
		// The request's numbered parts each task covers, when the request has them.
		const covering: PlannedTask[] = [
			{ ...first, parts: [1, 2] },
			{ ...second, parts: [3] },
		];
		expect(formatPlan(covering, policy, new Map(), undefined).filter((line) => line.includes("covers"))).toEqual([
			"      covers parts 1, 2 of the request",
			"      covers part 3 of the request",
		]);
		expect(formatPlan(covering, policy, new Map(), undefined)[3]).toBe("      covers parts 1, 2 of the request");
	});

	it("refuses to plan after a task the queue does not have, before asking the Decider", async () => {
		await expect(runQueueCommand(["plan", "Split this up", "--after", "t0042"], repo)).rejects.toThrow(
			"There is no task t0042 in the queue to build on.",
		);
	});

	it("is not for a directory outside a git repository", async () => {
		await expect(runQueueCommand(["list"], root)).rejects.toThrow("is not inside one");
	});
});

describe("relay queue on the command line", () => {
	let errorSpy: MockInstance<typeof console.error>;
	let logSpy: MockInstance<typeof console.log>;

	beforeEach(() => {
		errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
	});

	afterEach(() => {
		errorSpy.mockRestore();
		logSpy.mockRestore();
		process.exitCode = undefined;
	});

	it("names its subcommands in help", () => {
		const help = formatCommandHelp(["queue"]) ?? "";

		for (const subcommand of [
			"add",
			"plan",
			"list",
			"rm",
			"run",
			"move",
			"budget",
			"split",
			"cancel",
			"message",
			"quarantine",
			"unquarantine",
			"policy",
			"prune",
		]) {
			expect(help).toMatch(new RegExp(`^\\s+${subcommand}\\s`, "mu"));
		}
		expect(formatCommandHelp(["queue", "run"])).toContain("--unattended");
		expect(formatCommandHelp(["queue", "plan"])).toContain("--dry-run");
		expect(formatCommandHelp(["queue", "add"])).toContain("--usd <amount>");
		expect(formatCommandHelp(["policy"])).toContain("--retention-days <n>");
		expect(formatCommandHelp(["learning"])).toMatch(/^\s+forget\s/mu);
	});

	it("suggests the subcommand that was probably meant", async () => {
		await handlePublicCommand(["queue", "lsit"]);

		expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("Unknown queue command: lsit"));
		expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("queue list"));
		expect(process.exitCode).toBe(1);
	});

	it("suggests the learning subcommand that was probably meant", async () => {
		await handlePublicCommand(["learning", "snapshto"]);

		expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("Unknown learning command: snapshto"));
		expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("learning snapshot"));
		expect(process.exitCode).toBe(1);
	});
});
