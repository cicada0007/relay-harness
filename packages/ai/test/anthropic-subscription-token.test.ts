/**
 * The Anthropic provider takes API keys only. A Claude subscription token passed as one is refused before any request,
 * and every request it builds is a plain API-key request: no Claude Code system prompt or tool names.
 */

import { describe, expect, it } from "vitest";
import { getModel } from "../src/models.js";
import { streamSimple } from "../src/stream.js";
import type { Context, Model } from "../src/types.js";

// Built so this file does not carry a token-shaped literal.
const SUBSCRIPTION_TOKEN = ["sk", "ant", "oat01", "test"].join("-");

const context: Context = {
	systemPrompt: "You are Relay.",
	messages: [{ role: "user", content: "Hello", timestamp: Date.now() }],
	tools: [{ name: "read", description: "Read a file", parameters: { type: "object", properties: {} } as never }],
};

function offline(): Model<"anthropic-messages"> {
	// Port 9 (discard) on loopback: nothing answers, so no request leaves the machine.
	return { ...getModel("anthropic", "claude-sonnet-4-5"), baseUrl: "http://127.0.0.1:9" };
}

describe("Anthropic provider credentials", () => {
	it("refuses a Claude subscription token before building a request", async () => {
		let built = false;
		const result = await streamSimple(offline(), context, {
			apiKey: SUBSCRIPTION_TOKEN,
			onPayload: (payload) => {
				built = true;
				return payload;
			},
		}).result();

		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("This is a Claude subscription token, not an Anthropic API key.");
		expect(built).toBe(false);
	});

	it("sends an API key's request with Relay's own system prompt and tool names", async () => {
		let payload: { system?: Array<{ text: string }>; tools?: Array<{ name: string }> } | undefined;
		await streamSimple(offline(), context, {
			apiKey: "test-anthropic-key",
			onPayload: (built) => {
				payload = built as typeof payload;
				return built;
			},
		}).result();

		expect(payload?.system?.map((block) => block.text)).toEqual(["You are Relay."]);
		expect(payload?.tools?.map((tool) => tool.name)).toEqual(["read"]);
	});
});
