import { setKeybindings, type TUI } from "@relay/tui";
import stripAnsi from "strip-ansi";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { VERSION } from "../src/config.js";
import { KeybindingsManager } from "../src/core/keybindings.js";
import type { SignInProvider } from "../src/core/relay-account/device-login.js";
import type { AuthSelectorProvider } from "../src/modes/interactive/components/oauth-selector.js";
import {
	OnboardingMenuComponent,
	type PickerRelayModels,
} from "../src/modes/interactive/components/onboarding-menu.js";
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
			onRelayModels?: (relay: PickerRelayModels) => void;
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
			...(options.onRelayModels ? { onRelayModels: options.onRelayModels } : {}),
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

	it("opens the picker on its short list: nothing was found to use, so there is no question about it", async () => {
		const menu = await createMenu();
		expect(menu.getConnectView()).toBe("list");
		const output = flat(menu);
		// The TUI craft spec §3.3 (25 Nov 2026): the question is the title, with nothing under it.
		expect(output).toContain("Which AI should do the work?");
		expect(output).not.toContain(`Welcome to Relay v${VERSION}`);
		expect(output).not.toContain("Use an AI you already have.");
		expect(output).not.toContain("never bills for models");
		expect(output).not.toContain("unconfigured");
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
		first.showWorking("✓ Signed in as Sathwik. Getting Relay ready…");
		expect(flat(first)).toContain("✓ Signed in as Sathwik. Getting Relay ready…");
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
		expect(flat(connect)).toContain("enter choose · Esc decide later");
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
			// 25 Nov 2026 (the TUI craft spec): the version stays beside the title while the banner plays; "any key skips"
			// is not the first thing said (any key still settles it).
			expect(playing).toContain("Welcome to Relay v0.6.122");
			expect(playing).not.toContain("any key skips");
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
		// The TUI craft spec §3.2 (25 Nov 2026): where the browser is, one code line, the wait with its keys said once,
		// and how long the code works on a quiet line; the keys row only says how to quit.
		expect(output).toContain(
			"Your browser is open at relayevals.com/device. Approve the code RLAY-A1B2-C3D4 ● Waiting for you… c copy link · enter open again · esc cancel The code works for 10 more minutes, on this computer or any other. ctrl+c quit",
		);
		expect(output).not.toContain("one click");
		expect(output).not.toContain("?code=");
	});

	it("with no browser here, names the page for any device and offers no 'enter open again' (25 Nov 2026)", async () => {
		const harness = await createHarness({ models: [{ id: "faux-1", name: "Faux One", reasoning: true }] });
		harnesses.push(harness);
		const actions: RelaySignInAction[] = [];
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
			relayOpenBrowser: false,
			requestRender: () => {},
			onSelectProvider: () => {},
			onApiKey: () => {},
			onSelectModel: () => {},
			onRelayAction: (action) => actions.push(action),
			onBack: () => {},
			onCancel: () => {},
			onLeave: () => {},
		});
		menu.setRelaySignInState({
			phase: "waiting",
			userCode: "RLAY-A1B2-C3D4",
			verificationUri: "https://relayevals.com/device",
			secondsRemaining: 840,
		});
		const lines = stripAnsi(menu.render(120).join("\n"))
			.split("\n")
			.map((line) => line.trimEnd());
		expect(lines).toContain("  Open relayevals.com/device on any device and approve the code   RLAY-A1B2-C3D4");
		expect(lines).toContain("  ● Waiting for you…   c copy link · esc cancel");
		expect(lines).toContain("  The code works for 14 more minutes.");
		expect(lines.join("\n")).not.toContain("enter open again");
		expect(lines.join("\n")).not.toContain("Your browser is open");
		// Enter does nothing where no browser can open; Esc still cancels.
		menu.handleInput("\r");
		menu.handleInput("\x1b");
		expect(actions).toEqual(["cancel"]);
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

	/* The short list plus Something else (D-81, amended 24 Oct 2026; worded by the TUI craft spec §3.3, 25 Nov 2026).
	   The list opens on the first sign-in, never on the key. */
	it("lists the sign-ins, then the API key, then Something else, and never opens on the key", async () => {
		const onSelectProvider = vi.fn();
		const onApiKey = vi.fn();
		const menu = await createMenu({ onSelectProvider, onApiKey });
		const lines = stripAnsi(menu.render(120).join("\n")).split("\n");
		const row = (text: string) => lines.findIndex((line) => line.trim().startsWith(text));
		expect(row("Anthropic")).toBeGreaterThan(-1);
		expect(row("An API key")).toBeGreaterThan(row("Anthropic"));
		expect(lines[row("An API key") + 1]).toContain("Anthropic, OpenAI or Google");
		expect(row("Something else")).toBeGreaterThan(row("An API key"));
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

	it("leads with Claude while its route is on", async () => {
		const onClaudePlan = vi.fn();
		const menu = await createMenu({ onClaudePlan });
		const lines = stripAnsi(menu.render(120).join("\n")).split("\n");
		const row = (text: string) => lines.findIndex((line) => line.trim().startsWith(text));
		expect(row("Claude")).toBeGreaterThan(-1);
		expect(lines[row("Claude") + 1]).toContain("your Pro or Max plan");
		expect(row("Claude")).toBeLessThan(row("Anthropic"));
		menu.handleInput("\r");
		expect(onClaudePlan).toHaveBeenCalledTimes(1);
	});

	it("puts Relay's models first whenever they are on, ready or needing credits (spec §3.3, §4.3)", async () => {
		const chosen: unknown[] = [];
		const onClaudePlan = vi.fn();
		const menu = await createMenu({
			onClaudePlan,
			onRelayModels: (relay) => chosen.push(relay),
			connectOptions: [
				{ id: "openai-codex", name: "ChatGPT Plus/Pro", authType: "oauth" },
				{ id: "github-copilot", name: "GitHub Copilot", authType: "oauth" },
			],
		});
		const rows = () =>
			stripAnsi(menu.render(120).join("\n"))
				.split("\n")
				.map((line) => line.trim())
				.filter((line) => line !== "");
		const at = (text: string) => rows().findIndex((line) => line.startsWith(text));
		// Off: no row for them.
		expect(at("Relay's models")).toBe(-1);
		menu.setRelayModels({ state: "ready", balance: 9.55 });
		expect(rows()).toContain("$9.55 of credits, nothing to set up");
		expect(at("Relay's models")).toBeGreaterThan(-1);
		expect(at("Relay's models")).toBeLessThan(at("Claude"));
		expect(at("Claude")).toBeLessThan(at("ChatGPT"));
		expect(rows()).toContain("your Plus or Pro plan");
		expect(at("ChatGPT")).toBeLessThan(at("An API key"));
		expect(at("An API key")).toBeLessThan(at("Something else"));
		expect(rows().join("\n")).not.toContain("Codex Subscription");
		expect(rows().join("\n")).not.toContain("unconfigured");
		// The list opens on Relay's models, and Enter takes them.
		menu.handleInput("\r");
		expect(chosen).toEqual([{ state: "ready", balance: 9.55 }]);
		expect(onClaudePlan).not.toHaveBeenCalled();
		menu.setRelayModels({ state: "needs-credits" });
		expect(rows()).toContain("add credits: relay topup");
		expect(at("Relay's models")).toBeLessThan(at("Claude"));
		menu.setRelayModels(undefined);
		expect(at("Relay's models")).toBe(-1);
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
		expect(flat(menu)).toContain("Esc decide later");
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
		expect(flat(menu)).toContain("Which AI should do the work?");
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
		expect(stripAnsi(short.render(80).at(-1) ?? "")).toContain("enter choose · Esc decide later");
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
		expect(stripAnsi(rows.at(-1) ?? "")).toContain("enter choose · Esc decide later");
	});
});
