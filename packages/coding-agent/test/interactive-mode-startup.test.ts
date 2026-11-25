import { Container, setKeybindings } from "@relay/tui";
import stripAnsi from "strip-ansi";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { KeybindingsManager } from "../src/core/keybindings.js";
import {
	BrandSplashHeader,
	getRandomStartHint,
	InteractiveMode,
	START_HINTS,
} from "../src/modes/interactive/interactive-mode.js";
import type { PromptStashState } from "../src/modes/interactive/prompt-stash-state.js";
import { getMarkdownTheme, initTheme } from "../src/modes/interactive/theme/theme.js";

describe("InteractiveMode startup hints", () => {
	beforeAll(() => {
		initTheme("dark");
	});

	beforeEach(() => {
		setKeybindings(new KeybindingsManager());
	});

	function createMode(messageCount = 0, returnToAgentsView = false, getEditorText = () => "") {
		const mode = {
			options: { returnToAgentsView },
			editor: { getText: getEditorText },
			connectionState: {
				model: { name: "test-model", reasoning: true },
				thinkingLevel: "high",
				messageCount,
				isStreaming: false,
			},
			budgetOnPlan: () => false,
			// The chat's own provider is connected with a key; Relay's models are off unless a test turns them on.
			modelRegistry: {
				hasConfiguredAuth: () => true,
				getRelayModelsState: () => ({ on: false, why: "off in this test" }),
				authStorage: { get: () => ({ type: "api_key" }) },
			},
			relayModelsOnRead: { at: Number.MAX_SAFE_INTEGER, on: false },
			// The credits as this machine last read them; none unless a test sets some.
			statusCreditsBalance: (): number | undefined => undefined,
			sessionCostUsd: undefined as number | undefined,
			creditsPeak: 0,
		};
		Object.setPrototypeOf(mode, InteractiveMode.prototype);
		return mode;
	}

	it("renders the carabiner mark beside a two-line meta block", () => {
		const header = new BrandSplashHeader(
			"0.0.0",
			() => "test-model",
			() => "/tmp/project",
			undefined,
			{
				topPadding: true,
				getHideStartHint: () => true,
			},
		);

		const lines = header.render(120);
		const output = stripAnsi(lines.join("\n"));

		expect(lines[0]).toBe("");
		expect(output).toContain("▄▄██████████████████████▄▄");
		expect(output).toContain("Relay v0.0.0");
		expect(output).toContain("test-model · /tmp/project");
		// The editor placeholder is the only "Try ..." hint.
		expect(output).not.toContain("Try ");
		expect(output).not.toContain("type to search sessions");
		expect(output).not.toContain("version");
		expect(output).not.toContain("cwd");

		const unpadded = new BrandSplashHeader(
			"0.0.0",
			() => "test-model",
			() => "/tmp/project",
		);
		expect(unpadded.render(120)[0]).not.toBe("");
	});

	it("drops the meta block on narrow terminals and keeps the mark", () => {
		const header = new BrandSplashHeader(
			"0.0.0",
			() => "test-model",
			() => "/tmp/project",
		);

		const output = stripAnsi(header.render(40).join("\n"));

		expect(output).toContain("▄▄██████████████████████▄▄");
		expect(output).not.toContain("Relay v0.0.0");
		expect(output).not.toContain("test-model");
	});

	it("renders extra metadata and the default hint as additional lines", () => {
		const header = new BrandSplashHeader(
			"0.0.0",
			() => "test-model",
			() => "/tmp/project",
			undefined,
			{
				getExtraMetadata: () => [{ label: "agents", value: "3 running" }],
			},
		);

		const output = stripAnsi(header.render(120).join("\n"));

		expect(output).toContain("agents 3 running");
		expect(output).toContain("type to search sessions");
	});

	it("randomly selects from five concise filepath prompts", () => {
		expect(START_HINTS).toHaveLength(5);
		expect(new Set(START_HINTS).size).toBe(5);

		for (const [index, hint] of START_HINTS.entries()) {
			expect(getRandomStartHint(() => index / START_HINTS.length)).toBe(hint);
			expect(hint).toMatch(/^Try ".*@<filepath>.*"$/);
		}
	});

	it("T00 and tui-craft-spec §6: the line above the status line names no model, shortcuts or money", () => {
		const mode = createMode();
		const label = () => stripAnsi(Reflect.get(InteractiveMode.prototype, "getTrayLocationLabel").call(mode));

		expect(label()).toBe("");
		// One fact, one place: the money is the status line's, never "cap $25 a task" or "limit $5 a task" above it.
		mode.budgetOnPlan = () => true;
		expect(label()).toBe("");
		// Where a helper agent sits, in plain words, never "depth 2".
		Object.assign(mode.options, { sessionDepth: 2 });
		expect(label()).toBe("a helper, 2 levels down");
		Object.assign(mode.options, { sessionDepth: 1 });
		expect(label()).toBe("a helper agent");
	});

	describe("the status line's money (tui-craft-spec §1.7, §6; 25 Nov 2026)", () => {
		const money = (mode: object, views?: unknown[]) =>
			stripAnsi(Reflect.get(InteractiveMode.prototype, "statusMoney").call(mode, views) ?? "");
		const moneyMode = (mode: object) => Reflect.get(InteractiveMode.prototype, "statusMoneyMode").call(mode);
		const running = (usd: number, limitUsd: number) => ({ state: "running", relaySpend: { usd, limitUsd } });

		it("on Relay's models: idle, the credits; while a task runs, its spend against its limit, then the credits", () => {
			const mode = createMode();
			Object.assign(mode.connectionState, { model: { name: "Relay small", id: "small", provider: "relay" } });
			mode.statusCreditsBalance = () => 9.55;
			expect(money(mode)).toBe("$9.55 credits");
			expect(money(mode, [running(1.8, 5)])).toBe("$1.80 of $5 this task · $9.55 credits");
			// No limit is said as such, never "no limit a task".
			expect(money(mode, [running(1.8, 10_000)])).toBe("$1.80 this task, no limit · $9.55 credits");
			// Credits not read yet: the task's half alone, and nothing at all when idle.
			mode.statusCreditsBalance = () => undefined;
			expect(money(mode, [running(1.8, 5)])).toBe("$1.80 of $5 this task");
			expect(money(mode)).toBe("");
		});

		it("on a key: what the chat cost at list price, and never a credits figure beside it", () => {
			const mode = createMode();
			Object.assign(mode.connectionState, { model: { name: "Sonnet", id: "sonnet", provider: "anthropic" } });
			mode.statusCreditsBalance = () => 27.4;
			expect(money(mode)).toBe("");
			mode.sessionCostUsd = 0.42;
			expect(money(mode)).toBe("$0.42 at list price");
			expect(money(mode, [running(1.8, 5)])).toBe("$0.42 at list price");
		});

		it("on a Claude or ChatGPT plan: nothing in dollars; the plan meter is the phrase", () => {
			const mode = createMode();
			Object.assign(mode.connectionState, { model: { name: "Opus", id: "opus", provider: "claude-plan" } });
			mode.statusCreditsBalance = () => 9.55;
			mode.sessionCostUsd = 0.42;
			expect(moneyMode(mode)).toBe("plan");
			expect(money(mode)).toBe("");
		});

		it("says nothing before the model is known, and never flips between plan and credit words while loading", () => {
			const mode = createMode();
			mode.statusCreditsBalance = () => 9.55;
			mode.sessionCostUsd = 0.42;
			// 25 Nov 2026: with no model yet the line said "cap $25 a task", then "limit $5 a task" once it loaded.
			Object.assign(mode.connectionState, { model: undefined });
			mode.modelRegistry.getRelayModelsState = () => ({ on: true }) as never;
			expect(money(mode)).toBe("");
			mode.modelRegistry.getRelayModelsState = () => ({ on: false, why: "off in this test" });
			expect(money(mode)).toBe("");
			// The model loads: a provider of the person's own, not connected, with Relay's models on (read from the files, as
			// a window whose registry was read before the first run signed in does): the credits.
			Object.assign(mode.connectionState, { model: { name: "Sonnet", id: "sonnet", provider: "anthropic" } });
			mode.modelRegistry.hasConfiguredAuth = () => false;
			mode.relayModelsOnRead = { at: Number.MAX_SAFE_INTEGER, on: true };
			expect(money(mode)).toBe("$9.55 credits");
			// What was decided for this model holds while the rest settles: a later read of Relay's models does not turn it
			// into another phrase.
			mode.relayModelsOnRead = { at: Number.MAX_SAFE_INTEGER, on: false };
			mode.modelRegistry.getRelayModelsState = () => ({ on: false, why: "off in this test" });
			expect(money(mode)).toBe("$9.55 credits");
			// The chat's AI itself changing is no flip: a key connected for it, or another model, is decided afresh.
			mode.modelRegistry.hasConfiguredAuth = () => true;
			expect(money(mode)).toBe("$0.42 at list price");
			Object.assign(mode.connectionState, { model: { name: "Relay small", id: "small", provider: "relay" } });
			expect(money(mode)).toBe("$9.55 credits");
		});
	});

	it("keeps fresh-chat guidance hidden when a mid-turn snapshot still has no committed messages", () => {
		const mode = createMode();
		const patchConnectionState = (patch: Record<string, unknown>) => Object.assign(mode.connectionState, patch);
		Object.assign(mode, {
			patchConnectionState,
			builtInHeader: { invalidate: vi.fn() },
			subagentSummaryLine: { invalidate: vi.fn() },
		});
		const updateConnectionStateFromEvent = Reflect.get(
			InteractiveMode.prototype,
			"updateConnectionStateFromEvent",
		) as (event: unknown) => void;
		const getLabel = () => stripAnsi(Reflect.get(InteractiveMode.prototype, "getTrayLocationLabel").call(mode));
		const message = { role: "user", content: "hello", timestamp: 1 };

		updateConnectionStateFromEvent.call(mode, { type: "agent_start" });
		updateConnectionStateFromEvent.call(mode, { type: "message_start", message });
		Object.assign(mode.connectionState, { messageCount: 0, isStreaming: true });

		expect(getLabel()).not.toContain("for shortcuts");

		updateConnectionStateFromEvent.call(mode, { type: "message_end", message });
		updateConnectionStateFromEvent.call(mode, { type: "agent_end", messages: [message] });
		expect(getLabel()).not.toContain("for shortcuts");
	});

	it("routes session-view requests through the existing agents-view return path", async () => {
		const returnToAgentsView = vi.fn(async () => {});
		const mode = Object.assign(createMode(0, true), { returnToAgentsView });

		await Reflect.get(InteractiveMode.prototype, "requestAgentsView").call(mode);

		expect(returnToAgentsView).toHaveBeenCalledOnce();
	});

	it("no longer blocks the agents-view handoff on a draft", async () => {
		const returnToAgentsView = vi.fn(async () => {});
		const showStatus = vi.fn();
		const mode = Object.assign(
			createMode(0, true, () => "draft prompt"),
			{ returnToAgentsView, showStatus },
		);

		await Reflect.get(InteractiveMode.prototype, "requestAgentsView").call(mode);

		expect(returnToAgentsView).toHaveBeenCalledOnce();
		expect(showStatus).not.toHaveBeenCalled();
	});

	it("no longer blocks the scoped agents-view handoff on a draft", async () => {
		const returnToAgentsView = vi.fn(async () => {});
		const showStatus = vi.fn();
		const mode = Object.assign(
			createMode(0, true, () => "scoped draft"),
			{ returnToAgentsView, showStatus },
		);

		await Reflect.get(InteractiveMode.prototype, "openScopedAgentsView").call(mode);

		expect(returnToAgentsView).toHaveBeenCalledWith("scoped_agents_view");
		expect(showStatus).not.toHaveBeenCalled();
	});

	it("stashes the draft once per agents-view handoff even when re-requested mid-teardown", async () => {
		const promptStashState: PromptStashState = {};
		let resolveDispose!: () => void;
		const disposePromise = new Promise<void>((resolve) => {
			resolveDispose = resolve;
		});
		const mode = Object.assign(
			createMode(0, true, () => "draft prompt"),
			{
				promptStashState,
				pastedImages: new Map(),
				isShuttingDown: false,
				agentsViewRequest: undefined,
				unregisterSignalHandlers: vi.fn(),
				teardownSessionUi: vi.fn(async () => {}),
				agentConnection: { dispose: vi.fn(() => disposePromise) },
			},
		);
		const returnToAgentsView = Reflect.get(InteractiveMode.prototype, "returnToAgentsView");

		const firstHandoff = returnToAgentsView.call(mode);
		await returnToAgentsView.call(mode);

		expect(promptStashState.stash).toMatchObject({ text: "draft prompt", restoreOnOpen: true });
		expect(promptStashState.queuedStashes).toBeUndefined();
		resolveDispose();
		await firstHandoff;
	});

	it("opens the shared session view on back navigation for process-local chats", async () => {
		const requestAgentsView = vi.fn(async () => {});
		const returnToAgentsView = vi.fn(async () => {});
		const mode = Object.assign(createMode(0, false), { requestAgentsView, returnToAgentsView });

		const handled = Reflect.get(InteractiveMode.prototype, "handleAgentsBack").call(mode) as boolean;

		expect(handled).toBe(true);
		expect(requestAgentsView).toHaveBeenCalledOnce();
		expect(returnToAgentsView).not.toHaveBeenCalled();
	});

	it("returns to the daemon agents view on back navigation for daemon chats", async () => {
		const requestAgentsView = vi.fn(async () => {});
		const returnToAgentsView = vi.fn(async () => {});
		const mode = Object.assign(createMode(0, true), { requestAgentsView, returnToAgentsView });

		const handled = Reflect.get(InteractiveMode.prototype, "handleAgentsBack").call(mode) as boolean;

		expect(handled).toBe(true);
		expect(returnToAgentsView).toHaveBeenCalledOnce();
		expect(requestAgentsView).not.toHaveBeenCalled();
	});

	it("leaves back navigation to the editor while a draft exists", async () => {
		const requestAgentsView = vi.fn(async () => {});
		const mode = Object.assign(
			createMode(0, false, () => "draft prompt"),
			{ requestAgentsView },
		);

		const handled = Reflect.get(InteractiveMode.prototype, "handleAgentsBack").call(mode) as boolean;

		expect(handled).toBe(false);
		expect(requestAgentsView).not.toHaveBeenCalled();
	});

	it("explains that the agents view needs the daemon for non-daemon chats", async () => {
		const showStatus = vi.fn();
		const shutdown = vi.fn(async () => {});
		const mode = Object.assign(createMode(0, false), {
			returnToAgentsView: vi.fn(async () => {}),
			showStatus,
			shutdown,
		});

		await Reflect.get(InteractiveMode.prototype, "requestAgentsView").call(mode);

		expect(showStatus).toHaveBeenCalledWith(expect.stringContaining("needs the daemon"));
		expect(shutdown).not.toHaveBeenCalled();
	});

	it("T00: the way back to the agents view still works but the tray does not spell it", () => {
		let editorText = "";
		const mode = createMode(0, true, () => editorText);
		const getLabel = () => Reflect.get(InteractiveMode.prototype, "getTrayLocationLabel").call(mode);

		expect(stripAnsi(getLabel())).toBe("");

		editorText = "draft prompt";
		expect(stripAnsi(getLabel())).toBe("");
	});

	it("T00: no shortcuts hint in the tray, typed or not, new chat or not (the status line ends in ? keys)", () => {
		let editorText = "";
		const mode = createMode(0, false, () => editorText);
		const getLabel = () => Reflect.get(InteractiveMode.prototype, "getTrayLocationLabel").call(mode);

		expect(stripAnsi(getLabel())).toBe("");
		editorText = "draft prompt";
		expect(stripAnsi(getLabel())).toBe("");
		expect(stripAnsi(Reflect.get(InteractiveMode.prototype, "getTrayLocationLabel").call(createMode(1)))).toBe("");
	});

	it("keeps the question-mark shortcut guide compact", () => {
		const guide = Reflect.get(InteractiveMode.prototype, "getShortcutGuide").call(createMode());

		expect(guide).toContain("`!` shell mode · `/` commands · `@` file paths");
		expect(guide).toContain("stash prompt");
		expect(guide).toContain("`/hotkeys` full reference");
		expect(guide).not.toContain("Ctrl+Z");
		expect(guide).not.toContain("suspend");
		expect(guide).not.toContain("**Navigation**");
		expect(guide).not.toContain("**Extensions**");
	});

	it("renders question-mark shortcut help ephemerally without appending to chat history", () => {
		const shortcutGuideContainer = new Container();
		const chatContainer = new Container();
		const mode = Object.assign(createMode(), {
			shortcutGuideContainer,
			chatContainer,
			ui: { requestRender: vi.fn() },
			getMarkdownThemeWithSettings: () => getMarkdownTheme(),
		});

		Reflect.get(InteractiveMode.prototype, "showShortcutGuide").call(mode);
		Reflect.get(InteractiveMode.prototype, "showShortcutGuide").call(mode);

		expect(chatContainer.children).toHaveLength(0);
		expect(shortcutGuideContainer.children).toHaveLength(2);

		Reflect.get(InteractiveMode.prototype, "clearShortcutGuide").call(mode);

		expect(shortcutGuideContainer.children).toHaveLength(0);
	});

	it("keeps /hotkeys comprehensive without Ctrl+Z", () => {
		const guide = Reflect.get(InteractiveMode.prototype, "getHotkeysGuide").call(createMode());

		expect(guide).toContain("**Navigation**");
		expect(guide).toContain("**Editing**");
		expect(guide).toContain("**Fullscreen mode (`/fullscreen`)**");
		expect(guide).toContain("Queue follow-up message");
		expect(guide).not.toContain("Ctrl+Z");
		expect(guide).not.toContain("Suspend to background");
	});

	it("renders /hotkeys in chat history instead of the temporary guide", () => {
		const shortcutGuideContainer = new Container();
		const chatContainer = new Container();
		const mode = Object.assign(createMode(), {
			shortcutGuideContainer,
			chatContainer,
			ui: { requestRender: vi.fn() },
			getMarkdownThemeWithSettings: () => getMarkdownTheme(),
		});

		Reflect.get(InteractiveMode.prototype, "handleHotkeysCommand").call(mode);

		expect(chatContainer.children).toHaveLength(2);
		expect(shortcutGuideContainer.children).toHaveLength(0);
	});
});
