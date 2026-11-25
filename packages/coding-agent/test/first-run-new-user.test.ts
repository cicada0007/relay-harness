/**
 * First run, as a new person met the live 0.6.134 on 20 Nov 2026 (a fresh HOME, a Mac without Node.js, signed in,
 * $0 of credits), the day Relay's own models launched:
 *
 * 1. The welcome said "It runs claude or codex on it" and never named Relay's models.
 * 2. The sign-in said "Relay never sees your code, prompts or files", and Connect AI "Relay never bills for models":
 *    neither is so on Relay's models, whose prompts go through Relay to Amazon Bedrock and which cost credits.
 * 3. Connect your agents, with Relay's models on for the account and no credits, showed only claude and codex
 *    ("needs Node.js first") and Connect AI, and nothing about Relay's models; after setup, "No AI connected yet" named
 *    only /login.
 * 4. (Esc on Connect AI: onboarding-resume.test.ts.)
 * 5. In 120 columns the long "needs Node.js to install claude …" choice ran past its box, so the right border landed
 *    mid-line.
 */

import { Container, visibleWidth } from "@relay/tui";
import stripAnsi from "strip-ansi";
import { beforeAll, describe, expect, it } from "vitest";
import { formatNoModelsAvailableMessage, isNoModelsAvailableMessage } from "../src/core/auth-guidance.js";
import { parseRelayRoster, relayModelsReadiness } from "../src/core/relay-models/roster.js";
import { agentsFolded, OnboardingAgentsPanel } from "../src/modes/interactive/components/onboarding-agents-panel.js";
import { CONNECT_AI_SUBTITLE, CONNECT_AI_TITLE } from "../src/modes/interactive/components/onboarding-menu.js";
import {
	type AgentStatus,
	OnboardingAgentsFlow,
	type OnboardingAgentsPorts,
} from "../src/modes/interactive/onboarding-agents.js";
import { boxRows, choiceBox, signInChoiceRows, welcomeRows } from "../src/modes/interactive/onboarding-canvas.js";
import { firstRunPutOffLine } from "../src/modes/interactive/onboarding-steps.js";
import { initTheme } from "../src/modes/interactive/theme/theme.js";

beforeAll(() => {
	initTheme("relay");
});

const plain = (rows: readonly string[]) => rows.map((row) => stripAnsi(row));

/** A Mac with no Node.js: neither agent installed, no npm. */
function noNodePorts(
	relay: Awaited<ReturnType<NonNullable<OnboardingAgentsPorts["relayModels"]>>>,
): OnboardingAgentsPorts {
	return {
		detect: async (name): Promise<AgentStatus> => ({ name, installed: false, signedIn: false }),
		install: async () => ({ ok: false, ms: 0 }),
		login: async () => {},
		check: async () => ({ ok: true, ms: 0 }),
		envKey: () => undefined,
		npmFound: async () => false,
		relayModels: async () => relay,
	};
}

async function startedFlow(relay: Parameters<typeof noNodePorts>[0]): Promise<OnboardingAgentsFlow> {
	const flow = new OnboardingAgentsFlow(noNodePorts(relay), { onChange: () => {} });
	await flow.start();
	return flow;
}

function panelFor(flow: OnboardingAgentsFlow): OnboardingAgentsPanel {
	return new OnboardingAgentsPanel({
		header: new Container(),
		flow,
		getRows: () => 40,
		onContinue: () => {},
		onBack: () => {},
		onSkip: () => {},
	});
}

/** Every box row in `rows` is the full width, with both borders whole. */
function expectBoxesWhole(rows: readonly string[], width: number): void {
	const boxed = plain(rows).filter((row) => /^\s*[╭│╰]/u.test(row));
	expect(boxed.length).toBeGreaterThan(2);
	for (const row of boxed) {
		expect(visibleWidth(row), row).toBe(width);
		expect(row.trimStart()[0], row).toMatch(/[╭│╰]/u);
		expect(row.at(-1), row).toMatch(/[╮│╯]/u);
	}
}

describe("1 · the welcome names Relay's models", () => {
	it("says Relay works with its own models or your claude or codex, before the site has answered", () => {
		const rows = plain(welcomeRows("0.6.135"));
		expect(rows).toContain("  Give it a task. It works with Relay's own models or your claude or codex,");
		expect(rows.join("\n")).not.toContain("It runs claude or codex on it");
	});
});

describe("2 · privacy and billing say what is true", () => {
	it("the sign-in says what Relay sees on your own AI and on Relay's models, in 80 columns", () => {
		for (const relayOn of [false, true]) {
			const rows = plain(signInChoiceRows([{ label: "Continue with GitHub" }], 0, relayOn));
			const text = rows.join("\n");
			expect(text).not.toContain("never sees your code,");
			expect(text).not.toContain("prompts or files");
			expect(rows).toContain("  On your own plan or API key, Relay never sees your code or prompts.");
			expect(rows).toContain("  On Relay's models they go via Relay to Amazon Bedrock. Relay keeps no text.");
			for (const row of rows) expect(visibleWidth(row)).toBeLessThanOrEqual(80);
		}
	});

	it("the picker no longer says Relay never bills for models, nor that it uses only an AI you already have", () => {
		// 25 Nov 2026 (the TUI craft spec §3.3): Relay's models lead the list when they are on, so the title asks the
		// question and nothing under it claims the list is only the person's own AI.
		expect(CONNECT_AI_TITLE).toBe("Which AI should do the work?");
		expect(CONNECT_AI_SUBTITLE).toBe("");
		expect(CONNECT_AI_SUBTITLE).not.toContain("never bills");
	});
});

