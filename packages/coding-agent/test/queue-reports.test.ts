/**
 * The run report `relay queue run` writes however a run ends, and the queue section `relay status` prints.
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { QueueStore, queueDirFor, resolveRepoIdentity, type Task } from "@relay/supervisor";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import {
	formatQueueStatus,
	queueStatusLines,
	runQueueCommand,
	supervisorHome,
	writeRunReport,
} from "../src/cli/queue-command.js";
import { ENV_AGENT_DIR } from "../src/config.js";
import { spendLedgerPath } from "../src/core/relay-account/spend.js";

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function task(overrides: Partial<Task>): Task {
	return {
		id: "t0001",
		slug: "a-task",
		title: "A task",
		brief: "A task",
		source: { kind: "text" },
		priority: "normal",
		seq: 1,
		status: "queued",
		attempts: 0,
		maxAttempts: 2,
		branch: "relay/a-task",
		budgets: { turns: 80 },
		history: [],
		createdAt: 0,
		updatedAt: 0,
		...overrides,
	};
}

describe("formatQueueStatus", () => {
	it("counts tasks by status, names what is running, and points at the last run report", () => {
		const lines = formatQueueStatus({
			name: "acme/lib",
			pid: 4242,
			lastRunReport: "/queues/acme/lib/reports/2026-09-16-run-r1.md",
			tasks: [
				task({ id: "t0001", status: "verified" }),
				task({ id: "t0002", status: "parked" }),
				task({
					id: "t0003",
					status: "running",
					title: "Add a capitalize helper",
					branch: "relay/add-a-capitalize-helper",
				}),
				task({ id: "t0004", status: "queued" }),
				task({ id: "t0005", status: "queued" }),
				task({ id: "t0006", status: "removed" }),
			],
		});

		expect(lines).toEqual([
			"Queue for acme/lib: 1 running, 2 queued, 1 verified, 1 set aside  ·  run in progress (pid 4242)",
			"  running          t0003 Add a capitalize helper on relay/add-a-capitalize-helper",
			"  last run report  /queues/acme/lib/reports/2026-09-16-run-r1.md",
		]);
	});

	it("says an empty queue is empty and not running", () => {
		expect(formatQueueStatus({ name: "local/repo-12345678", tasks: [] })).toEqual([
			"Queue for local/repo-12345678: empty  ·  not running",
		]);
	});

	it("says a run whose lock has gone untouched for five minutes is not responding", () => {
		expect(formatQueueStatus({ name: "acme/lib", tasks: [], pid: 4242, heartbeatAgeMs: 7 * 60_000 })).toEqual([
			"Queue for acme/lib: empty  ·  run not responding (pid 4242, silent for 7m 0s)",
		]);
		expect(formatQueueStatus({ name: "acme/lib", tasks: [], pid: 4242, heartbeatAgeMs: 45_000 })).toEqual([
			"Queue for acme/lib: empty  ·  run in progress (pid 4242)",
		]);
	});
});

describe("run reports and the status section", () => {
	let root: string;
	let repo: string;
	let previousAgentDir: string | undefined;
	let logSpy: MockInstance<typeof console.log>;

	beforeEach(() => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "relay-queue-reports-")));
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

	it("prints nothing, and creates nothing, for a repository without a queue or a directory outside git", async () => {
		expect(await queueStatusLines(repo)).toEqual([]);
		expect(await queueStatusLines(root)).toEqual([]);
		expect(existsSync(supervisorHome())).toBe(false);
	});

	it("shows a repository's queue once it has one, with its newest run report", async () => {
		await runQueueCommand(["add", "Fix the flaky login test"], repo);
		const identity = await resolveRepoIdentity(repo);
		const dir = queueDirFor(supervisorHome(), identity);
		mkdirSync(join(dir, "reports"), { recursive: true });
		writeFileSync(join(dir, "reports", "2026-09-15-run-20260915T220000Z-aaaa.md"), "old\n");
		writeFileSync(join(dir, "reports", "2026-09-16-run-20260916T010000Z-bbbb.md"), "new\n");

		expect(await queueStatusLines(repo)).toEqual([
			`Queue for ${identity.owner}/${identity.name}: 1 queued  ·  not running`,
			`  last run report  ${join(dir, "reports", "2026-09-16-run-20260916T010000Z-bbbb.md")}`,
		]);
	});

	it("writes the run report under the queue, even for a run an error stopped", async () => {
		await runQueueCommand(["add", "Fix the flaky login test"], repo);
		const identity = await resolveRepoIdentity(repo);
		const dir = queueDirFor(supervisorHome(), identity);
		const store = new QueueStore(dir);
		const now = Date.parse("2026-09-16T01:00:00Z");

		const path = await writeRunReport({
			dir,
			repo,
			repoName: "acme/lib",
			runId: "20260916T003000Z-cccc",
			startedAt: Date.parse("2026-09-16T00:30:00Z"),
			store,
			error: "No model with credentials. Start relay and connect one with /login.",
			now,
		});

		expect(path).toBe(join(dir, "reports", "2026-09-16-run-20260916T003000Z-cccc.md"));
		const report = readFileSync(path, "utf8");
		expect(report).toContain("# Run report: queue run 20260916T003000Z-cccc");
		expect(report).toContain("The run stopped on an error: No model with credentials.");
		expect(report).toContain(
			"- [ ] Run `relay queue run` again: the run stopped, with 1 task still waiting: t0001 Fix the flaky login test.",
		);
	});

	it("asks for a sign-in first under Needs you once a run ended past $20 without one (D-71)", async () => {
		await runQueueCommand(["add", "Fix the flaky login test"], repo);
		const identity = await resolveRepoIdentity(repo);
		const dir = queueDirFor(supervisorHome(), identity);
		const since = new Date(Date.now() - 86_400_000).toISOString();
		writeFileSync(
			spendLedgerPath(join(root, "agent")),
			JSON.stringify({ v: 1, totalUsd: 23.4, countedSince: since, backfilledAt: since }),
		);

		const path = await writeRunReport({
			dir,
			repo,
			repoName: "acme/lib",
			runId: "20260916T003000Z-dddd",
			startedAt: Date.parse("2026-09-16T00:30:00Z"),
			store: new QueueStore(dir),
			now: Date.parse("2026-09-16T01:00:00Z"),
		});

		const report = readFileSync(path, "utf8");
		const needs = report.slice(report.indexOf("## Needs you"));
		expect(needs.split("\n").find((line) => line.startsWith("- [ ]"))).toBe(
			"- [ ] Sign in before your next run: relay login. One minute with GitHub. Your queue is waiting where you left it.",
		);
	});
});
