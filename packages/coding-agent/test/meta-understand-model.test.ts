/**
 * D-100: Understand's two model calls on the fast tier, end to end against the faux provider: the classify request goes
 * to the routed fast tier with Understand's prompt and a small answer, a repair is not asked while `setupProposals` is
 * off, and a model that fails leaves Understand to its rules. No real provider is ever reached.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type AssistantMessage,
	type Context,
	type FauxProviderRegistration,
	type FauxResponseFactory,
	fauxAssistantMessage,
	registerFauxProvider,
	type StreamOptions,
} from "@relay/ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.js";
import type { MetaTask } from "../src/core/meta/types.js";
import { CLASSIFY_SYSTEM_PROMPT, fastTierModel, type UnderstandModel } from "../src/core/meta/understand/model.js";
import { createUnderstand } from "../src/core/meta/understand/understand.js";
import { ModelRegistry } from "../src/core/model-registry.js";
import { InMemorySettingsStorage, type Settings, SettingsManager } from "../src/core/settings-manager.js";

const PROVIDER = "faux-understand";

function settingsWith(global: Settings): SettingsManager {
	const storage = new InMemorySettingsStorage();
	storage.withLock("global", () => JSON.stringify(global));
	storage.withLock("project", () => JSON.stringify({}));
	return SettingsManager.fromStorage(storage);
}

describe("Understand's calls on the fast tier (D-100)", () => {
	let faux: FauxProviderRegistration;
	let registry: ModelRegistry;
	let root: string;
	let asked: { model: string; systemPrompt: string | undefined; request: string; maxTokens: number | undefined }[];

	beforeEach(() => {
		faux = registerFauxProvider({ provider: PROVIDER, models: [{ id: "top" }, { id: "worker" }, { id: "light" }] });
		faux.setResponses([]);
		const auth = AuthStorage.inMemory();
		auth.setRuntimeApiKey(PROVIDER, "faux-key");
		registry = ModelRegistry.inMemory(auth);
		registry.registerProvider(PROVIDER, {
			baseUrl: faux.getModel().baseUrl,
			apiKey: "faux-key",
			api: faux.api,
			models: faux.models.map((model) => ({
				id: model.id,
				name: model.name,
				api: model.api,
				reasoning: model.reasoning,
				input: model.input,
				cost: model.cost,
				contextWindow: model.contextWindow,
				maxTokens: model.maxTokens,
				baseUrl: model.baseUrl,
			})),
		});
		vi.spyOn(registry, "refreshAvailableModels").mockImplementation(async () => registry.getAvailable());
		root = realpathSync(mkdtempSync(join(tmpdir(), "understand-model-")));
		asked = [];
	});

	afterEach(() => {
		vi.restoreAllMocks();
		faux.unregister();
		rmSync(root, { recursive: true, force: true });
	});

	function answer(...replies: AssistantMessage[]): void {
		faux.setResponses(
			replies.map(
				(reply): FauxResponseFactory =>
					(context: Context, options: StreamOptions | undefined, _state, model) => {
						const [message] = context.messages;
						asked.push({
							model: `${model.provider}/${model.id}`,
							systemPrompt: context.systemPrompt,
							request:
								message?.role === "user" && Array.isArray(message.content)
									? message.content.map((block) => (block.type === "text" ? block.text : "")).join("")
									: "",
							maxTokens: options?.maxTokens,
						});
						return reply;
					},
			),
		);
	}

	function model(settings: Settings = {}): UnderstandModel {
		const settingsManager = settingsWith({
			defaultProvider: PROVIDER,
			defaultModel: "worker",
			models: { tiers: { decider: `${PROVIDER}/top`, strong: `${PROVIDER}/worker`, fast: `${PROVIDER}/light` } },
			...settings,
		});
		return fastTierModel({ services: async () => ({ settingsManager, modelRegistry: registry }), env: {} });
	}

	it("asks the fast tier once, with Understand's prompt and a small answer, and reads its answer", async () => {
		answer(
			fauxAssistantMessage(JSON.stringify({ kind: "feature", difficulty: "hard", reason: "a new page and an API" })),
		);
		const reply = await model().classify({
			request: "Make the dashboard nicer",
			kind: { value: "other", sure: false, why: "nothing in the request says what kind of change it is" },
			difficulty: { value: "medium", sure: false, why: "the request names no file and no size" },
		});
		expect(reply).toMatchObject({
			value: { kind: "feature", difficulty: "hard", because: "a new page and an API" },
			model: `${PROVIDER}/light`,
		});
		expect(typeof reply.costUsd).toBe("number");
		expect(asked).toHaveLength(1);
		expect(asked[0]).toMatchObject({ model: `${PROVIDER}/light`, systemPrompt: CLASSIFY_SYSTEM_PROMPT });
		expect(asked[0]?.maxTokens).toBeLessThanOrEqual(600);
		expect(asked[0]?.request).toContain("<request>\nMake the dashboard nicer\n</request>");
		expect(asked[0]?.request).toContain(
			"kind other (not sure: nothing in the request says what kind of change it is)",
		);
	});

	it("does not send an answer back that fails its check", async () => {
		answer(fauxAssistantMessage(JSON.stringify({ kind: "epic", difficulty: "huge" })));
		const reply = await model().classify({
			request: "x",
			kind: { value: "other", sure: false, why: "" },
			difficulty: { value: "medium", sure: false, why: "" },
		});
		expect(reply.value).toBeUndefined();
		expect(reply.error).toContain('"kind" must be one of');
		expect(asked).toHaveLength(1);
	});

	it("asks for no repair while setupProposals is off", async () => {
		const reply = await model({ setupProposals: false }).repair({
			dir: root,
			recipe: {
				systemPackages: [],
				setup: ["npm ci"],
				checks: ["npm test"],
				from: "detected",
				read: "npm",
				secrets: [],
			},
			failed: {
				stage: "setup",
				run: { command: "npm ci", exitCode: 1, timedOut: false, durationMs: 1, output: "" },
			},
			passed: [],
			alsoFailed: [],
		});
		expect(reply).toEqual({ error: "setupProposals is off in settings", costUsd: 0 });
		expect(asked).toHaveLength(0);
	});

	it("leaves Understand to its rules when the model fails or throws, and never stops the task", async () => {
		const repo = join(root, "shop");
		mkdirSync(repo);
		execFileSync("git", ["init", "-q", "-b", "main", repo]);
		writeFileSync(join(repo, "README.md"), "hello\n");
		execFileSync("git", ["add", "-A"], { cwd: repo });
		execFileSync(
			"git",
			[
				"-c",
				"user.name=T",
				"-c",
				"user.email=t@example.com",
				"-c",
				"commit.gpgsign=false",
				"commit",
				"-q",
				"-m",
				"base",
			],
			{
				cwd: repo,
			},
		);
		const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
		const task: MetaTask = {
			id: "t0001",
			repoDir: repo,
			projectKey: "local/shop",
			request: "Make the dashboard nicer",
			baseCommit: head,
			budgetUsd: 5,
		};
		answer(fauxAssistantMessage("", { stopReason: "error", errorMessage: "fetch failed" }));
		const failing = createUnderstand({
			supervisorHome: join(root, "agent", "supervisor"),
			model: model(),
			machines: async () => ({
				unavailable: "no E2B key is set (E2B_API_KEY), so it could not be tried in a clean machine",
			}),
		});
		const result = await failing(task);
		expect(result).toMatchObject({ kind: "other", difficulty: "medium", runnable: { ok: false } });
		expect(result.reason).toContain(
			`the rules' best guess, since the fast model (${PROVIDER}/light) gave no kind and difficulty`,
		);
		expect(result.reason).toContain("fetch failed");

		const throwing = createUnderstand({
			supervisorHome: join(root, "agent", "supervisor"),
			model: {
				classify: async () => {
					throw new Error("the provider went away");
				},
				repair: async () => {
					throw new Error("the provider went away");
				},
			},
			machines: async () => ({ unavailable: "no E2B key" }),
		});
		const thrown = await throwing(task);
		expect(thrown.kind).toBe("other");
		expect(thrown.reason).toContain("the provider went away");
	});
});
