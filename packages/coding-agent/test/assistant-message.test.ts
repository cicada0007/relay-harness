import type { AssistantMessage } from "@relay/ai";
import { setKeybindings } from "@relay/tui";
import stripAnsi from "strip-ansi";
import { beforeEach, describe, expect, test } from "vitest";
import { KeybindingsManager } from "../src/core/keybindings.js";
import {
	AssistantMessageComponent,
	NO_ANSWER_LINE,
	thinkingCollapsedSummary,
} from "../src/modes/interactive/components/assistant-message.js";
import { resetDetailsHints } from "../src/modes/interactive/components/keybinding-hints.js";
import { initTheme, theme } from "../src/modes/interactive/theme/theme.js";

// §6: each details hint is said once per session; every test starts a new one.
beforeEach(() => {
	resetDetailsHints();
});

const OSC133_ZONE_START = "\x1b]133;A\x07";
const OSC133_ZONE_END = "\x1b]133;B\x07";
const OSC133_ZONE_FINAL = "\x1b]133;C\x07";

function createAssistantMessage(content: AssistantMessage["content"]): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "openai-responses",
		provider: "openai",
		model: "gpt-4o-mini",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

describe("AssistantMessageComponent", () => {
	test("a reply that ended with only (hidden) thinking says so, never a silent turn", () => {
		initTheme("dark");
		const thinkingOnly = new AssistantMessageComponent(
			createAssistantMessage([
				{ type: "text", text: "" },
				{ type: "thinking", thinking: "<tool_call>ipython<arg_key>code</arg_key>…</tool_call>" },
			]),
		);
		expect(stripAnsi(thinkingOnly.render(80).join("\n"))).toContain(NO_ANSWER_LINE);
		// A reply with words, or one that goes on to a tool call, says nothing extra.
		const answered = new AssistantMessageComponent(createAssistantMessage([{ type: "text", text: "Done." }]));
		expect(stripAnsi(answered.render(80).join("\n"))).not.toContain(NO_ANSWER_LINE);
		const toolTurn = createAssistantMessage([{ type: "toolCall", id: "t1", name: "ipython", arguments: {} }]);
		toolTurn.stopReason = "toolUse";
		expect(stripAnsi(new AssistantMessageComponent(toolTurn).render(80).join("\n"))).not.toContain(NO_ANSWER_LINE);
	});

	test("adds OSC 133 zone markers to assistant messages without tool calls", () => {
		initTheme("dark");

		const component = new AssistantMessageComponent(createAssistantMessage([{ type: "text", text: "hello" }]));
		const lines = component.render(40);

		expect(lines).not.toHaveLength(0);
		expect(lines[0]).toContain(OSC133_ZONE_START);
		expect(lines[lines.length - 1].startsWith(OSC133_ZONE_END + OSC133_ZONE_FINAL)).toBe(true);
	});

	test("ignores null content blocks from malformed provider responses", () => {
		initTheme("dark");

		const malformedContent = [null, { type: "text", text: "hello" }] as unknown as AssistantMessage["content"];
		const component = new AssistantMessageComponent(createAssistantMessage(malformedContent));
		expect(stripAnsi(component.render(40).join("\n"))).toContain("hello");

		const updatedContent = [null, { type: "text", text: "hello again" }] as unknown as AssistantMessage["content"];
		component.updateContent(createAssistantMessage(updatedContent));
		expect(stripAnsi(component.render(40).join("\n"))).toContain("hello again");
	});

	test("does not add OSC 133 zone markers when assistant message contains tool calls", () => {
		initTheme("dark");

		const component = new AssistantMessageComponent(
			createAssistantMessage([
				{ type: "text", text: "calling tool" },
				{ type: "toolCall", id: "tool-1", name: "ipython", arguments: { code: "open('file.txt').read()" } },
			]),
		);
		const rendered = component.render(60).join("\n");

		expect(rendered.includes(OSC133_ZONE_START)).toBe(false);
		expect(rendered.includes(OSC133_ZONE_END)).toBe(false);
		expect(rendered.includes(OSC133_ZONE_FINAL)).toBe(false);
	});

	test("renders an abort status for messages with tool calls", () => {
		initTheme("dark");

		const message = {
			...createAssistantMessage([
				{ type: "toolCall" as const, id: "tool-1", name: "ipython", arguments: { code: "while True: pass" } },
			]),
			stopReason: "aborted" as const,
			errorMessage: "Operation aborted",
		};
		const rendered = stripAnsi(new AssistantMessageComponent(message).render(80).join("\n"));

		expect(rendered).toContain("Operation aborted");
	});

	test("honors initial expansion for multiline assistant errors", () => {
		initTheme("dark");

		const message = {
			...createAssistantMessage([]),
			stopReason: "error" as const,
			errorMessage: [
				"Provider request failed",
				"Traceback (most recent call last):",
				'  File "/tmp/internal.py", line 12, in run',
				"RuntimeError: backend crashed",
			].join("\n"),
		};
		const component = new AssistantMessageComponent(message, "collapsed", undefined, "Thinking...", {
			expanded: true,
		});
		const rendered = stripAnsi(component.render(100).join("\n"));

		expect(rendered).toContain("/tmp/internal.py");
		expect(rendered).not.toContain("Ctrl+O to expand");
	});

	test("renders a provider's raw auth error as one plain sentence with the next step", () => {
		initTheme("dark");

		const message = {
			...createAssistantMessage([]),
			stopReason: "error" as const,
			errorMessage: "401 status code (no body)\n\nType /login to sign in again.",
		};
		const component = new AssistantMessageComponent(message);
		const raw = component.render(120).join("\n");
		const rendered = stripAnsi(raw);

		expect(rendered).toContain("did not accept your sign-in or key. Type /login to sign in again.");
		expect(rendered).not.toContain("401");
		expect(raw).toContain(theme.getFgAnsi("error"));

		const expanded = new AssistantMessageComponent(message, "collapsed", undefined, "Thinking...", {
			expanded: true,
		});
		expect(stripAnsi(expanded.render(120).join("\n"))).toContain("401 status code (no body)");
	});

	test("keeps an error Relay already wrote in plain words, with its next step inline", () => {
		initTheme("dark");

		const message = {
			...createAssistantMessage([]),
			stopReason: "error" as const,
			errorMessage: "The session ended early\n\nType /login to sign in again.",
		};
		const rendered = stripAnsi(new AssistantMessageComponent(message).render(120).join("\n"));
		expect(rendered).toContain("Error: The session ended early · Type /login to sign in again.");
	});

	test("renders collapsed multiline assistant errors as errors", () => {
		initTheme("dark");

		const message = {
			...createAssistantMessage([]),
			stopReason: "error" as const,
			errorMessage: [
				"Provider request failed",
				"Traceback (most recent call last):",
				'  File "/tmp/internal.py", line 12, in run',
				"RuntimeError: backend crashed",
			].join("\n"),
		};
		const component = new AssistantMessageComponent(message);
		const raw = component.render(100).join("\n");
		const rendered = stripAnsi(raw);

		// A traceback is the provider's raw answer: the collapsed line is a sentence, the traceback is one key away.
		expect(rendered).toContain("had a problem answering. Send your message again in a moment.");
		expect(rendered).not.toContain("/tmp/internal.py");
		expect(rendered).toContain("Ctrl+O shows details");
		expect(raw).toContain(theme.getFgAnsi("error"));
	});
});

