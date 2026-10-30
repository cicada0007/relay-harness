/**
 * V1 on a real queue: `relay status`, `relay log`, `relay retry` and `relay answer` read and change the queue `relay
 * queue` keeps, through `queueTaskPorts` and `taskViewFromRecords` (D-104), in a scratch git repository and a scratch
 * agent directory. No model, no network: the run's records are written as the supervisor writes them.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { QueueStore, queueDirFor, RunEventLog, resolveRepoIdentity, runDirFor } from "@relay/supervisor";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { branchDiff, queueTaskPorts } from "../src/cli/task-ports.js";
import { runTaskVerb } from "../src/cli/task-verbs.js";
import { ENV_AGENT_DIR } from "../src/config.js";
import { saveProofLevel } from "../src/core/meta/verify/levels.js";
import { readAnswers } from "../src/core/tasks/answers.js";

let root: string;
let savedAgentDir: string | undefined;

beforeEach(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "relay-verbs-")));
	savedAgentDir = process.env[ENV_AGENT_DIR];
	process.env[ENV_AGENT_DIR] = join(root, "agent");
});

afterEach(() => {
	if (savedAgentDir === undefined) delete process.env[ENV_AGENT_DIR];
	else process.env[ENV_AGENT_DIR] = savedAgentDir;
	rmSync(root, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): void {
	execFileSync("git", args, { cwd, stdio: "ignore" });
}

/** A repository with a queue of three tasks: one proven with PR #12, one stopped, one queued, and one run's log. */
async function repositoryWithQueue() {
	const repo = join(root, "shop");
	execFileSync("mkdir", ["-p", repo]);
	git(repo, "init", "-q", "-b", "main");
	git(repo, "config", "user.email", "test@example.com");
	git(repo, "config", "user.name", "Relay Test");
	writeFileSync(join(repo, "README.md"), "shop\n");
	git(repo, "add", ".");
	git(repo, "commit", "-q", "-m", "init");
	const identity = await resolveRepoIdentity(repo);
	const dir = queueDirFor(join(root, "agent", "supervisor"), identity);
	const store = await QueueStore.init(dir, { repo: identity, baseBranch: "main" });
	const proven = (await store.addTask({ title: "Add a health endpoint", brief: "GET /health returns 200" })).task;
	const stopped = (await store.addTask({ title: "Fix the flaky login test", brief: "It fails one run in ten" })).task;
	const queued = (await store.addTask({ title: "Tidy the README", brief: "Say how to run it" })).task;
	const started = Date.parse("2026-10-25T09:14:00Z");
	await store.mutate((queue) => {
		const first = queue.tasks.find((task) => task.id === proven.id)!;
		first.status = "verified";
		first.attempts = 1;
		first.startedAt = started;
		first.finishedAt = started + 9 * 60_000;
		first.commit = "a4c9e12f00d";
		first.pullRequest = { number: 12, url: "https://github.com/acme/shop/pull/12" };
		first.history = [
			{
				attempt: 1,
				startedAt: started,
				finishedAt: started + 9 * 60_000,
				outcome: "verified",
				commit: "a4c9e12f00d",
				gates: [{ command: "npm test", exitCode: 0, timedOut: false, durationMs: 1200 }],
				diff: { files: 2, added: 30, deleted: 1 },
			},
		];
		const second = queue.tasks.find((task) => task.id === stopped.id)!;
		second.status = "parked";
		second.attempts = 1;
		second.parkedReason = "npm test failed on both tries";
	});
	const runId = "20261025T091400Z-abcd";
	const log = new RunEventLog(runDirFor(dir, runId), runId, () => started);
	await log.append({ type: "attempt.started", taskId: proven.id, attempt: 1, branch: proven.branch, base: "main" });
	await log.append({
		type: "attempt.finished",
		taskId: proven.id,
		attempt: 1,
		outcome: "verified",
		gates: [
			{ command: "npm test", exitCode: 0, timedOut: false, durationMs: 1200 },
			{ command: "npm run lint", exitCode: 0, timedOut: false, durationMs: 800 },
		],
	});
	await log.append({ type: "task.verified", taskId: proven.id, attempt: 1, pullRequest: proven.branch });
	await log.append({ type: "task.parked", taskId: stopped.id, reason: "npm test failed on both tries" });
	return { repo, dir, store, proven, stopped, queued };
}

function ports(cwd: string) {
	const printed: string[] = [];
	return { printed, ports: queueTaskPorts(cwd, { print: (line) => printed.push(line), width: 137 }) };
}

