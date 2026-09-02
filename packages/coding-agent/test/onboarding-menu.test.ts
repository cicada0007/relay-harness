import { setKeybindings, type TUI } from "@relay/tui";
import stripAnsi from "strip-ansi";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { KeybindingsManager } from "../src/core/keybindings.js";
import { OnboardingMenuComponent } from "../src/modes/interactive/components/onboarding-menu.js";
import type { RelaySignInAction } from "../src/modes/interactive/components/relay-sign-in.js";
import type { OnboardingStep } from "../src/modes/interactive/onboarding-steps.js";
import { initTheme } from "../src/modes/interactive/theme/theme.js";
import { createHarness, type Harness } from "./suite/harness.js";

function createFakeTui(): TUI {
	return { requestRender: () => {} } as unknown as TUI;
}

describe("OnboardingMenuComponent", () => {
	const harnesses: Harness[] = [];
	/** What the sign-in step emitted, so a test can assert on it. */
	const accountActions: RelaySignInAction[] = [];

	async function createMenu(
		options: {
			initialStep?: OnboardingStep;
			requestRender?: () => void;
			onCancel?: () => void;
			onBack?: () => void;
			onReadyChoice?: (choice: "Start coding" | "Change model") => void;
			getRows?: () => number;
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
			connectOptions: [{ id: "anthropic", name: "Anthropic", authType: "oauth" }],
			allProviderOptions: [
				{ id: "anthropic", name: "Anthropic", authType: "oauth" },
				{ id: "cerebras", name: "Cerebras", authType: "api_key" },
			],
			recommendedModels: [primary],
			initialAccountState: { phase: "idle" },
			onAccountAction: (action) => accountActions.push(action),
			allAvailableModels: [primary, secondary],
			configuredProviders: new Set([primary.provider]),
			currentModel: primary,
			readySummary: { rows: [{ label: "model", value: "Faux One" }] },
			initialStep: options.initialStep ?? "connect",
			getRows: options.getRows,
			requestRender: options.requestRender ?? (() => {}),
			onSelectProvider: () => {},
			onSelectModel: () => {},
			onReadyChoice: options.onReadyChoice ?? (() => {}),
			onBack: options.onBack ?? (() => {}),
			onCancel: options.onCancel ?? (() => {}),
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
		expect(output).toContain("Connect a provider");
		expect(output).toContain("Anthropic");
		expect(output).not.toContain("Cerebras");
	});

	it("shows where the user is and what is still ahead", async () => {
		const menu = await createMenu({ initialStep: "account" });
		const output = stripAnsi(menu.render(120).join("\n"));
		expect(output).toContain("▶ 01 account");
		expect(output).toContain("· 02 connect");
		expect(output).toContain("· 03 model");
		expect(output).toContain("· 04 ready");
	});

	it("marks a finished step as done, so progress is visible", async () => {
		const menu = await createMenu();
		menu.markStepComplete("connect");
		menu.setActiveStep("choose");
		const output = stripAnsi(menu.render(120).join("\n"));
		expect(output).toContain("✓ 02 connect");
		expect(output).toContain("▶ 03 model");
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
		expect(output).toContain("Connect a provider");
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
		expect(stripAnsi(menu.render(120).join("\n"))).toContain("▶ 03 model");
	});

	it("opens on sign-in and offers a way past it, because an account is optional", async () => {
		const menu = await createMenu({ initialStep: "account" });
		const output = stripAnsi(menu.render(120).join("\n"));
		expect(output).toContain("Sign in with GitHub");
		expect(output).toContain("Skip for now");
	});

	it("says escape skips the sign-in, not the whole setup", async () => {
		const menu = await createMenu({ initialStep: "account" });
		expect(stripAnsi(menu.render(120).join("\n"))).toContain("skip sign-in");
		menu.setActiveStep("connect");
		expect(stripAnsi(menu.render(120).join("\n"))).toContain("skip setup");
	});

	it("shows the code the user has to type, and who they ended up as", async () => {
		const menu = await createMenu({ initialStep: "account" });
		menu.setAccountState({
			phase: "waiting",
			userCode: "RLAY-A1B2-C3D4",
			verificationUri: "https://relayevals.com/device",
			secondsRemaining: 900,
		});
		const waiting = stripAnsi(menu.render(120).join("\n"));
		expect(waiting).toContain("RLAY-A1B2-C3D4");
		expect(waiting).toContain("15:00 left");

		menu.setAccountState({ phase: "linked", account: "octocat", producerId: "producer:abc" });
		expect(stripAnsi(menu.render(120).join("\n"))).toContain("Signed in as @octocat");
	});

	it("offers a way back in from the linked state, so a revoked token is not a dead end", async () => {
		const menu = await createMenu({ initialStep: "account" });
		menu.setAccountState({ phase: "linked", account: "octocat", producerId: "producer:abc" });
		expect(stripAnsi(menu.render(120).join("\n"))).toContain("Sign in again");

		accountActions.length = 0;
		// Continue is first, so a second Enter is needed to reach the re-sign-in.
		menu.handleInput("[B");
		menu.handleInput("\r");
		expect(accountActions).toEqual(["sign-in"]);
	});

	it("starts the login on Enter, and offers the page again while it waits", async () => {
		const menu = await createMenu({ initialStep: "account" });
		accountActions.length = 0;
		menu.handleInput("\r");
		expect(accountActions).toEqual(["sign-in"]);

		menu.setAccountState({
			phase: "waiting",
			userCode: "RLAY-A1B2-C3D4",
			verificationUri: "https://relayevals.com/device",
			secondsRemaining: 60,
		});
		menu.handleInput("\r");
		expect(accountActions).toEqual(["sign-in", "open-browser"]);
	});

	it("cancels a login in flight instead of skipping the step out from under it", async () => {
		const menu = await createMenu({ initialStep: "account" });
		menu.setAccountState({
			phase: "waiting",
			userCode: "RLAY-A1B2-C3D4",
			verificationUri: "https://relayevals.com/device",
			secondsRemaining: 60,
		});
		accountActions.length = 0;
		menu.handleInput("\x1b");
		expect(accountActions).toEqual(["cancel"]);
	});

	it("emits skip rather than acting, so the flow decides what skipping means", async () => {
		const menu = await createMenu({ initialStep: "account" });
		accountActions.length = 0;
		menu.handleInput("\x1b");
		expect(accountActions).toEqual(["skip"]);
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
		expect(stripAnsi(lines.join("\n"))).toContain("Connect a provider");
	});
});
