import type { AgentMessage } from "@relay/agent-core";
import type { AssistantMessage, ToolResultMessage, Usage } from "@relay/ai";
import { Container, setKeybindings, Text, type TUI } from "@relay/tui";
import stripAnsi from "strip-ansi";
import { beforeAll, describe, expect, test, vi } from "vitest";
import { KeybindingsManager } from "../src/core/keybindings.js";
import type { AgentConnectionSessionContext } from "../src/modes/agent-connection/index.js";
import { AgentActivityTracker } from "../src/modes/interactive/agent-activity.js";
import type { ToolExecutionComponent } from "../src/modes/interactive/components/tool-execution.js";
import { TurnFoldComponent } from "../src/modes/interactive/components/turn-fold.js";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.js";
import { initTheme } from "../src/modes/interactive/theme/theme.js";

const EMPTY_USAGE: Usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

/* The same fake `this` shape 4167 uses to drive renderSessionContext without a
   terminal. This suite exists because the whole fold feature could silently
   never fire and every other test would still pass — folding hides transcript
   content, so "nothing changed" is the failure mode to guard against. */
type FakeThis = Record<string, unknown> & { chatContainer: Container; turnsFolded: boolean };

function createFakeInteractiveModeThis(turnsFolded = true): FakeThis {
	const chatContainer = new Container();
	const pendingTools = new Map<string, ToolExecutionComponent>();
	const pendingToolCreations = new Set<string>();
	const startedToolCalls = new Set<string>();
	const fakeThis = {
		pendingTools,
		ipythonToolComponents: new Map(),
		lateIpythonSentAgentMessages: new Map(),
		pendingToolCreations,
		startedToolCalls,
		resetPendingToolState() {
			pendingTools.clear();
			pendingToolCreations.clear();
			startedToolCalls.clear();
		},
		chatContainer,
		turnsFolded,
		turnFoldStartIndex: undefined,
		agentRunFileChanges: new Map(),
		footer: { invalidate: vi.fn() },
		ui: { requestRender: vi.fn(), isFullscreen: () => true } as unknown as TUI,
		settingsManager: { getShowImages: () => false },
		toolOutputExpanded: false,
		agentMessagesExpanded: false,
		editDiffsExpanded: false,
		isInitialized: true,
		activityTracker: new AgentActivityTracker(),
		updateWorkingLoaderMessage: vi.fn(),
		updateEditorBorderColor: vi.fn(),
		updateConnectionStateFromEvent: vi.fn(),
		getCurrentCwd: () => process.cwd(),
		getRetryAttempt: () => 0,
		preloadToolDefinitions: async () => undefined,
		getCachedToolDefinition: () => undefined,
		registerIpythonToolComponent: vi.fn(),
		orderMessagesForTranscript: (messages: AgentMessage[]) => messages,
		addMessageToChat(message: AgentMessage) {
			chatContainer.addChild(new Text(`${message.role} row`, 0, 0));
		},
	} as unknown as FakeThis;
	Object.setPrototypeOf(fakeThis, InteractiveMode.prototype);
	return fakeThis;
}

function assistantTurn(id: string, text: string, callCount: number, at: number): AssistantMessage {
	const content: AssistantMessage["content"] = text ? [{ type: "text", text }] : [];
	for (let index = 0; index < callCount; index++) {
		content.push({ type: "toolCall", id: `${id}-${index}`, name: "ipython", arguments: { code: "print(1)" } });
	}
	return {
		role: "assistant",
		content,
		api: "test-api",
		provider: "test-provider",
		model: "test-model",
		usage: EMPTY_USAGE,
		stopReason: callCount > 0 ? "toolUse" : "stop",
		timestamp: at,
	};
}

function toolResult(id: string, index: number, at: number): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: `${id}-${index}`,
		toolName: "ipython",
		content: [{ type: "text", text: "ok" }],
		isError: false,
		timestamp: at,
	};
}

function context(messages: AgentMessage[]): AgentConnectionSessionContext {
	return { messages, thinkingLevel: "off", serviceTier: "default", model: null };
}

/** A run: the prompt, two turns that called tools, then the answer. */
function conversation(): AgentMessage[] {
	const start = 1_700_000_000_000;
	return [
		{ role: "user", content: "add rate limiting", timestamp: start } as unknown as AgentMessage,
		assistantTurn("t1", "Mapped the request to files.", 2, start + 1_000),
		toolResult("t1", 0, start + 2_000),
		toolResult("t1", 1, start + 3_000),
		assistantTurn("t2", "Added the limiter.", 1, start + 49_000),
		toolResult("t2", 0, start + 50_000),
		assistantTurn("t3", "Rate limiting is in place.", 0, start + 239_000),
	];
}

