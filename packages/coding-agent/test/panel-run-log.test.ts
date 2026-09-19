/**
 * DASH-03: the panel reads a run log from where the last read stopped, and keeps each run's summary from the records
 * it added. Both must always equal reading and summing the whole log afresh: across appends, a last line still being
 * written, truncation, rotation and a rewrite in place. Everything runs in a scratch folder.
 */

import {
	appendFileSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseEventLog, QueueStore } from "@relay/supervisor";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PanelEvent } from "../src/panel/api-types.js";
import { RunLogTail } from "../src/panel/run-log.js";
import { PanelState, summarizeRun } from "../src/panel/state.js";

const RUN_ID = "20260919T090000Z-abcd";
const QUEUE_KEY = "local/tiny-1234abcd";

let root: string;

beforeEach(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "relay-run-log-")));
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

const at = (second: number) => new Date(Date.UTC(2026, 8, 19, 9, 0, second)).toISOString();

function line(event: PanelEvent): string {
	return `${JSON.stringify(event)}\n`;
}

/** What a whole read of the file gives: every line up to the last newline, as `parseEventLog` reads them. */
function wholeRead(file: string): PanelEvent[] {
	const text = readFileSync(file, "utf8");
	return parseEventLog(text.slice(0, text.lastIndexOf("\n") + 1)) as PanelEvent[];
}

/** The cached read, a fresh reader's read and a whole parse must agree. */
async function expectSame(tail: RunLogTail, file: string): Promise<readonly PanelEvent[]> {
	const cached = await tail.read(file);
	const fresh = await new RunLogTail().read(file);
	expect(cached?.events).toEqual(fresh?.events);
	expect(cached?.events).toEqual(wholeRead(file));
	expect(cached?.totals).toEqual(fresh?.totals);
	return cached?.events ?? [];
}

