/**
 * The test after a model provider is connected (PROV-03; LOGIN_BUILD §2.2 "Verification", LOGIN_PLAN F1 and §8).
 *
 * One small completion through the request path every session uses: the registry resolves the key or sign-in and its
 * headers, and the provider's own code sends the request. Nothing here adds a header or a system prompt, so a request
 * presents itself exactly as a session's would. A key the provider refuses, or a sign-in that cannot reach a model,
 * then shows up while the person is still on the sign-in screen, not in their first run.
 *
 * WHICH MODEL. The light model the team gives small tasks (`fast` in model-team.ts) when this provider has one this
 * machine can run, else the provider's default model, else its first. A subscription may bill a third-party harness
 * per token (D-54), so the cheapest sensible model is asked, with a few words and at most 16 tokens back.
 * A model `model-health.json` holds as refused is skipped, so "try again" after a refusal asks another model.
 *
 * WHAT IS KEPT. `provider-checks.json` beside `model-health.json`, the latest test per provider: the model, the
 * outcome, the latency and when, and on failure the provider's words scrubbed of anything shaped like a credential.
 * Never the key and never a token. A model the provider refuses is also set aside in `model-health.json`, as a
 * session would set it aside (D-61).
 *
 * IT NEVER HANGS. One deadline covers choosing the model, resolving the credential and the request. When it passes
 * the test ends as its own outcome, "timeout", rather than as a failure the provider never gave.
 *
 * WHO RUNS IT. Only the sign-in screens a person is looking at: `/login` and first-run onboarding in the terminal, and
 * the panel's sign-in. Print mode, the daemon and queue runs never connect a provider, so they never spend on this.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	type Api,
	type AssistantMessage,
	type Context,
	completeSimple,
	type Model,
	type SimpleStreamOptions,
} from "@relay/ai";
import { scrubSecrets } from "@relay/ai/oauth";
import { type ClaudePlanConnectionCheckOptions, checkClaudePlanConnection } from "./claude-plan/auth.js";
import { CLAUDE_PLAN_PROVIDER } from "./claude-plan/provider.js";
import { getModelCatalogCachePath } from "./model-catalog-cache.js";
import type { ModelRegistry } from "./model-registry.js";
import { defaultModelPerProvider } from "./model-resolver.js";
import { ModelHealth, modelName, modelRefusal, TEAM_CANDIDATES } from "./model-team.js";

/** How long a test waits before it reads as "no answer". */
export const PROVIDER_CHECK_TIMEOUT_MS = 20_000;

/** The file beside `model-health.json` that keeps each provider's latest test. */
export const PROVIDER_CHECKS_FILE = "provider-checks.json";

// Enough for any model to say "ok", and small enough that the test costs a fraction of a cent on any price list.
const CHECK_MAX_TOKENS = 16;
const CHECK_PROMPT = "Reply with the single word ok.";
const CHATGPT_PROVIDER = "openai-codex";

export type ProviderCheckOutcome = "ok" | "failed" | "timeout";

/** One provider's latest test. Holds no secret: a key or token never reaches any field. */
export interface ProviderCheck {
	provider: string;
	/** The model asked. Absent only when the time ran out, or choosing one failed, before one was chosen. */
	model?: string;
	outcome: ProviderCheckOutcome;
	/** How long the provider took to answer, or how long the test waited when it timed out. */
	latencyMs: number;
	/** The provider's error, scrubbed. Only on "failed". */
	error?: string;
	/** When the test ran, as an ISO timestamp. */
	checkedAt: string;
}

/** What the screen running a test hands it: a way to stop it, and a line to show which model is asked. */
export interface ProviderCheckRunOptions {
	signal?: AbortSignal;
	onModel?: (modelId: string) => void;
}

/** The request itself; tests pass a stand-in so no provider is ever called. */
export type ProviderCheckCompletion = (
	model: Model<Api>,
	context: Context,
	options: SimpleStreamOptions,
) => Promise<AssistantMessage>;

export interface ProviderCheckOptions extends ProviderCheckRunOptions {
	registry: ModelRegistry;
	provider: string;
	/** Where `provider-checks.json` and `model-health.json` live. Unset keeps the result in memory only. */
	agentDir?: string;
	timeoutMs?: number;
	complete?: ProviderCheckCompletion;
	now?: () => number;
	/** The `claude.executable` setting, for the Claude plan route's check. */
	claudeExecutable?: string;
	/** The Claude plan route's check, which makes no model call; tests pass a stand-in. */
	checkClaudePlan?: (options: ClaudePlanConnectionCheckOptions) => Promise<ProviderCheck | undefined>;
}

