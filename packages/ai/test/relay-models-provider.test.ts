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
import { relayModelsStreams, toRelayFailure } from "../src/providers/relay-models.js";
import type { Context, Model } from "../src/types.js";
import { type FakeGateway, startFakeGateway } from "./relay-gateway-fake.js";

const { stream: streamRelayModels, streamSimple: streamSimpleRelayModels } = relayModelsStreams(streamBedrock);

const context: Context = { messages: [{ role: "user", content: "hello", timestamp: Date.now() }] };

function model(base: string, slug = "glm-4.7"): Model<typeof RELAY_MODELS_API> {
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
		expect(reply.model).toBe("glm-4.7");
		// Customer price: $0.60 and $2.20 list, plus 25%.
		expect(reply.usage.cost.total).toBeCloseTo(0.75 + 2.75, 5);
		const [call] = gateway.requests;
		expect(call?.path).toBe("/api/models/model/glm-4.7/converse-stream");
		expect(call?.headers.authorization).toBe("Bearer account-token");
		expect(call?.headers["x-relay-task"]).toBe("t0001");
		expect(call?.headers["x-relay-task-limit-usd"]).toBe("0.50");
		expect(call?.headers["x-relay-machine"]).toBe("producer:abc");
		// A slug, never a Bedrock id, and no AWS signature.
		expect(JSON.stringify(call?.body)).not.toContain("zai.");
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
		{
			status: 403,
			body: { error: "tier", tier: "frontier" },
			code: "tier",
			line: /does not open .* to this account yet/u,
			kind: "quota",
		},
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

	// 20 Nov 2026: the gateway's refusals as it really sends them, `{ code, message }` with `x-amzn-errortype`. A paused
	// gateway pauses every Relay model, so the provider never walks the tier asking each one (the e2e run asked three).
	for (const code of ["models_off", "models_busy"] as const) {
		it(`reads a real 503 ${code} once, with when the models are back, and never asks another model`, async () => {
			gateway.answer = () => ({
				kind: "error",
				status: 503,
				body: { code, message: "Relay models are off right now.", resumes_at: "2026-11-21T00:00:00.000Z" },
				headers: { "x-amzn-errortype": code },
			});
			const reply = await streamRelayModels(model(gateway.base), context, { apiKey: "t" }).result();
			expect(reply.stopReason).toBe("error");
			const typed = relayModelsErrorOf(reply);
			expect(typed?.code).toBe(code);
			expect(typed?.fallsBack).toBe(false);
			expect(typed?.details.resumesAt).toBe("2026-11-21T00:00:00.000Z");
			expect(reply.errorMessage).toMatch(code === "models_off" ? /paused for today/u : /busy today/u);
			const failure = reply.diagnostics?.find((entry) => entry.type === "provider_stream_failure")?.details;
			expect(failure?.kind).toBe("quota");
			expect(gateway.requests.map((each) => each.slug)).toEqual(["glm-4.7"]);
		});
	}

	it("falls back to the next model of the same tier on model_unavailable, and says which answered", async () => {
		gateway.answer = (slug) =>
			slug === "glm-4.7"
				? { kind: "error", status: 503, body: { error: "model_unavailable" } }
				: { kind: "text", text: `from ${slug}`, input: 1_000_000, output: 0 };
		const reply = await streamRelayModels(model(gateway.base), context, { apiKey: "t" }).result();
		expect(reply.stopReason).toBe("stop");
		expect(reply.model).toBe("glm-4.7");
		// The next of the tier from another family that may write code: never GLM-5, never DeepSeek V3.2 (D-119).
		expect(reply.responseModel).toBe("minimax-m2.5");
		// Priced at the model that answered: MiniMax M2.5's $0.30 list input, plus 25%.
		expect(reply.usage.cost.input).toBeCloseTo(0.375, 5);
		expect(gateway.requests.map((each) => each.slug)).toEqual(["glm-4.7", "minimax-m2.5"]);
	});

	it("falls back on 429 too, and never to a dearer tier", async () => {
		gateway.answer = () => ({ kind: "error", status: 429, body: { error: "rate_limited" } });
		const reply = await streamRelayModels(model(gateway.base, "glm-4.7"), context, { apiKey: "t" }).result();
		expect(reply.stopReason).toBe("error");
		expect(relayModelsErrorOf(reply)?.code).toBe("rate_limited");
		const tried = gateway.requests.map((each) => each.slug);
		expect(tried).toEqual(["glm-4.7", "minimax-m2.5", "minimax-m2", "kimi-k2.5", "minimax-m2.1"]);
	});

	it("skips models this account may not use when it falls back", async () => {
		configureRelayModels({ allowed: (entry) => entry.tier === "frontier" });
		gateway.answer = () => ({ kind: "error", status: 503, body: { error: "model_unavailable" } });
		await streamRelayModels(model(gateway.base, "kimi-k3.1"), context, { apiKey: "t" }).result();
		// Kimi K3 is the same family, and no cheaper model is allowed here: nothing else is asked.
		expect(gateway.requests.map((each) => each.slug)).toEqual(["kimi-k3.1"]);
	});

	it("a frontier model with no other family in its tier goes to a cheaper tier's writer, never Kimi K3", async () => {
		gateway.answer = (slug) =>
			slug === "kimi-k3.1"
				? { kind: "error", status: 503, body: { error: "model_unavailable" } }
				: { kind: "text", text: "ok" };
		const reply = await streamRelayModels(model(gateway.base, "kimi-k3.1"), context, { apiKey: "t" }).result();
		expect(reply.responseModel).toBe("glm-4.7");
		expect(gateway.requests.map((each) => each.slug)).toEqual(["kimi-k3.1", "glm-4.7"]);
	});

	// 24 Nov 2026: /effort reaches Relay's models as Bedrock's `reasoning_effort`, measured per model (relay-models.ts).
	describe("how hard the model thinks", () => {
		const fieldsOf = (index = 0) =>
			(gateway.requests[index]?.body as { additionalModelRequestFields?: unknown } | undefined)
				?.additionalModelRequestFields;

		it("sends reasoning_effort high for high and none for off, on a model that takes the setting", async () => {
			await streamSimpleRelayModels(model(gateway.base, "glm-4.7"), context, {
				apiKey: "t",
				reasoning: "high",
			}).result();
			await streamSimpleRelayModels(model(gateway.base, "glm-4.7"), context, {
				apiKey: "t",
				reasoning: "off",
			}).result();
			await streamSimpleRelayModels(model(gateway.base, "kimi-k3.1"), context, {
				apiKey: "t",
				reasoning: "high",
			}).result();
			expect(fieldsOf(0)).toEqual({ reasoning_effort: "high" });
			expect(fieldsOf(1)).toEqual({ reasoning_effort: "none" });
			expect(fieldsOf(2)).toEqual({ reasoning_effort: "high" });
		});

		it("sends a level the model does not offer as the nearest it does, upward first", async () => {
			await streamSimpleRelayModels(model(gateway.base, "nemotron-super-3"), context, {
				apiKey: "t",
				reasoning: "medium",
			}).result();
			await streamSimpleRelayModels(model(gateway.base, "deepseek-v3.2"), context, {
				apiKey: "t",
				reasoning: "max",
			}).result();
			expect(fieldsOf(0)).toEqual({ reasoning_effort: "high" });
			expect(fieldsOf(1)).toEqual({ reasoning_effort: "high" });
		});

		it("sends no field when no level is asked, or the model takes no setting", async () => {
			await streamSimpleRelayModels(model(gateway.base, "glm-4.7"), context, { apiKey: "t" }).result();
			for (const slug of ["kimi-k3", "minimax-m2.5", "minimax-m2", "minimax-m2.1"]) {
				await streamSimpleRelayModels(model(gateway.base, slug), context, {
					apiKey: "t",
					reasoning: "high",
				}).result();
			}
			await streamRelayModels(model(gateway.base, "glm-4.7"), context, { apiKey: "t" }).result();
			expect(gateway.requests).toHaveLength(6);
			for (let index = 0; index < 6; index++) expect(fieldsOf(index)).toBeUndefined();
		});

		it("gives a fallback of the tier its own setting for the level, or none when it takes none", async () => {
			gateway.answer = (slug) =>
				slug === "kimi-k3.1" || slug === "glm-4.7"
					? { kind: "error", status: 503, body: { error: "model_unavailable" } }
					: { kind: "text", text: `from ${slug}` };
			const reply = await streamSimpleRelayModels(model(gateway.base, "kimi-k3.1"), context, {
				apiKey: "t",
				reasoning: "high",
			}).result();
			expect(gateway.requests.map((each) => each.slug)).toEqual(["kimi-k3.1", "glm-4.7", "minimax-m2.5"]);
			expect(reply.responseModel).toBe("minimax-m2.5");
			expect(fieldsOf(0)).toEqual({ reasoning_effort: "high" });
			expect(fieldsOf(1)).toEqual({ reasoning_effort: "high" });
			expect(fieldsOf(2)).toBeUndefined();
		});
	});

	it("sends a test's Bedrock id in place of the slug only when the test mapping names one", async () => {
		process.env.RELAY_MODELS_TEST_BEDROCK_IDS = JSON.stringify({ "glm-4.7": "zai.glm-4.7" });
		await streamRelayModels(model(gateway.base), context, { apiKey: "t" }).result();
		expect(gateway.requests[0]?.path).toBe("/api/models/model/zai.glm-4.7/converse-stream");
	});
});

