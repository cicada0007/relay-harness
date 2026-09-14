import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type FauxProviderRegistration, fauxAssistantMessage, getApiProvider, registerFauxProvider } from "@relay/ai";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { GateRun } from "../src/gates.js";
import { checkModel, modelSpec, openModelEnvironment, pickDefaultModel } from "../src/onboarding/model.js";
import { issuePrompt, suggestFromIssues, suggestFromSetup } from "../src/onboarding/suggest.js";

const run = (exitCode: number | null, output = "", timedOut = false): GateRun => ({
	command: "",
	exitCode,
	timedOut,
	durationMs: 10,
	output,
});

describe("first task suggestions", () => {
	it("turns checks that fail during setup into ready-to-queue tasks", () => {
		const suggestions = suggestFromSetup([
			{ kind: "setup", command: "pnpm install", run: run(1, "network down") },
			{ kind: "test", command: "pnpm run test", run: run(1, "FAIL src/auth/session.test.ts\n2 failed") },
			{ kind: "lint", command: "pnpm run lint", run: run(0) },
			{ kind: "typecheck", command: "pnpm run typecheck", run: run(null, "", true) },
		]);

		expect(suggestions.map((suggestion) => suggestion.title)).toEqual([
			"Make `pnpm run test` pass",
			"Make `pnpm run typecheck` pass",
		]);
		expect(suggestions[0].reason).toBe("it failed during setup (exit 1)");
		expect(suggestions[0].prompt).toContain("2 failed");
		expect(suggestions[0].prompt).toContain("without weakening, skipping, or deleting tests");
		expect(suggestions[1].reason).toContain("timed out");
	});

	it("ranks small labelled issues first and skips discussions and tracking issues", () => {
		const issue = (number: number, title: string, labels: string[], comments = 0, updatedAt = "2026-09-01") => ({
			number,
			title,
			labels,
			comments,
			updatedAt,
			url: `https://github.com/acme/app/issues/${number}`,
		});

		const suggestions = suggestFromIssues([
			issue(1, "Rewrite the storage layer", ["epic"]),
			issue(2, "Tracking: v2 migration", []),
			issue(3, "Crash on empty config", ["bug"], 12),
			issue(4, "Typo in README", ["good first issue", "docs"]),
			issue(5, "Should we support Deno?", ["question"]),
			issue(6, "Header missing on 429", ["bug"], 1, "2026-09-10"),
			issue(7, "Unlabelled but fresh", [], 0, "2026-09-12"),
		]);

		expect(suggestions.map((suggestion) => suggestion.issueNumber)).toEqual([4, 6, 3]);
		expect(suggestions[0].reason).toBe('labelled "good first issue"');
		expect(suggestions[0].title).toBe("#4 Typo in README");
	});

	it("builds an issue prompt with a bounded body", () => {
		const prompt = issuePrompt("acme/app", {
			number: 418,
			title: "Rate limit headers missing",
			body: "x".repeat(10_000),
			url: "https://github.com/acme/app/issues/418",
		});

		expect(prompt.startsWith("Resolve GitHub issue #418 in acme/app: Rate limit headers missing")).toBe(true);
		expect(prompt.length).toBeLessThan(6400);
		expect(issuePrompt("acme/app", { number: 1, title: "t", body: " ", url: "u" })).toContain("no description");
	});
});

describe("model detection", () => {
	let root: string;
	let faux: FauxProviderRegistration;

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "model-env-"));
		faux = registerFauxProvider();
		const model = faux.getModel();
		mkdirSync(join(root, "agent"), { recursive: true });
		writeFileSync(
			join(root, "agent", "models.json"),
			JSON.stringify({
				providers: {
					[model.provider]: {
						baseUrl: model.baseUrl,
						api: faux.api,
						apiKey: "faux-key",
						models: [{ id: model.id }],
					},
				},
			}),
		);
	});

	afterEach(() => {
		faux.unregister();
		rmSync(root, { recursive: true, force: true });
	});

	// Real provider keys in the developer's environment would otherwise win model selection, so the
	// faux model is pinned as the default and asserted before any request is made.
	async function fauxDefault() {
		const expected = faux.getModel();
		writeFileSync(
			join(root, "agent", "settings.json"),
			JSON.stringify({ defaultProvider: expected.provider, defaultModel: expected.id }),
		);
		const fauxApi = getApiProvider(faux.api);
		if (!fauxApi) throw new Error("faux API provider is not registered");
		const env = openModelEnvironment(root, join(root, "agent"));
		// ModelRegistry.refresh() resets API providers to the built-ins and re-applies only providers
		// registered through the registry, so the faux stream is registered there to survive it.
		env.registry.registerProvider(expected.provider, {
			api: faux.api,
			baseUrl: expected.baseUrl,
			apiKey: "faux-key",
			streamSimple: fauxApi.streamSimple,
			models: faux.models.map((model) => ({
				id: model.id,
				name: model.name,
				api: model.api,
				baseUrl: model.baseUrl,
				reasoning: model.reasoning,
				input: model.input,
				cost: model.cost,
				contextWindow: model.contextWindow,
				maxTokens: model.maxTokens,
			})),
		});
		const model = await pickDefaultModel(env);
		if (!model || modelSpec(model) !== `${expected.provider}/${expected.id}`) {
			throw new Error(`Expected the faux model to be selected, got ${model ? modelSpec(model) : "none"}`);
		}
		return { env, model };
	}

	it("resolves the configured model and checks it with one live call", async () => {
		faux.setResponses([fauxAssistantMessage("ready")]);
		const { env, model } = await fauxDefault();

		const check = await checkModel(env, model);

		expect(check.ok).toBe(true);
		expect(faux.getPendingResponseCount()).toBe(0);
	});

	it("reports the provider's error instead of throwing", async () => {
		faux.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage: "401 invalid api key" })]);
		const { env, model } = await fauxDefault();

		const check = await checkModel(env, model);

		expect(check.ok).toBe(false);
		expect(check.error).toContain("401 invalid api key");
	});
});
