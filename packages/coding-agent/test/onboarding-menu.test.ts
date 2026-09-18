import { setKeybindings, type TUI } from "@relay/tui";
import stripAnsi from "strip-ansi";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { VERSION } from "../src/config.js";
import { KeybindingsManager } from "../src/core/keybindings.js";
import type { AuthSelectorProvider } from "../src/modes/interactive/components/oauth-selector.js";
import { OnboardingMenuComponent } from "../src/modes/interactive/components/onboarding-menu.js";
import type { OnboardingStep } from "../src/modes/interactive/onboarding-steps.js";
import { initTheme } from "../src/modes/interactive/theme/theme.js";
import { createHarness, type Harness } from "./suite/harness.js";

function createFakeTui(): TUI {
	return { requestRender: () => {} } as unknown as TUI;
}

describe("OnboardingMenuComponent", () => {
	const harnesses: Harness[] = [];

	async function createMenu(
		options: {
			initialStep?: OnboardingStep;
			requestRender?: () => void;
			onCancel?: () => void;
			onLeave?: () => void;
			onBack?: () => void;
			onSelectProvider?: (provider: AuthSelectorProvider) => void;
			onApiKey?: () => void;
			onSkip?: () => void;
			onSpendCap?: (answer: string) => void;
			onReadyChoice?: (choice: "Start coding" | "Change model") => void;
			getRows?: () => number;
			connectOptions?: AuthSelectorProvider[];
		} = {},
	): Promise<OnboardingMenuComponent> {
		const harness = await createHarness({
			models: [
				{ id: "faux-1", name: "Faux One", reasoning: true },
				{ id: "faux-2", name: "Faux Two", reasoning: false },
			],
		});
		harnesses.push(harness);
		const primary = harness.getModel("faux-1")!;
		const secondary = harness.getModel("faux-2")!;
		return new OnboardingMenuComponent({
			tui: createFakeTui(),
			authStorage: harness.session.modelRegistry.authStorage,
			modelRegistry: harness.session.modelRegistry,
			connectOptions: options.connectOptions ?? [{ id: "anthropic", name: "Anthropic", authType: "oauth" }],
			allProviderOptions: [
				{ id: "anthropic", name: "Anthropic", authType: "oauth" },
				{ id: "cerebras", name: "Cerebras", authType: "api_key" },
			],
			recommendedModels: [primary],
			allAvailableModels: [primary, secondary],
			configuredProviders: new Set([primary.provider]),
			currentModel: primary,
			readySummary: { rows: [{ label: "model", value: "Faux One" }] },
			initialStep: options.initialStep ?? "connect",
			getRows: options.getRows,
			requestRender: options.requestRender ?? (() => {}),
			onSelectProvider: options.onSelectProvider ?? (() => {}),
			onApiKey: options.onApiKey ?? (() => {}),
			onSkip: options.onSkip ?? (() => {}),
			onSelectModel: () => {},
			onSpendCap: options.onSpendCap ?? (() => {}),
			onReadyChoice: options.onReadyChoice ?? (() => {}),
			onBack: options.onBack ?? (() => {}),
			onCancel: options.onCancel ?? (() => {}),
			onLeave: options.onLeave ?? (() => {}),
		});
	}

	beforeAll(() => {
		initTheme("dark");
	});

	beforeEach(() => {
		setKeybindings(new KeybindingsManager());
	});

	afterEach(() => {
		initTheme("dark");
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	it("opens on a short list of providers rather than the whole catalogue", async () => {
		const menu = await createMenu();
		const output = stripAnsi(menu.render(120).join("\n"));
		expect(output).toContain(`Welcome to Relay v${VERSION}`);
		expect(output).toContain("Anthropic");
		expect(output).not.toContain("Cerebras");
	});

	/* PROV-07 item 1 and PROV-08: the first screen welcomes with the version, says Relay never bills for models, and
	   no longer claims "paste an API key" is how it starts: a subscription sign-in comes first, the key is a row. */
	it("welcomes with the version and says Relay never bills for models", async () => {
		const menu = await createMenu();
		const flat = stripAnsi(menu.render(120).join("\n")).replace(/\s+/g, " ");
		expect(flat).toContain(`Welcome to Relay v${VERSION}`);
		expect(flat).toContain(
			"Sign in to a model provider to get started. Relay never bills for models; this uses your own account.",
		);
		expect(flat).not.toContain("paste an API key");
	});

	it("shows where the user is and what is still ahead", async () => {
		const menu = await createMenu();
		const output = stripAnsi(menu.render(120).join("\n"));
		expect(output).toContain("▶ 01 sign in");
		expect(output).toContain("· 02 model");
		expect(output).toContain("· 03 spend cap");
		expect(output).toContain("· 04 ready");
		// No Relay account step: the terminal's first run is the model, its cap and the last screen (D-24).
		const stepBar = output.split("\n").find((line) => line.includes("01 sign in")) ?? "";
		expect(stepBar).not.toContain("account");
	});

	it("marks a finished step as done, so progress is visible", async () => {
		const menu = await createMenu();
		menu.markStepComplete("connect");
		menu.setActiveStep("choose");
		const output = stripAnsi(menu.render(120).join("\n"));
		expect(output).toContain("✓ 01 sign in");
		expect(output).toContain("▶ 02 model");
	});

	it("shows the steps before a resumed one as done", async () => {
		const menu = await createMenu({ initialStep: "cap" });
		const output = stripAnsi(menu.render(120).join("\n"));
		expect(output).toContain("✓ 01 sign in");
		expect(output).toContain("✓ 02 model");
		expect(output).toContain("▶ 03 spend cap");
		expect(output).toContain("· 04 ready");
	});

	/* PROV-07 item 2 and PROV-08 item 8: after the subscriptions, the API-key row, then Skip. The list opens on the
	   first sign-in, never on the key; the key row leads to its own callback (the masked key entry), Skip to its own. */
	it("lists the API-key row after every sign-in and Skip at the end, and never opens on the key", async () => {
		const onSelectProvider = vi.fn();
		const onApiKey = vi.fn();
		const onSkip = vi.fn();
		const menu = await createMenu({ onSelectProvider, onApiKey, onSkip });
		const lines = stripAnsi(menu.render(120).join("\n")).split("\n");
		const row = (text: string) => lines.findIndex((line) => line.trim().startsWith(text));
		expect(row("Anthropic")).toBeGreaterThan(-1);
		expect(row("API key")).toBeGreaterThan(row("Anthropic"));
		expect(lines[row("API key") + 1]).toContain("bills your platform account");
		expect(row("Skip")).toBeGreaterThan(row("API key"));
		expect(lines[row("Skip") + 1]).toContain("I will sign in later with /login");

		menu.handleInput("\r");
		expect(onSelectProvider).toHaveBeenCalledWith(expect.objectContaining({ id: "anthropic" }));
		expect(onApiKey).not.toHaveBeenCalled();

		menu.handleInput("\x1b[B");
		menu.handleInput("\r");
		expect(onApiKey).toHaveBeenCalledTimes(1);

		menu.handleInput("\x1b[B");
		menu.handleInput("\r");
		expect(onSkip).toHaveBeenCalledTimes(1);
	});

	it("keeps Skip on the full list too, where each provider has its own key row", async () => {
		const onSkip = vi.fn();
		const menu = await createMenu({ onSkip });
		menu.handleInput("\t");
		const output = stripAnsi(menu.render(120).join("\n"));
		expect(output).toContain("Skip");
		expect(output).not.toMatch(/^\s*API key\s*$/m);
	});

	it("reads Esc as not now and the interrupt key as leaving part-way", async () => {
		const onCancel = vi.fn();
		const onLeave = vi.fn();
		const menu = await createMenu({ onCancel, onLeave });
		menu.handleInput("\x03");
		expect(onLeave).toHaveBeenCalledTimes(1);
		expect(onCancel).not.toHaveBeenCalled();
		menu.handleInput("\x1b");
		expect(onCancel).toHaveBeenCalledTimes(1);
	});

	/* PROV-07 item 7: one line, a default, Enter accepts. */
	it("asks the spend cap in one line with the default Enter accepts, once the default is known", async () => {
		const onSpendCap = vi.fn();
		const onBack = vi.fn();
		const menu = await createMenu({ initialStep: "cap", onSpendCap, onBack });
		expect(stripAnsi(menu.render(120).join("\n"))).toContain("Reading the spend caps already set");
		menu.handleInput("\r");
		expect(onSpendCap).not.toHaveBeenCalled();

		menu.setSpendCapProposal({ perTaskUsd: 25, perDayUsd: 100 });
		const flat = stripAnsi(menu.render(120).join("\n")).replace(/\s+/g, " ");
		expect(flat).toContain("Spend cap: $25 per task, $100 per day on your provider account.");
		expect(flat).toContain("Enter to accept, or type new values");
		menu.handleInput("\r");
		expect(onSpendCap).toHaveBeenLastCalledWith("");

		menu.handleInput("1");
		menu.handleInput("0");
		// Left moves the cursor while there is text before it, rather than leaving the step.
		menu.handleInput("\x1b[D");
		expect(onBack).not.toHaveBeenCalled();
		menu.handleInput("\r");
		expect(onSpendCap).toHaveBeenLastCalledWith("10");

		menu.showSpendCapProblem("The per-task cap of $50 is above the daily cap of $20.");
		expect(stripAnsi(menu.render(120).join("\n"))).toContain(
			"The per-task cap of $50 is above the daily cap of $20.",
		);
	});

	it("swaps the body when the step changes and repaints", async () => {
		const requestRender = vi.fn();
		const menu = await createMenu({ requestRender });
		menu.setActiveStep("choose");
		expect(menu.getActiveStep()).toBe("choose");
		expect(stripAnsi(menu.render(120).join("\n"))).toContain("faux-1");
		expect(requestRender).toHaveBeenCalled();
	});

	it("keeps focus with whichever step is showing", async () => {
		const menu = await createMenu();
		menu.focused = true;
		menu.setActiveStep("ready");
		expect(menu.focused).toBe(true);
		expect(stripAnsi(menu.render(120).join("\n"))).toContain("Relay is ready");
	});

	it("widens to every provider on Tab, and back again", async () => {
		const menu = await createMenu();
		menu.handleInput("\t");
		let output = stripAnsi(menu.render(120).join("\n"));
		expect(output).toContain("All providers");
		expect(output).toContain("Cerebras");

		menu.handleInput("\t");
		output = stripAnsi(menu.render(120).join("\n"));
		expect(output).toContain(`Welcome to Relay v${VERSION}`);
		expect(output).not.toContain("Cerebras");
	});

	it("widens the model step from the recommended few to everything available", async () => {
		const menu = await createMenu({ initialStep: "choose" });
		expect(stripAnsi(menu.render(120).join("\n"))).not.toContain("faux-2");
		menu.handleInput("\t");
		expect(stripAnsi(menu.render(120).join("\n"))).toContain("faux-2");
	});

	it("starts at the model step when a provider is already configured", async () => {
		const menu = await createMenu({ initialStep: "choose" });
		expect(menu.getActiveStep()).toBe("choose");
		expect(stripAnsi(menu.render(120).join("\n"))).toContain("▶ 02 model");
	});

	it("says escape is not now", async () => {
		const menu = await createMenu();
		expect(stripAnsi(menu.render(120).join("\n"))).toContain("not now");
		expect(stripAnsi(menu.render(120).join("\n"))).not.toContain("skip setup");
	});

	it("routes the back key to the caller rather than swallowing it", async () => {
		const onBack = vi.fn();
		const menu = await createMenu({ initialStep: "choose", onBack });
		menu.handleInput("\x1b[D");
		expect(onBack).toHaveBeenCalledTimes(1);
	});

	it("lets the user leave setup from the final step", async () => {
		const onReadyChoice = vi.fn();
		const menu = await createMenu({ initialStep: "ready", onReadyChoice });
		menu.handleInput("\r");
		expect(onReadyChoice).toHaveBeenCalledWith("Start coding");
	});

	it("still renders when the terminal is short", async () => {
		const menu = await createMenu({ getRows: () => 12 });
		const lines = menu.render(80);
		expect(lines.length).toBeGreaterThan(0);
		expect(stripAnsi(lines.join("\n"))).toContain(`Welcome to Relay v${VERSION}`);
	});

	it("fits the first list in the terminal although its welcome wraps onto two lines", async () => {
		const menu = await createMenu({
			getRows: () => 20,
			connectOptions: [
				{ id: "anthropic", name: "Anthropic", authType: "oauth" },
				{ id: "openai-codex", name: "ChatGPT", authType: "oauth" },
				{ id: "github-copilot", name: "GitHub Copilot", authType: "oauth" },
			],
		});
		menu.render(96);
		expect(menu.render(96).length).toBeLessThanOrEqual(20);
	});
});