describe("AssistantMessageComponent streaming identity", () => {
	// updateContent applied incrementally (as during daemon streaming) must render
	// byte-identical to a fresh component built from the final message. Guards the
	// reconcile-instead-of-rebuild optimization.
	function expectIdentity(component: AssistantMessageComponent, message: AssistantMessage, width = 90) {
		const incremental = component.render(width);
		const fresh = new AssistantMessageComponent(message).render(width);
		expect(incremental).toEqual(fresh);
	}

	test("growing text block renders identically", () => {
		initTheme("dark");
		const corpus =
			"## Heading\n\nSome paragraph text that wraps.\n\n- one\n- two\n\n```js\nconst a = 1;\n```\n\nEnd.";
		const component = new AssistantMessageComponent();
		let text = "";
		for (let offset = 0; offset < corpus.length; offset += 5) {
			text += corpus.slice(offset, offset + 5);
			const message = createAssistantMessage([{ type: "text", text }]);
			component.updateContent(message);
			expectIdentity(component, message);
		}
	});

	test("thinking then text then tool call renders identically", () => {
		initTheme("dark");
		const component = new AssistantMessageComponent();
		const steps: AssistantMessage["content"][] = [
			[{ type: "thinking", thinking: "Let me think" }],
			[{ type: "thinking", thinking: "Let me think about this more carefully." }],
			[
				{ type: "thinking", thinking: "Let me think about this more carefully." },
				{ type: "text", text: "Here is" },
			],
			[
				{ type: "thinking", thinking: "Let me think about this more carefully." },
				{ type: "text", text: "Here is the answer with **bold** text." },
			],
			[
				{ type: "thinking", thinking: "Let me think about this more carefully." },
				{ type: "text", text: "Here is the answer with **bold** text." },
				{ type: "toolCall", id: "t1", name: "bash", arguments: { command: "ls" } },
			],
		];
		for (const content of steps) {
			const message = createAssistantMessage(content);
			component.updateContent(message);
			expectIdentity(component, message);
		}
	});

	test("aborted and error stop reasons render identically after streaming", () => {
		initTheme("dark");
		for (const final of [
			{ stopReason: "aborted" as const, errorMessage: undefined },
			{ stopReason: "error" as const, errorMessage: "Provider exploded" },
		]) {
			const component = new AssistantMessageComponent();
			component.updateContent(createAssistantMessage([{ type: "text", text: "Partial out" }]));
			component.render(90);
			const message = {
				...createAssistantMessage([{ type: "text", text: "Partial output" }]),
				...final,
			};
			component.updateContent(message);
			const incremental = component.render(90);
			const fresh = new AssistantMessageComponent(message).render(90);
			expect(incremental).toEqual(fresh);
		}
	});

	test("renders one dim line, the full block, or nothing for the three display modes", () => {
		initTheme("dark");
		setKeybindings(new KeybindingsManager());

		const thinking = [
			"**Weighing options**",
			"",
			"Some detail about the options.",
			"",
			"**Deciding the approach**",
			"",
			"More detail.",
		].join("\n");
		const message = createAssistantMessage([
			{ type: "thinking", thinking },
			{ type: "text", text: "Answer." },
		]);

		const collapsed = stripAnsi(new AssistantMessageComponent(message, "collapsed").render(120).join("\n"));
		expect(collapsed).toContain("Thinking — Weighing options · Ctrl+T shows details");
		expect(collapsed).not.toContain("Some detail");
		expect(collapsed).toContain("Answer.");

		// §6: the key is said once per session; a new session's first row says it.
		resetDetailsHints();
		const expanded = stripAnsi(new AssistantMessageComponent(message, "expanded").render(120).join("\n"));
		expect(expanded).toContain("Thinking... · Ctrl+T hides details");
		expect(expanded).toContain("Some detail about the options.");

		const hidden = stripAnsi(new AssistantMessageComponent(message, "hidden").render(120).join("\n"));
		expect(hidden).not.toContain("Thinking");
		expect(hidden).not.toContain("Weighing options");
		expect(hidden).toContain("Answer.");

		// A whitespace-only trace falls back to the label instead of an empty summary.
		expect(thinkingCollapsedSummary("   \n\t\n", "Thinking")).toBe("Thinking");
	});

	test("collapsed summary takes the first sentence, or the latest line while streaming", () => {
		const thinking = "Let me look at the config first. Then I will check the tests.\nNow reading `settings.json`.";

		expect(thinkingCollapsedSummary(thinking, "Thinking")).toBe("Let me look at the config first");
		expect(thinkingCollapsedSummary(thinking, "Thinking", true)).toBe("Now reading settings.json");
	});

	test("by default the model's thinking is not shown, only its reply (spec tweak 3, 25 Nov 2026)", () => {
		initTheme("dark");
		setKeybindings(new KeybindingsManager());

		const component = new AssistantMessageComponent();
		const thinking = { type: "thinking" as const, thinking: "The user wants me to say hello in exactly five words." };
		component.updateContent(createAssistantMessage([thinking]), true);
		expect(stripAnsi(component.render(120).join("\n")).trim()).toBe("");
		component.updateContent(
			createAssistantMessage([thinking, { type: "text", text: "Hello there, nice to meet you" }]),
		);
		const settled = stripAnsi(component.render(120).join("\n"));
		expect(settled).not.toContain("Thinking");
		expect(settled).not.toContain("five words");
		expect(settled).toContain("● Hello there, nice to meet you");
	});

	test("collapsed streaming row tracks the latest thinking line", () => {
		initTheme("dark");
		setKeybindings(new KeybindingsManager());

		const component = new AssistantMessageComponent(undefined, "collapsed");
		component.updateContent(
			createAssistantMessage([{ type: "thinking", thinking: "First I read the file.\nNow I check the tests." }]),
			true,
		);
		const streaming = stripAnsi(component.render(120).join("\n"));
		expect(streaming).toContain("Thinking — Now I check the tests · Ctrl+T shows details");

		component.updateContent(
			createAssistantMessage([{ type: "thinking", thinking: "First I read the file.\nNow I check the tests." }]),
			false,
		);
		const settled = stripAnsi(component.render(120).join("\n"));
		expect(settled).toContain("Thinking — First I read the file · Ctrl+T shows details");
	});

	test("recap text with delimiters cannot mask structural changes", () => {
		initTheme("dark");
		setKeybindings(new KeybindingsManager());

		// Unescaped, the first recap "X|1:text:1" makes this signature identical
		// to the next structure's (recap "X" plus a real text block), so the
		// rebuild that renders the new text block would be skipped.
		const component = new AssistantMessageComponent(undefined, "collapsed");
		component.updateContent(createAssistantMessage([{ type: "thinking", thinking: "X|1:text:1" }]));
		component.render(120);

		component.updateContent(
			createAssistantMessage([
				{ type: "thinking", thinking: "X" },
				{ type: "text", text: "Visible answer." },
			]),
		);
		const rendered = stripAnsi(component.render(120).join("\n"));

		expect(rendered).toContain("Visible answer.");
	});

	test("collapsed thinking row truncates instead of wrapping on narrow widths", () => {
		initTheme("dark");
		setKeybindings(new KeybindingsManager());

		const thinking = `**${"A deliberately verbose reasoning summary header that keeps going ".repeat(3).trim()}**`;
		const message = createAssistantMessage([{ type: "thinking", thinking }]);
		const lines = new AssistantMessageComponent(message, "collapsed")
			.render(60)
			.map((line) => stripAnsi(line))
			.filter((line) => line.trim().length > 0);

		expect(lines).toHaveLength(1);
		expect(lines[0]).toContain("Thinking —");
		expect(lines[0]).toContain("Ctrl+T shows details");
	});

	test("setThinkingDisplay mid-stream renders identically to a fresh component", () => {
		initTheme("dark");
		const component = new AssistantMessageComponent();
		const content: AssistantMessage["content"] = [
			{ type: "thinking", thinking: "Deep thoughts here." },
			{ type: "text", text: "Visible answer." },
		];
		const message = createAssistantMessage(content);
		component.updateContent(message);
		component.render(90);

		for (const mode of ["expanded", "hidden", "collapsed"] as const) {
			component.setThinkingDisplay(mode);
			// §6: the thinking key's hint belongs to one row a session; each side here is that row.
			resetDetailsHints();
			const switched = component.render(90);
			resetDetailsHints();
			const fresh = new AssistantMessageComponent(message, mode).render(90);
			expect(switched).toEqual(fresh);
		}
	});

	test("width change mid-stream renders identically", () => {
		initTheme("dark");
		const component = new AssistantMessageComponent();
		const corpus = "A paragraph long enough to wrap at narrow widths with **style** and `code`.";
		let text = "";
		const widths = [40, 90, 60];
		for (let offset = 0, i = 0; offset < corpus.length; offset += 8, i++) {
			text += corpus.slice(offset, offset + 8);
			const message = createAssistantMessage([{ type: "text", text }]);
			component.updateContent(message);
			expectIdentity(component, message, widths[i % widths.length]);
		}
	});
});