describe("the roster", () => {
	it("has the exam's ten models on and three kept off, with two that never write code", () => {
		expect(RELAY_ROSTER.filter((each) => each.on).map((each) => each.slug)).toEqual([
			"kimi-k3.1",
			"kimi-k3",
			"glm-4.7",
			"minimax-m2.5",
			"deepseek-v3.2",
			"minimax-m2",
			"kimi-k2.5",
			"glm-5",
			"minimax-m2.1",
			"nemotron-super-3",
		]);
		expect(RELAY_ROSTER.filter((each) => !each.on).map((each) => each.slug)).toEqual([
			"claude-opus-5-5",
			"claude-sonnet-5-5",
			"gpt-6.1-sol",
		]);
		expect(RELAY_ROSTER.filter((each) => each.on && !each.writesCode).map((each) => each.slug)).toEqual([
			"deepseek-v3.2",
			"nemotron-super-3",
		]);
		expect(RELAY_ROSTER.filter((each) => each.tier === "frontier" && each.on).map((each) => each.slug)).toEqual([
			"kimi-k3.1",
			"kimi-k3",
		]);
		expect(RELAY_ROSTER.find((each) => each.slug === "glm-4.7")?.exam).toEqual({
			tests: 0.98,
			solved: 6.3,
			usdPerProject: 0.006,
		});
		expect(RELAY_ROSTER.find((each) => each.slug === "minimax-m2.5")?.family).toBe("MiniMax");
	});

	it("prices list times 1.25", () => {
		expect(relayCustomerPrice({ input: 4.4, output: 22 })).toEqual({ input: 5.5, output: 27.5 });
	});

	it("falls back within a tier only, to models that are on", () => {
		// Kimi K3 is the same family: the cheaper tier's writers of another family.
		expect(relaySameTierFallbacks("kimi-k3.1")).toEqual([
			"glm-4.7",
			"minimax-m2.5",
			"minimax-m2",
			"glm-5",
			"minimax-m2.1",
		]);
		// A writer goes only to writers of another family.
		expect(relaySameTierFallbacks("glm-4.7")).toEqual(["minimax-m2.5", "minimax-m2", "kimi-k2.5", "minimax-m2.1"]);
		// A reviewer may go to any other family.
		expect(relaySameTierFallbacks("deepseek-v3.2")).toEqual([
			"minimax-m2",
			"kimi-k2.5",
			"glm-5",
			"minimax-m2.1",
			"nemotron-super-3",
			"glm-4.7",
			"minimax-m2.5",
		]);
	});

	it("reads an error body in either shape", () => {
		expect(relayModelsErrorFrom(402, { error: { code: "out_of_credits", balance: 1.5 } }).details).toMatchObject({
			code: "out_of_credits",
			balance: 1.5,
		});
		expect(relayModelsErrorFrom(429, {}).code).toBe("rate_limited");
		expect(relayModelsErrorFrom(500, "oops").code).toBe("service_error"); // 25 Nov 2026: a 5xx that is not a gateway answer
	});
});

