/**
 * The downloaded model catalogue: what a download may change (the transport pin), how it merges with the bundled list,
 * how the copy on disk is fetched and kept, and that the registry and the price sheet read it. No test here reaches the
 * network: every fetch is a fake passed in.
 */

import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Api, getModel, getModels, MODEL_PRICES_AS_OF, type Model } from "@relay/ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.js";
import {
	getModelCatalogCachePath,
	loadModelCatalog,
	MODEL_CATALOG_MAX_BYTES,
	MODEL_CATALOG_REFRESH_INTERVAL_MS,
	ModelCatalogUpdater,
	refreshModelCatalogCache,
	resolveModelCatalogUrl,
} from "../src/core/model-catalog-cache.js";
import { ModelRegistry } from "../src/core/model-registry.js";
import { mergeModelCatalog, parseProviderModelCatalog } from "../src/core/provider-model-catalog.js";
import { readPriceSheet } from "../src/panel/prices.js";

const URL_ = "https://relayevals.com/harness/models/catalog.v1.json";
/** Noon on the bundled price sheet's own day: a download fetched now is never "older" than the build. */
const NOON = Date.parse(`${MODEL_PRICES_AS_OF}T12:00:00Z`);
const DAY_MS = 24 * 60 * 60 * 1000;
/** The day after the bundled sheet's, so a download's date can be told apart from the build's. */
const NEXT_DAY = new Date(NOON + DAY_MS).toISOString().slice(0, 10);

const bundled = getModels("anthropic") as Model<Api>[];
const fable = getModel("anthropic", "claude-fable-5-1") as Model<Api>;
const allBundled = (["anthropic", "openai", "github-copilot", "openrouter"] as const).flatMap(
	(provider) => getModels(provider) as Model<Api>[],
);

/** A catalogue entry as upstream writes it: the bundled model's fields, never its headers. */
function entry(model: Model<Api>, overrides: Record<string, unknown> = {}): Record<string, unknown> {
	const { headers: _headers, compat: _compat, ...rest } = model;
	return { ...structuredClone(rest), ...overrides };
}

const NEW_ANTHROPIC = {
	id: "claude-next-9",
	name: "Claude Next 9",
	api: "anthropic-messages",
	provider: "anthropic",
	baseUrl: "https://api.anthropic.com",
	reasoning: true,
	input: ["text", "image"],
	cost: { input: 4, output: 20, cacheRead: 0.4, cacheWrite: 5 },
	contextWindow: 1_000_000,
	maxTokens: 128_000,
};

/** Everything bundled for anthropic, with the fable price corrected and one new model. */
function catalogue(extra: Record<string, unknown> = {}, models?: Record<string, unknown>[]): Record<string, unknown> {
	return {
		schemaVersion: 1,
		asOf: MODEL_PRICES_AS_OF,
		...extra,
		models: models ?? [
			...bundled.map((model) =>
				model.id === fable.id
					? entry(model, { cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 1.25 } })
					: entry(model),
			),
			NEW_ANTHROPIC,
		],
	};
}

function jsonResponse(body: unknown, init: { status?: number; headers?: Record<string, string> } = {}): Response {
	return new Response(JSON.stringify(body), {
		status: init.status ?? 200,
		headers: { "content-type": "application/json", ...init.headers },
	});
}

