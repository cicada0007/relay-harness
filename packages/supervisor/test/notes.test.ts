/**
 * DASH-08: a person's notes against a finished run's "Needs you", and the keys that find an item again whether it is
 * gathered by `needsYou` or read back from the written report.
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { appendRunNote, latestNotes, MAX_NOTE_CHARS, readRunNotes, runNotesPath } from "../src/notes.js";
import type { ReportData, ReportTask } from "../src/report/model.js";
import {
	NEEDS_KEY,
	needsItemKeys,
	needsYou,
	RUN_ERROR_NEED,
	renderReport,
	reportRunId,
	splitNeedsYou,
} from "../src/report/render.js";

const startedAt = Date.parse("2026-09-18T22:00:00Z");
const finishedAt = Date.parse("2026-09-19T01:30:00Z");

function task(overrides: Partial<ReportTask>): ReportTask {
	return {
		id: "t0001",
		title: "Add a capitalize helper",
		branch: "relay/add-a-capitalize-helper",
		base: "origin/main",
		source: { kind: "text" },
		state: "verified",
		outcome: "verified",
		budgets: { turns: 80 },
		attempts: [
			{
				attempt: 1,
				outcome: "verified",
				startedAt,
				finishedAt: startedAt + 60_000,
				turns: 7,
				costUsd: 0.1,
				gates: [],
			},
		],
		checks: [],
		changes: [],
		commits: [],
		steering: [],
		learning: [],
		...overrides,
	};
}

/** A run whose Needs you has every shape an item comes in: sentences with and without an end, a repeat, a line break. */
function data(overrides: Partial<ReportData> = {}): ReportData {
	return {
		title: "Add a capitalize helper and 1 more task",
		runId: "20260918T220000Z-ab12",
		repo: "acme/lib",
		fullName: "acme/lib",
		base: "origin/main",
		startedAt,
		finishedAt,
		stopReason: "drained",
		tasks: [
			task({
				pullRequest: "https://github.com/acme/lib/pull/9",
				review: {
					at: finishedAt,
					needsYou: ["Check the <b>README</b> example.", "Is the name right?", "Check the <b>README</b> example"],
					changes: [],
					costUsd: 0.01,
				},
			}),
			task({
				id: "t0002",
				title: "Fix the flaky test",
				branch: "relay/fix-the-flaky-test",
				state: "parked",
				outcome: "gate_failed",
				parkedReason: "Its tests still fail",
				attempts: [
					{
						attempt: 1,
						outcome: "gate_failed",
						startedAt,
						finishedAt: startedAt + 1,
						turns: 80,
						costUsd: 1,
						budget: "turns",
						gates: [],
					},
				],
			}),
		],
		review: { at: finishedAt, needsYou: ["Decide whether\nthe flaky test stays"], changes: [], costUsd: 0.02 },
		waiting: [],
		timeline: [],
		error: "git worktree add failed: disk full",
		...overrides,
	};
}

