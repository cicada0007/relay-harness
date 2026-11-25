/**
 * THE RELAY PROVIDER (D-117): Relay models through Relay's gateway, which speaks Bedrock's Converse stream.
 *
 * It is the Amazon Bedrock provider pointed at the gateway (`model.baseUrl`, `https://relayevals.com/api/models` unless
 * `RELAY_MODELS_URL` says otherwise), so the SDK calls `POST {base}/model/{slug}/converse-stream`, with:
 * - the account's token as a bearer token (the request's `apiKey`, which the coding agent's model registry fills from
 *   the Relay sign-in), never AWS credentials;
 * - the request's `headers` (`x-relay-task`, `x-relay-task-limit-usd`, `x-relay-machine`) on every call;
 * - the gateway's JSON errors read into one typed error each (`RelayModelsError`), with a plain line, kept on the reply's
 *   `provider_stream_failure` diagnostic as `relay:<code>` so screens and the queue can tell them apart;
 * - **the same tier, never a dearer one**: when the gateway says the model cannot be reached (503 `model_unavailable`)
 *   or is busy (429) before anything streamed, the request goes to the next model of the same tier this account may
 *   use, and the reply names the model that answered (`responseModel`), priced at that model's price.
 *
 * The model id sent is the roster slug. For a test only, `RELAY_MODELS_TEST_BEDROCK_IDS` (a JSON object from slug to
 * Bedrock id) sends another id, so a live smoke can point the provider straight at Bedrock.
 */

import {
	RELAY_HAND_PICKED_HEADER,
	RELAY_HAND_PICKED_VALUE,
	RELAY_MODELS_API,
	RELAY_MODELS_ERROR_PREFIX,
	RELAY_ROSTER,
	RelayModelsError,
	relayEntryCacheReadPrice,
	relayEntryPrice,
	relayModelsErrorFrom,
	relayModelsErrorOf,
	relayReasoningFields,
	relayRosterEntry,
	relaySameTierFallbacks,
	relaySlugOf,
} from "../relay-models.js";
import { relayModelsConfig } from "../relay-models-config.js";
import type {
	AssistantMessage,
	AssistantMessageEvent,
	Context,
	Model,
	ModelThinkingLevel,
	SimpleStreamOptions,
	StreamFunction,
	StreamOptions,
} from "../types.js";
import { AssistantMessageEventStream } from "../utils/event-stream.js";
import { StreamFailureError } from "../utils/stream-failure.js";
import type { BedrockOptions } from "./amazon-bedrock.js";
import { buildBaseOptions } from "./simple-options.js";

type RelayApi = typeof RELAY_MODELS_API;

export const TEST_BEDROCK_IDS_ENV = "RELAY_MODELS_TEST_BEDROCK_IDS";

/** The Bedrock provider's stream, which the Relay provider points at the gateway. */
export type BedrockStream = (
	model: Model<"bedrock-converse-stream">,
	context: Context,
	options?: BedrockOptions,
) => AsyncIterable<AssistantMessageEvent>;

/**
 * The Relay provider's two streams, over the Bedrock provider's. Built from it, not importing it, so the Bedrock
 * module is loaded once and however this build loads it (lazily under Node, registered in the single binary).
 */
export function relayModelsStreams(streamBedrock: BedrockStream): {
	stream: StreamFunction<RelayApi, StreamOptions>;
	streamSimple: StreamFunction<RelayApi, SimpleStreamOptions>;
} {
	return {
		stream: (model, context, options) => relayStream(streamBedrock, model, context, options ?? {}),
		// The level the session asks for (/effort) goes on to the model as Bedrock's `reasoning_effort`, where it takes one.
		streamSimple: (model, context, options) =>
			relayStream(streamBedrock, model, context, {
				...buildBaseOptions(model, options, undefined),
				...(options?.reasoning !== undefined ? { reasoning: options.reasoning } : {}),
			}),
	};
}

type RelayStreamOptions = StreamOptions & { reasoning?: ModelThinkingLevel };