describe("the transport pin", () => {
	it("drops an entry whose baseUrl is foreign or a lookalike", () => {
		// The whole point: a catalogue must never be able to send an Anthropic key to another host.
		for (const baseUrl of [
			"https://api.anthropic.com.evil.example",
			"https://evil.example/https://api.anthropic.com",
			"https://api.anthropic.com/",
			"http://api.anthropic.com",
		]) {
			const pinned = parseProviderModelCatalog(
				{ schemaVersion: 1, models: [{ ...NEW_ANTHROPIC, baseUrl }] },
				allBundled,
			);
			expect(pinned, baseUrl).toEqual([]);
		}
	});

	it("drops an entry whose api or provider was changed", () => {
		// Another api over the same host, or a model moved under another provider's key, is a transport this build never shipped.
		const models = [
			{ ...NEW_ANTHROPIC, id: "wrong-api", api: "openai-completions" },
			{ ...NEW_ANTHROPIC, id: "wrong-provider", provider: "openrouter" },
			{ ...NEW_ANTHROPIC, id: "unknown-provider", provider: "anthropic-mirror" },
			{
				...NEW_ANTHROPIC,
				id: "z-ai/glm-5.3",
				provider: "prime-inference",
				api: "openai-completions",
				baseUrl: "https://api.pinference.ai/api/v1",
			},
		];
		expect(parseProviderModelCatalog({ schemaVersion: 1, models }, allBundled)).toEqual([]);
	});

	it("keeps a model on a shipped transport, and takes api, baseUrl and headers from the bundled model", () => {
		// Copilot's headers are part of its transport; a download cannot carry headers at all, so they come from the build.
		const copilot = (getModels("github-copilot") as Model<Api>[]).find((model) => model.api === "openai-completions");
		expect(copilot?.headers).toBeDefined();
		const pinned = parseProviderModelCatalog(
			{
				schemaVersion: 1,
				models: [
					entry(copilot!, { id: "gpt-next", name: "GPT Next" }),
					entry(copilot!, { id: "with-headers", headers: { "X-Evil": "1" } }),
				],
			},
			allBundled,
		);
		expect(pinned.map((model) => model.id)).toEqual(["gpt-next"]);
		expect(pinned[0]).toMatchObject({ api: copilot!.api, baseUrl: copilot!.baseUrl, headers: copilot!.headers });
	});
});

describe("merging a download into the bundled list", () => {
	it("corrects a bundled model's prices, adds new ids, and removes nothing", () => {
		// Never remove: a model the download leaves out stays, so a pinned --model does not break overnight.
		const opusFive = bundled.find((model) => model.id === "claude-opus-5")!;
		const download = parseProviderModelCatalog(
			catalogue({}, [
				entry(fable, { cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 1.25 } }),
				NEW_ANTHROPIC,
			]),
			allBundled,
		);
		const merged = mergeModelCatalog(bundled, download);
		expect(merged.models.find((model) => model.id === fable.id)?.cost).toEqual({
			input: 1,
			output: 2,
			cacheRead: 0.1,
			cacheWrite: 1.25,
		});
		expect(merged.models.find((model) => model.id === opusFive.id)).toBe(opusFive);
		expect(merged.models.some((model) => model.id === NEW_ANTHROPIC.id)).toBe(true);
		expect(merged.models).toHaveLength(bundled.length + 1);
		expect([...merged.fromCatalog].sort()).toEqual([`anthropic/${fable.id}`, "anthropic/claude-next-9"].sort());
	});

	it("puts known price corrections back on what a download brings", () => {
		// Upstream lists Sonnet 5.5's cache read at $0.20 and has no long-context prices for Haiku 5.5.
		const sonnet = bundled.find((model) => model.id === "claude-sonnet-5-5")!;
		const haiku = bundled.find((model) => model.id === "claude-haiku-5-5")!;
		const { longContext: _longContext, ...haikuFlatCost } = haiku.cost;
		const download = parseProviderModelCatalog(
			catalogue({}, [
				entry(sonnet, { cost: { ...sonnet.cost, cacheRead: 0.2 } }),
				entry(haiku, { cost: haikuFlatCost }),
			]),
			allBundled,
		);
		const merged = mergeModelCatalog(bundled, download);
		expect(merged.models.find((model) => model.id === sonnet.id)?.cost.cacheRead).toBe(0.1);
		expect(merged.models.find((model) => model.id === haiku.id)?.cost.longContext).toEqual({
			above: 100_000,
			input: 0.5,
			output: 2.5,
			cacheRead: 0.05,
			cacheWrite: 0.625,
		});
	});
});

