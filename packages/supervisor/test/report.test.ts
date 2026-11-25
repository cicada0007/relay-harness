import { describe, expect, it } from "vitest";
import { classifyChange } from "../src/report/classify.js";
import {
	formatDuration,
	formatSpan,
	formatUsd,
	runReportFileName,
	shortCommand,
	shortTitle,
	taskReportPath,
} from "../src/report/format.js";
import type { ReportData, ReportTask } from "../src/report/model.js";
import { MAX_TABLE_ROWS, type NeedsKind, needsYou, renderReport, summarize } from "../src/report/render.js";

const startedAt = Date.parse("2026-09-15T22:00:00Z");
const finishedAt = Date.parse("2026-09-16T01:30:00Z");

function reportTask(overrides: Partial<ReportTask> = {}): ReportTask {
	return {
		id: "t0001",
		title: "Add a capitalize helper",
		branch: "relay/add-a-capitalize-helper",
		base: "origin/main",
		source: { kind: "issue", repo: "acme/lib", number: 1, url: "https://github.com/acme/lib/issues/1" },
		state: "verified",
		outcome: "verified",
		pullRequest: "https://github.com/acme/lib/pull/9",
		budgets: { turns: 80 },
		attempts: [
			{
				attempt: 1,
				outcome: "verified",
				startedAt,
				finishedAt: startedAt + 185_000,
				turns: 7,
				costUsd: 0.14,
				commit: "334e18d3307b1111",
				gates: [
					{ command: "npm run test", exitCode: 0, timedOut: false, durationMs: 1200 },
					{ command: "npm run lint", exitCode: 0, timedOut: false, durationMs: 300 },
				],
			},
		],
		checks: [
			{
				attempt: 1,
				command: "npm run test",
				artifact: "artifacts/abc.xml",
				digest: "abcdef0123456789",
				tests: [{ suite: "test/strings.test.js", name: "capitalizes a word", status: "pass", durationMs: 12 }],
			},
		],
		changes: [
			{ path: "src/strings.js", status: "modified", major: true, reason: "source, so behaviour may change" },
			{ path: "test/strings.test.js", status: "modified", major: false, reason: "tests" },
		],
		commits: [{ sha: "334e18d", subject: "Add a capitalize helper" }],
		steering: [],
		learning: [],
		...overrides,
	};
}

function report(overrides: Partial<ReportData> = {}): ReportData {
	return {
		title: "Add a capitalize helper",
		runId: "20260915T220000Z-ab12",
		repo: "acme/lib",
		fullName: "acme/lib",
		base: "origin/main",
		startedAt,
		finishedAt,
		model: "openai-codex/gpt-5.6-sol",
		stopReason: "drained",
		tasks: [reportTask()],
		waiting: [],
		timeline: [{ at: startedAt, text: "run started with openai-codex/gpt-5.6-sol on origin/main" }],
		...overrides,
	};
}

