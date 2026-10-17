import { describe, expect, it } from "vitest";
import { getModel } from "../src/models.js";
import { streamSimple } from "../src/stream.js";
import type { Model, SimpleStreamOptions } from "../src/types.js";

/** The request body Relay would send, captured before the request fails against a closed local port. */
async function maxTokensSent(model: Model<"anthropic-messages">, options: SimpleStreamOptions): Promise<number> {
	let sent: number | undefined;
	const s = streamSimple(
		{ ...model, baseUrl: "http://127.0.0.1:9" },
		{ messages: [{ role: "user", content: "Hello", timestamp: Date.now() }] },
		{
			...options,
			apiKey: "fake-key",
			maxRetries: 0,
			onPayload: (payload) => {
				sent = (payload as { max_tokens: number }).max_tokens;
				return payload;
			},
		},
	);
	await s.result();
	if (sent === undefined) throw new Error("no payload was built");
	return sent;
}

describe("max_tokens for adaptive-thinking Claude models", () => {
	const haiku = getModel("anthropic", "claude-haiku-5-5") as Model<"anthropic-messages">;

	it("asks for the model's full output limit when thinking is on", async () => {
		// Round 1 of relay-bench: at the old 32k default, a reply that was all thinking ended Terminal-Bench runs.
		expect(haiku.maxTokens).toBeGreaterThan(32_000);
		expect(await maxTokensSent(haiku, { reasoning: "medium" })).toBe(haiku.maxTokens);
	});

	it("keeps a limit the caller set", async () => {
		expect(await maxTokensSent(haiku, { reasoning: "medium", maxTokens: 4096 })).toBe(4096);
	});

	it("leaves the shared default when thinking is off", async () => {
		expect(await maxTokensSent(haiku, {})).toBe(32_000);
	});
});