describe("3 · Relay's models on for the account, with no credits", () => {
	it("reads the site's balance_cents and its switch", () => {
		expect(parseRelayRoster({ on: true, balance_cents: 0, models: [{ slug: "glm-4.7" }] })).toMatchObject({
			balance: 0,
		});
		expect(parseRelayRoster({ balance_cents: 1250, models: [] })?.balance).toBe(12.5);
		expect(parseRelayRoster({ on: false, models: [{ slug: "glm-4.7" }] })?.on).toBe(false);
		const on = { on: true as const, models: [], plan: "free" as const, source: "live" as const };
		expect(relayModelsReadiness({ ...on, balance: 0 })).toBe("needs-credits");
		expect(relayModelsReadiness({ ...on, balance: 3 })).toBe("ready");
		expect(relayModelsReadiness(on)).toBe("ready");
		// The credits answer is asked more often than the roster: it wins when it is known.
		expect(relayModelsReadiness({ ...on, balance: 3 }, 0)).toBe("needs-credits");
		expect(relayModelsReadiness({ on: false, why: "off" }, 0)).toBe("off");
	});

	it("offers them beside claude and codex, with the command that adds credits", async () => {
		const flow = await startedFlow("needs-credits");
		expect(flow.state.relayReady).toBeUndefined();
		expect(flow.state.relayNeedsCredits).toBe(true);
		expect(flow.state.current).toBe("claude");
		const rows = plain(panelFor(flow).render(120));
		expect(rows[0]).toBe("  Connect your agents");
		expect(rows).toContain("  Relay's models    ✗ no credits yet   → no key needed · add credits: relay topup");
		expect(rows.join("\n")).toContain("needs Node.js first (nodejs.org)");
		// Skipping claude says Relay's models need only credits.
		expect(flow.choices().find((choice) => choice.id === "skip")?.detail).toBe(
			"Relay's own models need no agent, only credits: relay topup",
		);
		// Folded above Connect AI, the way to them stays on screen.
		flow.skipCurrent();
		flow.skipCurrent();
		expect(plain(agentsFolded(flow.state))[0]).toBe("✗ Relay's models · no key needed · add credits: relay topup");
	});

	it("with credits, keeps the ready path; a port that answers true is ready too", async () => {
		for (const answer of ["ready", true] as const) {
			const flow = await startedFlow(answer);
			expect(flow.state.relayReady).toBe(true);
			expect(flow.state.relayNeedsCredits).toBeUndefined();
			const rows = plain(panelFor(flow).render(120));
			expect(rows[0]).toBe("  Ready to work");
			expect(rows.join("\n")).not.toContain("no credits yet");
		}
	});

	it("off, nothing about Relay's models", async () => {
		const flow = await startedFlow("off");
		expect(plain(panelFor(flow).render(120)).join("\n")).not.toContain("Relay's models");
	});

	it("after setup, the no-AI hint names Relay's models when they are on for the account", () => {
		const off = formatNoModelsAvailableMessage();
		expect(off).toBe("No AI connected yet. Type /login to connect Claude, ChatGPT or an API key.");
		const credits = formatNoModelsAvailableMessage({ relayModels: "needs-credits" });
		expect(credits).toBe(
			"No AI connected yet. Type /login to connect Claude, ChatGPT or an API key. Or use Relay's own models, no key needed: add credits with relay topup.",
		);
		expect(formatNoModelsAvailableMessage({ relayModels: "ready" })).toContain("/model to use Relay's own models");
		// Still known for the no-AI message, whichever form a process wrote.
		expect(isNoModelsAvailableMessage(off)).toBe(true);
		expect(isNoModelsAvailableMessage(credits)).toBe(true);
		expect(isNoModelsAvailableMessage("Could not restore model x. Using y")).toBe(false);
		expect(firstRunPutOffLine(false, "needs-credits")).toBe(credits);
	});
});

describe("5 · a choice too long for its box stays inside it", () => {
	it("at 120 and 80 columns, the agent question's borders are whole and every word is kept", async () => {
		for (const width of [120, 80]) {
			const flow = await startedFlow("off");
			const rows = panelFor(flow).render(width);
			expectBoxesWhole(rows, width);
			const text = plain(rows)
				.map((row) => row.replace(/[│╭╮╰╯─]/gu, " "))
				.join(" ")
				.replace(/\s+/gu, " ");
			expect(text).toContain(
				"needs Node.js to install claude · npm isn't on this machine · get it from nodejs.org, then relay agents add claude",
			);
		}
	});

	it("wraps a detail in its own column, and any row too wide for a box", () => {
		const rows = plain(
			choiceBox(60, {
				choices: [
					{
						label: "Short",
						detail: "a detail long enough that it cannot fit beside the label in a box this narrow",
					},
					{ label: "Two" },
				],
				selected: 0,
				focused: true,
			}),
		);
		expectBoxesWhole(rows, 60);
		const detailAt = rows[1]?.indexOf("a detail") ?? -1;
		expect(detailAt).toBeGreaterThan(0);
		expect(rows[2]?.slice(0, detailAt).replace(/[│ ]/gu, "")).toBe("");
		expect(rows[2]?.[detailAt]).not.toBe(" ");
		expectBoxesWhole(
			boxRows(30, ["x".repeat(70), "fits"], (text) => text),
			30,
		);
	});
});