describe("prompt caching (D-117)", () => {
	it("records caching per model, and sends Converse cache points for none of the ten", () => {
		const on = RELAY_ROSTER.filter((each) => each.on);
		expect(on.every((each) => each.caching.cachePoint === false)).toBe(true);
		const mode = (slug: string) => RELAY_ROSTER.find((each) => each.slug === slug)?.caching;
		expect(mode("kimi-k3.1")).toMatchObject({ mode: "implicit", cacheRead: 0.22 });
		expect(mode("kimi-k3")?.mode).toBe("implicit");
		expect(mode("minimax-m2.5")?.mode).toBe("unknown");
		expect(mode("glm-5")?.mode).toBe("unknown");
		// The models kept off are on Bedrock's list for explicit cache points.
		expect(RELAY_ROSTER.filter((each) => !each.on).every((each) => each.caching.cachePoint)).toBe(true);
	});

	it("estimates a task's cost with the cache only where the model caches", () => {
		const of = (slug: string) => RELAY_ROSTER.find((each) => each.slug === slug)!;
		// 120 calls of 65k context and 1.2k out, at $0.75 in and $2.75 out: nothing cached.
		expect(relayTaskEstimateUsd(of("glm-4.7"), "hard")).toBeCloseTo(6.25, 2);
		// Kimi K3.1: 90% of the context at $0.275 cached, the rest at $5.50, and $27.50 out.
		expect(relayTaskEstimateUsd(of("kimi-k3.1"), "hard")).toBeCloseTo(10.18, 2);
	});

	it("sends cache points only for a model whose roster entry says Converse takes them", async () => {
		const plain = await streamRelayModels(model(gateway.base), context, { apiKey: "t" }).result();
		expect(plain.stopReason).toBe("stop");
		expect(JSON.stringify(gateway.requests[0]?.body)).not.toContain("cachePoint");
		configureRelayModels({
			roster: RELAY_ROSTER.map((each) =>
				each.slug === "glm-4.7" ? { ...each, caching: { ...each.caching, cachePoint: true } } : each,
			),
		});
		await streamRelayModels(model(gateway.base), { ...context, systemPrompt: "You code." }, { apiKey: "t" }).result();
		expect(JSON.stringify(gateway.requests[1]?.body)).toContain("cachePoint");
	});
});

describe("the gateway failing outright (25 Nov 2026)", () => {
	it("reads Cloudflare's HTML 500, which the SDK fails to parse, as a retryable service error with a plain line", () => {
		// What the SDK threw live: the HTML page read as JSON, with the HTTP response on the hidden $response field.
		const parse = Object.assign(new SyntaxError('JSON Parse error: Unexpected identifier "error"'), {
			$response: { statusCode: 500 },
		});
		const failure = toRelayFailure(parse, "glm-4.7") as Error & { kind?: string; details?: Record<string, unknown> };
		expect(failure.message).toBe("Relay's model service had an error (HTTP 500). Relay tries again in a moment.");
		expect(JSON.stringify(failure)).toContain("relay:service_error");
		// A parse error with no status is still the SDK's own (nothing to say about the service).
		const bare = new SyntaxError("JSON Parse error");
		expect(toRelayFailure(bare, "glm-4.7")).toBe(bare);
	});
});