function relayStream(
	streamBedrock: BedrockStream,
	model: Model<RelayApi>,
	context: Context,
	options: RelayStreamOptions,
): AssistantMessageEventStream {
	const outer = new AssistantMessageEventStream();
	void (async () => {
		const config = relayModelsConfig();
		const roster = config.roster ?? RELAY_ROSTER;
		const asked = relaySlugOf(model.id);
		// A model the person picked by hand is never swapped: the task stops with why, and how to pick another.
		const handPicked = options.headers?.[RELAY_HAND_PICKED_HEADER] === RELAY_HAND_PICKED_VALUE;
		const fallbacks = handPicked ? [] : relaySameTierFallbacks(asked, roster, config.allowed);
		const tried = new Set<string>();
		let current = model;
		for (;;) {
			const slug = relaySlugOf(current.id);
			tried.add(slug);
			const { reasoning, ...streamOptions } = options;
			// The model's own reasoning setting for the level asked (a model that takes none is sent nothing, and thinks as
			// it does by default); a fallback of the tier gets the nearest level it offers.
			const reasoningFields = relayReasoningFields(relayRosterEntry(slug, roster), reasoning);
			const inner = streamBedrock(bedrockModel(current), context, {
				...streamOptions,
				...(reasoningFields ? { additionalModelRequestFields: reasoningFields } : {}),
				// The session waits and asks again, and a model that cannot answer goes to the next of its tier: the SDK
				// asking the same model again would only delay both.
				maxRetries: 0,
				// The account's token, except in a test pointed straight at Bedrock (`RELAY_MODELS_TEST_BEDROCK_IDS`), where
				// the Bedrock provider's own AWS_BEARER_TOKEN_BEDROCK is used.
				...(options.apiKey && !testBedrockBearer() ? { bearerToken: options.apiKey } : {}),
				...(options.headers ? { extraHeaders: options.headers } : {}),
				mapError: (error) => toRelayFailure(error, slug, handPicked),
				// Converse cache points only where AWS says Converse takes them for this model (the roster's `caching`).
				promptCaching: relayRosterEntry(slug, roster)?.caching.cachePoint ?? false,
			});
			const iterator = inner[Symbol.asyncIterator]();
			const first = await iterator.next();
			if (!first.done && first.value.type === "error" && !options.signal?.aborted) {
				const failure = relayModelsErrorOf(first.value.error);
				const next = fallbacks.find((each) => !tried.has(each));
				const nextModel = next ? fallbackModel(model, next, roster) : undefined;
				if (failure?.fallsBack && nextModel) {
					current = nextModel;
					continue;
				}
			}
			const rewrite = (message: AssistantMessage) => {
				message.api = RELAY_MODELS_API;
				message.provider = model.provider;
				message.model = model.id;
				if (current !== model) message.responseModel = current.id;
			};
			if (!first.done) {
				forward(outer, first.value, rewrite);
				for (;;) {
					const next = await iterator.next();
					if (next.done) break;
					forward(outer, next.value, rewrite);
				}
			}
			outer.end();
			return;
		}
	})().catch((error: unknown) => {
		const message: AssistantMessage = {
			role: "assistant",
			content: [],
			api: RELAY_MODELS_API,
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
			stopReason: "error",
			errorMessage: error instanceof Error ? error.message : String(error),
			timestamp: Date.now(),
		};
		outer.push({ type: "error", reason: "error", error: message });
		outer.end(message);
	});
	return outer;
}

function forward(
	outer: AssistantMessageEventStream,
	event: AssistantMessageEvent,
	rewrite: (message: AssistantMessage) => void,
): void {
	if (event.type === "done") rewrite(event.message);
	else if (event.type === "error") rewrite(event.error);
	else rewrite(event.partial);
	outer.push(event);
}

