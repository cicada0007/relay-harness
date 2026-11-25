/**
 * What a person sees while a reply is written and right after it, and coming back to a chat that cannot be opened
 * (TUI craft spec §1.6, §3.5, §3.9, product call 2 and tweak 3, 25 Nov 2026).
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage } from "@relay/ai";
import { Container, setKeybindings } from "@relay/tui";
import stripAnsi from "strip-ansi";
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { ENV_AGENT_DIR } from "../src/config.js";
import { KeybindingsManager } from "../src/core/keybindings.js";
import { AgentActivityTracker } from "../src/modes/interactive/agent-activity.js";
import { answerLinePart, type ReplyRow } from "../src/modes/interactive/components/answer-line.js";
import { ChatSurface, type ChatSurfaceHost } from "../src/modes/interactive/components/chat-surface.js";
import { FEATURE_HINTS, FeatureHintDeck } from "../src/modes/interactive/feature-hints.js";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.js";
import { backInWords, cannotOpenWords, setBrokenChatAside } from "../src/modes/interactive/resume-words.js";
import { markShown, shownBefore, takeOnce } from "../src/modes/interactive/shown-once.js";
import { initTheme } from "../src/modes/interactive/theme/theme.js";

let agentDir: string;
const savedAgentDir = process.env[ENV_AGENT_DIR];

beforeAll(() => {
	initTheme("relay");
	setKeybindings(new KeybindingsManager());
});

beforeEach(() => {
	agentDir = mkdtempSync(join(tmpdir(), "relay-reply-ux-"));
	process.env[ENV_AGENT_DIR] = agentDir;
});

afterEach(() => {
	if (savedAgentDir === undefined) delete process.env[ENV_AGENT_DIR];
	else process.env[ENV_AGENT_DIR] = savedAgentDir;
	rmSync(agentDir, { recursive: true, force: true });
	vi.useRealTimers();
});

function assistant(content: AssistantMessage["content"], outputTokens = 0): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "anthropic-messages",
		provider: "anthropic",
		model: "m",
		usage: {
			input: 0,
			output: outputTokens,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: outputTokens,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 0,
	};
}

describe("the busy line: one spinner, 'Working · 1m 06s', no token counts", () => {
	function busy(startedMsAgo: number, thinkingDisplay: "hidden" | "collapsed" | "expanded" = "hidden") {
		const tracker = new AgentActivityTracker();
		const mode = {
			workingStartedAt: Date.now() - startedMsAgo,
			activityTracker: tracker,
			workingMessage: undefined as string | undefined,
			thinkingDisplay,
			thinkingHint: "unread",
			isAgentStreaming: () => true,
		};
		Object.setPrototypeOf(mode, InteractiveMode.prototype);
		const message = () => Reflect.get(InteractiveMode.prototype, "getWorkingLoaderMessage").call(mode) as string;
		return { mode, tracker, message };
	}

	test("elapsed time only after 5 s, and never a token count", () => {
		const early = busy(3_000);
		const reply = assistant([], 850);
		early.tracker.handleEvent({ type: "agent_start" });
		early.tracker.handleEvent({ type: "message_start", message: reply });
		early.tracker.handleEvent({ type: "message_end", message: reply });
		expect(early.tracker.getStatus().tokens).toBe(850);
		expect(early.message()).toBe("Working");
		const later = busy(66_000);
		later.tracker.handleEvent({ type: "message_start", message: reply });
		later.tracker.handleEvent({ type: "message_end", message: reply });
		expect(later.message()).toBe("Working · 1m 06s");
		expect(later.message()).not.toMatch(/tokens|↑|↓/u);
	});

	test("composing a read is 'Working'; composing an edit is 'Writing code'", () => {
		const { tracker, message } = busy(10_000);
		const read = assistant([{ type: "toolCall", id: "c1", name: "read", arguments: {} }]);
		tracker.handleEvent({
			type: "message_update",
			message: read,
			assistantMessageEvent: { type: "toolcall_start", contentIndex: 0, partial: read },
		});
		expect(message()).toBe("Working · 10s");
		const edit = assistant([{ type: "toolCall", id: "c2", name: "edit", arguments: {} }]);
		tracker.handleEvent({
			type: "message_update",
			message: edit,
			assistantMessageEvent: { type: "toolcall_start", contentIndex: 0, partial: edit },
		});
		expect(message()).toBe("Writing code · 10s");
	});

	test("'Thinking' while the hidden thinking streams, with the Ctrl+T hint on this machine's first run only", () => {
		const thinking = assistant([{ type: "thinking", thinking: "hmm" }]);
		const think = (tracker: AgentActivityTracker) =>
			tracker.handleEvent({
				type: "message_update",
				message: thinking,
				assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "hmm", partial: thinking },
			});
		const first = busy(1_000);
		think(first.tracker);
		expect(first.message()).toBe("Thinking · Ctrl+T shows it");
		// Every frame of that run keeps it.
		expect(first.message()).toBe("Thinking · Ctrl+T shows it");
		const next = busy(1_000);
		think(next.tracker);
		expect(next.message()).toBe("Thinking");
		// Shown thinking needs no hint.
		const shown = busy(1_000, "expanded");
		think(shown.tracker);
		expect(shown.message()).toBe("Thinking");
	});
});

describe("hints said once per machine", () => {
	test("takeOnce is true the first time only, and remembered in the agent folder", () => {
		expect(shownBefore("x", agentDir)).toBe(false);
		expect(takeOnce("x", agentDir)).toBe(true);
		expect(takeOnce("x", agentDir)).toBe(false);
		markShown("y", agentDir);
		expect(shownBefore("y", agentDir)).toBe(true);
		expect(readdirSync(agentDir)).toEqual(["shown-hints.json"]);
	});

	test("'You can close the terminal…' is dealt once per machine, never on every run", () => {
		const context = {
			getKeybinding: () => "Left",
			isResidentSession: true,
			shownBefore: (id: string) => shownBefore(id, agentDir),
			markShown: (id: string) => markShown(id, agentDir),
		};
		const deck = new FeatureHintDeck();
		const firstCycle = FEATURE_HINTS.map(() => deck.next(context)?.id);
		expect(firstCycle).toContain("background-running");
		expect(shownBefore("background-running", agentDir)).toBe(true);
		// A later run, a new deck: every other hint again, that one never.
		const later = new FeatureHintDeck();
		const ids = Array.from({ length: FEATURE_HINTS.length * 2 }, () => later.next(context)?.id);
		expect(ids).not.toContain("background-running");
		expect(ids).toContain("side-question");
	});
});

describe("the row under a reply counts lines with git", () => {
	test("a changed tracked file and a new one: '2 files +3 −1'", () => {
		const repo = mkdtempSync(join(tmpdir(), "relay-reply-git-"));
		try {
			const git = (...args: string[]) =>
				execFileSync("git", args, { cwd: repo, stdio: ["ignore", "pipe", "ignore"] }).toString();
			git("init", "-q");
			git("config", "user.email", "t@example.com");
			git("config", "user.name", "t");
			writeFileSync(join(repo, "textutil.py"), "a\nb\n");
			git("add", ".");
			git("commit", "-qm", "init");
			const chat: unknown[] = [];
			const host = {
				appendToChat: (component: unknown) => chat.push(component),
				cwd: () => repo,
				requestRender: () => {},
			} as unknown as ChatSurfaceHost;
			const surface = new ChatSurface();
			surface.attach(host, [answerLinePart({ planPct: () => undefined, testCommand: async () => undefined })]);
			surface.publishAgentEvent({ type: "agent_start" });
			writeFileSync(join(repo, "textutil.py"), "a\nB\nc\n");
			writeFileSync(join(repo, "test_textutil.py"), "def test_a():\n    pass\n");
			surface.publishAgentEvent({ type: "tool_execution_end", toolName: "ipython" });
			surface.publishAgentEvent({ type: "agent_end", messages: [{ role: "assistant", provider: "relay" }] });
			expect(stripAnsi((chat[0] as ReplyRow).render(140)[1] ?? "")).toBe("  2 files +4 −1");
		} finally {
			rmSync(repo, { recursive: true, force: true });
		}
	});
});

describe("coming back to a chat (spec §3.9, product call 2)", () => {
	test("success says where you are and since when", () => {
		const now = Date.parse("2026-11-25T12:00:00Z");
		expect(
			backInWords(
				{ name: "Fix the flaky upload test", firstMessage: "x", modified: new Date(now - 2 * 3_600_000) },
				now,
			),
		).toBe("Back in “Fix the flaky upload test”, from 2h ago.");
		expect(backInWords({ firstMessage: "say hello in five words", modified: new Date(now - 60_000) }, now)).toBe(
			"Back in “say hello in five words”, from 1m ago.",
		);
		expect(backInWords(null, now)).toBe("Back in your chat.");
	});

	function resumingMode(options: { switchFails?: Error; info?: boolean } = {}) {
		const chatContainer = new Container();
		const statuses: string[] = [];
		const fatal = vi.fn();
		const newSession = vi.fn(async () => ({ cancelled: false }));
		const mode = {
			chatContainer,
			ui: { requestRender: vi.fn() },
			stopWorkingLoader: vi.fn(),
			getCurrentCwd: () => "/repo",
			renderCurrentSessionState: vi.fn(async () => {}),
			showStatus: (message: string) => statuses.push(message),
			showWarning: (message: string) => statuses.push(`warning: ${message}`),
			handleFatalRuntimeError: fatal,
			agentConnection: {
				switchSession: vi.fn(async () => {
					if (options.switchFails) throw options.switchFails;
					return { cancelled: false };
				}),
				newSession,
			},
		};
		Object.setPrototypeOf(mode, InteractiveMode.prototype);
		const resume = (path: string) =>
			Reflect.get(InteractiveMode.prototype, "handleResumeSession").call(mode, path) as Promise<{
				cancelled: boolean;
			}>;
		const chatText = () => stripAnsi(chatContainer.render(140).join("\n"));
		return { mode, resume, statuses, fatal, newSession, chatText };
	}

	test("a chat whose file cannot be read: a fresh chat opens, the file is set aside, Relay never quits", async () => {
		const folder = mkdtempSync(join(tmpdir(), "relay-resume-"));
		const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
		try {
			const path = join(folder, "2026-11-20_abc.jsonl");
			writeFileSync(path, "{not json\n\u0000\u0000garbage\n");
			const { resume, fatal, newSession, chatText } = resumingMode({
				switchFails: new SyntaxError("Unexpected token n in JSON at position 1"),
			});
			const result = await resume(path);
			expect(result).toEqual({ cancelled: true });
			expect(newSession).toHaveBeenCalledTimes(1);
			expect(fatal).not.toHaveBeenCalled();
			expect(exit).not.toHaveBeenCalled();
			expect(chatText()).toContain(
				"That chat couldn't be opened. Starting a new one here; the old one is kept, renamed to end in .broken.",
			);
			// The raw error goes to the log, never to the chat.
			expect(chatText()).not.toContain("Unexpected token");
			expect(chatText()).not.toContain("Failed to resume session");
			expect(existsSync(path)).toBe(false);
			expect(existsSync(`${path}.broken`)).toBe(true);
		} finally {
			exit.mockRestore();
			rmSync(folder, { recursive: true, force: true });
		}
	});

	test("a chat that reads fine but fails to open for another reason stays in /resume", async () => {
		const folder = mkdtempSync(join(tmpdir(), "relay-resume-"));
		try {
			const path = join(folder, "2026-11-20_def.jsonl");
			writeFileSync(
				path,
				`${JSON.stringify({ type: "session", version: 3, id: "def", timestamp: "2026-11-20T10:00:00Z", cwd: folder })}\n`,
			);
			const { resume, fatal, newSession, chatText } = resumingMode({ switchFails: new Error("extension blew up") });
			await resume(path);
			expect(newSession).toHaveBeenCalledTimes(1);
			expect(fatal).not.toHaveBeenCalled();
			expect(chatText()).toContain(
				"That chat couldn't be opened. Starting a new one here; the old one stays in /resume.",
			);
			expect(existsSync(path)).toBe(true);
			expect(setBrokenChatAside(path)).toBeUndefined();
		} finally {
			rmSync(folder, { recursive: true, force: true });
		}
	});

	test("only when even a fresh chat cannot be made does Relay stop, as before", async () => {
		const { mode, resume, fatal } = resumingMode({ switchFails: new Error("disk gone") });
		mode.agentConnection.newSession = vi.fn(async () => {
			throw new Error("still gone");
		});
		await resume("/nowhere/x.jsonl");
		expect(fatal).toHaveBeenCalledWith("Failed to resume session", expect.any(Error));
	});

	test("a resumed chat says 'Back in …', never 'Resumed session'", async () => {
		const folder = mkdtempSync(join(tmpdir(), "relay-resume-"));
		try {
			const path = join(folder, "2026-11-20_ghi.jsonl");
			const header = { type: "session", version: 3, id: "ghi", timestamp: "2026-11-20T10:00:00Z", cwd: "/repo" };
			const user = {
				type: "message",
				id: "m1",
				parentId: null,
				timestamp: "2026-11-20T10:00:01Z",
				message: { role: "user", content: "say hello in five words", timestamp: Date.now() - 3 * 3_600_000 },
			};
			writeFileSync(path, `${JSON.stringify(header)}\n${JSON.stringify(user)}\n`);
			const { resume, statuses } = resumingMode();
			await resume(path);
			expect(statuses).toHaveLength(1);
			expect(statuses[0]).toMatch(/^Back in “say hello in five words”, from .+\.$/u);
		} finally {
			rmSync(folder, { recursive: true, force: true });
		}
	});

	test("the words when an extension kept the old chat open", () => {
		expect(cannotOpenWords(undefined, false)).toBe("That chat couldn't be opened.");
	});
});
