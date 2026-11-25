/**
 * C02 · Asking about the code (140×44). Row 39, the answer line, is drawn by the answer-line part. Rows 14–20 are the
 * chat's tool rows (`tool-row.ts`, a kernel cell of one shell command drawn as a tool call), rows 12 and 22–37 the
 * reply's words (`assistant-message.ts`, "● " on the first row). Rows 40–43 are the prompt's and the status line's.
 *
 * Known exception: rows 24–29, the code excerpt. The canvas numbers its lines (28–33) and lights line 31; the reply's
 * code block carries no line numbers, so Relay draws the code four columns in without them.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isGeneratedPath } from "@relay/supervisor";
import { beforeAll, describe, expect, test } from "vitest";
import {
	AnswerLine,
	answerLinePart,
	type CheckLine,
	checkWords,
	familyOf,
} from "../../../src/modes/interactive/components/answer-line.js";
import { AssistantMessageComponent } from "../../../src/modes/interactive/components/assistant-message.js";
import { ChatSurface, type ChatSurfaceHost } from "../../../src/modes/interactive/components/chat-surface.js";
import { IPythonCellComponent } from "../../../src/modes/interactive/components/ipython-cell.js";
import { renderToolRow, toolRowOf } from "../../../src/modes/interactive/components/tool-row.js";
import { initTheme } from "../../../src/modes/interactive/theme/theme.js";
import { golden, goldenRows, plainRows, roleDiffs, rowDiffs } from "./task-in/golden.js";

beforeAll(() => {
	initTheme("relay");
});

describe("C02 · Asking about the code", () => {
	const g = golden("C02");
	const line = () =>
		new AnswerLine({ by: "claude", toolCalls: 4, writes: 0, share: { provider: "claude", pct: 0.3 } })
			.render(140)
			.slice(1);

	test("row 39, the answer line, is the canvas's, word for word and colour", () => {
		expect(rowDiffs(plainRows(line()), goldenRows(g, 39, 39), 39)).toEqual([]);
		expect(roleDiffs(g, 39, 39, line())).toEqual([]);
	});

	test("the part counts the reply's tool calls and writes, and reads the plan share before and after", () => {
		const chat: unknown[] = [];
		const host = { appendToChat: (component: unknown) => chat.push(component) } as unknown as ChatSurfaceHost;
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
		const text = plainRows((chat[0] as AnswerLine).render(140));
		expect(text[1]).toBe(
			"  answered from the repo by claude · 4 tool calls · under 1% of your Claude 5-hour window · nothing was changed",
		);
		surface.publishAgentEvent({ type: "agent_start" });
		surface.publishAgentEvent({ type: "tool_execution_end", toolName: "edit" });
		surface.publishAgentEvent({ type: "agent_end", messages: [{ role: "assistant", provider: "openai-codex" }] });
		expect(plainRows((chat[1] as AnswerLine).render(140))[1]).toBe(
			"  answered from the repo by codex · 1 tool call · under 1% of your ChatGPT 5-hour window · 1 edit made",
		);
		expect(familyOf("anthropic").by).toBe("claude");
	});

	test("an edit through the Python kernel is a changed file, never 'nothing was changed' (20 Nov 2026)", () => {
		// The e2e: "answered from the repo by relay · 8 tool calls · nothing was changed", then "1 file changed | +1 -1".
		const chat: unknown[] = [];
		const host = {
			appendToChat: (component: unknown) => chat.push(component),
			cwd: () => "/repo",
		} as unknown as ChatSurfaceHost;
		const surface = new ChatSurface();
		surface.attach(host, [answerLinePart({ planPct: () => undefined })]);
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
		expect(plainRows((chat[0] as AnswerLine).render(140))[1]).toBe(
			"  answered from the repo by relay · 1 tool call · 1 file changed",
		);
	});

	test("an edit no tool reported is still a changed file, and files a run leaves behind are not (24 Nov 2026)", () => {
		// A customer's chat: GLM-4.7 fixed calc.py with `open("calc.py", "w").write(...)` through ipython, no diff
		// display, and the line said "nothing was changed".
		const chat: unknown[] = [];
		const host = {
			appendToChat: (component: unknown) => chat.push(component),
			cwd: () => "/repo",
		} as unknown as ChatSurfaceHost;
		const surface = new ChatSurface();
		let since: string[] = [];
		surface.attach(host, [
			answerLinePart({
				planPct: () => undefined,
				gitChanges: () => ({ root: "/repo", since: () => since }),
				testCommand: async () => undefined,
			}),
		]);
		surface.publishAgentEvent({ type: "agent_start" });
		for (let call = 0; call < 11; call += 1)
			surface.publishAgentEvent({ type: "tool_execution_end", toolName: "ipython" });
		since = ["calc.py"];
		surface.publishAgentEvent({ type: "agent_end", messages: [{ role: "assistant", provider: "relay" }] });
		expect(plainRows((chat[0] as AnswerLine).render(140))[1]).toBe(
			"  answered from the repo by relay · 11 tool calls · 1 file changed",
		);

		// A reply that only answered, with no tool calls, changed nothing whatever the worktree holds.
		surface.publishAgentEvent({ type: "agent_start" });
		surface.publishAgentEvent({ type: "agent_end", messages: [{ role: "assistant", provider: "relay" }] });
		expect(plainRows((chat[1] as AnswerLine).render(140))[1]).toBe("  answered by relay · nothing was changed");

		expect(isGeneratedPath("__pycache__/calc.cpython-310.pyc")).toBe(true);
		expect(isGeneratedPath("pkg/sub/__pycache__/x.pyc")).toBe(true);
		expect(isGeneratedPath(".pytest_cache/v/cache/nodeids")).toBe(true);
		expect(isGeneratedPath("calc.py")).toBe(false);
		expect(isGeneratedPath("docs/pycache-notes.md")).toBe(false);
	});

	test("after a reply that changed files, Relay runs the repository's tests and says what it saw (24 Nov 2026)", async () => {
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
		const surface = new ChatSurface();
		surface.attach(host, [
			answerLinePart({
				planPct: () => undefined,
				gitChanges: () => ({ root: "/repo", since: () => ["calc.py"] }),
				testCommand: async () => "python3 -m pytest",
				runCheck: async (command, root) => {
					ran.push(`${command} in ${root}`);
					return { command, exitCode: 1, timedOut: false, durationMs: 20, output };
				},
			}),
		]);
		surface.publishAgentEvent({ type: "agent_start" });
		surface.publishAgentEvent({ type: "tool_execution_end", toolName: "ipython" });
		surface.publishAgentEvent({ type: "agent_end", messages: [{ role: "assistant", provider: "relay" }] });
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(ran).toEqual(["python3 -m pytest in /repo"]);
		expect(plainRows((chat[1] as CheckLine).render(160))[0]).toBe(
			"  ✗ Relay ran `python3 -m pytest`: 2 failed, 2 passed · test_text.py::test_punctuation, test_text.py::test_spaces",
		);

		expect(
			checkWords("python3 -m pytest", {
				command: "",
				exitCode: 0,
				timedOut: false,
				durationMs: 1,
				output: "4 passed in 0.01s",
			}).text,
		).toBe("✓ Relay ran `python3 -m pytest`: 4 passed");
		expect(
			checkWords("python3 -m unittest", {
				command: "",
				exitCode: 0,
				timedOut: false,
				durationMs: 1,
				output: "Ran 0 tests in 0.000s\n\nOK\n",
			}).text,
		).toBe("Relay ran `python3 -m unittest`: it ran no tests");
		expect(checkWords("npm test", undefined, true).text).toBe("Relay stopped `npm test`: a new message came first");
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
					gitChanges: () => ({ root, since: () => ["textutil.py"] }),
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
			expect(plainRows((chat[1] as CheckLine).render(160))[0]).toBe("  ✓ Relay ran `python3 -m pytest`: 4 passed");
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
		expect(chat).toHaveLength(2);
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
			"● Bash git log -L 28,34:src/api/upload.ts --oneline",
			"  └  9f1c2ab feat(share): allow uploads through a share link (#142)",
			"     … +2 lines · ctrl+o full transcript",
		]);
		const piped = new IPythonCellComponent({
			code: "%%bash\ngit log | head",
			details: { status: "ok", stdout: "x" },
		});
		expect(plainRows(piped.render(140))[0]).not.toContain("● Bash");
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
