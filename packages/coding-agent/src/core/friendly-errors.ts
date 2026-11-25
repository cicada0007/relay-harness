/**
 * Plain words for a turn that ended on the provider's error. A provider answers a failure with a status code, a JSON
 * body or a socket error ("429 {"type":"error",...}", "fetch failed: ECONNRESET"), and that used to be what a new person
 * read. The chat now shows one sentence and what to type next; the provider's own text stays in the session and in
 * the expanded view (24 Oct 2026, the customer-journey plan). A message Relay already wrote in plain words is left
 * alone. The kind of failure is the one the usage counts already read (`providerBlocker`, D-72).
 */

import type { AssistantMessage } from "@relay/ai";
import { APP_NAME, appendRotatingLog, getClientErrorLogPath } from "../config.js";
import { CONNECT_HINT, providerDisplayName } from "./auth-guidance.js";
import { type BlockerCode, providerBlocker } from "./counts/codes.js";
import { gatewayRefusalOf, isRelayModelProvider } from "./relay-credits/gateway.js";

/**
 * The one line for a reply Relay's gateway refused for want of credits (20 Nov 2026): the generic "Your relay plan or
 * credit has run out for now. Add credit with relay, …" named neither the credits nor the command that adds them.
 */
export const RELAY_OUT_OF_CREDITS_LINE = `Out of Relay credits · ${APP_NAME} topup adds more · your own plan or key still works`;

/** What a person reads for each kind of provider failure. `name` is the provider as people know it. */
export const FRIENDLY_PROVIDER_ERRORS: Partial<Record<BlockerCode, (name: string) => string>> = {
	PROVIDER_AUTH: (name) => `${name} did not accept your sign-in or key. Type /login to sign in again.`,
	PROVIDER_RATE_LIMIT: (name) =>
		`${name} is limiting requests right now. Wait a minute, then send your message again.`,
	PROVIDER_QUOTA: (name) =>
		`Your ${name} plan or credit has run out for now. Add credit with ${name}, or type /model to choose another AI.`,
	PROVIDER_OVERLOADED: (name) => `${name} is busy right now. Wait a moment, then send your message again.`,
	PROVIDER_SERVER_ERROR: (name) => `${name} had a problem answering. Send your message again in a moment.`,
	PROVIDER_NETWORK: (name) =>
		`Relay could not reach ${name}. Check your internet connection, then send your message again.`,
	PROVIDER_CONTEXT_TOO_LONG: () =>
		"This chat is too long for the model. Type /compact to shorten it, or /new to start fresh.",
	PROVIDER_REFUSAL: (name) => `${name} declined to answer this. Try asking another way.`,
	PROVIDER_INVALID_REQUEST: (name) => `${name} could not use this request. Type /model to try another model.`,
	NO_CREDENTIAL: () => `No AI connected yet. ${CONNECT_HINT}`,
};

/** The words of a provider's answer that could not be read: a reply that is not the JSON the client expects. */
const UNREADABLE_ANSWER = /JSON Parse error|Unexpected (?:token|identifier|end of JSON)|Deserializ|invalid json/iu;

/**
 * What goes wrong with a provider's calls, in two or three plain words, for a line that already says who (25 Nov
 * 2026): "Relay's models aren't answering (unreadable answers)", "Anthropic kept failing (busy) for 10 minutes". Never
 * the provider's raw text, and never whose fault it is (spec §2 rule 2).
 */
export function providerTroubleReason(message: AssistantMessage): string {
	const failure = message.diagnostics?.find((diagnostic) => diagnostic.type === "provider_stream_failure")?.details;
	// Relay's service itself failed (a 5xx that is not one of its answers; 25 Nov 2026).
	if (failure?.providerErrorType === "relay:service_error") return "server errors";
	if (failure?.kind === "malformed_response" || UNREADABLE_ANSWER.test(message.errorMessage ?? "")) {
		return "unreadable answers";
	}
	switch (providerBlocker(message)) {
		case "PROVIDER_RATE_LIMIT":
			return "too many requests";
		case "PROVIDER_OVERLOADED":
			return "busy";
		case "PROVIDER_NETWORK":
			return "no connection";
		case "PROVIDER_AUTH":
			return "sign-in not accepted";
		case "PROVIDER_QUOTA":
			return "usage limit reached";
		default:
			return "an error on every call";
	}
}

