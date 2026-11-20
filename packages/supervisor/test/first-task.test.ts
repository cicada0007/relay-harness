import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type BlueprintScope, DEFAULT_SCOPE_ALLOW, DEFAULT_SCOPE_DENY } from "../src/blueprint.js";
import { parseCobertura, parseLcov, readCoverageReport } from "../src/coverage.js";
import {
	describeNothingToSuggest,
	pickSuggestions,
	rankSuggestions,
	type SuggestionInputs,
	type SuggestionIssue,
	scanTodoNotes,
	suggestFirstTasks,
	type TaskSuggestion,
} from "../src/first-task.js";
import { issueBrief } from "../src/github.js";
import { parseLintFindings } from "../src/lint-findings.js";
import { parseJUnit } from "../src/report/junit.js";
import { emptySetupRecord, failingTests, type SetupRecord, writeSetupRecord } from "../src/setup.js";
import { git, initRepo, scratch } from "./helpers.js";

const NOW = Date.parse("2026-09-19T12:00:00Z");
const AT_SETUP = "2026-09-19T10:00:00.000Z";
const DAY = 24 * 60 * 60 * 1000;
const SCOPE: BlueprintScope = { allow: [...DEFAULT_SCOPE_ALLOW], deny: [...DEFAULT_SCOPE_DENY] };

/** What setup kept after `npm test` failed with two failing tests in one file and one in another, and lint failed. */
function setupWithFailures(): SetupRecord {
	return {
		...emptySetupRecord("2026-09-19T10:00:00.000Z"),
		base: "origin/main",
		commit: "1a2b3c4d5e6f7a8b",
		unverified: [
			{
				field: "test",
				command: "npm test",
				reason: "exit 1, 40 passed, 3 failed",
				at: "2026-09-19T10:00:00.000Z",
				tests: { tests: 43, failed: 3, skipped: 0 },
				failing: [
					{
						suite: "session",
						name: "expires after an hour",
						file: "src/auth/session.test.ts",
						message: "3599 !== 3600",
					},
					{ suite: "session", name: "refreshes once", file: "src/auth/session.test.ts" },
					{ suite: "cart", name: "takes the discount off once", file: "test/cart.test.ts", message: "8.1 !== 9" },
				],
			},
			{
				field: "lint",
				command: "npm run lint",
				reason: "exit 1",
				at: "2026-09-19T10:00:00.000Z",
				lint: {
					errors: 7,
					files: ["src/a.ts", "src/b.ts"],
					lines: ["src/a.ts:1:10  error  'x' is defined but never used  no-unused-vars"],
				},
			},
		],
	};
}

function issue(number: number, extra: Partial<SuggestionIssue> = {}): SuggestionIssue {
	return {
		number,
		title: `Issue ${number}`,
		body: "Short and clear.",
		url: `https://github.com/acme/app/issues/${number}`,
		labels: ["good first issue"],
		comments: 1,
		createdAt: new Date(NOW - 10 * DAY).toISOString(),
		...extra,
	};
}

const TRACKED = new Set([
	"src/auth/session.test.ts",
	"test/cart.test.ts",
	"src/a.ts",
	"src/b.ts",
	"src/billing/invoice.ts",
	"src/notes.ts",
]);

function everything(extra: Partial<SuggestionInputs> = {}): SuggestionInputs {
	return {
		scope: SCOPE,
		setup: setupWithFailures(),
		github: "acme/app",
		issues: [issue(418, { title: "Rate limit headers missing on 429 responses" })],
		coverage: {
			report: "coverage/lcov.info",
			writtenAt: NOW,
			files: [{ path: "src/billing/invoice.ts", lines: 120, covered: 0 }],
		},
		fileLines: new Map([["src/billing/invoice.ts", 340]]),
		todos: [{ path: "src/notes.ts", lines: 80, notes: [{ line: 4, marker: "FIXME", text: "handle an empty cart" }] }],
		tracked: TRACKED,
		testCommand: "npm test",
		now: NOW,
		...extra,
	};
}