/**
 * The model a test asks: the provider's light team model, else its default, else its first, among the models this
 * machine can run and the provider has not refused lately.
 */
export async function chooseCheckModel(
	registry: ModelRegistry,
	provider: string,
	health: ModelHealth,
	now: number = Date.now(),
): Promise<Model<Api> | undefined> {
	const configured = registry.getAvailable().filter((model) => model.provider === provider);
	// Only a ChatGPT sign-in's models are listed by asking the provider (model-registry.ts). Asking for that list while
	// testing any other provider would send ChatGPT a request the test never promised, so only its own test asks.
	const executable =
		provider === CHATGPT_PROVIDER
			? (await registry.getExecutableModels()).filter((model) => model.provider === provider)
			: configured;
	// A bad ChatGPT token makes that list empty. That is the failure this test exists to show, so the provider's
	// configured models are asked instead and the request says why.
	const ofProvider = executable.length > 0 ? executable : configured;
	const notRefused = ofProvider.filter((model) => !health.refusal(modelName(model), now));
	// When every model was refused lately, asking one of them still says whether the credential works.
	const runnable = notRefused.length > 0 ? notRefused : ofProvider;
	const byId = (id: string | undefined): Model<Api> | undefined =>
		id ? runnable.find((model) => model.id === id) : undefined;
	for (const candidate of TEAM_CANDIDATES.fast) {
		const slash = candidate.indexOf("/");
		if (candidate.slice(0, slash) !== provider) continue;
		const model = byId(candidate.slice(slash + 1));
		if (model) return model;
	}
	const defaults: Readonly<Record<string, string | undefined>> = defaultModelPerProvider;
	return byId(defaults[provider]) ?? runnable[0];
}

type Attempt =
	| { kind: "no-model" }
	// The deadline passed, or the person skipped, while the model or the credential was being worked out.
	| { kind: "stopped" }
	| { kind: "no-credential"; model: Model<Api>; error: string }
	| { kind: "answered"; model: Model<Api>; response: AssistantMessage; latencyMs: number }
	// No model when choosing one threw before any was chosen.
	| { kind: "threw"; model?: Model<Api>; error: unknown; latencyMs: number };

/**
 * Test a provider just connected with one small request, record the outcome, and return it. Undefined when the
 * provider has no model to ask, or when the person stopped the test; neither is recorded.
 */
