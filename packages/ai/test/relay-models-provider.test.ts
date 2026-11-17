import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	configureRelayModels,
	RELAY_MODELS_API,
	RELAY_ROSTER,
	relayCustomerPrice,
	relayModelsErrorFrom,
	relayModelsErrorOf,
	relaySameTierFallbacks,
	relayTaskEstimateUsd,
} from "../src/index.js";
import { streamBedrock } from "../src/providers/amazon-bedrock.js";
import { relayModelsStreams } from "../src/providers/relay-models.js";
import type { Context, Model } from "../src/types.js";
import { type FakeGateway, startFakeGateway } from "./relay-gateway-fake.js";

const { stream: streamRelayModels, streamSimple: streamSimpleRelayModels } = relayModelsStreams(streamBedrock);

const context: Context = { messages: [{ role: "user", content: "hello", timestamp: Date.now() }] };

function model(base: string, slug = "qwen3-coder-next"): Model<typeof RELAY_MODELS_API> {
	const entry = RELAY_ROSTER.find((each) => each.slug === slug)!;
	const price = relayCustomerPrice(entry.listPrice);
	return {
		id: slug,
		name: entry.label,
		api: RELAY_MODELS_API,
		provider: "relay",
		baseUrl: base,
		reasoning: false,
		input: ["text"],
		cost: { input: price.input, output: price.output, cacheRead: price.input, cacheWrite: price.input },
		contextWindow: entry.contextWindow,
		maxTokens: entry.maxTokens,
	};
}

let gateway: FakeGateway;
const savedEnv = { ...process.env };

beforeEach(async () => {
	gateway = await startFakeGateway();
	// Nothing on this machine's AWS set-up reaches the gateway.
	for (const name of ["AWS_PROFILE", "AWS_REGION", "AWS_DEFAULT_REGION", "AWS_BEARER_TOKEN_BEDROCK"]) {
		delete process.env[name];
	}
	process.env.AWS_BEDROCK_FORCE_HTTP1 = "1";
	configureRelayModels({});
});

afterEach(async () => {
	await gateway.close();
	process.env = { ...savedEnv };
	configureRelayModels({});
});

