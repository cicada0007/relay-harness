import { spawn } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { pruneQueueHistory } from "../src/retention.js";
import { QueueStore } from "../src/store.js";
import { localRepo, scratch } from "./helpers.js";

const DAY = 24 * 60 * 60 * 1000;
const now = Date.parse("2026-09-30T12:00:00Z");

describe("pruneQueueHistory", () => {
	let dir: string;
	let store: QueueStore;

	beforeEach(async () => {
		dir = scratch("queue-retention-");
		store = await QueueStore.init(dir, { repo: localRepo("/repo"), baseBranch: "main" });
	});

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	function run(runId: string, finishedAt?: number): string {
		const runDir = join(dir, "runs", runId);
		mkdirSync(join(runDir, "artifacts"), { recursive: true });
		const lines = [{ ts: new Date(now - 60 * DAY).toISOString(), type: "run.started" }];
		if (finishedAt !== undefined) {
			lines.push({ ts: new Date(finishedAt).toISOString(), type: "run.finished" });
		}
		writeFileSync(join(runDir, "events.jsonl"), lines.map((line) => JSON.stringify(line)).join("\n"));
		writeFileSync(join(runDir, "artifacts", "abc.xml"), "<testsuites/>");
		mkdirSync(join(dir, "reports"), { recursive: true });
		writeFileSync(join(dir, "reports", `2026-09-01-run-${runId}.md`), "report");
		writeFileSync(join(dir, "reports", `2026-09-01-run-${runId}-tasks.md`), "rows");
		return runDir;
	}

	async function task(title: string, status: "verified" | "removed" | "parked", finishedAt: number): Promise<string> {
		const { task: added } = await store.addTask({ title, brief: title });
		const sessionFile = join(dir, "sessions", `${added.id}-session.jsonl`);
		mkdirSync(join(dir, "sessions"), { recursive: true });
		writeFileSync(sessionFile, "{}\n");
		writeFileSync(join(dir, "sessions", `${added.id}-session.checkpoint.json`), "{}\n");
		mkdirSync(join(dir, "session-artifacts", `${added.id}-session`), { recursive: true });
		writeFileSync(join(dir, "session-artifacts", `${added.id}-session`, "kernel.json"), "{}");
		await store.update(added.id, (current) => {
			current.status = status;
			current.finishedAt = finishedAt;
			current.sessionFile = sessionFile;
		});
		return sessionFile;
	}

	it("deletes finished runs, their reports, and the sessions of tasks that are over, older than the cutoff", async () => {
		const old = run("20260901T000000Z-aaaa", now - 40 * DAY);
		const unfinished = run("20260902T000000Z-bbbb");
		const recent = run("20260925T000000Z-cccc", now - 5 * DAY);
		const newest = run("20260926T000000Z-dddd", now - 4 * DAY);
		mkdirSync(join(dir, "runs"), { recursive: true });
		writeFileSync(join(dir, "runs", "unattended.log"), "log");
		const verified = await task("Old verified", "verified", now - 40 * DAY);
		const removed = await task("Old removed", "removed", now - 31 * DAY);
		const parked = await task("Old parked", "parked", now - 40 * DAY);
		const fresh = await task("Fresh verified", "verified", now - 2 * DAY);

		const dry = await pruneQueueHistory(dir, { olderThanMs: 30 * DAY, now, dryRun: true });
		expect(dry).toEqual({ runs: 1, reports: 1, sessions: 2, bytes: expect.any(Number) });
		expect(existsSync(old)).toBe(true);
		expect(existsSync(verified)).toBe(true);

		const result = await pruneQueueHistory(dir, { olderThanMs: 30 * DAY, now });

		expect(result).toEqual(dry);
		expect(result.bytes).toBeGreaterThan(0);
		expect(existsSync(old)).toBe(false);
		expect(existsSync(join(dir, "reports", "2026-09-01-run-20260901T000000Z-aaaa.md"))).toBe(false);
		expect(existsSync(join(dir, "reports", "2026-09-01-run-20260901T000000Z-aaaa-tasks.md"))).toBe(false);
		for (const kept of [unfinished, recent, newest, parked, fresh, join(dir, "runs", "unattended.log")]) {
			expect(existsSync(kept)).toBe(true);
		}
		expect(existsSync(join(dir, "reports", "2026-09-01-run-20260902T000000Z-bbbb.md"))).toBe(true);
		for (const gone of [verified, removed]) {
			expect(existsSync(gone)).toBe(false);
			expect(existsSync(gone.replace(/\.jsonl$/u, ".checkpoint.json"))).toBe(false);
		}
		expect(existsSync(join(dir, "session-artifacts", "t0001-session"))).toBe(false);
		expect(existsSync(join(dir, "session-artifacts", "t0003-session"))).toBe(true);
		expect((await store.read()).tasks).toHaveLength(4);

		expect(await pruneQueueHistory(dir, { olderThanMs: 30 * DAY, now })).toEqual({
			runs: 0,
			reports: 0,
			sessions: 0,
			bytes: 0,
		});
	});

	it("never deletes the newest run, however old", async () => {
		const only = run("20260901T000000Z-aaaa", now - 90 * DAY);
		expect((await pruneQueueHistory(dir, { olderThanMs: DAY, now })).runs).toBe(0);
		expect(existsSync(only)).toBe(true);
	});

	it("leaves a session outside the queue's sessions folder alone", async () => {
		const { task: added } = await store.addTask({ title: "Elsewhere", brief: "Elsewhere" });
		const outside = join(dir, "elsewhere.jsonl");
		writeFileSync(outside, "{}\n");
		await store.update(added.id, (current) => {
			current.status = "verified";
			current.finishedAt = now - 90 * DAY;
			current.sessionFile = outside;
		});

		expect((await pruneQueueHistory(dir, { olderThanMs: DAY, now })).sessions).toBe(0);
		expect(existsSync(outside)).toBe(true);
	});

	it("refuses to touch a queue a live run is working", async () => {
		const sleeper = spawn(process.execPath, ["-e", "setTimeout(() => {}, 10000)"]);
		try {
			writeFileSync(join(dir, "supervisor.pid"), `${sleeper.pid}\n`);
			await expect(pruneQueueHistory(dir, { olderThanMs: DAY, now })).rejects.toThrow(
				`A run (pid ${sleeper.pid}) is working this queue`,
			);
		} finally {
			sleeper.kill();
		}
	});

	it("works on a queue folder with no history yet", async () => {
		const empty = scratch("queue-retention-empty-");
		try {
			expect(await pruneQueueHistory(empty, { olderThanMs: DAY, now })).toEqual({
				runs: 0,
				reports: 0,
				sessions: 0,
				bytes: 0,
			});
		} finally {
			rmSync(empty, { recursive: true, force: true });
		}
	});
});