export async function checkProviderConnection(options: ProviderCheckOptions): Promise<ProviderCheck | undefined> {
	const { registry, provider } = options;
	const now = options.now ?? Date.now;
	const complete = options.complete ?? completeSimple;
	const timeoutMs = options.timeoutMs ?? PROVIDER_CHECK_TIMEOUT_MS;
	if (provider === CLAUDE_PLAN_PROVIDER) {
		// The Claude plan route is checked through Claude Code's own start-up answer, never with a model call.
		const check = await (options.checkClaudePlan ?? checkClaudePlanConnection)({
			...(options.agentDir
				? { agentDir: options.agentDir, catalogPath: getModelCatalogCachePath(options.agentDir) }
				: {}),
			...(options.claudeExecutable ? { executableOverride: options.claudeExecutable } : {}),
			...(options.signal ? { signal: options.signal } : {}),
			timeoutMs,
			now,
		});
		return check ? record(options.agentDir, check) : undefined;
	}
	const health = options.agentDir ? ModelHealth.create(options.agentDir) : ModelHealth.inMemory();
	if (options.signal?.aborted) return undefined;

	const controller = new AbortController();
	const stop = () => controller.abort();
	options.signal?.addEventListener("abort", stop, { once: true });
	let timedOut = false;
	const timer = setTimeout(() => {
		timedOut = true;
		controller.abort();
	}, timeoutMs);
	// The deadline wins even over a provider that ignores the abort signal: the race stops waiting for it.
	const deadline = new Promise<undefined>((resolve) => {
		controller.signal.addEventListener("abort", () => resolve(undefined), { once: true });
	});
	const startedAt = now();
	const sent: string[] = [];
	let chosen: Model<Api> | undefined;

	const attempt = async (): Promise<Attempt> => {
		const model = await chooseCheckModel(registry, provider, health, now());
		if (!model) return { kind: "no-model" };
		// Past the deadline or a skip the screen has moved on, and nothing more may be sent.
		if (controller.signal.aborted) return { kind: "stopped" };
		chosen = model;
		options.onModel?.(model.id);
		const auth = await registry.getApiKeyAndHeaders(model);
		if (!auth.ok) return { kind: "no-credential", model, error: auth.error };
		if (controller.signal.aborted) return { kind: "stopped" };
		// Everything sent as a credential is scrubbed from the provider's answer by value: the key or token, and every
		// header value, since a provider configured with its own auth header carries its secret there.
		if (auth.apiKey) sent.push(auth.apiKey);
		sent.push(...Object.values(auth.headers ?? {}));
		const requestStartedAt = now();
		try {
			const response = await complete(
				model,
				{ messages: [{ role: "user", content: [{ type: "text", text: CHECK_PROMPT }], timestamp: now() }] },
				{
					maxTokens: CHECK_MAX_TOKENS,
					// One request, as the test promises: a refused key must not be sent again by the SDK's own retries.
					maxRetries: 0,
					signal: controller.signal,
					...(auth.apiKey ? { apiKey: auth.apiKey } : {}),
					...(auth.headers ? { headers: auth.headers } : {}),
				},
			);
			return { kind: "answered", model, response, latencyMs: now() - requestStartedAt };
		} catch (error) {
			return { kind: "threw", model, error, latencyMs: now() - requestStartedAt };
		}
	};

	let result: Attempt | undefined;
	try {
		result = await Promise.race([attempt(), deadline]);
	} catch (error) {
		// Choosing the model or resolving the credential threw: say so as the test's failure, not as "nothing to ask".
		result = { kind: "threw", ...(chosen ? { model: chosen } : {}), error, latencyMs: 0 };
	} finally {
		clearTimeout(timer);
		options.signal?.removeEventListener("abort", stop);
	}

	if (timedOut) {
		return record(options.agentDir, {
			provider,
			...(chosen ? { model: chosen.id } : {}),
			outcome: "timeout",
			latencyMs: now() - startedAt,
			checkedAt: new Date(now()).toISOString(),
		});
	}
	if (controller.signal.aborted || !result || result.kind === "no-model" || result.kind === "stopped") {
		// Stopped by the person, or nothing to ask: no test ran, so nothing is recorded.
		return undefined;
	}

	const checkedAt = new Date(now()).toISOString();
	const base = { provider, ...(result.model ? { model: result.model.id } : {}), checkedAt };
	switch (result.kind) {
		case "no-credential":
			return record(options.agentDir, {
				...base,
				outcome: "failed",
				latencyMs: 0,
				error: scrubSecrets(result.error, sent),
			});
		case "threw":
			return record(options.agentDir, {
				...base,
				outcome: "failed",
				latencyMs: result.latencyMs,
				error: scrubSecrets(result.error instanceof Error ? result.error.message : String(result.error), sent),
			});
		case "answered": {
			const { response } = result;
			if (response.stopReason !== "error" && response.stopReason !== "aborted") {
				// Any answer, even one cut off at the token limit, means the provider took the credential and served the model.
				return record(options.agentDir, { ...base, outcome: "ok", latencyMs: result.latencyMs });
			}
			const refusal = modelRefusal(response);
			if (refusal) health.hold(modelName(result.model), { ...refusal, reason: scrubSecrets(refusal.reason, sent) });
			return record(options.agentDir, {
				...base,
				outcome: "failed",
				latencyMs: result.latencyMs,
				error: scrubSecrets(response.errorMessage ?? `the request ended with ${response.stopReason}`, sent),
			});
		}
	}
}

interface ChecksFile {
	version: 1;
	providers: Record<string, ProviderCheck>;
}

/** Each provider's latest test, from `provider-checks.json`; a missing or damaged file reads as none. */
export function readProviderChecks(agentDir: string): Record<string, ProviderCheck> {
	try {
		const parsed: unknown = JSON.parse(readFileSync(join(agentDir, PROVIDER_CHECKS_FILE), "utf8"));
		const providers = (parsed as { providers?: unknown } | null)?.providers;
		if (!providers || typeof providers !== "object") return {};
		const checks: Record<string, ProviderCheck> = {};
		for (const [provider, value] of Object.entries(providers as Record<string, unknown>)) {
			const check = readCheck(provider, value);
			if (check) checks[provider] = check;
		}
		return checks;
	} catch {
		return {};
	}
}

function readCheck(provider: string, value: unknown): ProviderCheck | undefined {
	if (!value || typeof value !== "object") return undefined;
	const { model, outcome, latencyMs, error, checkedAt } = value as Record<string, unknown>;
	if (outcome !== "ok" && outcome !== "failed" && outcome !== "timeout") return undefined;
	if (typeof latencyMs !== "number" || !Number.isFinite(latencyMs) || typeof checkedAt !== "string") return undefined;
	return {
		provider,
		...(typeof model === "string" ? { model } : {}),
		outcome,
		latencyMs,
		...(typeof error === "string" ? { error } : {}),
		checkedAt,
	};
}

