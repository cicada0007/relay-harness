import { describe, expect, it } from "vitest";
import { renderRunReport, renderTaskReport, runReportFileName, taskReportPath } from "../src/report.js";
import type { Task } from "../src/types.js";

function task(overrides: Partial<Task> = {}): Task {
	return {
		id: "t0001",
		slug: "add-a-capitalize-helper",
		title: "Add a capitalize helper",
		brief: "Add `capitalize(text)` to src/strings.js.",
		source: { kind: "issue", repo: "acme/lib", number: 1, url: "https://github.com/acme/lib/issues/1" },
		priority: "normal",
		seq: 1,
		status: "verified",
		attempts: 1,
		maxAttempts: 2,
		branch: "relay/add-a-capitalize-helper",
		budgets: { turns: 80 },
		commit: "0123456789abcdef0123",
		history: [
			{
				attempt: 1,
				startedAt: 0,
				finishedAt: 185_000,
				outcome: "verified",
				turns: 14,
				costUsd: 0.42,
				commit: "0123456789abcdef0123",
			},
		],
		createdAt: 0,
		updatedAt: 1000,
		...overrides,
	};
}

const GATES = [
	{ command: "npm test", exitCode: 0, timedOut: false, durationMs: 3_000 },
	{ command: "npm run lint", exitCode: 0, timedOut: false, durationMs: 1_000 },
];

