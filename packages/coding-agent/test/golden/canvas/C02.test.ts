/**
 * C02 · Asking about the code (140×44). Row 39, the answer line, is drawn by the answer-line part. Rows 10–37 (the
 * question, the reply with its tool lines and the code excerpt) are the chat transcript's own renderers, not yet
 * redrawn to the canvas (see the PR's "not done"); rows 40–43 are the prompt's and the status line's.
 */

import { beforeAll, describe, expect, test } from "vitest";
import { AnswerLine, answerLinePart, familyOf } from "../../../src/modes/interactive/components/answer-line.js";
import { ChatSurface, type ChatSurfaceHost } from "../../../src/modes/interactive/components/chat-surface.js";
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
		expect(familyOf("openrouter").by).toBe("openrouter");
	});
});