describe("the run report (D-44)", () => {
	it("has the Feature 3 sections in order, with Needs you straight after the summary", () => {
		const { text } = renderReport(report(), "2026-09-16-run-x");

		expect(text.split("\n").filter((line) => line.startsWith("#"))).toEqual([
			"# Run report: Add a capitalize helper",
			"## Summary",
			"## Needs you",
			"## Tasks",
			"## Tests",
			"## Changes",
			"### Major (behaviour, API, schema, dependencies)",
			"### Minor (tests, docs)",
			"## Decisions and steering",
			"## Cost and models",
			"## Learning",
			"## Timeline",
		]);
		expect(text.split("\n")[1]).toBe(
			"Run 20260915T220000Z-ab12 on acme/lib · base origin/main · 2026-09-15 22:00 UTC to 2026-09-16 01:30 UTC · 1 task · 7 turns · $0.14",
		);
	});

	it("lists every task, every test that ran, every changed file and the timeline from its data", () => {
		const { text } = renderReport(report(), "r");

		expect(text).toContain(
			"| 1 | t0001 Add a capitalize helper | openai-codex/gpt-5.6-sol | done, checks green | 7 | $0.14 | [#9](https://github.com/acme/lib/pull/9) |",
		);
		expect(text).toContain(
			"| t0001 | test/strings.test.js | capitalizes a word | pass | 12 ms | local, not sandboxed |  |",
		);
		expect(text).toContain("Totals: 1 pass, 0 fail, 0 flaky, 0 skipped.");
		expect(text).toContain("- t0001: `npm run lint` passed in 0s, local, not sandboxed. It has no per-test results");
		expect(text).toContain("- `src/strings.js`: modified; source, so behaviour may change (t0001)");
		expect(text).toContain("- `test/strings.test.js`: modified; tests (t0001)");
		expect(text).toContain("- t0001 on `relay/add-a-capitalize-helper`: `334e18d` Add a capitalize helper");
		expect(text).toContain("| openai-codex/gpt-5.6-sol | every turn | 7 | $0.14 |");
		expect(text).toContain("- 22:00:00 run started with openai-codex/gpt-5.6-sol on origin/main");
		expect(summarize(report())).toBe(
			"The run worked 1 task: 1 done. Done, its checks passing in a clean checkout: t0001 Add a capitalize helper. The run ended because nothing left to run, after 3h 30m.",
		);
	});

	it("says when to run again after the provider's usage limit stopped the run", () => {
		const data = report({
			stopReason: "provider_limit",
			providerLimit: {
				message: "You have hit your ChatGPT usage limit (free plan). It resets at 2026-10-16 10:12 UTC.",
				retryAt: Date.parse("2026-10-16T10:12:45Z"),
			},
			waiting: [{ id: "t0002", title: "Later work", status: "queued" }],
		});
		const { text } = renderReport(data, "r");

		expect(needsYou(data).map((item) => item.text)).toContain(
			"The model provider's usage limit stopped the run, with 1 task still waiting: t0002 Later work. Run `relay queue run` again after 2026-10-16 10:12 UTC, or sign in with an account that has allowance left. The provider said: You have hit your ChatGPT usage limit (free plan). It resets at 2026-10-16 10:12 UTC.",
		);
		expect(summarize(data)).toContain("The run ended because the model provider's usage limit was reached");
		expect(text).toContain("Run `relay queue run` again after 2026-10-16 10:12 UTC");
	});

	it("says a Claude plan session open in another Relay process stopped the run, not a usage limit", () => {
		const data = report({
			stopReason: "provider_limit",
			providerLimit: {
				message: "Claude plan: this session is open in another Relay process",
				what: "this task's Claude plan session is open in another Relay process",
				nextStep: "Close that Relay session, or let it finish, then run `relay queue run` again",
			},
			waiting: [{ id: "t0002", title: "Later work", status: "queued" }],
		});
		const { text } = renderReport(data, "r");
		const items = needsYou(data).map((item) => item.text);

		expect(items).toContain(
			"The run stopped because this task's Claude plan session is open in another Relay process, with 1 task still waiting: t0002 Later work. Close that Relay session, or let it finish, then run `relay queue run` again. Relay said: Claude plan: this session is open in another Relay process",
		);
		expect(summarize(data)).toContain(
			"The run ended because this task's Claude plan session is open in another Relay process",
		);
		expect(items.join(" ")).not.toContain("usage limit");
		expect(summarize(data)).not.toContain("usage limit");
		expect(text).not.toContain("usage limit");
	});

	it("asks a test gate without per-test results for its JUnit output, and not lint or build", () => {
		const task = reportTask({
			attempts: [
				{
					attempt: 1,
					outcome: "verified",
					startedAt,
					finishedAt: startedAt + 185_000,
					turns: 7,
					costUsd: 0.14,
					commit: "334e18d3307b1111",
					gates: [
						{ command: "npm run test", exitCode: 0, timedOut: false, durationMs: 1200, test: true },
						{ command: "npm run e2e", exitCode: 0, timedOut: false, durationMs: 300, test: true },
						{ command: "npm run lint", exitCode: 0, timedOut: false, durationMs: 300, test: false },
					],
				},
			],
		});
		const { text } = renderReport(report({ tasks: [task] }), "r");

		expect(text).toContain(
			"- t0001: `npm run e2e` passed in 0s, local, not sandboxed. It has no per-test results: name its JUnit output",
		);
		expect(text).toContain("- t0001: `npm run lint` passed in 0s, local, not sandboxed.\n");
	});

	it("has a Needs you item for every task not verified, open pull request, BLOCKED.md note, failing test and exhausted budget", () => {
		const data = report({
			stopReason: "spend_cap",
			spendCapUsd: 5,
			waiting: [{ id: "t0009", title: "Later work", status: "queued" }],
			tasks: [
				reportTask(),
				reportTask({
					id: "t0002",
					title: "Fix the flaky test",
					state: "parked",
					outcome: "gate_failed",
					pullRequest: undefined,
					parkedReason: "Gate `npm run test` exited 1 (attempt 2 of 2)",
					attempts: [
						{
							attempt: 2,
							outcome: "gate_failed",
							startedAt,
							finishedAt,
							turns: 80,
							budget: "turns",
							detail: "Gate `npm run test` exited 1.\n\nrounds up cents: expected 3",
							gates: [{ command: "npm run test", exitCode: 1, timedOut: false, durationMs: 4100 }],
						},
					],
					checks: [
						{
							attempt: 2,
							command: "npm run test",
							artifact: "artifacts/f.xml",
							digest: "ffff0000aaaa1111",
							tests: [
								{
									suite: "billing",
									name: "rounds up cents",
									status: "fail",
									durationMs: 4100,
									message: "expected 3",
								},
							],
						},
					],
				}),
				reportTask({
					id: "t0003",
					title: "Fetch the greeting",
					state: "parked",
					outcome: "blocked",
					pullRequest: undefined,
					parkedReason: "The agent reported it is blocked: the service cannot be reached. (attempt 1 of 2)",
				}),
				reportTask({
					id: "t0004",
					title: "Half done",
					state: "unfinished",
					outcome: "interrupted",
					pullRequest: undefined,
				}),
			],
		});

		const items = needsYou(data);

		const kinds = new Set(items.map((item) => item.kind));
		for (const kind of ["unverified", "open_pr", "needs_input", "failing_test", "budget"] satisfies NeedsKind[]) {
			expect(kinds, kind).toContain(kind);
		}
		for (const task of data.tasks) {
			expect(
				items.some((item) => item.text.includes(task.id)),
				task.id,
			).toBe(true);
		}
		// D-77: an item about one task names it, so Relay's self record can say which task needs the person.
		for (const item of items) {
			if (item.taskId) expect(item.text).toContain(item.taskId);
		}
		expect(new Set(items.flatMap((item) => (item.taskId ? [item.taskId] : [])))).toEqual(
			new Set(data.tasks.map((task) => task.id)),
		);
		const { text } = renderReport(data, "r");
		expect(text).toContain(
			"- [ ] Review and merge [#9](https://github.com/acme/lib/pull/9) for t0001 Add a capitalize helper: its checks passed in a clean checkout.",
		);
		expect(text).toContain(
			"- [ ] Decide what to do with t0002 Fix the flaky test, which stopped: Gate `npm run test` exited 1 (attempt 2 of 2).",
		);
		expect(text).toContain("- [ ] 1 test failed in t0002 Fix the flaky test: billing › rounds up cents (see Tests).");
		expect(text).toContain("- [ ] t0002 Fix the flaky test used all 80 of its turns in attempt 2.");
		expect(text).toContain("- [ ] Unblock t0003 Fetch the greeting, then add it again.");
		expect(text).toContain("- [ ] Finish t0004 Half done: the run ended before it did.");
		expect(text).toContain(
			"- [ ] The run reached its spend cap of $5.00, with 1 task still waiting: t0009 Later work.",
		);
		expect(text).toContain(
			"Why t0002 stopped:\n\n~~~text\nGate `npm run test` exited 1.\n\nrounds up cents: expected 3\n~~~",
		);
		expect(text).toContain(
			"| t0002 | billing | rounds up cents | fail | 4.1 s | local, not sandboxed | junit ffff0000aaaa |",
		);
	});

	it("collapses a table of more than 50 rows to counts, with every row in a file beside the report", () => {
		const tests = Array.from({ length: MAX_TABLE_ROWS + 1 }, (_, index) => ({
			suite: "suite",
			name: `test ${index}`,
			status: "pass" as const,
			durationMs: 1,
		}));

		const rendered = renderReport(
			report({
				tasks: [
					reportTask({ checks: [{ attempt: 1, command: "npm run test", artifact: "a.xml", digest: "d", tests }] }),
				],
			}),
			"2026-09-16-run-x",
		);

		expect(rendered.text).toContain("51 tests ran. All 51 are in `2026-09-16-run-x-tests.md`, beside this report.");
		expect(rendered.text).toContain("Totals: 51 pass, 0 fail, 0 flaky, 0 skipped.");
		expect(rendered.overflow.map((file) => file.name)).toEqual(["2026-09-16-run-x-tests.md"]);
		expect(rendered.overflow[0]?.text).toContain("| t0001 | suite | test 50 | pass | 1 ms |");
	});

	it("reports one task the way its branch and pull request carry it, with no machine paths", () => {
		const data = report({
			branch: "relay/add-a-capitalize-helper",
			stopReason: undefined,
			tasks: [reportTask({ pullRequest: undefined })],
			timeline: [],
		});

		const { text } = renderReport(data, "2026-09-16-add-a-capitalize-helper");

		expect(
			text.startsWith(
				"# Run report: Add a capitalize helper\nRun 20260915T220000Z-ab12 on acme/lib · branch relay/add-a-capitalize-helper ·",
			),
		).toBe(true);
		expect(summarize(data)).toBe(
			"t0001 Add a capitalize helper is done: its checks passed in a clean checkout of 334e18d3307b. It used 7 turns and $0.14. It changed 2 files, 1 of them major.",
		);
		expect(text).toContain(
			"- [ ] Review and merge `relay/add-a-capitalize-helper` for t0001 Add a capitalize helper: its checks passed in a clean checkout.",
		);
		expect(text).toContain("| test/strings.test.js | capitalizes a word | pass | 12 ms | local, not sandboxed |  |");
		expect(text).toContain("- `src/strings.js`: modified; source, so behaviour may change\n");
		expect(text).not.toMatch(/\/Users\/|\/home\//u);
	});

	it("is written for a run an error stopped, and says what is left", () => {
		const data = report({
			title: "queue run r2",
			tasks: [],
			stopReason: undefined,
			error: "No model with credentials.\nStart relay and connect one with /login.",
			waiting: [{ id: "t0001", title: "Fix the flaky login test", status: "queued" }],
			timeline: [],
		});

		const { text } = renderReport(data, "r2");

		expect(summarize(data)).toBe("The run worked no tasks. The run stopped on an error: No model with credentials.");
		expect(text).toContain(
			"- [ ] Run `relay queue run` again: the run stopped, with 1 task still waiting: t0001 Fix the flaky login test.",
		);
		expect(text).toContain("- [ ] Look into the error that stopped the run: No model with credentials.");
		expect(text).toContain("## Tasks\n\nNo task ran.");
		expect(text).toContain("## Tests\n\nNo checks ran.");
	});

	it("shows steering and learning with their times", () => {
		const at = Date.parse("2026-09-15T22:40:00Z");

		const { text } = renderReport(
			report({
				tasks: [
					reportTask({
						steering: [{ at, text: "looked stuck at turn 25: 3 turns in a row without a tool call" }],
						learning: [
							{
								at,
								summary: "Remember the blocker",
								expected: "Fewer repeated checks",
								edits: [{ action: "create", kind: "memory", title: "Issue #4 is blocked" }],
							},
						],
					}),
				],
			}),
			"r",
		);

		expect(text).toContain("- 22:40:00, t0001: looked stuck at turn 25: 3 turns in a row without a tool call.");
		expect(text).toContain(
			'- 22:40:00, t0001: Remember the blocker. Expected: Fewer repeated checks. Wrote create memory "Issue #4 is blocked".',
		);
	});
});

describe("classifyChange (D-44)", () => {
	it("calls source, dependencies, schema, CI and configuration major, and tests and docs minor", () => {
		expect(classifyChange("src/api/rateLimit.ts")).toEqual({
			major: true,
			reason: "source, so behaviour may change",
		});
		expect(classifyChange("package-lock.json")).toEqual({ major: true, reason: "dependencies" });
		expect(classifyChange("requirements-dev.txt")).toEqual({ major: true, reason: "dependencies" });
		expect(classifyChange("migrations/0042_invoice_rounding.sql")).toEqual({
			major: true,
			reason: "schema or migration",
		});
		expect(classifyChange(".github/workflows/ci.yml")).toEqual({ major: true, reason: "CI workflow" });
		expect(classifyChange("tsconfig.json")).toEqual({ major: true, reason: "configuration" });
		expect(classifyChange("src/auth/session.test.ts")).toEqual({ major: false, reason: "tests" });
		expect(classifyChange("tests/test_invoice.py")).toEqual({ major: false, reason: "tests" });
		expect(classifyChange("README.md")).toEqual({ major: false, reason: "docs" });
	});
});

describe("report names and times", () => {
	it("dates report names in UTC", () => {
		expect(taskReportPath({ slug: "add-a-capitalize-helper" }, new Date("2026-09-15T23:30:00Z"))).toBe(
			".relay/reports/2026-09-15-add-a-capitalize-helper.md",
		);
		expect(runReportFileName("20260915T230000Z-ab12", new Date("2026-09-15T23:30:00Z"))).toBe(
			"2026-09-15-run-20260915T230000Z-ab12.md",
		);
	});

	it("formats durations, and a span within a day or across midnight", () => {
		expect(formatDuration(0)).toBe("0s");
		expect(formatDuration(61_000)).toBe("1m 1s");
		expect(formatDuration(7_260_000)).toBe("2h 1m");
		expect(formatSpan(startedAt, startedAt + 600_000)).toBe("2026-09-15 22:00 to 22:10 UTC");
		expect(formatSpan(startedAt, finishedAt)).toBe("2026-09-15 22:00 UTC to 2026-09-16 01:30 UTC");
	});

	it("shortens a title to its first sentence, or at a word, and drops a closing period", () => {
		expect(shortTitle("Add a capitalize helper")).toBe("Add a capitalize helper");
		expect(shortTitle("Describe each export in the README.")).toBe("Describe each export in the README");
		expect(
			shortTitle(
				"Add repeat(text, times) to the strings module. It returns text repeated the given number of times, and throws a RangeError when times is negative.",
			),
		).toBe("Add repeat(text, times) to the strings module");
		expect(shortTitle(`Make ${"every ".repeat(20)}thing faster`)).toBe(`Make ${"every ".repeat(10).trimEnd()}...`);
	});

	it("shows a long gate command by its last step, without the variables set for it", () => {
		expect(shortCommand("cd web && npm test")).toBe("cd web && npm test");
		expect(
			shortCommand(
				'mkdir -p .relay/junit && NODE_OPTIONS="--test-reporter=spec --test-reporter-destination=stdout --test-reporter=junit --test-reporter-destination=.relay/junit/test.xml" npm run test',
			),
		).toBe("npm run test");
	});
});

describe("the run report with routing (D-46, D-47)", () => {
	const plan = {
		id: "plan-20260915T210000Z-aa11",
		at: Date.parse("2026-09-15T21:00:00Z"),
		prompt: "Add string helpers",
		decider: "faux/decider",
		costUsd: 0.05,
		taskIds: ["t0001", "t0002"],
	};
	const routed = (id: string, tier: "fast" | "strong", overrides: Partial<ReportTask> = {}): ReportTask =>
		reportTask({
			id,
			model: `faux/${tier}`,
			tier,
			route: {
				at: startedAt,
				tier,
				model: `faux/${tier}`,
				decider: "faux/decider",
				row: tier === "fast" ? "small-low-risk" : "large-or-cross-file",
				reviewAtDone: false,
				costUsd: 0.01,
			},
			plan,
			...overrides,
		});

	it("names each task's model and tier, and splits spend between the workers and the Decider", () => {
		const { text } = renderReport(report({ tasks: [routed("t0001", "fast"), routed("t0002", "strong")] }), "r");

		expect(text.split("\n")[1]).toBe(
			"Run 20260915T220000Z-ab12 on acme/lib · base origin/main · 2026-09-15 22:00 UTC to 2026-09-16 01:30 UTC · 2 tasks · 14 turns · $0.30",
		);
		expect(text).toContain(
			"| 1 | t0001 Add a capitalize helper | faux/fast (fast) | done, checks green | 7 | $0.14 |",
		);
		expect(text).toContain(
			"| 2 | t0002 Add a capitalize helper | faux/strong (strong) | done, checks green | 7 | $0.14 |",
		);
		expect(text).toContain(
			[
				"| Model | Role | Turns | Spend |",
				"| --- | --- | --- | --- |",
				"| faux/fast | worker, fast tier | 7 | $0.14 |",
				"| faux/strong | worker, strong tier | 7 | $0.14 |",
				"| faux/decider | Decider, routing | – | $0.02 |",
				"| faux/decider | Decider, planning before this run | – | $0.05 |",
				"",
				"The Decider was 7% of this run's spend, and planning before the run cost $0.05 more. There is no comparison with an all-frontier run yet.",
			].join("\n"),
		);
	});

	it("shows a routing call too cheap for cents, and a share under one percent, without rounding them to nothing", () => {
		const cheap = routed("t0001", "fast");
		const route = cheap.route ? { ...cheap.route, costUsd: 0.001 } : undefined;
		const { text } = renderReport(report({ tasks: [{ ...cheap, ...(route ? { route } : {}) }] }), "r");

		expect(text).toContain("| faux/decider | Decider, routing | – | <$0.01 |");
		expect(text).toContain("The Decider was 0.7% of this run's spend");
		expect(formatUsd(0.0023)).toBe("<$0.01");
		expect(formatUsd(0)).toBe("$0.00");
		expect(formatUsd(1.2)).toBe("$1.20");
	});

	it("says when the Decider budget ran out, and which tasks were routed without it", () => {
		const unprofiled = routed("t0001", "strong", {
			route: {
				at: startedAt,
				tier: "strong",
				model: "faux/strong",
				decider: "faux/decider",
				row: "unprofiled",
				reviewAtDone: false,
				costUsd: 0,
				skipped: "budget",
			},
		});

		expect(needsYou(report({ deciderBudgetUsd: 1.5, tasks: [unprofiled] }))).toContainEqual({
			kind: "budget",
			text: "The Decider budget of $1.50 ran out: t0001 Add a capitalize helper was routed to the strong tier without it. Raise `--spend-cap` or `models.deciderShare` to give it more",
		});
		expect(needsYou(report({ tasks: [routed("t0001", "fast")] })).map((item) => item.kind)).toEqual(["open_pr"]);
	});
});

describe("the run report with the Decider's consults and reviews (D-48, D-49)", () => {
	it("takes the summary, the classification and what needs a person from the Decider's reviews", () => {
		const reviewed = reportTask({
			changes: [
				{ path: "src/strings.js", status: "modified", major: false, reason: "a small refactor", byDecider: true },
				{ path: "test/strings.test.js", status: "modified", major: false, reason: "tests", byDecider: true },
			],
			review: {
				at: startedAt,
				summary: "Adds capitalize.",
				needsYou: ["Confirm the name."],
				changes: [],
				costUsd: 0.02,
				decider: "faux/decider",
			},
			consults: [
				{
					at: startedAt,
					attempt: 1,
					reason: "claimed_done",
					direction: "continue",
					costUsd: 0.01,
					decider: "faux/decider",
				},
			],
		});
		const data = report({
			review: {
				at: finishedAt,
				summary: "The run added capitalize.",
				needsYou: ["Plan the docs task."],
				changes: [],
				costUsd: 0.01,
				decider: "faux/decider",
			},
			tasks: [reviewed],
		});

		const { text } = renderReport(data, "r");

		expect(summarize(data)).toBe("The run added capitalize.");
		expect(summarize(report({ branch: "relay/add-a-capitalize-helper", tasks: [reviewed] }))).toBe(
			"Adds capitalize.",
		);
		expect(text.split("\n")[1]).toContain("· 1 task · 7 turns · $0.18");
		expect(text).toContain("### Major (the Decider's classification: behaviour, API, schema, dependencies)\n\nNone.");
		expect(text).toContain("### Minor (refactors, tests, docs, formatting)");
		expect(text).toContain("- `src/strings.js`: modified; a small refactor (t0001)");
		expect(text).toContain("Sorted into major and minor by the Decider, with its reason for each file.");
		expect(text).toContain(
			"| 1 | t0001 Add a capitalize helper | openai-codex/gpt-5.6-sol | done, checks green, 1 consult | 7 | $0.14 |",
		);
		expect(needsYou(data)).toEqual([
			{ kind: "open_pr", text: expect.stringContaining("Review and merge [#9]"), taskId: "t0001" },
			{ kind: "review", text: "t0001 Add a capitalize helper: Confirm the name.", taskId: "t0001" },
			{ kind: "review", text: "Plan the docs task." },
		]);
		expect(text).toContain("| faux/decider | Decider, consults | – | $0.01 |");
		expect(text).toContain("| faux/decider | Decider, reviews | – | $0.03 |");
		expect(text).toContain("The Decider was 22% of this run's spend.");
	});

	it("says when a high-risk task was not checked at done, and what the Decider budget left undone", () => {
		const risky = reportTask({
			route: {
				at: startedAt,
				tier: "strong",
				model: "faux/strong",
				decider: "faux/decider",
				row: "high-risk",
				reviewAtDone: true,
				costUsd: 0,
			},
			consults: [{ at: startedAt, attempt: 1, reason: "claimed_done", costUsd: 0, skipped: "budget" }],
			review: { at: startedAt, needsYou: [], changes: [], costUsd: 0, skipped: "budget" },
		});

		const items = needsYou(report({ deciderBudgetUsd: 0.5, tasks: [risky] }));

		expect(items).toContainEqual({
			kind: "review",
			text: "t0001 Add a capitalize helper is high risk, and the Decider did not check it when it claimed done. Review it closely before merging",
			taskId: "t0001",
		});
		expect(items).toContainEqual({
			kind: "budget",
			text: "The Decider budget of $0.50 ran out: 1 consult went unasked and 1 review was skipped. Raise `--spend-cap` or `models.deciderShare` to give it more",
		});
	});

	it("puts what the caller says first under Needs you: the sign-in a run waits on (D-71)", () => {
		const line =
			"Sign in before your next run: relay login. One minute with GitHub. Your queue is waiting where you left it.";
		expect(needsYou(report({ needsFirst: [line] }))[0]).toEqual({ kind: "run", text: line });
		expect(renderReport(report({ needsFirst: [line] }), "r").text).toContain(`## Needs you\n\n- [ ] ${line}`);
	});

	it("counts sandboxes in a run report, and says why checks fell back to this machine (D-50)", () => {
		const base = reportTask();
		const sandboxed = reportTask({
			attempts: base.attempts.map((attempt) => ({
				...attempt,
				gates: [
					{ command: "npm run test", exitCode: 0, timedOut: false, durationMs: 1200, where: "sandbox sbx-1" },
				],
			})),
			checks: base.checks.map((check) => ({ ...check, where: "sandbox sbx-1" })),
			sandboxes: [{ at: startedAt, attempt: 1, id: "sbx-1", template: "snap:default", minutes: 1.5 }],
		});
		const local = reportTask({
			id: "t0002",
			title: "Fix the rounding",
			pullRequest: undefined,
			fallbacks: [
				{ at: startedAt, attempt: 1, reason: "the sandbox service is not set up yet\nmore", quotaExhausted: false },
			],
		});

		const data = report({ tasks: [sandboxed, local] });
		const { text } = renderReport(data, "r");

		expect(text).toContain("| t0001 | test/strings.test.js | capitalizes a word | pass | 12 ms | sandbox sbx-1 |  |");
		expect(text).toContain(
			"Sandbox minutes: 1.5. Where checks ran: Relay sandboxes for 1 task; local, not sandboxed for 1 task.",
		);
		expect(text).toContain(
			"Done, its checks passing in a clean checkout or a fresh sandbox: t0001 Add a capitalize helper",
		);
		expect(needsYou(data)).toContainEqual({
			kind: "run",
			text: "The checks of t0002 Fix the rounding ran local, not sandboxed: the sandbox service is not set up yet",
			taskId: "t0002",
		});
	});

	it("names the team's own runner where checks ran on it, never as a sandbox (D-69)", () => {
		const on = (where: string, id: string, title: string) => {
			const base = reportTask({ id, title });
			return reportTask({
				id,
				title,
				attempts: base.attempts.map((attempt) => ({
					...attempt,
					gates: [{ command: "npm run test", exitCode: 0, timedOut: false, durationMs: 1200, where }],
				})),
				checks: base.checks.map((check) => ({ ...check, where })),
			});
		};
		const ssh = renderReport(
			report({ tasks: [on("on devbox (ssh)", "t0001", "One"), on("on devbox (ssh)", "t0002", "Two")] }),
			"r",
		).text;
		expect(ssh).toContain("Sandbox minutes: 0. Where checks ran: on devbox (ssh) for 2 tasks.");
		expect(ssh).toContain("Done, its checks passing in a clean copy on devbox (ssh): t0001 One, t0002 Two");
		expect(ssh).not.toContain("Relay sandboxes");
		expect(ssh).not.toContain("fresh sandbox");

		// D-70: a workflow is named once for several tasks, without each task's run.
		const actions = renderReport(
			report({
				tasks: [
					on("on GitHub Actions (relay-checks.yml, run #12)", "t0001", "One"),
					on("on GitHub Actions (relay-checks.yml, run #13)", "t0002", "Two"),
				],
			}),
			"r",
		).text;
		expect(actions).toContain("Where checks ran: on GitHub Actions (relay-checks.yml) for 2 tasks.");
		expect(actions).toContain(
			"Done, its checks passing in a run on GitHub Actions (relay-checks.yml): t0001 One, t0002 Two",
		);
		const oneRun = renderReport(
			report({ tasks: [on("on GitHub Actions (relay-checks.yml, run #12)", "t0001", "One")] }),
			"r",
		).text;
		expect(oneRun).toContain(
			"Done, its checks passing in a run on GitHub Actions (relay-checks.yml, run #12): t0001 One",
		);

		const command = "by your command (modal run ci/relay_checks.py)";
		const one = renderReport(report({ tasks: [on(command, "t0001", "One")] }), "r").text;
		expect(one).toContain(
			"Done, its checks passing in a clean checkout run by your command (modal run ci/relay_checks.py): t0001 One",
		);
		expect(one).toContain("Where checks ran: by your command (modal run ci/relay_checks.py).");

		const mixed = renderReport(
			report({
				tasks: [on("sandbox sbx-1", "t0001", "One"), on(command, "t0002", "Two"), reportTask({ id: "t0003" })],
			}),
			"r",
		).text;
		expect(mixed).toContain(
			"Done, its checks passing in a clean checkout, a fresh sandbox or a clean checkout run by your command (modal run ci/relay_checks.py):",
		);
		expect(mixed).toContain(
			"Where checks ran: Relay sandboxes for 1 task; by your command (modal run ci/relay_checks.py) for 1 task; local, not sandboxed for 1 task.",
		);
	});

	it("says a paused queue needs resuming", () => {
		const data = report({ stopReason: "paused", waiting: [{ id: "t0002", title: "Later work", status: "queued" }] });

		expect(needsYou(data).map((item) => item.text)).toContain(
			"The queue is paused, with 1 task still waiting: t0002 Later work. Run `relay queue resume`, then `relay queue run`, when it should go on",
		);
		expect(summarize(data)).toContain("The run ended because the queue was paused");
	});

	it("says which spending ceiling stopped the run, and how to raise it", () => {
		const data = report({
			stopReason: "ceiling",
			ceiling: "today's spend of $20.40 reached the organization's daily ceiling of $20.00",
			waiting: [{ id: "t0002", title: "Later work", status: "queued" }],
		});

		expect(needsYou(data)).toContainEqual({
			kind: "budget",
			text: "A spending ceiling stopped the run, with 1 task still waiting: t0002 Later work: today's spend of $20.40 reached the organization's daily ceiling of $20.00. Raise it with `relay policy` or `relay queue policy`, or wait for the next day or month, then run `relay queue run`",
		});
		expect(summarize(data)).toContain("The run ended because a spending ceiling was reached");
	});

	it("shows a task a person cancelled as taken off the queue, not as unfinished", () => {
		const cancelled = reportTask({
			id: "t0002",
			title: "Rework the cache",
			state: "removed",
			outcome: "interrupted",
			removedReason: "cancelled by a person: wrong approach",
			pullRequest: undefined,
		});
		const data = report({ tasks: [reportTask(), cancelled] });
		const { text } = renderReport(data, "r");

		expect(needsYou(data).map((item) => item.text)).toContain(
			"t0002 Rework the cache was taken off the queue (cancelled by a person: wrong approach). Its branch `relay/add-a-capitalize-helper` is kept; delete it if the work is not wanted",
		);
		expect(
			needsYou(data)
				.map((item) => item.text)
				.join("\n"),
		).not.toContain("Finish t0002");
		expect(summarize(data)).toContain("The run worked 2 tasks: 1 done, 1 taken off the queue.");
		expect(summarize(data)).toContain("t0002 Rework the cache was taken off the queue by a person.");
		expect(text).toContain("| removed: cancelled by a person: wrong approach |");
		expect(summarize(report({ branch: cancelled.branch, tasks: [cancelled] }))).toContain(
			"t0002 Rework the cache was taken off the queue: cancelled by a person: wrong approach.",
		);
	});

	it("says done, needs you and stopped, as the terminal does, never verified or parked (TUI craft spec §6)", () => {
		const blocked = reportTask({
			id: "t0002",
			title: "Rotate the keys",
			state: "parked",
			outcome: "blocked",
			parkedReason: "The agent needs the staging key.",
			pullRequest: undefined,
		});
		const failed = reportTask({
			id: "t0003",
			title: "Fix the flaky test",
			state: "parked",
			outcome: "gate_failed",
			parkedReason: "Gate `npm run test` exited 1.",
			pullRequest: undefined,
		});
		const data = report({ tasks: [reportTask(), blocked, failed] });
		const said = summarize(data);
		expect(said).toContain("The run worked 3 tasks: 1 done, 1 needs you, 1 stopped.");
		expect(said).toContain("t0002 Rotate the keys needs you: The agent needs the staging key.");
		expect(said).toContain("t0003 Fix the flaky test stopped: Gate `npm run test` exited 1.");
		const { text } = renderReport(data, "r");
		expect(text).toContain("| needs you: ");
		expect(text).toContain("| stopped: ");
		for (const words of [
			said,
			needsYou(data)
				.map((item) => item.text)
				.join("\n"),
		]) {
			expect(words).not.toMatch(/\bverified\b|\bparked\b/u);
		}
		expect(summarize(report({ branch: failed.branch, tasks: [failed] }))).toContain(
			"t0003 Fix the flaky test stopped: Gate `npm run test` exited 1.",
		);
	});
});
