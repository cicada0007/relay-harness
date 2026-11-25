/**
 * C02 · Asking about the code (140×44). Row 39, the canvas's answer line, is blank since the TUI craft spec (§3.5,
 * 25 Nov 2026): a reply that changed nothing draws no row under it. The row under a reply that did change files is
 * drawn by the answer-line part and tested here too. Rows 14–20 (worded to the craft spec §6 since 25 Nov 2026: ✓ when
 * done, "Searched for", "Ran `<command>`", "Ctrl+O shows details"; never the tool's name) are the
 * chat's tool rows (`tool-row.ts`, a kernel cell of one shell command drawn as a tool call), rows 12 and 22–37 the
 * reply's words (`assistant-message.ts`, "● " on the first row). Rows 40–43 are the prompt's and the status line's.
 *
 * Known exception: rows 24–29, the code excerpt. The canvas numbers its lines (28–33) and lights line 31; the reply's
 * code block carries no line numbers, so Relay draws the code four columns in without them.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GateRun } from "@relay/supervisor";
import { isGeneratedPath } from "@relay/supervisor";
import { beforeAll, describe, expect, test } from "vitest";
import {
	answerLinePart,
	type CheckState,
	familyOf,
	filesWords,
	ReplyRow,
	replyFiles,
	replyRowWords,
	shortTestName,
} from "../../../src/modes/interactive/components/answer-line.js";
import { AssistantMessageComponent } from "../../../src/modes/interactive/components/assistant-message.js";
import { ChatSurface, type ChatSurfaceHost } from "../../../src/modes/interactive/components/chat-surface.js";
import { IPythonCellComponent } from "../../../src/modes/interactive/components/ipython-cell.js";
import { renderToolRow, toolRowOf } from "../../../src/modes/interactive/components/tool-row.js";
import { initTheme, theme } from "../../../src/modes/interactive/theme/theme.js";
import { golden, goldenRows, plainRows, roleDiffs, rowDiffs } from "./task-in/golden.js";

beforeAll(() => {
	initTheme("relay");
});

describe("C02 · Asking about the code", () => {
	const g = golden("C02");
	const run = (exitCode: number, output: string, timedOut = false): GateRun => ({
		command: "",
		exitCode,
		timedOut,
		durationMs: 1,
		output,
	});
	const done = (command: string, each: GateRun): CheckState => ({ kind: "done", command, run: each });
	const one = [{ path: "textutil.py", added: 4, removed: 0 }];

	test("row 39: a reply that only answered draws no row under it, the plan share under 5% included", () => {
		const row = new ReplyRow({ toolCalls: 4, files: [], share: { provider: "claude", pct: 0.3 } });
		expect(row.empty).toBe(true);
		expect(row.render(140)).toEqual([]);
		expect(goldenRows(g, 39, 39)).toEqual([""]);
		expect(roleDiffs(g, 39, 39, [""])).toEqual([]);
	});

	test("the row's words: passing, failing, no tests command, nothing changed (spec §3.5)", () => {
		const two = [{ path: "textutil.py", added: 6, removed: 2 }];
		expect(replyRowWords({ toolCalls: 6, files: one }, done("python3 -m pytest", run(0, "5 passed in 0.02s")))).toBe(
			"✓ Tests pass (5) · textutil.py +4",
		);
		const failing =
			"FAILED test_text.py::test_punctuation - AssertionError\nFAILED test_text.py::test_spaces - AssertionError\n===== 2 failed, 2 passed in 0.02s =====\n";
		expect(replyRowWords({ toolCalls: 6, files: two }, done("python3 -m pytest", run(1, failing)))).toBe(
			"✗ 2 of 4 tests fail: test_punctuation, test_spaces · textutil.py +6 −2",
		);
		expect(replyRowWords({ toolCalls: 3, files: one })).toBe("textutil.py +4");
		expect(
			filesWords([
				{ path: "a.py", added: 8, removed: 4 },
				{ path: "b.py", added: 3, removed: 0 },
				{ path: "c.py", added: 1, removed: 0 },
			]),
		).toBe("3 files +12 −4");
		expect(filesWords([{ path: "notes.md", added: 0, removed: 0 }])).toBe("notes.md");
		expect(replyRowWords({ toolCalls: 0, files: [] })).toBe("");
		expect(replyRowWords({ toolCalls: 2, files: [], share: { provider: "codex", pct: 12.4 } })).toBe(
			"12% of your ChatGPT 5-hour window",
		);
		expect(replyRowWords({ toolCalls: 2, files: one }, { kind: "running", command: "npm test" })).toBe(
			"● Running your tests…",
		);
	});

	test("the check's other ends: no tests ran, a timeout, a stop, a missing tool, and long name lists", () => {
		expect(
			replyRowWords(
				{ toolCalls: 1, files: one },
				done("python3 -m unittest", run(0, "Ran 0 tests in 0.000s\n\nOK\n")),
			),
		).toBe("✗ The tests ran nothing (python3 -m unittest found no tests) · textutil.py +4");
		expect(replyRowWords({ toolCalls: 1, files: one }, done("npm test", run(1, "", true)))).toBe(
			"✗ Tests did not finish in 5 min · textutil.py +4",
		);
		expect(replyRowWords({ toolCalls: 1, files: one }, { kind: "stopped", command: "npm test" })).toBe(
			"○ Test check stopped · textutil.py +4",
		);
		expect(
			replyRowWords(
				{ toolCalls: 1, files: one },
				done("python3 -m pytest", run(1, "/usr/bin/python3: No module named pytest\n")),
			),
		).toBe("? pytest isn't installed here, so the tests can't run yet · textutil.py +4");
		const many = ["a", "b", "c", "d", "e"].map((name) => `FAILED t.py::test_${name} - x`).join("\n");
		expect(replyRowWords({ toolCalls: 1, files: one }, done("pytest", run(1, `${many}\n5 failed, 1 passed`)))).toBe(
			"✗ 5 of 6 tests fail: test_a, test_b, test_c and 2 more · textutil.py +4",
		);
		expect(
			replyRowWords({ toolCalls: 1, files: one }, done("pytest", run(1, "FAILED t.py::test_a\n1 failed, 3 passed"))),
		).toBe("✗ 1 of 4 tests fails: test_a · textutil.py +4");
		expect(shortTestName("test_spaces (test_text.TextTests)")).toBe("test_spaces");
		expect(shortTestName("tests.test_text.TextTests.test_spaces")).toBe("test_spaces");
	});

	test("out of credits stays visible, in the text ink, never muted", () => {
		expect(replyRowWords({ outOfCredits: true, toolCalls: 0, files: [] })).toBe("? Not sent · out of credits");
		expect(replyRowWords({ outOfCredits: true, toolCalls: 2, files: one })).toBe(
			"? Stopped · out of credits · textutil.py +4",
		);
		const rendered = new ReplyRow({ outOfCredits: true, toolCalls: 0, files: [] }).render(140)[1] ?? "";
		expect(rendered).toContain(theme.fg("text", "Not sent · out of credits"));
		const quiet = new ReplyRow({ toolCalls: 1, files: one }).render(140)[1] ?? "";
		expect(quiet).toContain(theme.fg("muted", "textutil.py +4"));
	});

	test("the part names what changed from git and the tools, and reads the plan share before and after", () => {
		const chat: unknown[] = [];
		const host = {
			appendToChat: (component: unknown) => chat.push(component),
			cwd: () => "/repo",
			requestRender: () => {},
		} as unknown as ChatSurfaceHost;
		const surface = new ChatSurface();
		let pct = 34;
		surface.attach(host, [answerLinePart({ planPct: () => pct })]);
		surface.publishAgentEvent({ type: "agent_start" });
		for (const toolName of ["read", "read", "grep", "bash"])
			surface.publishAgentEvent({ type: "tool_execution_end", toolName });
		pct = 34.4;
		surface.publishAgentEvent({
			type: "agent_end",
			messages: [{ role: "user" }, { role: "assistant", provider: "claude-plan" }],
		});
		// Nothing changed and under 5% of the window: no row at all.
		expect(chat).toHaveLength(0);
		surface.publishAgentEvent({ type: "agent_start" });
		pct = 47;
		surface.publishAgentEvent({ type: "agent_end", messages: [{ role: "assistant", provider: "anthropic" }] });
		expect(plainRows((chat[0] as ReplyRow).render(140))).toEqual(["", "  13% of your Claude 5-hour window"]);
		expect(familyOf("anthropic").by).toBe("claude");
	});

	test("an edit through the Python kernel is a changed file, with its lines (20 Nov 2026)", () => {
		const chat: unknown[] = [];
		const host = {
			appendToChat: (component: unknown) => chat.push(component),
			cwd: () => "/repo",
			requestRender: () => {},
		} as unknown as ChatSurfaceHost;
		const surface = new ChatSurface();
		surface.attach(host, [answerLinePart({ planPct: () => undefined, gitChanges: () => undefined })]);
		surface.publishAgentEvent({ type: "agent_start" });
		surface.publishAgentEvent({ type: "tool_execution_end", toolName: "ipython" });
		surface.publishAgentEvent({
			type: "turn_end",
			message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "ipython", arguments: {} }] },
			toolResults: [
				{
					role: "toolResult",
					toolCallId: "c1",
					toolName: "ipython",
					isError: false,
					content: [],
					details: { diffs: [{ path: "calc.py", oldStr: "return a + b\n", newStr: "return a % b\n" }] },
				},
			],
		});
		surface.publishAgentEvent({ type: "agent_end", messages: [{ role: "assistant", provider: "relay" }] });
		expect(plainRows((chat[0] as ReplyRow).render(140))[1]).toBe("  calc.py +1 −1");
	});

	test("an edit no tool reported is still a changed file, and files a run leaves behind are not (24 Nov 2026)", () => {
		// A customer's chat: GLM-4.7 fixed calc.py with `open("calc.py", "w").write(...)` through ipython, no diff
		// display, and the line said "nothing was changed".
		const chat: unknown[] = [];
		const host = {
			appendToChat: (component: unknown) => chat.push(component),
			cwd: () => "/repo",
			requestRender: () => {},
		} as unknown as ChatSurfaceHost;
		const surface = new ChatSurface();
		let since: string[] = [];
		surface.attach(host, [
			answerLinePart({
				planPct: () => undefined,
				gitChanges: () => ({
					root: "/repo",
					since: () => since,
					lines: () => since.map((path) => ({ path, added: 2, removed: 1 })),
				}),
				testCommand: async () => undefined,
			}),
		]);
		surface.publishAgentEvent({ type: "agent_start" });
		for (let call = 0; call < 11; call += 1)
			surface.publishAgentEvent({ type: "tool_execution_end", toolName: "ipython" });
		since = ["calc.py"];
		surface.publishAgentEvent({ type: "agent_end", messages: [{ role: "assistant", provider: "relay" }] });
		expect(plainRows((chat[0] as ReplyRow).render(140))[1]).toBe("  calc.py +2 −1");

		// A reply that only answered, with no tool calls, changed nothing whatever the worktree holds: no row.
		surface.publishAgentEvent({ type: "agent_start" });
		surface.publishAgentEvent({ type: "agent_end", messages: [{ role: "assistant", provider: "relay" }] });
		expect(chat).toHaveLength(1);

		expect(isGeneratedPath("__pycache__/calc.cpython-310.pyc")).toBe(true);
		expect(isGeneratedPath("pkg/sub/__pycache__/x.pyc")).toBe(true);
		expect(isGeneratedPath(".pytest_cache/v/cache/nodeids")).toBe(true);
		expect(isGeneratedPath("calc.py")).toBe(false);
		expect(isGeneratedPath("docs/pycache-notes.md")).toBe(false);
	});

	test("git's view wins; a file git says is as it was is not named, one outside the repository is", () => {
		const reported = new Map([
			["/repo/a.py", { path: "a.py", added: 9, removed: 9 }],
			["/repo/reverted.py", { path: "reverted.py", added: 1, removed: 0 }],
			["/elsewhere/x.txt", { path: "/elsewhere/x.txt", added: 1, removed: 0 }],
		]);
		expect(
			replyFiles(
				reported,
				{ root: "/repo", paths: ["a.py", "src/b.py"], lines: [{ path: "a.py", added: 2, removed: 0 }] },
				"/repo",
			),
		).toEqual([
			{ path: "a.py", added: 2, removed: 0 },
			{ path: "src/b.py", added: 0, removed: 0 },
			{ path: "x.txt", added: 1, removed: 0 },
		]);
	});

	test("after a reply that changed files, Relay runs the repository's tests and the row says what it saw (24 Nov 2026)", async () => {
		// The customer's chat: "All 1 test passed ✓" after running one of two test files, two tests still failing.
		const chat: unknown[] = [];
		const host = {
			appendToChat: (component: unknown) => chat.push(component),
			cwd: () => "/repo",
			requestRender: () => {},
		} as unknown as ChatSurfaceHost;
		const ran: string[] = [];
		const output =
			"FAILED test_text.py::test_punctuation - AssertionError\nFAILED test_text.py::test_spaces - AssertionError\n========= 2 failed, 2 passed in 0.02s =========\n";
		let finish: (each: GateRun) => void = () => {};
		const surface = new ChatSurface();
		surface.attach(host, [
			answerLinePart({
				planPct: () => undefined,
				gitChanges: () => ({
					root: "/repo",
					since: () => ["textutil.py"],
					lines: () => [{ path: "textutil.py", added: 6, removed: 2 }],
				}),
				testCommand: async () => "python3 -m pytest",
				runCheck: (command, root) => {
					ran.push(`${command} in ${root}`);
					return new Promise((resolve) => {
						finish = resolve;
					});
				},
			}),
		]);
		surface.publishAgentEvent({ type: "agent_start" });
		surface.publishAgentEvent({ type: "tool_execution_end", toolName: "ipython" });
		surface.publishAgentEvent({ type: "agent_end", messages: [{ role: "assistant", provider: "relay" }] });
		const row = chat[0] as ReplyRow;
		expect(plainRows(row.render(160))[1]).toBe("  textutil.py +6 −2");
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(ran).toEqual(["python3 -m pytest in /repo"]);
		expect(plainRows(row.render(160))[1]).toBe("  ● Running your tests…");
		finish({ command: "python3 -m pytest", exitCode: 1, timedOut: false, durationMs: 20, output });
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(chat).toHaveLength(1);
		expect(plainRows(row.render(160))[1]).toBe(
			"  ✗ 2 of 4 tests fail: test_punctuation, test_spaces · textutil.py +6 −2",
		);
	});

	test("a new message stops the check of the last reply, and the row says so quietly", async () => {
		const chat: unknown[] = [];
		const host = {
			appendToChat: (component: unknown) => chat.push(component),
			cwd: () => "/repo",
			requestRender: () => {},
		} as unknown as ChatSurfaceHost;
		const surface = new ChatSurface();
		surface.attach(host, [
			answerLinePart({
				planPct: () => undefined,
				gitChanges: () => ({ root: "/repo", since: () => ["a.ts"] }),
				testCommand: async () => "npm test",
				runCheck: (_command, _root, signal) =>
					new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(new Error("stopped")))),
			}),
		]);
		surface.publishAgentEvent({ type: "agent_start" });
		surface.publishAgentEvent({ type: "tool_execution_end", toolName: "edit" });
		surface.publishAgentEvent({ type: "agent_end", messages: [{ role: "assistant", provider: "relay" }] });
		await new Promise((resolve) => setTimeout(resolve, 0));
		surface.publishAgentEvent({ type: "agent_start" });
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(plainRows((chat[0] as ReplyRow).render(140))[1]).toBe("  ○ Test check stopped · a.ts");
	});

	test("before setup writes a blueprint, the check runs the proof command first run saved in .relay/config.toml", async () => {
		const root = mkdtempSync(join(tmpdir(), "relay-c02-config-"));
		try {
			mkdirSync(join(root, ".relay"));
			writeFileSync(
				join(root, ".relay", "config.toml"),
				'[proof]\n# Relay runs these itself, never an agent.\ncommands = ["python3 -m pytest"]\n',
			);
			const chat: unknown[] = [];
			const host = {
				appendToChat: (component: unknown) => chat.push(component),
				cwd: () => root,
				requestRender: () => {},
			} as unknown as ChatSurfaceHost;
			const ran: string[] = [];
			const surface = new ChatSurface();
			surface.attach(host, [
				answerLinePart({
					planPct: () => undefined,
					gitChanges: () => ({
						root,
						since: () => ["textutil.py"],
						lines: () => [{ path: "textutil.py", added: 4, removed: 0 }],
					}),
					runCheck: async (command) => {
						ran.push(command);
						return { command, exitCode: 0, timedOut: false, durationMs: 5, output: "4 passed in 0.01s\n" };
					},
				}),
			]);
			surface.publishAgentEvent({ type: "agent_start" });
			surface.publishAgentEvent({ type: "tool_execution_end", toolName: "ipython" });
			surface.publishAgentEvent({ type: "agent_end", messages: [{ role: "assistant", provider: "relay" }] });
			for (let i = 0; i < 50 && ran.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 10));
			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(ran).toEqual(["python3 -m pytest"]);
			expect(plainRows((chat[0] as ReplyRow).render(160))[1]).toBe("  ✓ Tests pass (4) · textutil.py +4");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("a reply that changed nothing, or a repository with no test command, runs no check", async () => {
		const chat: unknown[] = [];
		const host = {
			appendToChat: (component: unknown) => chat.push(component),
			cwd: () => "/repo",
			requestRender: () => {},
		} as unknown as ChatSurfaceHost;
		let runs = 0;
		let since: string[] = [];
		let command: string | undefined = "npm test";
		const surface = new ChatSurface();
		surface.attach(host, [
			answerLinePart({
				planPct: () => undefined,
				gitChanges: () => ({ root: "/repo", since: () => since }),
				testCommand: async () => command,
				runCheck: async (each) => {
					runs += 1;
					return { command: each, exitCode: 0, timedOut: false, durationMs: 1, output: "1 passed" };
				},
			}),
		]);
		surface.publishAgentEvent({ type: "agent_start" });
		surface.publishAgentEvent({ type: "tool_execution_end", toolName: "read" });
		surface.publishAgentEvent({ type: "agent_end", messages: [{ role: "assistant", provider: "relay" }] });
		since = ["a.ts"];
		command = undefined;
		surface.publishAgentEvent({ type: "agent_start" });
		surface.publishAgentEvent({ type: "tool_execution_end", toolName: "edit" });
		surface.publishAgentEvent({ type: "agent_end", messages: [{ role: "assistant", provider: "relay" }] });
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(runs).toBe(0);
		// The first reply changed nothing: no row. The second changed a.ts in a repository with no tests: its name alone.
		expect(chat).toHaveLength(1);
		expect(plainRows((chat[0] as ReplyRow).render(140))[1]).toBe("  a.ts");
	});

	test("a provider that is not claude or codex is named as it is", () => {
		expect(familyOf("openrouter").by).toBe("openrouter");
	});

	test("rows 14–20, the tool rows, are the canvas's, word for word and colour", () => {
		const read = renderToolRow(
			{ verb: "Read", target: "src/api/upload.ts, src/lib/share.ts", summary: "142 + 58 lines" },
			"done",
			140,
		);
		const search = renderToolRow(
			toolRowOf(
				"rg shareToken src/",
				[
					"src/api/upload.ts:const shareToken = 1",
					"src/api/upload.ts:if (shareToken) {}",
					"src/lib/share.ts:export function shareToken() {}",
					"src/lib/share.ts:// shareToken",
					"src/lib/share.ts:shareToken()",
					"src/types.ts:shareToken: string",
				].join("\n"),
			)!,
			"done",
			140,
		);
		const bash = renderToolRow(
			toolRowOf(
				"git log -L 28,34:src/api/upload.ts --oneline",
				"9f1c2ab feat(share): allow uploads through a share link (#142)\nline two\nline three\n",
			)!,
			"done",
			140,
		);
		expect(rowDiffs(plainRows(read), goldenRows(g, 14, 14), 14)).toEqual([]);
		expect(rowDiffs(plainRows(search), goldenRows(g, 16, 16), 16).map((d) => d)).toEqual([]);
		expect(rowDiffs(plainRows(bash), goldenRows(g, 18, 20), 18)).toEqual([]);
		expect(roleDiffs(g, 14, 14, read)).toEqual([]);
		expect(roleDiffs(g, 18, 20, bash)).toEqual([]);
	});

	test("a kernel cell of one command draws as its tool row; with more than one thing it keeps its own row", () => {
		const cell = new IPythonCellComponent({
			code: "%%bash\ngit log -L 28,34:src/api/upload.ts --oneline",
			details: { status: "ok", stdout: "9f1c2ab feat(share): allow uploads through a share link (#142)\nb\nc\n" },
			executionStarted: true,
		});
		expect(plainRows(cell.render(140))).toEqual([
			"✓ Ran `git log -L 28,34:src/api/upload.ts --oneline`",
			"  └  9f1c2ab feat(share): allow uploads through a share link (#142)",
			"     … +2 lines · Ctrl+O shows details",
		]);
		const piped = new IPythonCellComponent({
			code: "%%bash\ngit log | head",
			details: { status: "ok", stdout: "x" },
		});
		expect(plainRows(piped.render(140))[0]).not.toContain("└");
		expect(toolRowOf("cat src/api/upload.ts", "a\nb\nc\n")).toEqual({
			verb: "Read",
			target: "src/api/upload.ts",
			summary: "3 lines",
		});
	});

	test("rows 12 and 31–37: the reply's words, ● on its first row, then two columns in", () => {
		const reply = (text: string) =>
			plainRows(
				new AssistantMessageComponent({
					role: "assistant",
					content: [{ type: "text", text }],
					stopReason: "stop",
				} as never).render(140),
			)
				.map((row) => row.replace(/\x1b\]133;[A-C]\x07/gu, ""))
				.slice(1);
		expect(reply("I'll read the upload route and check where share tokens are validated.")).toEqual(
			goldenRows(g, 12, 12),
		);
		const words = [
			"Line 31 skips the session check whenever the request carries a valid share token:",
			"",
			"It came in with **PR #142** so people with a share link can add files without an account.",
			"Nothing limits how often either path is used: the route has no middleware, and there is",
			"no rate limiter anywhere in src/ yet. One leaked link could fill your bucket.",
			"",
			"If you want this fixed, I can turn it into a task, for example:",
			"**limit uploads to 10/min per signed-in user and 5/min per IP for anonymous ones,**",
			"**returning 429 with Retry-After.**",
		].join("\n");
		const rows = reply(words);
		expect(rows[0]).toBe(goldenRows(g, 22, 22)[0]);
		expect(rows.slice(2)).toEqual(goldenRows(g, 31, 37).map((row, index) => (index === 3 ? "" : row)));
	});
});