/** The model as the Bedrock provider takes it: the same request, the slug (or a test's Bedrock id) as its id. */
function bedrockModel(model: Model<RelayApi>): Model<"bedrock-converse-stream"> {
	const slug = relaySlugOf(model.id);
	return {
		...model,
		api: "bedrock-converse-stream",
		id: testBedrockIds()[slug] ?? slug,
	} as Model<"bedrock-converse-stream">;
}

/** A test pointed straight at Bedrock, with its key in the environment: the account's token is not sent. */
function testBedrockBearer(): boolean {
	return (
		typeof process !== "undefined" &&
		Boolean(process.env[TEST_BEDROCK_IDS_ENV]) &&
		Boolean(process.env.AWS_BEARER_TOKEN_BEDROCK)
	);
}

function testBedrockIds(): Record<string, string> {
	const raw = typeof process === "undefined" ? undefined : process.env[TEST_BEDROCK_IDS_ENV];
	if (!raw) return {};
	try {
		const parsed: unknown = JSON.parse(raw);
		if (typeof parsed !== "object" || parsed === null) return {};
		return Object.fromEntries(
			Object.entries(parsed as Record<string, unknown>).filter(
				(pair): pair is [string, string] => typeof pair[1] === "string",
			),
		);
	} catch {
		return {};
	}
}

/** The next model of the tier, priced as that model is: the roster's list price plus 25%. */
function fallbackModel(
	asked: Model<RelayApi>,
	slug: string,
	roster: Parameters<typeof relayRosterEntry>[1],
): Model<RelayApi> | undefined {
	const entry = relayRosterEntry(slug, roster);
	if (!entry) return undefined;
	const price = relayEntryPrice(entry);
	const cacheRead = relayEntryCacheReadPrice(entry) ?? price.input;
	return {
		...asked,
		id: entry.slug,
		name: entry.label,
		contextWindow: entry.contextWindow,
		maxTokens: Math.min(asked.maxTokens, entry.maxTokens),
		cost: { input: price.input, output: price.output, cacheRead, cacheWrite: price.input },
	};
}

/**
 * The gateway's answer as a typed failure. The SDK reads the gateway's JSON as an unknown service error: the HTTP status
 * is on `$metadata`, and the body's fields are copied onto the error itself.
 */
export function toRelayFailure(error: unknown, slug: string, handPicked = false): unknown {
	if (!(error instanceof Error)) return error;
	const raw = error as Error & {
		$metadata?: { httpStatusCode?: unknown };
		$response?: { statusCode?: unknown };
		statusCode?: unknown;
	};
	const status =
		typeof raw.$metadata?.httpStatusCode === "number"
			? raw.$metadata.httpStatusCode
			: typeof raw.$response?.statusCode === "number"
				? raw.$response.statusCode
				: typeof raw.statusCode === "number"
					? raw.statusCode
					: undefined;
	const fields = raw as unknown as Record<string, unknown>;
	const said = [fields.code, fields.error, raw.name].find(
		(value): value is string => typeof value === "string" && value !== "Error" && value !== "UnknownError",
	);
	if (status === undefined && said === undefined) return error;
	const read = relayModelsErrorFrom(status, { ...fields, ...(said ? { code: said } : {}) }, slug);
	const typed = handPicked ? new RelayModelsError({ ...read.details, handPicked: true }) : read;
	// Anything else (a request the model refused, a malformed reply) keeps the SDK's own words.
	if (typed.code === "unknown") return error;
	return failureOf(typed);
}

function failureOf(typed: RelayModelsError): StreamFailureError {
	const { code } = typed.details;
	const kind =
		code === "signed_out"
			? "auth"
			: code === "rate_limited"
				? "rate_limit"
				: code === "model_unavailable" || code === "service_error"
					? "server_error"
					: // Credits, a plan's tier, a task's limit, models switched off or busy for the day: no short wait lifts them.
						"quota";
	return new StreamFailureError(typed.message, {
		kind,
		providerErrorType: `${RELAY_MODELS_ERROR_PREFIX}${code}`,
		...(typed.details.status !== undefined ? { status: typed.details.status } : {}),
		relay: typed.details,
	});
}