describe("the run log tail", () => {
	it("parses only what was appended, and hands out arrays that never change", async () => {
		const file = join(root, "events.jsonl");
		writeFileSync(
			file,
			[
				{ ts: at(0), type: "run.started", model: "p/worker" },
				{ ts: at(1), type: "attempt.started", taskId: "t1", model: "p/worker" },
			]
				.map(line)
				.join(""),
		);
		const tail = new RunLogTail();
		const first = await tail.read(file);
		expect(first?.events.map((event) => event.type)).toEqual(["run.started", "attempt.started"]);
		expect(await tail.read(file)).toBe(first);

		appendFileSync(file, line({ ts: at(2), type: "attempt.finished", taskId: "t1", costUsd: 0.25 }));
		const second = await tail.read(file);
		expect(second?.events.map((event) => event.type)).toEqual(["run.started", "attempt.started", "attempt.finished"]);
		expect(second?.generation).toBe(first?.generation);
		// What a caller already holds stays as it was.
		expect(first?.events).toHaveLength(2);
		await expectSame(tail, file);
	});

	it("keeps a last line back until its newline arrives, even one split inside a character", async () => {
		const file = join(root, "events.jsonl");
		writeFileSync(file, line({ ts: at(0), type: "run.started" }));
		const tail = new RunLogTail();
		await tail.read(file);

		const text = line({ ts: at(1), type: "task.parked", taskId: "t1", reason: "Needs the café’s key 🔑" });
		const bytes = Buffer.from(text);
		const split = bytes.indexOf(Buffer.from("🔑")) + 2;
		appendFileSync(file, bytes.subarray(0, split));
		expect((await expectSame(tail, file)).map((event) => event.type)).toEqual(["run.started"]);

		appendFileSync(file, bytes.subarray(split, bytes.length - 1));
		expect(await expectSame(tail, file)).toHaveLength(1);

		appendFileSync(file, bytes.subarray(bytes.length - 1));
		const events = await expectSame(tail, file);
		expect(events.at(-1)).toMatchObject({ type: "task.parked", reason: "Needs the café’s key 🔑" });
	});

	it("matches a fresh read after every one of many appends cut at random places", async () => {
		const file = join(root, "events.jsonl");
		writeFileSync(file, "");
		let text = "";
		for (let index = 0; index < 60; index++) {
			text += line({
				ts: at(index),
				type: index % 7 === 0 ? "attempt.finished" : "attempt.progress",
				taskId: `t${index % 3}`,
				costUsd: (index % 5) * 0.1 + 0.07,
				turn: index,
				note: "ünïcødé ✓".repeat(index % 4),
			});
		}
		text += '{"ts":"torn';
		const bytes = Buffer.from(text);
		// A fixed sequence, so a failure is the same failure every time.
		let seed = 7;
		const next = () => {
			seed = (seed * 1103515245 + 12345) % 2147483648;
			return seed;
		};
		const tail = new RunLogTail();
		for (let offset = 0; offset < bytes.length; ) {
			const size = 1 + (next() % 180);
			appendFileSync(file, bytes.subarray(offset, offset + size));
			offset += size;
			await expectSame(tail, file);
		}
		expect((await tail.read(file))?.events).toHaveLength(60);
	});

	it("reads a truncated log again from the start, and says it started over", async () => {
		const file = join(root, "events.jsonl");
		writeFileSync(file, [0, 1, 2].map((second) => line({ ts: at(second), type: "attempt.progress" })).join(""));
		const tail = new RunLogTail();
		const before = await tail.read(file);

		writeFileSync(file, line({ ts: at(9), type: "run.started" }));
		const after = await tail.read(file);
		expect(after?.events.map((event) => event.ts)).toEqual([at(9)]);
		expect(after?.generation).toBe((before?.generation ?? 0) + 1);
		await expectSame(tail, file);
	});

	it("reads a rotated log again from the start, even when the new file is longer", async () => {
		const file = join(root, "events.jsonl");
		writeFileSync(file, line({ ts: at(0), type: "run.started", model: "p/old" }));
		const tail = new RunLogTail();
		const before = await tail.read(file);

		renameSync(file, `${file}.1`);
		writeFileSync(
			file,
			[0, 1, 2, 3].map((second) => line({ ts: at(second), type: "run.started", model: "p/new" })).join(""),
		);
		const after = await tail.read(file);
		expect(after?.events.map((event) => event.model)).toEqual(["p/new", "p/new", "p/new", "p/new"]);
		expect(after?.generation).toBe((before?.generation ?? 0) + 1);
		await expectSame(tail, file);
	});

	it("notices a log rewritten in place, grown or the same size", async () => {
		const file = join(root, "events.jsonl");
		writeFileSync(file, line({ ts: at(0), type: "run.started", model: "p/a" }));
		const tail = new RunLogTail();
		await tail.read(file);

		// Same inode, longer, with a different first line.
		writeFileSync(
			file,
			[line({ ts: at(1), type: "run.started", model: "p/b" }), line({ ts: at(2), type: "run.finished" })].join(""),
		);
		expect((await expectSame(tail, file)).map((event) => event.model)).toEqual(["p/b", undefined]);

		// Same size, other bytes, a later modification time.
		const size = readFileSync(file).length;
		const same = [line({ ts: at(3), type: "run.started", model: "p/c" }), line({ ts: at(4), type: "run.finished" })]
			.join("")
			.padEnd(size, " ");
		writeFileSync(file, same);
		utimesSync(file, new Date(), new Date(Date.now() + 5000));
		expect((await expectSame(tail, file)).map((event) => event.model)).toEqual(["p/c", undefined]);
	});

	it("never goes back when two reads of one log overlap", async () => {
		const file = join(root, "events.jsonl");
		writeFileSync(file, line({ ts: at(0), type: "run.started" }));
		const tail = new RunLogTail();
		await tail.read(file);
		const reads: Array<Promise<unknown>> = [];
		for (let second = 1; second <= 20; second++) {
			reads.push(tail.read(file));
			appendFileSync(file, line({ ts: at(second), type: "attempt.progress", turn: second }));
		}
		reads.push(tail.read(file));
		await Promise.all(reads);
		expect((await expectSame(tail, file)).length).toBe(21);
	});

	it("answers nothing for a missing log, and a log written again under its name counts as new", async () => {
		const file = join(root, "events.jsonl");
		const tail = new RunLogTail();
		expect(await tail.read(file)).toBeUndefined();
		writeFileSync(file, line({ ts: at(0), type: "run.started" }));
		const first = await tail.read(file);
		rmSync(file);
		expect(await tail.read(file)).toBeUndefined();
		writeFileSync(file, line({ ts: at(1), type: "run.started" }));
		const again = await tail.read(file);
		expect(again?.generation).toBeGreaterThan(first?.generation ?? 0);
		await expectSame(tail, file);
	});
});

