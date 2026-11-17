import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { streamOpenAICompletions } from "../src/providers/openai-completions.js";
import type { Model } from "../src/types.js";

// A billing quota on Chat Completions must read as a quota, or a session retries it like a rate limit for as long as its
// retries last (found 7 Nov 2026: 1,008 refused calls over two hours after a run's spend cap).
describe("a Chat Completions provider's refusal", () => {
	let server: Server;
	let baseUrl: string;
	const answers: Record<string, { status: number; body: unknown }> = {
		quota: {
			status: 429,
			body: { error: { type: "insufficient_quota", code: "insufficient_quota", message: "no more" } },
		},
		slow: { status: 429, body: { error: { type: "rate_limit_exceeded", message: "slow down" } } },
	};

	beforeAll(async () => {
		server = createServer((req, res) => {
			req.resume();
			req.on("end", () => {
				const answer = answers[String(req.headers["x-case"])] ?? answers.quota;
				res.writeHead(answer?.status ?? 500, { "content-type": "application/json" });
				res.end(JSON.stringify(answer?.body));
			});
		});
		await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
		baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
	});
	afterAll(() => {
		server.close();
	});

	const kindOf = async (which: string): Promise<unknown> => {
		const model: Model<"openai-completions"> = {
			id: "m",
			name: "m",
			api: "openai-completions",
			provider: "openai",
			baseUrl,
			headers: { "x-case": which },
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 1000,
			maxTokens: 100,
		};
		const stream = streamOpenAICompletions(model, { messages: [{ role: "user", content: "hi", timestamp: 0 }] }, {
			apiKey: "k",
			maxRetries: 0,
		} as never);
		const message = await stream.result();
		expect(message.stopReason).toBe("error");
		return message.diagnostics?.find((d) => d.type === "provider_stream_failure")?.details?.kind;
	};

	it("says a billing quota is a quota", async () => {
		expect(await kindOf("quota")).toBe("quota");
	});

	it("still says a rate limit is a rate limit", async () => {
		expect(await kindOf("slow")).toBe("rate_limit");
	});
});
