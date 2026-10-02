/**
 * THE CHECK AFTER A KEY ARRIVES FROM relayevals.com (Connections §4, "real checks, never invented status").
 *
 * The provider's own list of models, asked with the key: `GET /v1/models` for Anthropic and OpenAI, `GET
 * /v1beta/models` for Google. It costs no tokens and runs no model, and the provider answers it only for a key it
 * accepts, so "saved and working" is the provider's word, not Relay's guess.
 *
 * WHY NOT `provider-check.ts`. That one sends one small completion through the session's own request path: right for
 * the sign-in screens a person watches, and a few tokens each time. A key typed on a web page is checked where nobody
 * is watching, so the check that spends nothing is used, and its outcome is kept in the same `provider-checks.json`,
 * where `relay panel` and the snapshot read the latest real check of each provider.
 *
 * The request goes to the address the registry would send a session's requests to (so a `models.json` override of
 * the provider's base URL is honored), with the credential the registry resolves and nothing else. The provider's words
 * on failure are kept, scrubbed of the key by value.
 */

import { scrubSecrets } from "@relay/ai/oauth";
import { redactedText } from "../fleet/snapshot.js";
import type { ModelRegistry } from "../model-registry.js";
import { PROVIDER_CHECK_TIMEOUT_MS, type ProviderCheck, recordProviderCheck } from "../provider-check.js";

/** The providers an API key can be saved for from relayevals.com: the panel's own list (FIRST_RUN_API_KEY_PROVIDERS). */
export const KEY_CHECK_APIS: Readonly<Record<string, string>> = {
	anthropic: "anthropic-messages",
	openai: "openai-responses",
	google: "google-generative-ai",
};

const MAX_ERROR = 200;

export interface ProviderKeyCheckOptions {
	registry: ModelRegistry;
	provider: string;
	/** Where `provider-checks.json` lives; unset keeps the result in memory. */
	agentDir?: string;
	fetch?: typeof globalThis.fetch;
	timeoutMs?: number;
	now?: () => number;
}

interface ListRequest {
	url: string;
	headers: Record<string, string>;
}

function listRequest(
	api: string,
	baseUrl: string,
	key: string,
	extra: Record<string, string>,
): ListRequest | undefined {
	const base = baseUrl.replace(/\/+$/u, "");
	switch (api) {
		case "anthropic-messages":
			return {
				url: `${/\/v1$/u.test(base) ? base : `${base}/v1`}/models?limit=1`,
				headers: { ...extra, "x-api-key": key, "anthropic-version": "2023-06-01" },
			};
		case "openai-responses":
		case "openai-completions":
			return { url: `${base}/models`, headers: { ...extra, authorization: `Bearer ${key}` } };
		case "google-generative-ai":
			return { url: `${base}/models?pageSize=1`, headers: { ...extra, "x-goog-api-key": key } };
		default:
			return undefined;
	}
}

/**
 * Why the provider said no, in words that may leave this machine.
 *
 * A REFUSED KEY GETS RELAY'S WORDS ONLY. A provider's 401 or 403 tends to quote the key back, in part ("Incorrect API
 * key provided: sk-…abc*****wxyz"), and a partial key is not caught by scrubbing the whole one; it would reach the ack,
 * the snapshot and relayevals.com's database. So for those two the body is not read at all. Any other answer keeps
 * the provider's message (it says what is wrong: a quota, an outage), through the snapshot's own redaction.
 */
async function refusalOf(response: Response): Promise<string> {
	if (response.status === 401 || response.status === 403) {
		await response.body?.cancel().catch(() => undefined);
		return `the key was not accepted (${response.status})`;
	}
	const text = await response.text().catch(() => "");
	try {
		const body = JSON.parse(text) as { error?: { message?: unknown } | string; message?: unknown };
		const message =
			typeof body.error === "string"
				? body.error
				: typeof body.error?.message === "string"
					? body.error.message
					: typeof body.message === "string"
						? body.message
						: undefined;
		if (message) return `${redactedText(message, MAX_ERROR)} (${response.status})`;
	} catch {
		// Not JSON: the status says enough.
	}
	return `it answered ${response.status}`;
}

function oneLine(text: string, sent: readonly string[]): string {
	const line = redactedText(scrubSecrets(text, [...sent]), MAX_ERROR * 2)
		.replace(/[\u0000-\u001f\u007f-\u009f]+/gu, " ")
		.replace(/\s+/gu, " ")
		.trim();
	return line.length <= MAX_ERROR ? line : `${line.slice(0, MAX_ERROR - 1)}…`;
}

/**
 * Asks the provider for its model list with the credential this machine holds for it, records the outcome, and returns
 * it. Never throws.
 */
export async function checkProviderKey(options: ProviderKeyCheckOptions): Promise<ProviderCheck> {
	const now = options.now ?? Date.now;
	const fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
	const timeoutMs = options.timeoutMs ?? PROVIDER_CHECK_TIMEOUT_MS;
	const { provider } = options;
	const startedAt = now();
	const finish = (fields: Omit<ProviderCheck, "provider" | "checkedAt" | "latencyMs">, latencyMs = 0) =>
		recordProviderCheck(options.agentDir, {
			provider,
			...fields,
			latencyMs,
			checkedAt: new Date(now()).toISOString(),
		});
	const api = KEY_CHECK_APIS[provider];
	const model = options.registry
		.getAll()
		.find((candidate) => candidate.provider === provider && candidate.api === api);
	if (!api || !model) return finish({ outcome: "failed", error: "Relay has no way to check this provider's key." });
	const sent: string[] = [];
	try {
		const auth = await options.registry.getApiKeyAndHeaders(model);
		if (!auth.ok) return finish({ outcome: "failed", error: oneLine(auth.error, sent) });
		if (!auth.apiKey) return finish({ outcome: "failed", error: "No key is saved for it on this machine." });
		sent.push(auth.apiKey, ...Object.values(auth.headers ?? {}));
		const request = listRequest(api, model.baseUrl, auth.apiKey, auth.headers ?? {});
		if (!request) return finish({ outcome: "failed", error: "Relay has no way to check this provider's key." });
		const signal = AbortSignal.timeout(timeoutMs);
		let response: Response;
		try {
			response = await fetchImpl(request.url, {
				method: "GET",
				headers: request.headers,
				signal,
				redirect: "error",
			});
		} catch (error) {
			if (signal.aborted) return finish({ outcome: "timeout" }, now() - startedAt);
			const cause = (error as { cause?: unknown }).cause;
			const reason = cause instanceof Error ? cause.message : error instanceof Error ? error.message : String(error);
			return finish(
				{ outcome: "failed", error: oneLine(`it could not be reached: ${reason}`, sent) },
				now() - startedAt,
			);
		}
		const latencyMs = now() - startedAt;
		if (response.ok) {
			await response.body?.cancel().catch(() => undefined);
			return finish({ outcome: "ok" }, latencyMs);
		}
		return finish({ outcome: "failed", error: oneLine(await refusalOf(response), sent) }, latencyMs);
	} catch (error) {
		return finish({
			outcome: "failed",
			error: oneLine(error instanceof Error ? error.message : String(error), sent),
		});
	}
}
