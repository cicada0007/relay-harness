import { setKeybindings, type TUI } from "@relay/tui";
import stripAnsi from "strip-ansi";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { VERSION } from "../src/config.js";
import { KeybindingsManager } from "../src/core/keybindings.js";
import type { AuthSelectorProvider } from "../src/modes/interactive/components/oauth-selector.js";
import { OnboardingMenuComponent } from "../src/modes/interactive/components/onboarding-menu.js";
import type { RelaySignInAction } from "../src/modes/interactive/components/relay-sign-in.js";
import { machineWord } from "../src/modes/interactive/components/spend-gate-panel.js";
import { type OnboardingStep, onboardingSteps } from "../src/modes/interactive/onboarding-steps.js";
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
			onRelayAction?: (action: RelaySignInAction) => void;
			steps?: OnboardingStep[];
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
			...(options.steps ? { steps: options.steps } : {}),
			initialStep: options.initialStep ?? "connect",
			getRows: options.getRows,
			requestRender: options.requestRender ?? (() => {}),
			onSelectProvider: options.onSelectProvider ?? (() => {}),
			onApiKey: options.onApiKey ?? (() => {}),
			onSkip: options.onSkip ?? (() => {}),
			onSelectModel: () => {},
			onSpendCap: options.onSpendCap ?? (() => {}),
			onReadyChoice: options.onReadyChoice ?? (() => {}),
			onRelayAction: options.onRelayAction ?? (() => {}),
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

	/* Changed 25 Sep 2026 (first-run login): the first step is named for the model provider it connects, and a machine
	   not signed in to Relay has an optional Relay account step before the last screen. D-24 had kept that step out;
	   the founder asked for it back, optional and skippable. */
	it("shows where the user is and what is still ahead", async () => {
		const menu = await createMenu();
		const output = stripAnsi(menu.render(120).join("\n"));
		expect(output).toContain("▶ 01 model provider");
		expect(output).toContain("· 02 model");
		expect(output).toContain("· 03 spend cap");
		expect(output).toContain("· 04 Relay account");
		expect(output).toContain("· 05 ready");
	});

	it("leaves the Relay account step off the bar for a machine already signed in to Relay", async () => {
		const menu = await createMenu({ steps: onboardingSteps(true) });
		const output = stripAnsi(menu.render(120).join("\n"));
		const stepBar = output.split("\n").find((line) => line.includes("01 model provider")) ?? "";
		expect(stepBar).toContain("· 04 ready");
		expect(stepBar).not.toContain("account");
	});

	it("marks a finished step as done, so progress is visible", async () => {
		const menu = await createMenu();
		menu.markStepComplete("connect");
		menu.setActiveStep("choose");
		const output = stripAnsi(menu.render(120).join("\n"));
		expect(output).toContain("✓ 01 model provider");
		expect(output).toContain("▶ 02 model");
	});

	it("shows the steps before a resumed one as done", async () => {
		const menu = await createMenu({ initialStep: "cap" });
		const output = stripAnsi(menu.render(120).join("\n"));
		expect(output).toContain("✓ 01 model provider");
		expect(output).toContain("✓ 02 model");
		expect(output).toContain("▶ 03 spend cap");
		expect(output).toContain("· 04 Relay account");
		expect(output).toContain("· 05 ready");

		// Resumed past it, the Relay account was skipped, not done: a signed-in machine would not have the step at all.
		const last = stripAnsi((await createMenu({ initialStep: "ready" })).render(120).join("\n"));
		expect(last).toContain("✓ 03 spend cap");
		expect(last).toContain("· 04 Relay account");
		expect(last).toContain("▶ 05 ready");
	});

	it("offers the Relay account as optional, with /account login's own screen, and Esc skips only that step", async () => {
		const actions: RelaySignInAction[] = [];
		const onCancel = vi.fn();
		const menu = await createMenu({
			initialStep: "relay",
			onRelayAction: (action) => actions.push(action),
			onCancel,
		});
		const flat = stripAnsi(menu.render(120).join("\n")).replace(/\s+/g, " ");
		expect(flat).toContain("▶ 04 Relay account");
		// D-71: the step says the account is not needed to start, and is asked for after $20 of work.
		const machine = machineWord();
		expect(flat).toContain("Your Relay account");
		expect(flat).toContain(
			`You don't need one to start. Relay is free. Once you've done $20 of work on this ${machine}, we'll ask you to sign in with GitHub. Or do it now and never think about it again.`,
		);
		expect(flat).toContain(
			`We see this ${machine}'s name and what each session cost. Never your code or your prompts.`,
		);
		expect(flat).toContain("Sign in with GitHub now");
		expect(flat).toContain("Later");
		// Esc skips this one step here; it is not the "not now" that ends first run, and Ctrl+C leaves first run instead.
		expect(flat).not.toContain("not now");
		expect(flat).toContain("Esc skip");
		expect(flat).not.toContain("Ctrl+C skip");

		menu.handleInput("\r");
		menu.handleInput("\x1b[B");
		menu.handleInput("\r");
		menu.handleInput("\x1b");
		expect(actions).toEqual(["sign-in", "skip", "skip"]);
		expect(onCancel).not.toHaveBeenCalled();
	});

	it("shows the short page and the code while the Relay sign-in waits, never the prefilled link", async () => {
		const menu = await createMenu({ initialStep: "relay" });
		menu.setRelaySignInState({
			phase: "waiting",
			userCode: "RLAY-A1B2-C3D4",
			verificationUri: "https://relayevals.com/device",
			verificationUriComplete: "https://relayevals.com/device?code=RLAY-A1B2-C3D4",
			secondsRemaining: 600,
		});
		const output = stripAnsi(menu.render(120).join("\n"));
		expect(output).toContain("https://relayevals.com/device");
		expect(output).toContain("RLAY-A1B2-C3D4");
		expect(output).not.toContain("?code=");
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

	// There is no /relay command; the Ready screen used to name one.
	it("names the commands that change the setup later, /account among them", async () => {
		const menu = await createMenu({ initialStep: "ready" });
		const flat = stripAnsi(menu.render(120).join("\n")).replace(/\s+/g, " ");
		expect(flat).toContain("You can change any of this later with /login, /model and /account.");
		expect(flat).not.toContain("/relay");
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
