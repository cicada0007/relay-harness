/** First run's own decisions (auto-setup.ts): the chat's AI with no question, and the one line when it is done. */

import { describe, expect, it, vi } from "vitest";
import type { FoundAi } from "../src/core/found-ai.js";
import type { RelayCredits } from "../src/core/relay-credits/credits.js";
import type { RelayModelsReadiness } from "../src/core/relay-models/roster.js";
import { type AutoAiPorts, autoSetupDoneLines, decideAutoAi } from "../src/modes/interactive/auto-setup.js";

function ports(input: {
	modelReady?: boolean;
	found?: FoundAi;
	claudePlanRoute?: boolean;
	relay?: RelayModelsReadiness;
}): AutoAiPorts & { relayModels: ReturnType<typeof vi.fn> } {
	return {
		modelReady: () => input.modelReady === true,
		found: async () => input.found,
		claudePlanRoute: input.claudePlanRoute ?? true,
		relayModels: vi.fn(async () => input.relay ?? "off"),
	};
}

const NOW = Date.parse("2026-11-23T12:00:00Z");

function credits(balance: number, welcomeEnds?: string): RelayCredits {
	return {
		balance,
		byKind: { monthly: 0, gift: balance, topup: 0 },
		includedThisMonth: 0,
		refillsOn: null,
		soonestExpiry: null,
		giftExpiresAt: null,
		welcome: welcomeEnds ? { amount: balance, at: "2026-11-23T11:59:00Z", expiresAt: welcomeEnds } : null,
		topups: [],
	};
}

describe("the chat's AI, decided without asking", () => {
	it("keeps an AI already set up, and asks nothing else", async () => {
		const probe = ports({ modelReady: true, relay: "ready", found: { kind: "claude-plan" } });
		expect(await decideAutoAi(probe)).toEqual({ kind: "ready" });
		expect(probe.relayModels).not.toHaveBeenCalled();
	});

	it("uses claude signed in with a Claude account before Relay's models, while the route is on", async () => {
		const found: FoundAi = { kind: "claude-plan", plan: "Max" };
		expect(await decideAutoAi(ports({ found, relay: "ready" }))).toEqual({ kind: "claude-plan", found });
		// The route off: claude cannot run the chat, so Relay's models do.
		expect(await decideAutoAi(ports({ found, relay: "ready", claudePlanRoute: false }))).toEqual({ kind: "relay" });
	});

	it("uses Relay's models when nothing of the person's own is here", async () => {
		expect(await decideAutoAi(ports({ relay: "ready" }))).toEqual({ kind: "relay" });
	});

	it("uses ChatGPT or a key found here when Relay's models are not on", async () => {
		const codex: FoundAi = { kind: "chatgpt", source: "codex" };
		expect(await decideAutoAi(ports({ found: codex }))).toEqual({ kind: "found", found: codex });
		const key: FoundAi = { kind: "key", provider: "anthropic", providerName: "Anthropic" };
		expect(await decideAutoAi(ports({ found: key, relay: "needs-credits" }))).toEqual({ kind: "found", found: key });
		// Relay's models on win over a ChatGPT sign-in, which would open the browser a second time.
		expect(await decideAutoAi(ports({ found: codex, relay: "ready" }))).toEqual({ kind: "relay" });
	});

	it("asks only when there is nothing to use, and says when Relay's models need only credits", async () => {
		expect(await decideAutoAi(ports({}))).toEqual({ kind: "ask", needsCredits: false });
		expect(await decideAutoAi(ports({ relay: "needs-credits" }))).toEqual({ kind: "ask", needsCredits: true });
	});

	it("treats a probe that fails as nothing found", async () => {
		const probe: AutoAiPorts = {
			modelReady: () => false,
			found: () => Promise.reject(new Error("claude hung")),
			claudePlanRoute: true,
			relayModels: () => Promise.reject(new Error("offline")),
		};
		expect(await decideAutoAi(probe)).toEqual({ kind: "ask", needsCredits: false });
	});
});

describe("the one line when setup is done", () => {
	it("says the credits the site sent, and for how long the welcome bonus lasts", () => {
		const lines = autoSetupDoneLines({
			chat: { kind: "relay" },
			credits: credits(10, "2026-12-23T12:00:00Z"),
			now: NOW,
		});
		expect(lines.done).toBe("You have $10 in credits, for 30 days. Auto picks the model for each task.");
		expect(lines.later).toBe("Change any of this later: relay agents, /login, /model, /settings.");
	});

	it("says no credits it was not sent, and no length it does not know", () => {
		expect(autoSetupDoneLines({ chat: { kind: "relay" }, credits: credits(7.5), now: NOW }).done).toBe(
			"You have $7.50 in credits. Auto picks the model for each task.",
		);
		expect(autoSetupDoneLines({ chat: { kind: "relay" }, now: NOW }).done).toBe(
			"Using Relay's models. Auto picks the model for each task.",
		);
		expect(autoSetupDoneLines({ chat: { kind: "relay" }, credits: credits(0), now: NOW }).done).toBe(
			"Using Relay's models. Auto picks the model for each task.",
		);
	});

	it("names the person's own AI when the chat runs on it", () => {
		expect(autoSetupDoneLines({ chat: { kind: "own", name: "Claude Max" }, now: NOW }).done).toBe(
			"Using Claude Max. Give it a task.",
		);
	});
});