function record(agentDir: string | undefined, check: ProviderCheck): ProviderCheck {
	if (!agentDir) return check;
	writeChecks(agentDir, { ...readProviderChecks(agentDir), [check.provider]: check });
	// A check that worked is the evidence a held key lacked: its models may be chosen again.
	if (check.outcome === "ok") releaseUncheckedKey(agentDir, check.provider);
	return check;
}

/** Why a provider's models are set aside while the key saved for it has not passed its check. */
export const UNCHECKED_KEY_HOLD = "The key saved for this provider did not pass its check.";
/** Long enough to mean "until a check passes": a passing check, or removing the key, lifts it at once. */
const UNCHECKED_KEY_HOLD_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * A KEY THAT FAILED ITS CHECK NEVER CHANGES WHICH MODEL RUNS. Saving a key makes its provider's models "available", and
 * the model team and the startup choice then pick from them: a key the provider just refused would become the
 * Decider's, or a new session's, model. So every model of the provider is set aside in `model-health.json`, which both
 * read, until a check of that provider passes (`record` lifts it) or the key is removed. Pinned tiers and the saved
 * default are never written either way.
 */
export function holdUncheckedKey(agentDir: string, registry: ModelRegistry, provider: string, now = Date.now()): void {
	const health = ModelHealth.create(agentDir);
	for (const model of registry.getAll()) {
		if (model.provider === provider)
			health.markRefused(modelName(model), UNCHECKED_KEY_HOLD, now + UNCHECKED_KEY_HOLD_MS, now);
	}
}

/** Lifts `holdUncheckedKey` for a provider. */
export function releaseUncheckedKey(agentDir: string, provider: string): void {
	try {
		ModelHealth.create(agentDir).release(
			(name, reason) => reason === UNCHECKED_KEY_HOLD && name.startsWith(`${provider}/`),
		);
	} catch {
		// A hold that could not be lifted expires on its own.
	}
}

/**
 * Keeps a check made elsewhere as the provider's latest: the model-list check after a key arrives from relayevals.com
 * (`core/connections/provider-key-check.ts`). Returns the check.
 */
export function recordProviderCheck(agentDir: string | undefined, check: ProviderCheck): ProviderCheck {
	return record(agentDir, check);
}

/** Forgets a provider's latest check, as when its key is removed: that check was of a key that is gone. */
export function forgetProviderCheck(agentDir: string, provider: string): void {
	const checks = readProviderChecks(agentDir);
	if (!(provider in checks)) return;
	delete checks[provider];
	writeChecks(agentDir, checks);
}

function writeChecks(agentDir: string, providers: Record<string, ProviderCheck>): void {
	try {
		const file = join(agentDir, PROVIDER_CHECKS_FILE);
		const body: ChecksFile = { version: 1, providers };
		mkdirSync(agentDir, { recursive: true });
		const temp = `${file}.${process.pid}.tmp`;
		writeFileSync(temp, `${JSON.stringify(body, null, "\t")}\n`, { mode: 0o600 });
		renameSync(temp, file);
	} catch {
		// A test that could not be saved is still shown on the screen that ran it.
	}
}

/** "1.2 s": a test's time as the screens show it. */
export function formatCheckSeconds(ms: number): string {
	return `${(Math.max(0, ms) / 1000).toFixed(1)} s`;
}

/** The outcome and its time, as a summary row shows it: "ok (claude-haiku-4-5 responded in 1.2 s)". */
export function providerCheckResult(check: ProviderCheck): string {
	const asked = check.model ?? check.provider;
	switch (check.outcome) {
		case "ok":
			return `ok (${asked} responded in ${formatCheckSeconds(check.latencyMs)})`;
		case "failed":
			return `failed (${asked}, ${formatCheckSeconds(check.latencyMs)})`;
		case "timeout":
			return `no answer from ${asked} in ${Math.round(check.latencyMs / 1000)} s`;
	}
}

/** The timed line without the provider's words: "Testing… ok (claude-haiku-4-5 responded in 1.2 s)". */
export function providerCheckHeadline(check: ProviderCheck): string {
	return `Testing… ${providerCheckResult(check)}`;
}

/** The timed line with the provider's words when it failed. */
export function describeProviderCheck(check: ProviderCheck): string {
	const headline = providerCheckHeadline(check);
	return check.error ? `${headline}: ${check.error}` : headline;
}
