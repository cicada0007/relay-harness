/**
 * Claude Sonnet 5.5 and Opus 5.5 in the bundled catalogue, and what "off" means for them.
 *
 * Both reject `thinking: {type: "disabled"}` with a 400, so neither offers "off": it clamps to "low". Upstream's
 * catalogue entry for anthropic/claude-sonnet-5-5 leaves `off` out of its thinking map, which would otherwise offer it.
 * Prices are upstream's catalogue (asOf 2026-09-28) with one correction from Anthropic's price page (15 Oct 2026): a
 * cache hit on Sonnet 5.5 is 5% of input, $0.10 per million, where upstream lists $0.20 (src/model-cost-corrections.ts).
 * Sonnet 5.5 is $2 / $10 per million input / output tokens and $2.50 cache write.
 *
 * Claude Haiku 5.5 is not in upstream's catalogue yet; this fork bundles it. It does accept "off", and its prompts over
 * 100,000 tokens are billed at higher prices, which calculateCost applies to the whole request.
 */

import { describe, expect, it } from "vitest";
import { calculateCost, clampThinkingLevel, getModel, getSupportedThinkingLevels } from "../src/models.js";
import { streamSimple } from "../src/stream.js";
import type { Api, AssistantMessage, Context, Model } from "../src/types.js";

describe("Claude Sonnet 5.5 in the bundled catalogue", () => {
	it("is bundled for the Claude API with Anthropic's prices", () => {
		const model = getModel("anthropic", "claude-sonnet-5-5");

		expect(model).toMatchObject({
			id: "claude-sonnet-5-5",
			name: "Claude Sonnet 5.5",
			api: "anthropic-messages",
			provider: "anthropic",
			baseUrl: "https://api.anthropic.com",
			reasoning: true,
			input: ["text", "image"],
			cost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
			contextWindow: 1_000_000,
			maxTokens: 128_000,
		});
	});

	// Bedrock's own cache-read price was not checked, so its entry keeps upstream's; the correction covers the Claude API.
	it("is bundled on Bedrock's global endpoint with upstream's prices", () => {
		const model = getModel("amazon-bedrock", "global.anthropic.claude-sonnet-5-5");

		expect(model.api).toBe("bedrock-converse-stream");
		expect(model.cost).toEqual({ input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 });
	});
});

describe("Claude Haiku 5.5 in the bundled catalogue", () => {
	const haiku = getModel("anthropic", "claude-haiku-5-5");

	it("is bundled for the Claude API with both of Anthropic's price tiers", () => {
		expect(haiku).toMatchObject({
			id: "claude-haiku-5-5",
			name: "Claude Haiku 5.5",
			api: "anthropic-messages",
			provider: "anthropic",
			baseUrl: "https://api.anthropic.com",
			reasoning: true,
			input: ["text", "image"],
			contextWindow: 1_000_000,
			maxTokens: 128_000,
		});
		expect(haiku.cost).toEqual({
			input: 0.1,
			output: 0.5,
			cacheRead: 0.01,
			cacheWrite: 0.125,
			longContext: { above: 100_000, input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite: 0.625 },
		});
	});

	it("offers off, which it accepts, and every effort up to max", () => {
		expect(getSupportedThinkingLevels(haiku)).toEqual(["off", "low", "medium", "high", "xhigh", "max"]);
	});
});

describe("prices for long prompts", () => {
	const haiku = getModel("anthropic", "claude-haiku-5-5");
	const usage = (input: number, output: number, cacheRead: number, cacheWrite: number) => ({
		input,
		output,
		cacheRead,
		cacheWrite,
		totalTokens: input + output + cacheRead + cacheWrite,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	});

	it("bills a prompt of 100,000 tokens or fewer at the base prices", () => {
		const cost = calculateCost(haiku, usage(40_000, 1_000, 50_000, 10_000));
		expect(cost.input).toBeCloseTo(0.004);
		expect(cost.output).toBeCloseTo(0.0005);
		expect(cost.cacheRead).toBeCloseTo(0.0005);
		expect(cost.cacheWrite).toBeCloseTo(0.00125);
	});

	it("bills the whole request at the long-context prices once the prompt passes 100,000 tokens", () => {
		const cost = calculateCost(haiku, usage(40_000, 1_000, 50_000, 10_001));
		expect(cost.input).toBeCloseTo(0.02);
		expect(cost.output).toBeCloseTo(0.0025);
		expect(cost.cacheRead).toBeCloseTo(0.0025);
		expect(cost.cacheWrite).toBeCloseTo(0.006250625);
	});

	it("scales a cache-write override from the base input price into the long-context tier", () => {
		// A 1-hour write is 2x input: $0.20 per million at the base price, so $1.00 per million past 100,000 tokens.
		const cost = calculateCost(haiku, usage(150_000, 0, 0, 1_000_000), { cacheWrite: 0.2 });
		expect(cost.cacheWrite).toBeCloseTo(1);
	});

	it("leaves models without long-context prices on their one price", () => {
		const sonnet = getModel("anthropic", "claude-sonnet-5-5");
		const cost = calculateCost(sonnet, usage(900_000, 0, 0, 0));
		expect(cost.input).toBeCloseTo(1.8);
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