describe("the Relay provider", () => {
	it("calls the gateway's converse-stream path for the slug, with the account's token and Relay's headers", async () => {
		gateway.answer = () => ({ kind: "text", text: "hi there", input: 1_000_000, output: 1_000_000 });
		const reply = await streamSimpleRelayModels(model(gateway.base), context, {
			apiKey: "account-token",
			headers: { "x-relay-task": "t0001", "x-relay-task-limit-usd": "0.50", "x-relay-machine": "producer:abc" },
		}).result();
		expect(reply.stopReason).toBe("stop");
		expect(reply.content).toEqual([{ type: "text", text: "hi there" }]);
		expect(reply.api).toBe(RELAY_MODELS_API);
		expect(reply.provider).toBe("relay");
		expect(reply.model).toBe("qwen3-coder-next");
		// Customer price: $0.50 and $1.20 list, plus 25%.
		expect(reply.usage.cost.total).toBeCloseTo(0.625 + 1.5, 5);
		const [call] = gateway.requests;
		expect(call?.path).toBe("/api/models/model/qwen3-coder-next/converse-stream");
		expect(call?.headers.authorization).toBe("Bearer account-token");
		expect(call?.headers["x-relay-task"]).toBe("t0001");
		expect(call?.headers["x-relay-task-limit-usd"]).toBe("0.50");
		expect(call?.headers["x-relay-machine"]).toBe("producer:abc");
		// A slug, never a Bedrock id, and no AWS signature.
		expect(JSON.stringify(call?.body)).not.toContain("qwen.");
		expect(call?.headers["x-amz-content-sha256"]).toBeUndefined();
	});

	const cases: Array<{ status: number; body: unknown; code: string; line: RegExp; kind: string }> = [
		{ status: 503, body: { error: "models_off" }, code: "models_off", line: /switched off/u, kind: "quota" },
		{ status: 401, body: { error: "unauthorized" }, code: "signed_out", line: /relay login/u, kind: "auth" },
		{
			status: 402,
			body: { error: "out_of_credits", balance: 0, refillsOn: "2026-12-01" },
			code: "out_of_credits",
			line: /out of Relay credits \(\$0\.00 left\).*relay topup.*2026-12-01/u,
			kind: "quota",
		},
		{ status: 403, body: { error: "tier", tier: "frontier" }, code: "tier", line: /paid plan/u, kind: "quota" },
		{
			status: 403,
			body: { error: "task_limit", spent: 0.5, limit: 0.5 },
			code: "task_limit",
			line: /spend limit: \$0\.50 of \$0\.50/u,
			kind: "quota",
		},
	];
	for (const each of cases) {
		it(`turns ${each.status} ${each.code} into one plain line and a typed error`, async () => {
			gateway.answer = () => ({ kind: "error", status: each.status, body: each.body });
			const reply = await streamRelayModels(model(gateway.base), context, { apiKey: "t" }).result();
			expect(reply.stopReason).toBe("error");
			expect(reply.errorMessage).toMatch(each.line);
			const typed = relayModelsErrorOf(reply);
			expect(typed?.code).toBe(each.code);
			const failure = reply.diagnostics?.find((entry) => entry.type === "provider_stream_failure")?.details;
			expect(failure?.kind).toBe(each.kind);
			expect(failure?.providerErrorType).toBe(`relay:${each.code}`);
			// Account errors never move to another model.
			expect(gateway.requests).toHaveLength(1);
		});
	}

	it("falls back to the next model of the same tier on model_unavailable, and says which answered", async () => {
		gateway.answer = (slug) =>
			slug === "qwen3-coder-next"
				? { kind: "error", status: 503, body: { error: "model_unavailable" } }
				: { kind: "text", text: `from ${slug}`, input: 1_000_000, output: 0 };
		const reply = await streamRelayModels(model(gateway.base), context, { apiKey: "t" }).result();
		expect(reply.stopReason).toBe("stop");
		expect(reply.model).toBe("qwen3-coder-next");
		expect(reply.responseModel).toBe("devstral-2");
		// Priced at the model that answered: Devstral 2's $0.40 list input, plus 25%.
		expect(reply.usage.cost.input).toBeCloseTo(0.5, 5);
		expect(gateway.requests.map((each) => each.slug)).toEqual(["qwen3-coder-next", "devstral-2"]);
	});

	it("falls back on 429 too, and never to a dearer tier", async () => {
		gateway.answer = () => ({ kind: "error", status: 429, body: { error: "rate_limited" } });
		const reply = await streamRelayModels(model(gateway.base, "gpt-oss-120b"), context, { apiKey: "t" }).result();
		expect(reply.stopReason).toBe("error");
		expect(relayModelsErrorOf(reply)?.code).toBe("rate_limited");
		const tried = gateway.requests.map((each) => each.slug);
		expect(tried).toEqual(["gpt-oss-120b", "nemotron-super-3", "qwen3-coder-30b"]);
	});

	it("skips models this account may not use when it falls back", async () => {
		configureRelayModels({ allowed: (entry) => entry.slug !== "kimi-k3" });
		gateway.answer = () => ({ kind: "error", status: 503, body: { error: "model_unavailable" } });
		await streamRelayModels(model(gateway.base, "kimi-k3.1"), context, { apiKey: "t" }).result();
		expect(gateway.requests.map((each) => each.slug)).toEqual(["kimi-k3.1"]);
	});

	it("sends a test's Bedrock id in place of the slug only when the test mapping names one", async () => {
		process.env.RELAY_MODELS_TEST_BEDROCK_IDS = JSON.stringify({ "qwen3-coder-next": "qwen.qwen3-coder-next" });
		await streamRelayModels(model(gateway.base), context, { apiKey: "t" }).result();
		expect(gateway.requests[0]?.path).toBe("/api/models/model/qwen.qwen3-coder-next/converse-stream");
	});
});