/**
 * Whether an error text is the provider's raw answer rather than a sentence for a person: a status code, a JSON body,
 * an error code, a stack frame or a file path.
 */
export function looksLikeRawError(text: string): boolean {
	return (
		/[{[]\s*"/u.test(text) ||
		/\bat .+:\d+:\d+\)?/u.test(text) ||
		/(?:^|[\s"'(=])(?:~|\.{1,2})?\/(?:[\w.@+-]+\/)+[\w.@+-]*/u.test(text) ||
		/[A-Za-z]:\\[\w.\\-]+/u.test(text) ||
		/(?:^|\D)[45]\d\d(?:\D|$)/u.test(text) ||
		/\bE[A-Z]{3,}\b|\bUND_ERR_[A-Z_]+/u.test(text) ||
		/\b(?:fetch failed|socket hang up|stack trace|Traceback)\b/iu.test(text) ||
		/\b(?:[A-Z][a-z]+)*Error:/u.test(text)
	);
}

/** Whether a reply ended on Relay's gateway refusing it for want of credits: nothing was answered. */
export function isOutOfRelayCredits(message: {
	provider?: string;
	stopReason?: string;
	errorMessage?: string;
	diagnostics?: readonly { type: string; details?: Record<string, unknown> }[];
}): boolean {
	return (
		message.stopReason === "error" &&
		isRelayModelProvider(message.provider) &&
		gatewayRefusalOf(message)?.code === "out_of_credits"
	);
}

/** Whether a reply ended because Claude Code is below the version Anthropic requires (claude-plan/errors.ts). */
function isClaudeCodeUpdateFailure(message: AssistantMessage): boolean {
	return (
		message.diagnostics?.some(
			(diagnostic) =>
				diagnostic.type === "provider_stream_failure" &&
				diagnostic.details?.providerErrorType === "claude_code_version_too_old",
		) === true
	);
}

/**
 * The sentence to show for a turn that ended on the provider's error, or undefined to show the message as it is (not an
 * error, a message already in plain words, or a kind with no sentence).
 */
export function friendlyProviderError(message: AssistantMessage, contextWindow?: number): string | undefined {
	if (message.stopReason !== "error") return undefined;
	const text = message.errorMessage ?? "";
	const recorded = message.diagnostics?.some((diagnostic) => diagnostic.type === "provider_stream_failure") === true;
	// Relay's own models out of credits: the credits line, whatever words the refusal reached the session in.
	if (isOutOfRelayCredits(message)) return RELAY_OUT_OF_CREDITS_LINE;
	if (!recorded && !looksLikeRawError(text)) return undefined;
	// Claude Code too old to run: the message already is the sentence, with the one fix (update); never "sign in again"
	// or "/model".
	if (isClaudeCodeUpdateFailure(message)) return text;
	const code = providerBlocker(message, contextWindow);
	const sentence = code ? FRIENDLY_PROVIDER_ERRORS[code] : undefined;
	return sentence?.(providerDisplayName(message.provider));
}

/** The background service's connection, in words for the status line and the chat. */
export const BACKGROUND_SERVICE_RECONNECTING = "Lost Relay's background service; reconnecting…";
export const BACKGROUND_SERVICE_RECONNECTED = "Reconnected to Relay's background service";

/** Said when reconnecting gave up; the error itself goes to the client log. */
export function backgroundServiceLostMessage(): string {
	return `Relay lost its background service and could not reconnect. Run ${APP_NAME} --continue to pick this chat up again; ${APP_NAME} doctor shows why.`;
}

/**
 * Why a chat's session closed, in the decision-21 form (1 Nov 2026): what happened, the one command that carries on,
 * and where the detail is. The session id, its file and the daemon log go to the client log, never to the chat (the
 * old text was a wall of three paths).
 */
export type ChatSessionCloseCause =
	| "killed"
	| "shutdown"
	| "completed"
	| "replaced"
	| "update"
	| "update-reconnect-failed"
	| "connection-lost";

export function chatSessionClosedMessage(cause: ChatSessionCloseCause): string {
	const carryOn = `run ${APP_NAME} --continue to pick it up`;
	switch (cause) {
		case "killed":
			return `This chat's session was stopped from another window. It is saved: ${carryOn}.`;
		case "shutdown":
			return `Relay's background service stopped, so this chat was disconnected. It is saved: ${carryOn}; ${APP_NAME} doctor shows why it stopped.`;
		case "completed":
			return `This chat's session finished and closed. It is saved: ${carryOn}.`;
		case "replaced":
			return `Another window opened this chat's session, so this one let go. ${APP_NAME} --continue opens it here again.`;
		case "update":
		case "update-reconnect-failed":
			return `Relay updated, but this window could not reconnect to the restarted background service. Your chat is saved: ${carryOn}; ${APP_NAME} doctor shows why.`;
		case "connection-lost":
			return `This chat lost its connection to Relay's background service. It is saved: ${carryOn}; ${APP_NAME} doctor shows why.`;
	}
}

/** Said when a chat's connection closed with nothing more to say. */
export function chatConnectionClosedMessage(): string {
	return `This chat's connection closed. Run ${APP_NAME} again to carry on.`;
}

/**
 * The error line the chat shows (decision 21). A plain sentence (one line, ending like a sentence, no stack frame, JSON
 * body or "SomeError:" of its own) is shown as it is: "Error: " in front of "I couldn't start it: this repository has
 * no commits yet. …" only repeated what the colour says. Anything else, an older raw message, keeps "Error: " so it
 * still reads as one.
 */
export function errorLine(message: string): string {
	const text = message.trim();
	const plain =
		text !== "" &&
		!text.includes("\n") &&
		/[.!?…)]$/u.test(text) &&
		!/^[\w.]*(?:Error|Exception):/u.test(text) &&
		!/\bat .+:\d+:\d+\)?/u.test(text) &&
		!/[{[]\s*"/u.test(text);
	return plain ? text : `Error: ${text}`;
}

/**
 * Keeps the raw detail of a failure (stack, git's stderr) in the client log, so the chat can say one plain sentence
 * and still point at the whole story. Never throws: the sentence is what matters.
 */
export function logClientError(what: string, error: unknown): void {
	try {
		const detail = error instanceof Error ? (error.stack ?? error.message) : String(error);
		const stderr = (error as { stderr?: unknown })?.stderr;
		appendRotatingLog(
			getClientErrorLogPath(),
			`[${new Date().toISOString()}] ${what}: ${detail}${typeof stderr === "string" && stderr ? `\n${stderr}` : ""}`,
		);
	} catch {
		// The sentence is what matters.
	}
}

/**
 * "I couldn't start it: …" with the cause in plain words (decision 21). A message already written for a person is
 * kept; a raw one (git's "Command failed: git rev-parse …", a stack, a wall of paths) becomes its one meaningful line,
 * and the whole error goes to the client log, where `relay doctor` points.
 */
export function plainFailure(what: string, error: unknown): string {
	const raw = error instanceof Error ? error.message : String(error);
	const message = raw.trim().replace(/\.$/u, "");
	if (!looksLikeRawError(message) && !message.includes("\n")) return `${what}: ${message}.`;
	logClientError(what, error);
	const gitLine =
		`${typeof (error as { stderr?: unknown })?.stderr === "string" ? (error as { stderr: string }).stderr : ""}\n${raw}`
			.split("\n")
			.map((line) => line.trim())
			.find((line) => /^(fatal|error):/u.test(line));
	const cause = gitLine
		? `git said "${gitLine.replace(/^(fatal|error):\s*/u, "").replace(/\.$/u, "")}"`
		: "something failed";
	return `${what}: ${cause}. Run ${APP_NAME} doctor to check this machine; the full error is in the client log.`;
}