describe("the panel's run summaries", () => {
	let home: string;
	let file: string;

	beforeEach(async () => {
		home = join(root, "supervisor");
		const dir = join(home, QUEUE_KEY);
		await QueueStore.init(dir, {
			repo: { owner: "local", name: "tiny-1234abcd", path: join(root, "tiny") },
			baseBranch: "main",
		});
		mkdirSync(join(dir, "runs", RUN_ID), { recursive: true });
		file = join(dir, "runs", RUN_ID, "events.jsonl");
		writeFileSync(
			file,
			[
				{
					ts: at(0),
					type: "run.started",
					model: "p/worker",
					tiers: { decider: "p/d", strong: "p/s", fast: "p/f" },
				},
				{ ts: at(1), type: "route.assigned", taskId: "t1", model: "p/s", costUsd: 0.013 },
				{ ts: at(2), type: "attempt.started", taskId: "t1", model: "p/s" },
			]
				.map(line)
				.join(""),
		);
	});

	const fresh = async () => {
		const report = (await new PanelState(home).runs(QUEUE_KEY))[0]?.report;
		return summarizeRun(QUEUE_KEY, RUN_ID, wholeRead(file), report ? "report" : undefined);
	};

	it("keeps a summary until its log gains a record, and it always equals one made afresh", async () => {
		const state = new PanelState(home);
		const [first] = await state.runs(QUEUE_KEY);
		expect(first).toEqual(await fresh());
		// Nothing changed, so the very same summary: the log was not summed again.
		expect((await state.runs(QUEUE_KEY))[0]).toBe(first);

		const costs = [0.1, 0.2, 0.30000000000000004, 1e-9, 0.7];
		for (const [index, costUsd] of costs.entries()) {
			appendFileSync(
				file,
				line({ ts: at(10 + index), type: "attempt.finished", taskId: `t${index % 2 ? 2 : 1}`, costUsd }),
			);
			const [summary] = await state.runs(QUEUE_KEY);
			expect(summary).not.toBe(first);
			// To the last bit: the fold adds in file order, as a whole-log sum does.
			expect(summary).toEqual(await fresh());
		}

		appendFileSync(
			file,
			line({ ts: at(30), type: "run.finished", verified: 1, parked: 0, costUsd: 1.313, stopReason: "done" }),
		);
		mkdirSync(join(home, QUEUE_KEY, "reports"), { recursive: true });
		writeFileSync(join(home, QUEUE_KEY, "reports", `2026-09-19-run-${RUN_ID}.md`), "# Run report\n");
		const [done] = await state.runs(QUEUE_KEY);
		expect(done).toMatchObject({ report: true, stopReason: "done", costUsd: 1.313, taskIds: ["t1", "t2"] });
		expect(done).toEqual(await fresh());
	});

	it("says a run is live only while its queue's process works it as the latest run, as the runs list does", async () => {
		const state = new PanelState(home);
		const dir = join(home, QUEUE_KEY);
		expect((await state.runDetail(QUEUE_KEY, RUN_ID))?.state).toBe("stopped");
		// This process stands in for the queue's run: it is alive.
		writeFileSync(join(dir, "supervisor.pid"), String(process.pid));
		expect(await state.runDetail(QUEUE_KEY, RUN_ID)).toMatchObject({ state: "running", events: expect.any(Array) });
		expect((await state.allRuns())[0]).toMatchObject({ id: RUN_ID, state: "running" });

		const newer = "20260919T100000Z-efgh";
		mkdirSync(join(dir, "runs", newer), { recursive: true });
		writeFileSync(
			join(dir, "runs", newer, "events.jsonl"),
			line({ ts: at(59).replace("T09", "T10"), type: "run.started" }),
		);
		expect((await state.runDetail(QUEUE_KEY, RUN_ID))?.state).toBe("stopped");
		expect((await state.runDetail(QUEUE_KEY, newer))?.state).toBe("running");
		expect((await state.allRuns()).map((row) => [row.id, row.state])).toEqual([
			[newer, "running"],
			[RUN_ID, "stopped"],
		]);

		appendFileSync(
			join(dir, "runs", newer, "events.jsonl"),
			line({ ts: at(59).replace("T09", "T11"), type: "run.finished" }),
		);
		expect((await state.runDetail(QUEUE_KEY, newer))?.state).toBe("finished");
	});

	it("lets go of a run pruned while the panel is open, and counts a report the way one run's lookup does", async () => {
		const state = new PanelState(home);
		const dir = join(home, QUEUE_KEY);
		const other = "20260919T080000Z-ijkl";
		mkdirSync(join(dir, "runs", other), { recursive: true });
		writeFileSync(
			join(dir, "runs", other, "events.jsonl"),
			line({ ts: at(5).replace("T09", "T08"), type: "run.started" }),
		);
		mkdirSync(join(dir, "reports"), { recursive: true });
		// A name that is not `<date>-run-<id>.md` for this run does not count as its report.
		writeFileSync(join(dir, "reports", `2026-09-19-run-${other}-t0001.md`), "# Task report\n");
		expect((await state.runs(QUEUE_KEY)).map((run) => [run.id, run.report])).toEqual([
			[RUN_ID, false],
			[other, false],
		]);
		const before = await state.runLog(QUEUE_KEY, other);
		expect(state.heldLogs).toBe(2);
		rmSync(join(dir, "runs", other), { recursive: true });
		expect((await state.runs(QUEUE_KEY)).map((run) => run.id)).toEqual([RUN_ID]);
		// The listing let go of the pruned log itself, before anything asked for it again.
		expect(state.heldLogs).toBe(1);
		expect(await state.runDetail(QUEUE_KEY, other)).toBeUndefined();

		// A run whose page was opened before any listing saw it is let go of too when it is pruned (DASH-04 review).
		const unlisted = "20260919T100000Z-mnop";
		mkdirSync(join(dir, "runs", unlisted), { recursive: true });
		writeFileSync(join(dir, "runs", unlisted, "events.jsonl"), line({ ts: at(7), type: "run.started" }));
		expect(await state.runDetail(QUEUE_KEY, unlisted)).toBeDefined();
		expect(state.heldLogs).toBe(2);
		rmSync(join(dir, "runs", unlisted), { recursive: true });
		expect((await state.runs(QUEUE_KEY)).map((run) => run.id)).toEqual([RUN_ID]);
		expect(state.heldLogs).toBe(1);

		// Written again under the same name after the list let it go: a new log, so a page following it starts over.
		mkdirSync(join(dir, "runs", other), { recursive: true });
		writeFileSync(join(dir, "runs", other, "events.jsonl"), line({ ts: at(6), type: "run.started" }));
		expect((await state.runLog(QUEUE_KEY, other))?.generation).toBeGreaterThan(before?.generation ?? 0);
	});

	it("lists every run with the models its attempts used, as a fresh read would", async () => {
		const state = new PanelState(home);
		await state.allRuns();
		appendFileSync(file, line({ ts: at(40), type: "attempt.started", taskId: "t2", model: "p/f" }));
		const rows = await state.allRuns();
		expect(rows).toEqual(await new PanelState(home).allRuns());
		expect(rows[0]).toMatchObject({ id: RUN_ID, models: ["p/f", "p/s"], state: "stopped", queueName: "tiny" });
	});
});
