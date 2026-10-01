/**
 * Claude Sonnet 5.5 and Opus 5.5 in the bundled catalogue, and what "off" means for them.
 *
 * Both reject `thinking: {type: "disabled"}` with a 400, so neither offers "off": it clamps to "low". Upstream's
 * catalogue entry for anthropic/claude-sonnet-5-5 leaves `off` out of its thinking map, which would otherwise offer it.
 * Prices are upstream's catalogue (asOf 2026-09-28), and match Anthropic's price sheet: Sonnet 5.5 is $2 / $10 per
 * million input / output tokens, $0.20 cache read and $2.50 cache write.
 */

import { describe, expect, it } from "vitest";
import { clampThinkingLevel, getModel, getSupportedThinkingLevels } from "../src/models.js";
import { streamSimple } from "../src/stream.js";
import type { Api, AssistantMessage, Context, Model } from "../src/types.js";

describe("Claude Sonnet 5.5 in the bundled catalogue", () => {
	it("is bundled for the Claude API with the catalogue's prices", () => {
		const model = getModel("anthropic", "claude-sonnet-5-5");

		expect(model).toMatchObject({
			id: "claude-sonnet-5-5",
			name: "Claude Sonnet 5.5",
			api: "anthropic-messages",
			provider: "anthropic",
			baseUrl: "https://api.anthropic.com",
			reasoning: true,
			input: ["text", "image"],
			cost: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 },
			contextWindow: 1_000_000,
			maxTokens: 128_000,
		});
	});

	it("is bundled on Bedrock's global endpoint with the same prices", () => {
		const model = getModel("amazon-bedrock", "global.anthropic.claude-sonnet-5-5");

		expect(model.api).toBe("bedrock-converse-stream");
		expect(model.cost).toEqual({ input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 });
	});
});

describe("thinking levels on Claude 5.5", () => {
	it.each<[string, Model<Api>]>([
		["anthropic/claude-sonnet-5-5", getModel("anthropic", "claude-sonnet-5-5")],
		["anthropic/claude-opus-5-5", getModel("anthropic", "claude-opus-5-5")],
		[
			"amazon-bedrock/global.anthropic.claude-sonnet-5-5",
			getModel("amazon-bedrock", "global.anthropic.claude-sonnet-5-5"),
		],
	])("%s has no off, and off clamps to low", (_name, model) => {
		expect(getSupportedThinkingLevels(model)).not.toContain("off");
		expect(getSupportedThinkingLevels(model)[0]).toBe("low");
		expect(clampThinkingLevel(model, "off")).toBe("low");
	});

	it("leaves off on Claude Sonnet 5 and Opus 5, which accept it", () => {
		expect(getSupportedThinkingLevels(getModel("anthropic", "claude-sonnet-5"))).toContain("off");
		expect(getSupportedThinkingLevels(getModel("anthropic", "claude-opus-5"))).toContain("off");
	});
});

describe("replaying signed thinking with no text", () => {
	interface CapturedMessage {
		role: string;
		content: Array<{ type: string; thinking?: string; signature?: string }>;
	}

	async function capturedAssistantContent(thinking: string, signature: string | undefined) {
		const model = getModel("anthropic", "claude-sonnet-5-5");
		const previous: AssistantMessage = {
			role: "assistant",
			content: [
				{ type: "thinking", thinking, ...(signature ? { thinkingSignature: signature } : {}) },
				{ type: "text", text: "Done." },
			],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: Date.now(),
		};
		const context: Context = {
			messages: [
				{ role: "user", content: "First", timestamp: Date.now() },
				previous,
				{ role: "user", content: "Second", timestamp: Date.now() },
			],
		};
		let messages: CapturedMessage[] | undefined;
		const stream = streamSimple({ ...model, baseUrl: "http://127.0.0.1:9" }, context, {
			apiKey: "fake-key",
			onPayload: (payload) => {
				messages = (payload as { messages: CapturedMessage[] }).messages;
				return payload;
			},
		});
		await stream.result();
		return messages?.find((message) => message.role === "assistant")?.content;
	}

	it("sends an empty signed thinking block back as it came", async () => {
		const content = await capturedAssistantContent("", "sig-abc");

		expect(content?.[0]).toEqual({ type: "thinking", thinking: "", signature: "sig-abc" });
	});

	it("still drops an empty thinking block with no signature", async () => {
		const content = await capturedAssistantContent("", undefined);

		expect(content?.map((block) => block.type)).toEqual(["text"]);
	});
});
