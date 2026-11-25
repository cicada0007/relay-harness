/**
 * Out of Relay credits in the chat, as the e2e of 20 Nov 2026 found it: the error's one line was the generic "Your relay
 * plan or credit has run out for now. Add credit with relay, …", and the status line still said "credits $10.00" after
 * the gateway answered out_of_credits.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage } from "@relay/ai";
import stripAnsi from "strip-ansi";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { friendlyProviderError, RELAY_OUT_OF_CREDITS_LINE } from "../src/core/friendly-errors.js";
import { cachedCredits, creditsCachePath, noteOutOfCredits } from "../src/core/relay-credits/credits.js";
import { answerLinePart, type ReplyRow } from "../src/modes/interactive/components/answer-line.js";
import { ChatSurface, type ChatSurfaceHost } from "../src/modes/interactive/components/chat-surface.js";
import { creditsPart } from "../src/modes/interactive/components/credits-part.js";
import { initTheme } from "../src/modes/interactive/theme/theme.js";

function failed(provider: string, errorMessage: string): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: "bedrock-converse-stream",
		provider,
		model: "glm-4.7",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "error",
		errorMessage,
		timestamp: 0,
	};
}

beforeAll(() => {
	initTheme("relay");
});

const REFUSAL = '402 {"code":"out_of_credits","balance":0,"refillsOn":"2026-12-17"}';

describe("the chat's line for a reply refused for want of credits", () => {
	it("is the credits line on Relay's models, whatever words the refusal came in", () => {
		expect(RELAY_OUT_OF_CREDITS_LINE).toBe(
			"Out of Relay credits · relay topup adds more · your own plan or key still works",
		);
		expect(friendlyProviderError(failed("relay", REFUSAL))).toBe(RELAY_OUT_OF_CREDITS_LINE);
		expect(
			friendlyProviderError({
				...failed("relay", "You are out of Relay credits ($0.00 left). Add credits with relay topup."),
				diagnostics: [
					{
						type: "provider_stream_failure",
						details: { providerErrorType: "relay:out_of_credits", relay: { balance: 0 } },
					},
				] as unknown as AssistantMessage["diagnostics"],
			}),
		).toBe(RELAY_OUT_OF_CREDITS_LINE);
	});

	it("the row under it says nothing was sent, never 'answered by relay' (20 Nov 2026; one row since 25 Nov)", () => {
		const chat: unknown[] = [];
		const host = {
			appendToChat: (component: unknown) => chat.push(component),
			cwd: () => "/repo",
			requestRender: () => {},
		} as unknown as ChatSurfaceHost;
		const surface = new ChatSurface();
		surface.attach(host, [answerLinePart({ planPct: () => undefined })]);
		const line = (index: number) => stripAnsi((chat[index] as ReplyRow).render(140)[1] ?? "");
		surface.publishAgentEvent({ type: "agent_start" });
		surface.publishAgentEvent({ type: "agent_end", messages: [failed("relay", REFUSAL)] });
		expect(line(0)).toBe("  ? Not sent · out of credits");
		// Tools ran before the refusal: it stopped, and says what it did.
		surface.publishAgentEvent({ type: "agent_start" });
		surface.publishAgentEvent({ type: "tool_execution_end", toolName: "read" });
		surface.publishAgentEvent({ type: "agent_end", messages: [failed("relay", REFUSAL)] });
		expect(line(1)).toBe("  ? Stopped · out of credits");
		// Another provider's failure changed nothing and is said above, as its error: no row.
		surface.publishAgentEvent({ type: "agent_start" });
		surface.publishAgentEvent({ type: "agent_end", messages: [failed("anthropic", REFUSAL)] });
		expect(chat).toHaveLength(2);
	});

	it("leaves another provider's quota line as it was", () => {
		expect(friendlyProviderError(failed("anthropic", REFUSAL))).not.toBe(RELAY_OUT_OF_CREDITS_LINE);
	});
});

describe("the credits this machine shows, once the gateway says there are none", () => {
	let home: string;
	const NOW = Date.parse("2026-11-20T12:00:00.000Z");

	beforeEach(() => {
		home = mkdtempSync(join(tmpdir(), "credits-out-"));
		mkdirSync(join(home, "relay-account"), { recursive: true });
		writeFileSync(
			join(home, "relay-account", "account.json"),
			JSON.stringify({ server: "https://site.test", producerId: "producer:1", token: "t", githubLogin: null }),
		);
		writeFileSync(
			creditsCachePath(home),
			JSON.stringify({
				server: "https://site.test",
				producerId: "producer:1",
				fetchedAt: new Date(NOW - 60_000).toISOString(),
				credits: { balance: 10, byKind: { monthly: 0, gift: 10, topup: 0 } },
			}),
		);
	});

	afterEach(() => rmSync(home, { recursive: true, force: true }));

	it("are none at once, not the $10.00 read a minute before", () => {
		expect(cachedCredits(home, NOW)?.credits.balance).toBe(10);
		expect(noteOutOfCredits(home, NOW)?.credits).toMatchObject({
			balance: 0,
			byKind: { monthly: 0, gift: 0, topup: 0 },
		});
		expect(cachedCredits(home, NOW)?.credits.balance).toBe(0);
	});

	it("the chat notes it and asks the site again when a reply ends on out_of_credits", () => {
		const noted: number[] = [];
		const asked: boolean[] = [];
		const host = {
			appendToChat: () => {},
			requestRender: () => {},
			now: () => NOW,
			board: () => undefined,
		} as unknown as ChatSurfaceHost;
		const surface = new ChatSurface();
		surface.attach(host, [
			creditsPart({
				agentDir: home,
				credits: () => undefined,
				refresh: (force) => asked.push(force),
				outOfCredits: (balance) => noted.push(balance),
				cloud: () => undefined,
			}),
		]);
		asked.length = 0;
		surface.publishAgentEvent({
			type: "agent_end",
			messages: [failed("relay", REFUSAL) as unknown as { role: string }],
		});
		expect(noted).toEqual([0]);
		expect(asked).toEqual([true]);
		// Any other ending notes nothing.
		surface.publishAgentEvent({ type: "agent_end", messages: [{ role: "assistant", provider: "relay" }] });
		expect(noted).toEqual([0]);
	});
});