describe("a report's Needs you, read back (DASH-08)", () => {
	it("splits a written report around its items, which are the gathered items as the report writes them", () => {
		const report = data();
		const { text } = renderReport(report, "2026-09-19-run-x");
		const gathered = needsYou(report).map((item) => item.text);
		const written = splitNeedsYou(text);

		expect(written?.before.endsWith("\n## Needs you\n")).toBe(true);
		expect(written?.after.startsWith("## Tasks\n")).toBe(true);
		const items = written?.items.map((item) => `- [ ] ${item}`).join("\n");
		expect(`${written?.before}\n${items}\n\n${written?.after}`).toBe(text);
		expect(written?.items).toHaveLength(gathered.length);
		expect(written?.items).toContain("Decide whether\nthe flaky test stays.");
		expect(written?.items.at(-1)).toBe(`${RUN_ERROR_NEED}git worktree add failed: disk full.`);

		// The same key for each item either way, full stop or not; the repeat gets its own.
		const keys = needsItemKeys(gathered);
		expect(needsItemKeys(written?.items ?? [])).toEqual(keys);
		expect(new Set(keys).size).toBe(keys.length);
		expect(keys.filter((key) => key.endsWith("-2"))).toHaveLength(1);
		for (const key of keys) expect(key).toMatch(NEEDS_KEY);
		// A key says nothing of the words.
		expect(keys.join(" ")).not.toContain("README");
	});

	it("reads Nothing. as no item, and a report without the section as none", () => {
		const { text } = renderReport(
			data({ tasks: [task({})], review: undefined, error: undefined, waiting: [] }),
			"2026-09-19-run-y",
		);
		// A verified task without a pull request still asks for a merge; a report with no item at all says Nothing.
		const empty = text.replace(/## Needs you\n\n[\s\S]*?\n\n## Tasks/u, "## Needs you\n\nNothing.\n\n## Tasks");
		expect(splitNeedsYou(empty)?.items).toEqual([]);
		expect(splitNeedsYou("# Run report: old\n\n## Summary\n\nDone.\n")).toBeUndefined();
	});

	it("names the run a report's header line names, and none for a task report written without a log", () => {
		const { text } = renderReport(data(), "r");
		expect(reportRunId(text)).toBe("20260918T220000Z-ab12");
		expect(reportRunId(renderReport(data({ runId: "without a log" }), "r").text)).toBeUndefined();
	});
});

describe("a run's notes (DASH-08)", () => {
	let root: string;
	let runDir: string;
	const [done, other] = needsItemKeys(["Merge relay/add-a-capitalize-helper", "Decide what to do with t0002"]);

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "relay-notes-"));
		runDir = join(root, "runs", "20260918T220000Z-ab12");
		mkdirSync(runDir, { recursive: true });
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	it("appends one line per note, and the latest note on an item says whether it is done", async () => {
		await appendRunNote(runDir, { item: done ?? "", done: true }, new Date("2026-09-19T08:00:00Z"));
		await appendRunNote(runDir, { item: other ?? "", done: true, text: "  Split it in two.  " });
		await appendRunNote(runDir, { item: done ?? "", done: false }, new Date("2026-09-19T08:05:00Z"));

		const lines = readFileSync(runNotesPath(runDir), "utf8").trim().split("\n");
		expect(lines.map((line) => JSON.parse(line))).toEqual([
			{ at: "2026-09-19T08:00:00.000Z", item: done, done: true },
			expect.objectContaining({ item: other, done: true, text: "Split it in two." }),
			{ at: "2026-09-19T08:05:00.000Z", item: done, done: false },
		]);
		expect(statSync(runNotesPath(runDir)).mode & 0o777).toBe(0o600);

		const notes = await readRunNotes(runDir);
		expect(notes).toHaveLength(3);
		const latest = latestNotes(notes);
		expect(latest.get(done ?? "")?.done).toBe(false);
		expect(latest.get(other ?? "")).toMatchObject({ done: true, text: "Split it in two." });
	});

	it("passes over a line that is not a note, and reads a run with no notes as none", async () => {
		expect(await readRunNotes(runDir)).toEqual([]);
		writeFileSync(
			runNotesPath(runDir),
			`{"at":"2026-09-19T08:00:00Z","item":"${done}","done":true}\n{"at":"2026-09-19T0`,
		);
		expect(await readRunNotes(runDir)).toEqual([{ at: "2026-09-19T08:00:00Z", item: done, done: true }]);
	});

	it("refuses an item that is not a key, a note past its length, and a run that is not there", async () => {
		await expect(appendRunNote(runDir, { item: "Merge the branch", done: true })).rejects.toThrow(/not the key/u);
		await expect(
			appendRunNote(runDir, { item: done ?? "", done: true, text: "x".repeat(MAX_NOTE_CHARS + 1) }),
		).rejects.toThrow(/at most/u);
		await expect(appendRunNote(join(root, "runs", "gone"), { item: done ?? "", done: true })).rejects.toThrow(
			/not on this machine/u,
		);
		expect(await readRunNotes(runDir)).toEqual([]);
	});
});