describe("rankSuggestions (REPO-11)", () => {
	it("ranks the commands setup found failing first, tests then lint, one suggestion each, and returns three (REPO-06)", () => {
		const { suggestions } = rankSuggestions(everything());

		expect(suggestions).toHaveLength(3);
		expect(suggestions.map((suggestion) => suggestion.kind)).toEqual(["failing-tests", "lint", "issue"]);
		// One suggestion for the command, whose three failing tests are in two files: it is the command that becomes a
		// gate once it passes as a whole, and no single file's fix can make it pass.
		expect(suggestions[0]).toMatchObject({
			id: "tests:npm test",
			title: "Fix the 3 failing tests in 2 files",
			why: "found during setup, failing under `npm test`",
			files: ["src/auth/session.test.ts", "test/cart.test.ts"],
			score: 88,
		});
		expect(suggestions[1]).toMatchObject({
			id: "lint:npm run lint",
			title: "Fix the 7 lint errors in 2 files",
			score: 77,
		});
		expect(suggestions[2]).toMatchObject({
			title: "Issue #418: Rate limit headers missing on 429 responses",
			why: "labelled good first issue · 1 comment · opened 10 days ago",
		});
		// Lint's fix comes before even the best an issue can score.
		const best = issue(2, { labels: ["good first issue", "help wanted"], comments: 0 });
		const ranked = rankSuggestions(everything({ issues: [best] })).suggestions;
		expect(ranked.map((suggestion) => [suggestion.id, suggestion.score])).toEqual([
			["tests:npm test", 88],
			["lint:npm run lint", 77],
			["issue:2", 75],
		]);
	});

	it("briefs the fix with the command, where it ran and each failing test, and links it to the command (REPO-06)", () => {
		const [tests, lint] = rankSuggestions(everything()).suggestions;

		expect(tests?.task.title).toBe("Fix the 3 failing tests in 2 files");
		expect(tests?.task.source).toBeUndefined();
		expect(tests?.task.fixes).toEqual({ field: "test", command: "npm test" });
		expect(tests?.task.brief).toContain(
			"During setup, `npm test` failed on origin/main at 1a2b3c4d5e (3 of 43 tests failed in all). These tests fail:",
		);
		expect(tests?.task.brief).toContain(
			[
				"- src/auth/session.test.ts › expires after an hour: 3599 !== 3600",
				"- src/auth/session.test.ts › refreshes once",
				"- test/cart.test.ts › takes the discount off once: 8.1 !== 9",
			].join("\n"),
		);
		expect(tests?.task.brief).toContain("Run `npm test` to check: the task is done when it passes as a whole.");
		expect(lint?.task.fixes).toEqual({ field: "lint", command: "npm run lint" });
		expect(lint?.task.brief).toContain("Run `npm run lint` to check: the task is done when it passes as a whole.");
	});

	it("names the file when every failing test is known to be in one, and says how many more failed than setup kept", () => {
		const setup = setupWithFailures();
		const [command] = setup.unverified;
		if (!command) throw new Error("no test command");
		const session = command.failing?.filter((test) => test.suite === "session");
		const withTests = (failed: number, failing = command.failing): SetupRecord => ({
			...setup,
			unverified: [{ ...command, tests: { tests: 43, failed, skipped: 0 }, ...(failing ? { failing } : {}) }],
		});

		const one = rankSuggestions(everything({ setup: withTests(2, session) })).suggestions[0];
		const unnamed = rankSuggestions(everything({ setup: withTests(3, session) })).suggestions[0];
		const many = rankSuggestions(everything({ setup: withTests(57) })).suggestions[0];

		// As the F4 screen shows it (LOGIN_PLAN §2 F4).
		expect(one?.title).toBe("Fix the 2 failing tests in src/auth/session.test.ts");
		expect(one?.task.brief).toContain(
			"These tests fail:\n\n- expires after an hour: 3599 !== 3600\n- refreshes once",
		);
		expect(one?.task.fixes).toEqual({ field: "test", command: "npm test" });
		// JUnit counted a failure setup kept no name for, so where it is is not known, and the title names no file.
		expect(unnamed?.title).toBe("Fix the 3 failing tests found during setup");
		expect(unnamed?.task.brief).toContain("And 1 more, which `npm test` lists when it runs.");
		expect(many).toMatchObject({ title: "Fix the 57 failing tests found during setup", score: 81 });
		expect(many?.task.brief).toContain("And 54 more, which `npm test` lists when it runs.");
	});

	it("builds an issue's task as `queue add '#<n>'` does (D-28)", () => {
		const found = rankSuggestions(everything({ setup: undefined })).suggestions.find(
			(suggestion) => suggestion.kind === "issue",
		);
		const expected = issue(418, {
			title: "Rate limit headers missing on 429 responses",
			labels: ["good first issue", "priority:high"],
		});
		const withPriority = rankSuggestions(everything({ setup: undefined, issues: [expected] })).suggestions[0];

		expect(found?.task).toEqual({
			title: "Rate limit headers missing on 429 responses",
			brief: issueBrief(issue(418, { title: "Rate limit headers missing on 429 responses" })),
			source: { kind: "issue", repo: "acme/app", number: 418, url: "https://github.com/acme/app/issues/418" },
			priority: "normal",
		});
		expect(withPriority?.task.priority).toBe("high");
	});

	it("leaves out an issue with an open linked pull request, and says why", () => {
		const ranked = rankSuggestions(
			everything({ setup: undefined, issues: [issue(7, { linked: { number: 12 } }), issue(8)] }),
		);

		expect(ranked.suggestions.map((suggestion) => suggestion.id)).toContain("issue:8");
		expect(ranked.suggestions.map((suggestion) => suggestion.id)).not.toContain("issue:7");
		expect(ranked.excluded).toContainEqual({
			id: "issue:7",
			title: "Issue #7: Issue 7",
			cause: "linked-pull-request",
			reason: "has an open pull request linked to it (#12)",
		});
	});

	it("leaves out anything touching a path the scope denies", () => {
		const scope = { allow: ["**"], deny: [...DEFAULT_SCOPE_DENY, "src/auth/**", "src/b.ts"] };
		const ranked = rankSuggestions(
			everything({
				scope,
				issues: [issue(9, { body: "The bug is in src/auth/session.test.ts, see the second case." }), issue(10)],
			}),
		);
		const ids = ranked.suggestions.map((suggestion) => suggestion.id);

		// `npm test` passes only once every failing test does, and one is in a file no task may change.
		expect(ids).not.toContain("tests:npm test");
		expect(ids).not.toContain("lint:npm run lint");
		expect(ids).not.toContain("issue:9");
		expect(ids[0]).toBe("issue:10");
		expect(ranked.excluded).toContainEqual({
			id: "tests:npm test",
			title: "Fix the 3 failing tests in 2 files",
			cause: "scope",
			reason: "touches src/auth/session.test.ts, which the blueprint's scope denies (`src/auth/**`)",
		});
		expect(ranked.excluded.find((entry) => entry.id === "lint:npm run lint")?.reason).toBe(
			"touches src/b.ts, which the blueprint's scope denies (`src/b.ts`)",
		);
	});

	it("does not suggest what is already in the queue, nor a command a task in it is already fixing", () => {
		const ranked = rankSuggestions(
			everything({
				existing: [
					{
						// Added when setup had found two failing tests: the title is older than the counts, the command is not.
						id: "t0001",
						title: "Fix the 2 failing tests in 2 files",
						status: "verified",
						source: { kind: "text" },
						fixes: { field: "test", command: "npm test" },
					},
					{
						id: "t0002",
						title: "x",
						status: "verified",
						source: { kind: "issue", repo: "acme/app", number: 418, url: "u" },
					},
					{
						id: "t0003",
						title: "Tidy the linter's complaints",
						status: "removed",
						source: { kind: "text" },
						fixes: { field: "lint", command: "npm run lint" },
					},
				],
			}),
		);
		const ids = ranked.suggestions.map((suggestion) => suggestion.id);

		expect(ids).not.toContain("tests:npm test");
		expect(ids).not.toContain("issue:418");
		expect(ranked.excluded.map((entry) => entry.reason)).toContain("already in the queue as t0001 (verified)");
		// A task a person took off the queue fixes nothing any more.
		expect(ids).toContain("lint:npm run lint");
	});

	it("tells two commands' fixes apart by the command, since a title never names it (D-64)", () => {
		const failing = (command: string) => ({ field: "test" as const, command, reason: "exit 1", at: AT_SETUP });
		const setup: SetupRecord = {
			...emptySetupRecord(AT_SETUP),
			unverified: [failing("npm test"), failing("npm run test:e2e")],
		};
		const existing = [
			{
				id: "t0001",
				title: "Make the test command pass",
				status: "queued" as const,
				source: { kind: "text" as const },
				fixes: { field: "test" as const, command: "npm test" },
			},
		];

		const ranked = rankSuggestions({ scope: SCOPE, setup, existing, now: NOW });

		expect(ranked.suggestions.map((suggestion) => [suggestion.id, suggestion.title, suggestion.why])).toEqual([
			[
				"tests:npm run test:e2e",
				"Make the test command pass",
				"found during setup: `npm run test:e2e` did not pass (exit 1)",
			],
		]);
		// What leaves the machine when sync is on is the title, so the command is only in the brief, which does not.
		expect(ranked.suggestions[0]?.task.brief).toContain("During setup, `npm run test:e2e` did not pass: exit 1.");
	});

	it("says why there is nothing to suggest: nothing found, or everything found left out", () => {
		expect(describeNothingToSuggest("acme/app", [])).toBe(
			"Nothing to suggest for acme/app yet: setup found no failing tests or lint errors, and there are no open labelled issues, coverage gaps or TODO notes to start from.",
		);
		// 20 Nov 2026: with no test command, no test ran, so it never says it found no failing tests.
		expect(describeNothingToSuggest("demo-calc", [], false)).toBe(
			"Nothing to suggest for demo-calc yet: setup found no test command yet, so no tests were run, and there are no open labelled issues, coverage gaps or TODO notes to start from.",
		);
		const scope = { allow: ["**"], deny: ["src/auth/**", "test/**", "src/a.ts"] };
		const ranked = rankSuggestions(
			everything({
				scope,
				issues: [issue(7, { linked: {} })],
				coverage: undefined,
				existing: [
					{ id: "t0009", title: "Resolve the FIXME in src/notes.ts", status: "queued", source: { kind: "text" } },
				],
			}),
		);
		expect(ranked.suggestions).toEqual([]);
		expect(describeNothingToSuggest("acme/app", ranked.excluded)).toBe(
			"Nothing new to suggest for acme/app: everything found is left out (1 already in the queue, 2 touching files the blueprint's scope does not permit, 1 issue someone may already be on).",
		);
	});

	it("returns fewer than three only when fewer exist, and none when there is nothing", () => {
		expect(rankSuggestions({ scope: SCOPE, tracked: TRACKED, now: NOW }).suggestions).toEqual([]);
		const one = rankSuggestions({
			scope: SCOPE,
			todos: [{ path: "src/notes.ts", lines: 80, notes: [{ line: 4, marker: "TODO", text: "" }] }],
			now: NOW,
		});
		expect(one.suggestions.map((suggestion) => suggestion.title)).toEqual(["Resolve the TODO in src/notes.ts"]);
		// The one note, for a screen that names where it is (O09).
		expect(one.suggestions[0]?.note).toEqual({ line: 4, marker: "TODO", text: "" });
	});

	it("scores small, quiet, newcomer issues above long, busy, old ones, and below failing tests", () => {
		const long = issue(1, {
			title: "A".repeat(90),
			body: "word ".repeat(250),
			comments: 30,
			labels: ["bug"],
			createdAt: new Date(NOW - 800 * DAY).toISOString(),
		});
		const small = issue(2, { labels: ["good first issue", "help wanted"], comments: 0 });
		const ranked = rankSuggestions({ scope: SCOPE, github: "acme/app", issues: [long, small], now: NOW });

		expect(ranked.suggestions.map((suggestion) => [suggestion.id, suggestion.score])).toEqual([
			["issue:2", 75],
			["issue:1", 15],
		]);
		expect(ranked.suggestions[1]?.why).toBe("labelled bug · 30 comments · opened 2 years ago");
	});

	it("offers coverage gaps only in files under 500 lines, and never test files", () => {
		const ranked = rankSuggestions({
			scope: SCOPE,
			coverage: {
				report: "coverage/lcov.info",
				writtenAt: NOW,
				files: [
					{ path: "src/small.ts", lines: 50, covered: 5 },
					{ path: "src/big.ts", lines: 400, covered: 0 },
					{ path: "src/small.test.ts", lines: 50, covered: 0 },
					{ path: "src/covered.ts", lines: 50, covered: 45 },
				],
			},
			fileLines: new Map([
				["src/small.ts", 120],
				["src/big.ts", 900],
				["src/small.test.ts", 60],
				["src/covered.ts", 70],
			]),
			testCommand: "npm test",
			now: NOW,
		});

		expect(ranked.suggestions).toHaveLength(1);
		expect(ranked.suggestions[0]).toMatchObject({
			title: "Add tests for src/small.ts",
			why: "10% covered, 120 lines (coverage/lcov.info)",
			score: 39,
		});
		expect(ranked.suggestions[0]?.task.brief).toContain("shows 5 of the 50 lines it instruments in src/small.ts");
	});

	it("briefs lint and a test command that named no tests", () => {
		const lint = setupWithFailures().unverified.filter((entry) => entry.field === "lint");
		const setup: SetupRecord = {
			...emptySetupRecord(),
			unverified: [
				{ field: "test", command: "make test", reason: "exit 2", at: "2026-09-19T10:00:00.000Z" },
				...lint,
			],
		};
		const ranked = rankSuggestions({ scope: SCOPE, setup, tracked: TRACKED, now: NOW });

		expect(ranked.suggestions.map((suggestion) => suggestion.title)).toEqual([
			"Make the test command pass",
			"Fix the 7 lint errors in 2 files",
		]);
		expect(ranked.suggestions[1]?.task.brief).toContain(
			"src/a.ts:1:10  error  'x' is defined but never used  no-unused-vars",
		);
		expect(ranked.suggestions[1]?.files).toEqual(["src/a.ts", "src/b.ts"]);
	});
});