describe("the task verbs on a real queue", () => {
	it("relay status shows today's queue as the board", async () => {
		const { repo, proven, stopped, queued } = await repositoryWithQueue();
		const { printed, ports: here } = ports(repo);
		expect(await runTaskVerb("status", [], here)).toBe(0);
		expect(printed[0]).toBe("shop · 0 running · 2 need you");
		const row = (title: string) => printed.find((line) => line.includes(` ${title} `)) ?? "";
		expect(row(stopped.title)).toMatch(/^ {2}✗ .*stopped · npm test failed on both tries {3}relay retry /u);
		expect(row(proven.title)).toMatch(/^ {2}✓ .*proven L1 · PR #12 {3}relay merge /u);
		expect(row(queued.title)).toMatch(/^ {2}○ .*queued$/u);
		expect(printed.indexOf("Needs you")).toBeLessThan(printed.indexOf("Queued"));
	});

	it("the board reads a proven task's level from its pull request's record: L2 once CI passed, with the CI state", async () => {
		const { repo, dir, proven } = await repositoryWithQueue();
		await saveProofLevel(dir, {
			taskId: proven.id,
			pullRequest: { number: 12, url: "https://github.com/acme/shop/pull/12" },
			ci: { state: "passed", total: 3, failing: [], pending: [] },
			approval: { approved: false, by: [], changesRequested: [], merged: false },
			level: "L2",
			ciSettled: true,
			checkedAt: "2026-10-25T09:40:00Z",
			since: "2026-10-25T09:23:00Z",
		});
		const { printed, ports: here } = ports(repo);
		expect(await runTaskVerb("status", [], here)).toBe(0);
		expect(printed.find((line) => line.includes(proven.title))).toMatch(/proven L2 · PR #12/u);
		const view = (await here.board())?.views.find((each) => each.id === proven.id);
		expect(view?.proof?.level).toBe("L2");
		expect(view?.proof?.ci).toEqual({ state: "passed", since: Date.parse("2026-10-25T09:23:00Z") });
	});

	it("relay log shows the run's lines, with each check command's exit code", async () => {
		const { repo, proven } = await repositoryWithQueue();
		const { printed, ports: here } = ports(repo);
		expect(await runTaskVerb("log", [proven.slug], here)).toBe(0);
		expect(printed[0]).toBe(`${proven.slug}  Add a health endpoint · proven · 5 lines`);
		const lines = printed.slice(2).map((line) => line.replace(/^\d\d:\d\d:\d\d {2}/u, ""));
		expect(lines).toEqual([
			`relay   first try started on ${proven.branch} from main`,
			"relay   first try ended: verified",
			"relay   $ npm test  exit 0 · 1.2s",
			"relay   $ npm run lint  exit 0 · 0.8s",
			`relay   proven ✓ · ${proven.branch}`,
		]);
		const json = ports(repo);
		await runTaskVerb("log", [proven.id, "--json"], json.ports);
		const parsed = JSON.parse(json.printed.join("\n")) as { lines: Array<{ exit?: number }> };
		expect(parsed.lines.map((line) => line.exit)).toEqual([undefined, undefined, 0, 0, undefined]);
	});

	it("relay retry puts the stopped task back in the queue", async () => {
		const { repo, store, stopped } = await repositoryWithQueue();
		const { printed, ports: here } = ports(repo);
		expect(await runTaskVerb("retry", [stopped.id], here)).toBe(0);
		expect(printed).toEqual([`${stopped.slug} is back in the queue for its second try  Fix the flaky login test`]);
		expect((await store.read()).tasks.find((task) => task.id === stopped.id)?.status).toBe("queued");
	});

	it("/retry in the chat puts the stopped task back and starts the queue's run, as the task card's Y does", async () => {
		const { repo, store, stopped } = await repositoryWithQueue();
		const printed: string[] = [];
		const seen: string[] = [];
		const here = queueTaskPorts(repo, {
			chat: true,
			print: (line) => printed.push(line),
			startRun: async () => {
				// The run starts on a queue that already has the task back in it.
				const task = (await store.read()).tasks.find((each) => each.id === stopped.id);
				seen.push(task?.status ?? "missing");
				return "started";
			},
		});
		expect(await runTaskVerb("retry", [stopped.id], here)).toBe(0);
		expect(seen).toEqual(["queued"]);
		expect(printed[0]).toContain(`Started ${stopped.slug} again for its second try · attached to this chat`);
	});

	it("the diff review leaves out the task's run report, which is its own commit on the branch (D-35)", async () => {
		const { repo } = await repositoryWithQueue();
		git(repo, "checkout", "-q", "-b", "relay/7-health");
		writeFileSync(join(repo, "health.ts"), "export const ok = true;\n");
		git(repo, "add", ".");
		git(repo, "commit", "-q", "-m", "add health");
		mkdirSync(join(repo, ".relay", "reports"), { recursive: true });
		writeFileSync(join(repo, ".relay", "reports", "2026-10-30-health.md"), "# Report\n\nIt went well.\n");
		git(repo, "add", ".");
		git(repo, "commit", "-q", "-m", "relay: task report");
		git(repo, "checkout", "-q", "main");
		const diff = await branchDiff(repo, "main", "relay/7-health");
		expect(diff?.files.map((file) => file.path)).toEqual(["health.ts"]);
		expect(diff?.patch).toContain("health.ts");
		expect(diff?.patch).not.toContain(".relay/reports");
	});

	it("relay answer keeps the answer beside the queue", async () => {
		const { repo, dir, queued } = await repositoryWithQueue();
		const { ports: here } = ports(repo);
		expect(await runTaskVerb("answer", [queued.slug, "keep", "it", "short"], here)).toBe(0);
		expect(readAnswers(dir, queued.id)).toEqual([
			{ taskId: queued.id, at: expect.any(Number), answer: "keep it short" },
		]);
	});

	it("says a folder with no queue has no tasks yet, and refuses outside a repository", async () => {
		const repo = join(root, "empty");
		execFileSync("mkdir", ["-p", repo]);
		git(repo, "init", "-q", "-b", "main");
		const { printed, ports: here } = ports(repo);
		await runTaskVerb("status", [], here);
		expect(printed[0]).toBe("empty · 0 running · 0 need you");
		const outside = ports(root);
		await expect(runTaskVerb("status", [], outside.ports)).rejects.toThrow(/^Not a repo/u);
	});
});