describe("the task report", () => {
	it("is dated in UTC under .relay/reports", () => {
		expect(taskReportPath(task(), new Date("2026-09-15T23:30:00Z"))).toBe(
			".relay/reports/2026-09-15-add-a-capitalize-helper.md",
		);
		expect(runReportFileName("20260915T230000Z-ab12", new Date("2026-09-15T23:30:00Z"))).toBe(
			"2026-09-15-run-20260915T230000Z-ab12.md",
		);
	});

	it("says what a verified task came to: status, source, branch, commit, gates, attempts and files", () => {
		const report = renderTaskReport(task(), {
			base: "origin/main",
			changedFiles: ["src/strings.js", "test/strings.test.js"],
			gates: GATES,
			fullName: "acme/lib",
		});

		expect(report.startsWith("# Add a capitalize helper\n")).toBe(true);
		expect(report).toContain("| Status | verified |");
		expect(report).toContain("| Source | issue #1 (https://github.com/acme/lib/issues/1) |");
		expect(report).toContain("| Branch | `relay/add-a-capitalize-helper` from `origin/main` |");
		expect(report).toContain("| Verified commit | `0123456789ab` |");
		expect(report).toContain("| Attempts | 1 of 2 |");
		expect(report).toContain("| Turns | 14 |");
		expect(report).toContain("| Model spend | $0.42 |");
		expect(report).toContain("| Time | 3m 5s |");
		expect(report).toContain("| `npm test` | passed | 3s |");
		expect(report).toContain("| 1 | verified | 14 | $0.42 | 3m 5s |");
		expect(report).toContain("- `src/strings.js`\n- `test/strings.test.js`");
		expect(report).not.toMatch(/\/Users\/|\/home\//u);
	});

	it("counts the turns and spend of a run that was interrupted before its attempt resumed", () => {
		const report = renderTaskReport(
			task({
				history: [
					{ attempt: 1, startedAt: 0, finishedAt: 60_000, outcome: "interrupted", turns: 3, costUsd: 0.1 },
					{
						attempt: 1,
						startedAt: 70_000,
						finishedAt: 185_000,
						outcome: "verified",
						turns: 11,
						costUsd: 0.32,
						commit: "0123456789abcdef0123",
					},
				],
			}),
			{ base: "origin/main", changedFiles: ["src/strings.js"], gates: GATES },
		);

		expect(report).toContain("| Attempts | 1 of 2 |");
		expect(report).toContain("| Turns | 14 |");
		expect(report).toContain("| Model spend | $0.42 |");
	});

	it("says why a parked task stopped, with the failure it was parked for", () => {
		const parked = task({
			status: "parked",
			attempts: 2,
			commit: undefined,
			parkedReason: "Gate `npm run lint` exited 1 in a clean checkout of commit abc. (attempt 2 of 2)",
			lastFailure:
				"Gate `npm run lint` exited 1 in a clean checkout of commit abc.\n\nsrc/greeting.js:3: src must not use the network",
			history: [
				{ attempt: 1, startedAt: 0, finishedAt: 60_000, outcome: "gate_failed", turns: 20 },
				{ attempt: 2, startedAt: 0, finishedAt: 30_000, outcome: "gate_failed", turns: 9 },
			],
		});

		const report = renderTaskReport(parked, {
			base: "main",
			changedFiles: ["src/greeting.js"],
			gates: [GATES[0] ?? GATES[1]!, { command: "npm run lint", exitCode: 1, timedOut: false, durationMs: 900 }],
			fullName: "someone/else",
		});

		expect(report).toContain("| Status | parked: Gate `npm run lint` exited 1");
		expect(report).toContain("| Source | issue acme/lib#1");
		expect(report).not.toContain("Verified commit");
		expect(report).toContain("| `npm run lint` | exited 1 | 1s |");
		expect(report).toContain("## Why it was parked\n\n~~~text\nGate `npm run lint` exited 1");
		expect(report).toContain("src must not use the network\n~~~");
		expect(report).toContain("| 2 | gate failed | 9 | - | 30s |");
	});

	it("says so when no gate ran", () => {
		const report = renderTaskReport(
			task({
				status: "parked",
				lastFailure: "The attempt changed nothing: relay/x has no changes compared with main.",
			}),
			{ base: "main", changedFiles: [], gates: [] },
		);

		expect(report).toContain("No gate ran on the last attempt. The attempt changed nothing");
		expect(report).toContain("## Changed files\n\nNone.");
	});
});

describe("the run report", () => {
	const startedAt = Date.parse("2026-09-15T22:00:00Z");
	const finishedAt = Date.parse("2026-09-16T01:30:00Z");

	it("totals the run, lists what it finished, and what is still waiting", () => {
		const report = renderRunReport({
			runId: "r1",
			repo: "acme/lib",
			baseBranch: "origin/main",
			model: "openai-codex/gpt-5.6-sol",
			startedAt,
			finishedAt,
			summary: { verified: 1, parked: 1, retried: 1, interrupted: 0, costUsd: 1.25, stopReason: "until" },
			tasks: [
				task({ updatedAt: startedAt + 1, pullRequest: { number: 5, url: "https://github.com/acme/lib/pull/5" } }),
				task({
					id: "t0002",
					title: "Fetch the greeting",
					status: "parked",
					attempts: 2,
					parkedReason: "Gate `npm run lint` exited 1 (attempt 2 of 2)",
					updatedAt: startedAt + 2,
				}),
				task({ id: "t0003", title: "Old work", status: "verified", updatedAt: startedAt - 1 }),
				task({ id: "t0004", title: "Waits its turn", status: "queued", dependsOn: "t0002", updatedAt: 0 }),
			],
			eventsFile: "/state/runs/r1/events.jsonl",
		});

		expect(report).toContain("# Queue run r1");
		expect(report).toContain("acme/lib  ·  base `origin/main`  ·  model `openai-codex/gpt-5.6-sol`");
		expect(report).toContain("(3h 30m): the --until time was reached.");
		expect(report).toContain("| 1 | 1 | 1 | 0 | $1.25 |");
		expect(report).toContain(
			"| t0001 Add a capitalize helper | verified | 1/2 | https://github.com/acme/lib/pull/5 |",
		);
		expect(report).toContain(
			"| t0002 Fetch the greeting | parked | 2/2 | Gate `npm run lint` exited 1 (attempt 2 of 2) |",
		);
		expect(report).not.toContain("Old work");
		expect(report).toContain("- t0004 Waits its turn (after t0002): queued");
		expect(report).toContain("Every state change is in /state/runs/r1/events.jsonl.");
	});

	it("is written for a run an error stopped, with the error and without totals", () => {
		const report = renderRunReport({
			runId: "r2",
			repo: "acme/lib",
			baseBranch: "main",
			startedAt,
			finishedAt,
			error: "No model with credentials.\nStart relay and connect one with /login.",
			tasks: [],
		});

		expect(report).toContain("stopped by an error: No model with credentials.");
		expect(report).toContain("## Error\n\n~~~text\nNo model with credentials.");
		expect(report).not.toContain("| Verified |");
		expect(report).toContain("## Tasks this run finished\n\nNone.");
		expect(report).toContain("## Still waiting\n\nNothing.");
	});
});