describe("pickSuggestions", () => {
	const make = (id: string, kind: TaskSuggestion["kind"], score: number): TaskSuggestion => ({
		id,
		kind,
		title: id,
		why: "",
		files: [],
		score,
		task: { title: id, brief: id },
	});

	it("takes at most two of one kind while another kind has a candidate", () => {
		const picked = pickSuggestions([
			make("t1", "failing-tests", 90),
			make("t2", "failing-tests", 89),
			make("t3", "failing-tests", 88),
			make("l", "lint", 50),
		]);
		expect(picked.map((suggestion) => suggestion.id)).toEqual(["t1", "t2", "l"]);
	});

	it("fills with the same kind when nothing else is there", () => {
		const picked = pickSuggestions([make("a", "todo", 20), make("b", "todo", 25), make("c", "todo", 22)]);
		expect(picked.map((suggestion) => suggestion.id)).toEqual(["b", "c", "a"]);
	});
});

describe("suggestFirstTasks, reading the repository and GitHub", () => {
	let root: string;
	let repo: string;
	let queueDir: string;
	let server: Server;
	let api: string;
	const seen: string[] = [];
	let handler: (request: IncomingMessage, response: ServerResponse) => void;

	const json = (response: ServerResponse, data: unknown) => {
		response.writeHead(200, { "Content-Type": "application/json" });
		response.end(JSON.stringify(data));
	};

	beforeEach(async () => {
		root = scratch("first-task-");
		repo = join(root, "repo");
		queueDir = join(root, "queue");
		initRepo(repo);
		mkdirSync(join(repo, "src"), { recursive: true });
		writeFileSync(join(repo, "src", "cart.ts"), "// FIXME: the discount is taken off twice\nexport const x = 1;\n");
		writeFileSync(join(repo, "src", "invoice.ts"), "export function total() {\n  return 0;\n}\n");
		git(repo, "add", "-A");
		git(repo, "commit", "-q", "-m", "code");
		seen.length = 0;
		server = createServer((request, response) => {
			seen.push(request.url ?? "");
			handler(request, response);
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		api = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	});

	afterEach(async () => {
		await new Promise<void>((resolve) => server.close(() => resolve()));
		rmSync(root, { recursive: true, force: true });
	});

	it("without a GitHub token, suggests from the repository alone and says why issues are missing", async () => {
		handler = (_request, response) => json(response, []);
		await writeSetupRecord(queueDir, setupWithFailures());

		const found = await suggestFirstTasks({
			repo,
			queueDir,
			github: "acme/app",
			env: {},
			ghToken: async () => undefined,
			api,
			now: NOW,
		});

		expect(seen).toEqual([]);
		expect(found.testsFound).toBe(true);
		expect(found.notes).toEqual([
			"open issues are not among these: no GitHub token (set GH_TOKEN or GITHUB_TOKEN, or run `gh auth login`)",
		]);
		expect(found.suggestions.map((suggestion) => suggestion.title)).toEqual([
			"Fix the 3 failing tests found during setup",
			"Make the lint command pass",
			"Resolve the FIXME in src/cart.ts",
		]);
		// The failing tests' files are not in this repository, so the brief names each test by its suite.
		expect(found.suggestions[0]?.files).toEqual([]);
		expect(found.suggestions[0]?.task.brief).toContain("- cart › takes the discount off once: 8.1 !== 9");
	});

	it("says so when origin is not GitHub, and when setup has not run", async () => {
		const found = await suggestFirstTasks({ repo, queueDir, now: NOW });

		expect(found.notes).toEqual([
			"failing tests and lint errors are not among these: setup has not run on this machine yet",
			"open issues are not among these: origin is not a GitHub repository",
		]);
		// No blueprint and no setup: no test command, so the empty screen never says "no failing tests".
		expect(found.testsFound).toBe(false);
	});

	it("reads the labelled issues with the token, and leaves out one with an open linked pull request", async () => {
		handler = (request, response) => {
			const url = new URL(request.url ?? "", "http://x");
			if (url.pathname === "/repos/acme/app/issues") {
				const label = url.searchParams.get("labels");
				json(
					response,
					label === "good first issue"
						? [
								{
									number: 5,
									title: "Linked already",
									body: "",
									html_url: "u5",
									labels: [{ name: "good first issue" }],
									comments: 0,
									created_at: new Date(NOW - DAY).toISOString(),
								},
								{
									number: 6,
									title: "Free to take",
									body: "",
									html_url: "u6",
									labels: [{ name: "good first issue" }],
									comments: 0,
									created_at: new Date(NOW - DAY).toISOString(),
								},
								{ number: 7, title: "A pull request", body: "", html_url: "u7", labels: [], pull_request: {} },
							]
						: [],
				);
				return;
			}
			if (url.pathname === "/repos/acme/app/issues/5/timeline") {
				json(response, [
					{ event: "labeled" },
					{ event: "cross-referenced", source: { issue: { number: 40, state: "open", pull_request: {} } } },
				]);
				return;
			}
			json(response, [
				{ event: "cross-referenced", source: { issue: { number: 41, state: "closed", pull_request: {} } } },
			]);
		};

		const found = await suggestFirstTasks({
			repo,
			queueDir,
			github: "acme/app",
			env: { GH_TOKEN: "tok" },
			api,
			now: NOW,
		});

		expect(found.notes).toEqual([
			"failing tests and lint errors are not among these: setup has not run on this machine yet",
		]);
		const ids = found.suggestions.map((suggestion) => suggestion.id);
		expect(ids).toContain("issue:6");
		expect(ids).not.toContain("issue:5");
		expect(ids).not.toContain("issue:7");
		expect(found.excluded).toContainEqual({
			id: "issue:5",
			title: "Issue #5: Linked already",
			cause: "linked-pull-request",
			reason: "has an open pull request linked to it (#40)",
		});
		expect(seen.filter((url) => url.startsWith("/repos/acme/app/issues?"))).toHaveLength(3);
		expect(new URL(seen[0] ?? "", "http://x").searchParams.get("labels")).toBe("good first issue");
	});

	it("keeps going on local suggestions when GitHub cannot be read", async () => {
		handler = (_request, response) => {
			response.writeHead(500);
			response.end("down");
		};

		const found = await suggestFirstTasks({
			repo,
			queueDir,
			github: "acme/app",
			env: { GH_TOKEN: "tok" },
			api,
			now: NOW,
		});

		expect(found.notes[1]).toMatch(/^open issues are not among these: GitHub could not be read \(GitHub GET/u);
		expect(found.suggestions.map((suggestion) => suggestion.id)).toEqual(["todo:src/cart.ts"]);
	});

	it("gives up on a GitHub that never answers, and suggests from the repository alone", async () => {
		// Never answers: a queue's first run asks while it holds the lock, so a hung network must not hold it for ever.
		handler = () => {};

		const found = await suggestFirstTasks({
			repo,
			queueDir,
			github: "acme/app",
			env: { GH_TOKEN: "tok" },
			api,
			githubTimeoutMs: 200,
			now: NOW,
		});

		expect(found.notes[1]).toMatch(/^open issues are not among these: GitHub could not be read \(/u);
		expect(found.suggestions.map((suggestion) => suggestion.id)).toEqual(["todo:src/cart.ts"]);
		server.closeAllConnections();
	});

	it("reads a coverage report the repository has, and counts each file's lines", async () => {
		mkdirSync(join(repo, "coverage"));
		writeFileSync(
			join(repo, "coverage", "lcov.info"),
			["TN:", `SF:${join(repo, "src", "invoice.ts")}`, "DA:1,0", "DA:2,0", "LF:2", "LH:0", "end_of_record", ""].join(
				"\n",
			),
		);

		const found = await suggestFirstTasks({ repo, queueDir, now: NOW });

		expect(found.suggestions.map((suggestion) => [suggestion.title, suggestion.why])).toContainEqual([
			"Add tests for src/invoice.ts",
			"0% covered, 4 lines (coverage/lcov.info)",
		]);
	});
});

describe("setup's findings", () => {
	it("keeps each failing test with its file, from a stack when the runner names no file", () => {
		const root = "/work/checkout";
		const xml = [
			"<testsuites>",
			'<testcase name="adds up" classname="test"/>',
			'<testcase name="takes the discount off once" classname="test">',
			'<failure type="testCodeFailure" message="Expected values to be strictly equal:8.1 !== 9">',
			"AssertionError: Expected\n    at TestContext.&lt;anonymous> (/work/checkout/test/checks.js:10:10)\n    at Test.run (node:internal/test_runner/test:1047:25)",
			"</failure></testcase>",
			'<testcase classname="src/invoice.test.ts" name="rounds"><failure message="off by one"/></testcase>',
			'<testcase classname="tests.test_cart" name="test_total" file="tests/test_cart.py"><error message="boom"/></testcase>',
			"</testsuites>",
		].join("\n");

		expect(failingTests(parseJUnit(xml, { locations: true }), { cwd: root, roots: [root] })).toEqual([
			{
				suite: "test",
				name: "takes the discount off once",
				file: "test/checks.js",
				message: "Expected values to be strictly equal:8.1 !== 9",
			},
			{ suite: "src/invoice.test.ts", name: "rounds", file: "src/invoice.test.ts", message: "off by one" },
			{ suite: "tests.test_cart", name: "test_total", file: "tests/test_cart.py", message: "boom" },
		]);
	});

	it("reads lint errors and their files from ESLint, tsc and ruff output", () => {
		const paths = { cwd: "/work/checkout/packages/web", roots: ["/work/checkout"] };
		const eslint = [
			"",
			"/work/checkout/packages/web/src/a.ts",
			"  1:10  error    'x' is defined but never used  no-unused-vars",
			"  2:1   warning  Unexpected console statement     no-console",
			"",
			"/work/checkout/packages/web/src/b.ts",
			"  4:3  error  Missing semicolon  semi",
			"",
			"✖ 3 problems (2 errors, 1 warning)",
		].join("\n");
		expect(parseLintFindings(eslint, paths)).toEqual({
			errors: 2,
			files: ["packages/web/src/a.ts", "packages/web/src/b.ts"],
			lines: [
				"packages/web/src/a.ts  1:10  error    'x' is defined but never used  no-unused-vars",
				"packages/web/src/b.ts  4:3  error  Missing semicolon  semi",
			],
		});

		const tsc =
			"src/c.ts(3,5): error TS2322: Type 'string' is not assignable to type 'number'.\nFound 1 error in src/c.ts";
		expect(parseLintFindings(tsc, paths)?.files).toEqual(["packages/web/src/c.ts"]);
		expect(parseLintFindings(tsc, paths)?.errors).toBe(1);

		const ruff =
			"app/models.py:1:8: F401 [*] `os` imported but unused\nnode_modules/x/y.js:1:1: E1 nope\nFound 2 errors.";
		expect(parseLintFindings(ruff, paths)).toMatchObject({ errors: 2, files: ["packages/web/app/models.py"] });

		expect(parseLintFindings("Something went wrong", paths)).toBeUndefined();
	});
});

describe("coverage reports", () => {
	it("reads LCOV totals, or counts DA lines when there are none", () => {
		const text = [
			"SF:src/a.ts",
			"DA:1,1",
			"DA:2,0",
			"LF:10",
			"LH:4",
			"end_of_record",
			"SF:/elsewhere/b.ts",
			"DA:1,0",
			"end_of_record",
			"SF:/repo/src/c.ts",
			"DA:1,3",
			"DA:2,0",
			"end_of_record",
		].join("\n");
		expect(parseLcov(text, "/repo")).toEqual([
			{ path: "src/a.ts", lines: 10, covered: 4 },
			{ path: "src/c.ts", lines: 2, covered: 1 },
		]);
	});

	it("reads Cobertura, adding up a file split over classes", () => {
		const xml = [
			"<coverage><sources><source>/repo/pkg</source></sources><packages><package><classes>",
			'<class name="A" filename="mod/a.py" line-rate="0.5"><lines><line number="1" hits="1"/><line number="2" hits="0"/></lines></class>',
			'<class name="A2" filename="mod/a.py"><lines><line number="9" hits="0"/></lines></class>',
			'<class name="Empty" filename="mod/empty.py"/>',
			"</classes></package></packages></coverage>",
		].join("");
		expect(parseCobertura(xml, "/repo")).toEqual([{ path: "pkg/mod/a.py", lines: 3, covered: 1 }]);
	});

	it("finds no report where there is none", async () => {
		const root = scratch("coverage-none-");
		try {
			expect(await readCoverageReport(root)).toBeUndefined();
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("scanTodoNotes", () => {
	it("reads TODO and FIXME in comments of tracked source files, and skips vendored and generated ones", async () => {
		const root = scratch("todo-scan-");
		try {
			const files: Record<string, string> = {
				"src/a.ts":
					"const a = 1; // TODO: name this better\n/* FIXME(ann): off by one */\nconst todo = 'TODO is not a note here';\n",
				"src/gen.ts": "// @generated by protoc\n// TODO: never read\n",
				"vendor/lib.js": "// TODO: not ours\n",
				"dist/out.js": "// TODO: built\n",
				"docs/readme.md": "TODO: markdown is not scanned\n",
				"app/models.py": "# TODO tidy the imports\n",
			};
			for (const [path, text] of Object.entries(files)) {
				mkdirSync(join(root, path, ".."), { recursive: true });
				writeFileSync(join(root, path), text);
			}

			// A tracked link to a file outside the repository is not followed: its notes are not the repository's.
			const outside = scratch("todo-outside-");
			writeFileSync(join(outside, "elsewhere.ts"), "// TODO: a file elsewhere on this machine\n");
			symlinkSync(join(outside, "elsewhere.ts"), join(root, "src", "link.ts"));

			const notes = await scanTodoNotes(root, [...Object.keys(files), "src/link.ts"]);
			rmSync(outside, { recursive: true, force: true });

			expect(notes).toEqual([
				{
					path: "src/a.ts",
					lines: 4,
					notes: [
						{ line: 1, marker: "TODO", text: "name this better" },
						{ line: 2, marker: "FIXME", text: "off by one" },
					],
				},
				{ path: "app/models.py", lines: 2, notes: [{ line: 1, marker: "TODO", text: "tidy the imports" }] },
			]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