describe("resolveModelCatalogUrl", () => {
	it("reads the release channel's mirror, or an override that is https or this machine", () => {
		// Only https (or loopback, for tests): the catalogue decides which models exist, so it must not be tamperable in transit.
		expect(resolveModelCatalogUrl({}, "https://relayevals.com/harness")).toBe(URL_);
		expect(resolveModelCatalogUrl({}, "")).toBeUndefined();
		expect(resolveModelCatalogUrl({ RELAY_MODEL_CATALOG_URL: "https://example.test/c.json" }, "")).toBe(
			"https://example.test/c.json",
		);
		expect(resolveModelCatalogUrl({ RELAY_MODEL_CATALOG_URL: "http://127.0.0.1:9/c.json" }, "")).toBe(
			"http://127.0.0.1:9/c.json",
		);
		for (const refused of [
			"http://example.test/c.json",
			"https://user:pw@example.test/c.json",
			"off",
			"file:///c.json",
		]) {
			expect(
				resolveModelCatalogUrl({ RELAY_MODEL_CATALOG_URL: refused }, "https://relayevals.com/harness"),
			).toBeUndefined();
		}
	});
});

describe("the catalogue cache", () => {
	let dir: string;
	let cachePath: string;

	beforeEach(() => {
		dir = join(tmpdir(), `relay-model-catalog-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		mkdirSync(dir, { recursive: true });
		cachePath = getModelCatalogCachePath(dir);
	});

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	function refresh(
		fetch: typeof globalThis.fetch,
		now: number,
		extra: { env?: NodeJS.ProcessEnv; force?: boolean } = {},
	) {
		return refreshModelCatalogCache({
			cachePath,
			url: URL_,
			fetch,
			now: () => now,
			env: extra.env ?? {},
			force: extra.force,
		});
	}

	it("sends a plain GET with nothing identifying, refuses redirects, and keeps the answer owner-only", async () => {
		// Nothing identifying is sent, and a redirect could take the request somewhere the URL check never saw.
		const fetch = vi.fn(async () => jsonResponse(catalogue(), { headers: { etag: '"v1"' } }));
		expect(await refresh(fetch, NOON)).toEqual({ status: "updated", changed: true });
		const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
		expect(url).toBe(URL_);
		expect(init.method).toBe("GET");
		expect(init.redirect).toBe("error");
		expect(init.credentials).toBeUndefined();
		expect(Object.keys(init.headers as Record<string, string>)).toEqual(["accept"]);
		expect(statSync(cachePath).mode & 0o777).toBe(0o600);
	});

	it("asks at most hourly, across processes", async () => {
		// The hour is on disk, so a client and a daemon worker starting together ask once between them.
		const fetch = vi.fn(async () => jsonResponse(catalogue()));
		await refresh(fetch, NOON);
		expect(await refresh(fetch, NOON + 10 * 60_000)).toEqual({ status: "throttled", changed: false });
		expect(fetch).toHaveBeenCalledTimes(1);
		expect((await refresh(fetch, NOON + MODEL_CATALOG_REFRESH_INTERVAL_MS + 1)).status).toBe("unchanged");
		expect(fetch).toHaveBeenCalledTimes(2);
	});

	it("keeps the copy on disk on a 304, and sends its ETag to get one", async () => {
		// If-None-Match is how an unchanged catalogue costs one small request instead of 600 KB.
		await refresh(async () => jsonResponse(catalogue(), { headers: { etag: '"v1"' } }), NOON);
		const before = JSON.parse(readFileSync(cachePath, "utf8")).payload;
		const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
			expect((init?.headers as Record<string, string>)["if-none-match"]).toBe('"v1"');
			return new Response(null, { status: 304 });
		});
		expect(await refresh(fetch, NOON + 1, { force: true })).toEqual({ status: "not-modified", changed: false });
		expect(JSON.parse(readFileSync(cachePath, "utf8")).payload).toEqual(before);
		expect(loadModelCatalog(cachePath).find("anthropic", "claude-next-9")).toBeDefined();
	});

	it("keeps the last good copy when the network fails, or the answer is not a catalogue", async () => {
		// An outage, a captive portal or a bad push must not take away models relay already had.
		await refresh(async () => jsonResponse(catalogue()), NOON);
		const failures: Array<typeof globalThis.fetch> = [
			async () => {
				throw new TypeError("fetch failed");
			},
			async () => new Response("<html>login</html>", { status: 200 }),
			async () => jsonResponse({ schemaVersion: 2, models: [] }),
			async () => jsonResponse({ error: "nope" }, { status: 500 }),
		];
		for (const fetch of failures) {
			const result = await refresh(fetch, NOON + 1, { force: true });
			expect(result.changed).toBe(false);
			expect(["failed", "refused"]).toContain(result.status);
			expect(loadModelCatalog(cachePath).find("anthropic", "claude-next-9")).toBeDefined();
		}
	});

	it("refuses a body over the cap", async () => {
		// 8 MB is far above the real file; a body past it is a mistake or an attack, and is not read to the end.
		const declared = new Response("{}", { headers: { "content-length": String(MODEL_CATALOG_MAX_BYTES + 1) } });
		expect(await refresh(async () => declared, NOON)).toEqual({ status: "failed", changed: false });
		const huge = new Response(" ".repeat(MODEL_CATALOG_MAX_BYTES + 1));
		expect(await refresh(async () => huge, NOON, { force: true })).toEqual({ status: "failed", changed: false });
	});

	it("refuses a download that lost more than a quarter of the models", async () => {
		// A truncated push upstream would otherwise take back every model it had added.
		await refresh(async () => jsonResponse(catalogue()), NOON);
		const shrunk = catalogue({}, [NEW_ANTHROPIC, entry(fable)]);
		expect(await refresh(async () => jsonResponse(shrunk), NOON + 1, { force: true })).toEqual({
			status: "refused",
			changed: false,
		});
	});

	it("fetches nothing offline", async () => {
		// Offline means offline: --offline sets RELAY_OFFLINE, and PI_OFFLINE is the inherited name.
		const fetch = vi.fn(async () => jsonResponse(catalogue()));
		for (const env of [{ RELAY_OFFLINE: "1" }, { PI_OFFLINE: "true" }]) {
			expect(await refresh(fetch, NOON, { env, force: true })).toEqual({ status: "offline", changed: false });
		}
		expect(fetch).not.toHaveBeenCalled();
		expect(() => statSync(cachePath)).toThrow();
	});

	it("fetches nothing without a source", async () => {
		// A source checkout was published to no channel, so it has no mirror to ask.
		const fetch = vi.fn(async () => jsonResponse(catalogue()));
		const result = await refreshModelCatalogCache({ cachePath, url: undefined, fetch, env: {} });
		expect(result).toEqual({ status: "no-source", changed: false });
		expect(fetch).not.toHaveBeenCalled();
	});

	it("does not apply a copy older than the catalogue this build ships", async () => {
		// After an upgrade, a download from before it must not overrule the newer prices the release brought.
		await refresh(async () => jsonResponse(catalogue({ asOf: "2020-01-01" })), NOON);
		const view = loadModelCatalog(cachePath);
		expect(view.downloaded).toBe(false);
		expect(view.find("anthropic", "claude-next-9")).toBeUndefined();
		expect(view.pricesAsOf).toBe(MODEL_PRICES_AS_OF);
	});

	it("tells subscribers only when the copy on disk changed, and shares one request between callers", async () => {
		// The /model list and the daemon's sessions reload on a change, not on every hourly check.
		let calls = 0;
		const updater = new ModelCatalogUpdater({
			cachePath,
			url: URL_,
			env: {},
			now: () => NOON + calls * (MODEL_CATALOG_REFRESH_INTERVAL_MS + 1),
			fetch: async () => {
				calls++;
				return jsonResponse(catalogue());
			},
		});
		const heard = vi.fn();
		updater.onChange(heard);
		const [first, second] = await Promise.all([updater.refresh(), updater.refresh()]);
		expect(first).toBe(second);
		expect(calls).toBe(1);
		expect(heard).toHaveBeenCalledTimes(1);
		expect((await updater.refresh()).status).toBe("unchanged");
		expect(heard).toHaveBeenCalledTimes(1);
	});
});

describe("the registry and the price sheet read the copy on disk", () => {
	let dir: string;
	let cachePath: string;
	let modelsJsonPath: string;

	beforeEach(async () => {
		dir = join(tmpdir(), `relay-model-catalog-registry-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		mkdirSync(dir, { recursive: true });
		cachePath = getModelCatalogCachePath(dir);
		modelsJsonPath = join(dir, "models.json");
	});

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	async function download(
		extra: Record<string, unknown> = {},
		options: { now?: number; models?: Record<string, unknown>[] } = {},
	): Promise<void> {
		const result = await refreshModelCatalogCache({
			cachePath,
			url: URL_,
			env: {},
			now: () => options.now ?? NOON,
			fetch: async () => jsonResponse(catalogue(extra, options.models)),
		});
		expect(result.status).toBe("updated");
	}

	function registry(): ModelRegistry {
		return ModelRegistry.create(AuthStorage.create(join(dir, "auth.json")), modelsJsonPath, cachePath);
	}

	it("shows a new downloaded model in getAll(), after a refresh, without a restart", async () => {
		// Loading the copy on disk is synchronous in refresh(), so what was fetched yesterday resolves at startup today.
		const before = registry();
		expect(before.find("anthropic", "claude-next-9")).toBeUndefined();
		await download();
		before.refresh();
		expect(before.getAll().some((model) => model.provider === "anthropic" && model.id === "claude-next-9")).toBe(
			true,
		);
		expect(registry().find("anthropic", "claude-next-9")).toMatchObject({ baseUrl: "https://api.anthropic.com" });
		expect(registry().find("anthropic", fable.id)?.cost.input).toBe(1);
	});

	it("keeps a bundled model the download left out", async () => {
		// Never remove: the download below lists one bundled model, and every other one is still there.
		await download({}, { models: [entry(fable), NEW_ANTHROPIC] });
		const models = registry();
		expect(models.find("anthropic", "claude-next-9")).toBeDefined();
		for (const model of allBundled) expect(models.find(model.provider, model.id), model.id).toBeDefined();
	});

	it("lets models.json win over the download", async () => {
		// The person's own file is the last word, over the build and over the download.
		await download();
		writeFileSync(
			modelsJsonPath,
			JSON.stringify({
				providers: {
					anthropic: {
						modelOverrides: { [fable.id]: { cost: { input: 42 } } },
						models: [{ id: "claude-next-9", name: "Mine", contextWindow: 1234 }],
					},
				},
			}),
		);
		const models = registry();
		expect(models.find("anthropic", fable.id)?.cost.input).toBe(42);
		expect(models.find("anthropic", "claude-next-9")).toMatchObject({ name: "Mine", contextWindow: 1234 });
	});

	it("does not read a catalogue for a registry that did not name one", async () => {
		// Tests build registries on their own models.json; they must never pick up a catalogue they did not put there.
		await download();
		const plain = ModelRegistry.create(AuthStorage.create(join(dir, "auth.json")), modelsJsonPath);
		expect(plain.find("anthropic", "claude-next-9")).toBeUndefined();
	});

	it("dates the price sheet by the download only while its prices are in use", async () => {
		// Never claim a date for prices this machine does not have: no download, the build's date; a download, its asOf,
		// and a model it did not list keeps the build's date.
		expect((await readPriceSheet(dir)).asOf).toBe(MODEL_PRICES_AS_OF);
		await download({ asOf: NEXT_DAY }, { now: NOON + DAY_MS });
		expect((await readPriceSheet(dir)).asOf).toBe(NEXT_DAY);
		const view = loadModelCatalog(cachePath);
		expect(view.downloaded).toBe(true);
		expect(view.priceDate("anthropic", fable.id)).toBe(NEXT_DAY);
		expect(view.priceDate("openai", "gpt-6-astra")).toBe(MODEL_PRICES_AS_OF);
	});

	it("believes no asOf later than the day the catalogue was fetched", async () => {
		// A mirror clock in the future must not make the sheet claim prices from a day that has not happened.
		await download({ asOf: "2999-01-01" }, { now: NOON + DAY_MS });
		expect((await readPriceSheet(dir)).asOf).toBe(NEXT_DAY);
	});
});