async function render(fakeThis: FakeThis, messages: AgentMessage[]): Promise<void> {
	const renderSessionContext = (
		InteractiveMode.prototype as unknown as {
			renderSessionContext: (this: FakeThis, ctx: AgentConnectionSessionContext) => Promise<void>;
		}
	).renderSessionContext;
	await renderSessionContext.call(fakeThis, context(messages));
}

function folds(container: Container): TurnFoldComponent[] {
	return container.children.filter((child): child is TurnFoldComponent => child instanceof TurnFoldComponent);
}

describe("rebuilding a transcript folds the turns that finished", () => {
	beforeAll(() => {
		initTheme("relay");
		setKeybindings(new KeybindingsManager());
	});

	test("folds each completed turn that called tools", async () => {
		const fakeThis = createFakeInteractiveModeThis();
		await render(fakeThis, conversation());

		// Two turns called tools; the third is the answer.
		expect(folds(fakeThis.chatContainer)).toHaveLength(2);
	});

	/* The loop stops when the model stops asking for tools, so the last turn of a
	   run is the reply. Folding it would replace the answer with a summary of
	   itself — the single worst thing this feature could do. */
	test("never folds the turn that carries the answer", async () => {
		const fakeThis = createFakeInteractiveModeThis();
		await render(fakeThis, conversation());
		const rendered = stripAnsi(fakeThis.chatContainer.render(120).join("\n"));

		expect(folds(fakeThis.chatContainer)).toHaveLength(2);
		// The answer's own row is still in the transcript, unwrapped.
		const tail = fakeThis.chatContainer.children.at(-1);
		expect(tail instanceof TurnFoldComponent).toBe(false);
		expect(rendered).toContain("assistant row");
	});

	test("leaves the prompt outside the fold, so every turn keeps its row", async () => {
		const fakeThis = createFakeInteractiveModeThis();
		await render(fakeThis, conversation());
		const rendered = stripAnsi(fakeThis.chatContainer.render(120).join("\n"));

		expect(rendered).toContain("user row");
	});

	test("each fold says what its turn did", async () => {
		const fakeThis = createFakeInteractiveModeThis();
		await render(fakeThis, conversation());
		const rows = folds(fakeThis.chatContainer).map((fold) => stripAnsi(fold.render(120)[0] ?? ""));

		// Their cells only print(1): "Ran Python" says less than the narration, so the narration is the label.
		expect(rows[0]).toContain("Mapped the request to files.");
		expect(rows[0]).toContain("2 calls");
		expect(rows[1]).toContain("Added the limiter.");
		expect(rows[1]).not.toContain("call");
	});

	test("takes the turn's duration from where the next one began", async () => {
		const fakeThis = createFakeInteractiveModeThis();
		await render(fakeThis, conversation());
		const rows = folds(fakeThis.chatContainer).map((fold) => stripAnsi(fold.render(120)[0] ?? ""));

		// t1 ran from +1s to t2's +49s, and t2 from +49s to the answer at +239s.
		expect(rows[0]).toContain("48s");
		expect(rows[1]).toContain("3m 10s");
	});

	test("folded, a turn's tool rows are hidden; unfolded, they come back", async () => {
		const folded = createFakeInteractiveModeThis(true);
		await render(folded, conversation());
		const foldedRows = stripAnsi(folded.chatContainer.render(120).join("\n")).split("\n");

		const open = createFakeInteractiveModeThis(false);
		await render(open, conversation());
		const openRows = stripAnsi(open.chatContainer.render(120).join("\n")).split("\n");

		expect(foldedRows.length).toBeLessThan(openRows.length);
		// The expand key is said once, on the first folded row (TUI craft spec §6).
		const hinted = foldedRows.filter((row) => row.includes("shows details"));
		expect(hinted).toHaveLength(1);
		expect(hinted[0]).toContain("Mapped the request to files.");
	});

	test("a run with no tool calls folds nothing at all", async () => {
		const start = 1_700_000_000_000;
		const fakeThis = createFakeInteractiveModeThis();
		await render(fakeThis, [
			{ role: "user", content: "hello", timestamp: start } as unknown as AgentMessage,
			assistantTurn("only", "Hello back.", 0, start + 1_000),
		]);

		expect(folds(fakeThis.chatContainer)).toHaveLength(0);
	});
});
