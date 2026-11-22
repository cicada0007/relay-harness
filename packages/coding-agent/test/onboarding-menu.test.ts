import { setKeybindings, type TUI } from "@relay/tui";
import stripAnsi from "strip-ansi";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { VERSION } from "../src/config.js";
import { KeybindingsManager } from "../src/core/keybindings.js";
import type { SignInProvider } from "../src/core/relay-account/device-login.js";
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
			onClaudePlan?: () => void;
			onRelayAction?: (action: RelaySignInAction, provider?: SignInProvider, text?: string) => void;
			steps?: OnboardingStep[];
			signInFirst?: boolean;
			getRows?: () => number;
			inline?: boolean;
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
			...(options.steps ? { steps: options.steps } : {}),
			...(options.signInFirst ? { signInFirst: true } : {}),
			initialStep: options.initialStep ?? "connect",
			getRows: options.getRows,
			...(options.inline ? { inline: true } : {}),
			requestRender: options.requestRender ?? (() => {}),
			onSelectProvider: options.onSelectProvider ?? (() => {}),
			onApiKey: options.onApiKey ?? (() => {}),
			...(options.onClaudePlan ? { onClaudePlan: options.onClaudePlan } : {}),
			onSelectModel: () => {},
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

	const flat = (menu: OnboardingMenuComponent): string => stripAnsi(menu.render(120).join("\n")).replace(/\s+/g, " ");

	it("opens Connect AI on its short list: nothing was found to use, so there is no question about it", async () => {
		const menu = await createMenu();
		expect(menu.getConnectView()).toBe("list");
		const output = flat(menu);
		expect(output).toContain(`Welcome to Relay v${VERSION}`);
		expect(output).toContain(
			"Use an AI you already have. This uses your own account, so Relay bills nothing for it.",
		);
		expect(output).not.toContain("never bills for models");
		expect(output).not.toContain("Looking for an AI on this computer");
		expect(output).toContain("Anthropic");
		expect(output).not.toContain("Cerebras");
		expect(output).not.toContain("paste an API key");
	});

	it("has no stepper any more (auto setup): while first run decides by itself it says so, and takes no keys", async () => {
		const back = vi.fn();
		const first = await createMenu({
			steps: onboardingSteps(false, true),
			signInFirst: true,
			initialStep: "relay",
			onBack: back,
		});
		expect(flat(first)).not.toContain("step 1 of 4");
		expect(flat(first)).not.toContain("Connect agents");
		first.showWorking("✓ Signed in as octocat. Getting Relay ready…");
		expect(flat(first)).toContain("✓ Signed in as octocat. Getting Relay ready…");
		expect(flat(first)).toContain("ctrl+c quit");
		first.handleInput("\x1b");
		first.handleInput("\r");
		expect(back).not.toHaveBeenCalled();
		expect(flat(first)).toContain("Getting Relay ready…");
		// A step that asks takes its place.
		first.setActiveStep("connect");
		expect(flat(first)).not.toContain("Getting Relay ready…");
		expect(flat(first)).toContain("Anthropic");
		const connect = await createMenu({ steps: onboardingSteps(false, true), signInFirst: true });
		expect(flat(connect)).not.toContain("step 2 of 4");
		expect(flat(connect)).toContain("not now");
		expect(flat(connect)).not.toContain("spend cap");
	});

	it("marks the AI's steps complete as first run goes through them", async () => {
		const menu = await createMenu({ steps: onboardingSteps(false) });
		menu.setActiveStep("choose");
		expect(menu.getActiveStep()).toBe("choose");
		menu.markStepComplete("connect");
		expect(menu.isStepComplete("connect")).toBe(true);
	});

	it("plays the welcome banner only on a fresh first run, and any key settles it without acting", async () => {
		vi.useFakeTimers();
		try {
			const picked: RelaySignInAction[] = [];
			const harness = await createHarness({ models: [{ id: "faux-1", name: "Faux One", reasoning: true }] });
			harnesses.push(harness);
			const menu = new OnboardingMenuComponent({
				tui: createFakeTui(),
				authStorage: harness.session.modelRegistry.authStorage,
				modelRegistry: harness.session.modelRegistry,
				connectOptions: [],
				allProviderOptions: [],
				recommendedModels: [],
				allAvailableModels: [],
				configuredProviders: new Set(),
				currentModel: undefined,
				steps: onboardingSteps(false, true),
				signInFirst: true,
				initialStep: "relay",
				showBanner: true,
				motion: "full",
				version: "0.6.122",
				getRows: () => 40,
				requestRender: () => {},
				onSelectProvider: () => {},
				onApiKey: () => {},
				onSelectModel: () => {},
				onRelayAction: (action) => picked.push(action),
				onBack: () => {},
				onCancel: () => {},
				onLeave: () => {},
			});
			const playing = flat(menu);
			expect(playing).toContain("Welcome to Relay");
			expect(playing).toContain("any key skips");
			expect(playing).toContain("→");
			menu.handleInput("g");
			expect(picked).toEqual([]);
			// Settled, the baton rests in the capsule and the version sits beside the title (12 Nov 2026).
			expect(flat(menu)).toContain("Welcome to Relay v0.6.122");
			expect(flat(menu)).toContain("█ · · → █");
			menu.handleInput("g");
			expect(picked).toEqual(["sign-in"]);
			menu.dispose();
		} finally {
			vi.useRealTimers();
		}
	});

	/* D-81, amended 24 Oct 2026: the first screen, four ways in, each with its key. Since 23 Nov 2026 first run starts the
	   sign-in by itself, so the ways in are listed when a wait was stopped (the screen's idle state). */
	it("lists the four ways in once a wait was stopped, each on its own key", async () => {
		const picked: Array<[RelaySignInAction, SignInProvider | undefined]> = [];
		const menu = await createMenu({
			steps: onboardingSteps(false, true),
			signInFirst: true,
			initialStep: "relay",
			onRelayAction: (action, provider) => picked.push([action, provider]),
		});
		const output = stripAnsi(menu.render(120).join("\n"));
		// O03 (12 Nov 2026): the ways in are listed by name; Enter takes the one the cursor is on, GitHub first.
		expect(output).toContain("Sign in to start. It's free.");
		expect(output).toContain("❯ 1. Continue with GitHub");
		expect(output).toContain("  2. Continue with Google");
		expect(output).toContain("  3. Continue with Agent ID");
		expect(output).toContain("↑↓ choose · enter continue · ctrl+c quit");
		expect(output).not.toContain("esc back");
		expect(output).not.toContain("Connect agents");
		expect(output).not.toContain("$20");
		menu.handleInput("\r");
		menu.handleInput("G");
		menu.handleInput("a");
		menu.handleInput("e");
		menu.handleInput("g");
		menu.handleInput("\x1b[B");
		menu.handleInput("\r");
		menu.handleInput("3");
		expect(picked).toEqual([
			["sign-in", "github"],
			["sign-in", "google"],
			["sign-in", "agentid"],
			["sign-in", "email"],
			["sign-in", "github"],
			["sign-in", "google"],
			["sign-in", "agentid"],
		]);
		// Required (the founder's rule): Esc does not skip signing in, and there is no "Not now".
		menu.handleInput("\x1b");
		expect(picked.at(-1)).toEqual(["sign-in", "agentid"]);
		expect(output).not.toContain("Not now");
		expect(output).not.toContain("not now");
	});

	it("shows the code in one line while the sign-in waits, and never the prefilled link", async () => {
		const menu = await createMenu({ steps: onboardingSteps(false, true), signInFirst: true, initialStep: "relay" });
		menu.setRelaySignInState({
			phase: "waiting",
			userCode: "RLAY-A1B2-C3D4",
			verificationUri: "https://relayevals.com/device",
			verificationUriComplete: "https://relayevals.com/device?code=RLAY-A1B2-C3D4",
			secondsRemaining: 600,
		});
		const output = flat(menu);
		// O04: the code in its box, the page as a person types it, and the keys for it.
		expect(output).toContain("│ code RLAY-A1B2-C3D4 check it matches the page, then approve │");
		expect(output).toContain("Opening relayevals.com/device in your browser…");
		expect(output).toContain("c copy link · enter open again");
		expect(output).toContain("Waiting for approval in the browser 0s · code good for 10 more min · esc cancel");
		expect(output).not.toContain("?code=");
	});

	it("asks the email way's address and code in place, and hands what was typed to the sign-in", async () => {
		const actions: Array<[RelaySignInAction, SignInProvider | undefined, string | undefined]> = [];
		const menu = await createMenu({
			steps: onboardingSteps(false, true),
			signInFirst: true,
			initialStep: "relay",
			onRelayAction: (action, provider, text) => actions.push([action, provider, text]),
		});
		const base = {
			phase: "email" as const,
			userCode: "RLAY-7Q2K",
			verificationUri: "https://relayevals.com/device",
			secondsRemaining: 900,
			triesLeft: 5,
		};
		menu.setRelaySignInState({ ...base, step: "address" });
		expect(flat(menu)).toContain("Your email address:");
		expect(flat(menu)).toContain(
			"We email you a link and a code. Or open relayevals.com/device on any device and enter RLAY-7Q2K.",
		);
		for (const key of "dana@acme.dev") menu.handleInput(key);
		menu.handleInput("\r");
		expect(actions.at(-1)).toEqual(["email-address", undefined, "dana@acme.dev"]);

		menu.setRelaySignInState({ ...base, step: "code", sentTo: "dana@acme.dev", codeLength: 6 });
		expect(flat(menu)).toContain("Sent a 6-digit code to dana@acme.dev. Type it here, or use the link in the email.");
		for (const key of "123456") menu.handleInput(key);
		menu.handleInput("\r");
		expect(actions.at(-1)).toEqual(["email-code", undefined, "123456"]);

		menu.setRelaySignInState({
			...base,
			step: "code",
			sentTo: "dana@acme.dev",
			triesLeft: 4,
			message: "That code isn't right. 4 tries left.",
		});
		expect(flat(menu)).toContain("That code isn't right. 4 tries left.");
		menu.handleInput("\x1b");
		expect(actions.at(-1)).toEqual(["back", undefined, undefined]);

		// The site has no email way yet: one line, and g goes on with GitHub.
		menu.setRelaySignInState({ phase: "failed", message: "Email sign-in isn't available yet; press g for GitHub." });
		expect(flat(menu)).toContain("Email sign-in isn't available yet; press g for GitHub.");
		menu.handleInput("g");
		expect(actions.at(-1)).toEqual(["sign-in", "github", undefined]);
	});

	it("keeps D-71's optional Relay account last with sign in first off, and Esc skips only that step", async () => {
		const actions: RelaySignInAction[] = [];
		const onCancel = vi.fn();
		const menu = await createMenu({
			steps: onboardingSteps(false),
			initialStep: "relay",
			onRelayAction: (action) => actions.push(action),
			onCancel,
		});
		const output = flat(menu);
		const machine = machineWord();
		expect(output).toContain("Your Relay account");
		expect(output).toContain(
			`You don't need one to start. Relay is free. Once you've done $20 of work on this ${machine}, we'll ask you to sign in with GitHub. Or do it now and never think about it again.`,
		);
		expect(output).toContain("Sign in with GitHub now");
		expect(output).toContain("Later");
		expect(output).toContain("Esc skip");
		expect(output).not.toContain("Ctrl+C skip");
		menu.handleInput("\r");
		menu.handleInput("\x1b[B");
		menu.handleInput("\r");
		menu.handleInput("\x1b");
		expect(actions).toEqual(["sign-in", "skip", "skip"]);
		expect(onCancel).not.toHaveBeenCalled();
	});

	/* Three choices plus Other… (D-81, amended 24 Oct 2026). The list opens on the first sign-in, never on the key. */
	it("lists the sign-ins, then the API key, then Other…, and never opens on the key", async () => {
		const onSelectProvider = vi.fn();
		const onApiKey = vi.fn();
		const menu = await createMenu({ onSelectProvider, onApiKey });
		const lines = stripAnsi(menu.render(120).join("\n")).split("\n");
		const row = (text: string) => lines.findIndex((line) => line.trim().startsWith(text));
		expect(row("Anthropic")).toBeGreaterThan(-1);
		expect(row("API key")).toBeGreaterThan(row("Anthropic"));
		expect(lines[row("API key") + 1]).toContain("bills your platform account");
		expect(row("Other…")).toBeGreaterThan(row("API key"));
		expect(row("Skip")).toBe(-1);

		menu.handleInput("\r");
		expect(onSelectProvider).toHaveBeenCalledWith(expect.objectContaining({ id: "anthropic" }));
		menu.handleInput("\x1b[B");
		menu.handleInput("\r");
		expect(onApiKey).toHaveBeenCalledTimes(1);

		menu.handleInput("\x1b[B");
		menu.handleInput("\r");
		expect(menu.getConnectView()).toBe("all");
		expect(flat(menu)).toContain("Every AI provider");
		expect(flat(menu)).toContain("Cerebras");
		menu.handleInput("\x1b[D");
		expect(menu.getConnectView()).toBe("list");
	});

	it("leads with Claude Pro/Max while its route is on", async () => {
		const onClaudePlan = vi.fn();
		const menu = await createMenu({ onClaudePlan });
		const lines = stripAnsi(menu.render(120).join("\n")).split("\n");
		const row = (text: string) => lines.findIndex((line) => line.trim().startsWith(text));
		expect(row("Claude Pro/Max")).toBeGreaterThan(-1);
		expect(row("Claude Pro/Max")).toBeLessThan(row("Anthropic"));
		menu.handleInput("\r");
		expect(onClaudePlan).toHaveBeenCalledTimes(1);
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
		expect(flat(menu)).toContain("not now");
	});

	it("swaps the body when the step changes and repaints, keeping focus", async () => {
		const requestRender = vi.fn();
		const menu = await createMenu({ requestRender });
		menu.focused = true;
		menu.setActiveStep("choose");
		expect(menu.getActiveStep()).toBe("choose");
		expect(menu.focused).toBe(true);
		expect(stripAnsi(menu.render(120).join("\n"))).toContain("faux-1");
		expect(requestRender).toHaveBeenCalled();
	});

	it("widens to every provider on Tab, and back again", async () => {
		const menu = await createMenu();
		menu.handleInput("\t");
		expect(flat(menu)).toContain("Cerebras");
		menu.handleInput("\t");
		expect(flat(menu)).toContain(`Welcome to Relay v${VERSION}`);
		expect(flat(menu)).not.toContain("Cerebras");
	});

	it("widens the model step from the recommended few to everything available", async () => {
		const menu = await createMenu({ initialStep: "choose" });
		expect(stripAnsi(menu.render(120).join("\n"))).not.toContain("faux-2");
		menu.handleInput("\t");
		expect(stripAnsi(menu.render(120).join("\n"))).toContain("faux-2");
	});

	it("routes the back key to the caller rather than swallowing it", async () => {
		const onBack = vi.fn();
		const menu = await createMenu({ initialStep: "choose", onBack });
		menu.handleInput("\x1b[D");
		expect(onBack).toHaveBeenCalledTimes(1);
	});

	it("still renders when the terminal is short, and fits the first list", async () => {
		const short = await createMenu({ getRows: () => 12 });
		expect(short.render(80).length).toBeGreaterThan(0);
		// The newest lines stay at the bottom with the keys row last (O03–O08); the top gives way.
		expect(short.render(80)).toHaveLength(12);
		expect(stripAnsi(short.render(80).at(-1) ?? "")).toContain("ctrl+c quit (nothing half-done is kept)");
		const menu = await createMenu({
			getRows: () => 20,
			connectOptions: [
				{ id: "openai-codex", name: "ChatGPT", authType: "oauth" },
				{ id: "github-copilot", name: "GitHub Copilot", authType: "oauth" },
			],
		});
		menu.render(96);
		expect(menu.render(96).length).toBeLessThanOrEqual(20);
	});

	it("inline (O03), is as tall as its rows: not padded to the screen, the keys row last", async () => {
		const tall = await createMenu({ getRows: () => 60, inline: true });
		const rows = tall.render(96);
		expect(rows.length).toBeLessThan(60);
		// At most the one blank row first run starts under, never the screen's height in blank rows.
		expect(stripAnsi(rows[1] ?? "").trim()).not.toBe("");
		expect(stripAnsi(rows.at(-1) ?? "")).toContain("ctrl+c quit (nothing half-done is kept)");
	});
});