describe("the roster", () => {
	it("has the ten models on and three kept off", () => {
		expect(RELAY_ROSTER.filter((each) => each.on).map((each) => each.slug)).toEqual([
			"kimi-k3.1",
			"kimi-k3",
			"glm-5",
			"qwen3-coder-next",
			"devstral-2",
			"deepseek-v3.2",
			"glm-4.7",
			"gpt-oss-120b",
			"nemotron-super-3",
			"qwen3-coder-30b",
		]);
		expect(RELAY_ROSTER.filter((each) => !each.on).map((each) => each.slug)).toEqual([
			"claude-opus-5-5",
			"claude-sonnet-5-5",
			"gpt-6.1-sol",
		]);
	});

	it("prices list times 1.25", () => {
		expect(relayCustomerPrice({ input: 4.4, output: 22 })).toEqual({ input: 5.5, output: 27.5 });
	});

	it("falls back within a tier only, to models that are on", () => {
		expect(relaySameTierFallbacks("kimi-k3.1")).toEqual(["kimi-k3"]);
		expect(relaySameTierFallbacks("glm-4.7")).toEqual(["glm-5", "qwen3-coder-next", "devstral-2", "deepseek-v3.2"]);
	});

	it("reads an error body in either shape", () => {
		expect(relayModelsErrorFrom(402, { error: { code: "out_of_credits", balance: 1.5 } }).details).toMatchObject({
			code: "out_of_credits",
			balance: 1.5,
		});
		expect(relayModelsErrorFrom(429, {}).code).toBe("rate_limited");
		expect(relayModelsErrorFrom(500, "oops").code).toBe("unknown");
	});
});

describe("prompt caching (D-117)", () => {
	it("records caching per model, and sends Converse cache points for none of the ten", () => {
		const on = RELAY_ROSTER.filter((each) => each.on);
		expect(on.every((each) => each.caching.cachePoint === false)).toBe(true);
		const mode = (slug: string) => RELAY_ROSTER.find((each) => each.slug === slug)?.caching;
		expect(mode("kimi-k3.1")).toMatchObject({ mode: "implicit", cacheRead: 0.22 });
		expect(mode("kimi-k3")?.mode).toBe("implicit");
		expect(mode("qwen3-coder-next")?.mode).toBe("none");
		expect(mode("glm-5")?.mode).toBe("unknown");
		// The models kept off are on Bedrock's list for explicit cache points.
		expect(RELAY_ROSTER.filter((each) => !each.on).every((each) => each.caching.cachePoint)).toBe(true);
	});

	it("estimates a task's cost with the cache only where the model caches", () => {
		const of = (slug: string) => RELAY_ROSTER.find((each) => each.slug === slug)!;
		// 120 calls of 65k context and 1.2k out, at $0.625 in and $1.50 out: nothing cached.
		expect(relayTaskEstimateUsd(of("qwen3-coder-next"), "hard")).toBeCloseTo(5.09, 2);
		// Kimi K3.1: 90% of the context at $0.275 cached, the rest at $5.50, and $27.50 out.
		expect(relayTaskEstimateUsd(of("kimi-k3.1"), "hard")).toBeCloseTo(10.18, 2);
	});

	it("sends cache points only for a model whose roster entry says Converse takes them", async () => {
		const plain = await streamRelayModels(model(gateway.base), context, { apiKey: "t" }).result();
		expect(plain.stopReason).toBe("stop");
		expect(JSON.stringify(gateway.requests[0]?.body)).not.toContain("cachePoint");
		configureRelayModels({
			roster: RELAY_ROSTER.map((each) =>
				each.slug === "qwen3-coder-next" ? { ...each, caching: { ...each.caching, cachePoint: true } } : each,
			),
		});
		await streamRelayModels(model(gateway.base), { ...context, systemPrompt: "You code." }, { apiKey: "t" }).result();
		expect(JSON.stringify(gateway.requests[1]?.body)).toContain("cachePoint");
	});
});
