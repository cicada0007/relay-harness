/**
 * How a Claude Code turn's failure is classified for Relay. Shared by the one-shot path (S7) and the live conversation
 * (S8). The CLI reports API failures as a `result` with `is_error: true` (subtype "success") after a synthetic
 * `assistant` frame whose `error` field and text carry the cause; the S5 spike recorded what CLI 2.1.286 sends for each
 * (docs/claude-plan-spike.md, "Errors"). Classification reads `api_error_status` and the verbatim text, not only the
 * enum: a generic 400 arrives as `unknown`, and a 529 as `server_error`.
 */
import type { SdkAssistantMessage, SdkRateLimitEvent, SdkResultMessage } from "./sdk-types.js";

export type ClaudePlanErrorKind =
	| "quota"
	| "rate_limit"
	| "auth"
	| "overloaded"
	| "invalid_request"
	| "prompt_too_long"
	| "version_too_old"
	| "refusal"
	| "aborted"
	| "not_logged_in"
	| "unknown";

export interface ClaudePlanError {
	kind: ClaudePlanErrorKind;
	/** The CLI's own text, verbatim. */
	message: string;
	status?: number;
	/** When a usage limit lifts, in epoch milliseconds, when the CLI said. */
	retryAt?: number;
	terminalReason?: string;
}

function assistantText(message: SdkAssistantMessage | undefined): string {
	if (!message) return "";
	return message.message.content
		.filter((block): block is { type: "text"; text: string } => block.type === "text" && "text" in block)
		.map((block) => block.text)
		.join("")
		.trim();
}

function resultText(result: SdkResultMessage): string {
	if (typeof result.result === "string" && result.result.trim()) return result.result.trim();
	if (Array.isArray(result.errors) && result.errors.length > 0) return result.errors.join("; ");
	return "";
}

const VERSION_TOO_OLD =
	/claude_code_version_too_old|(?:update|upgrade) (?:claude code|your client)|version.{0,40}too old/i;
const NOT_LOGGED_IN = /not logged in|please run \/login/i;
const USAGE_LIMIT = /usage limit|limit reached|out of (?:extra )?usage|billing/i;

/**
 * The error a finished turn carries, or undefined when it completed normally. `lastAssistant` is the turn's last
 * `assistant` frame: for an API failure it is the CLI's synthetic message with `error` set and the verbatim text.
 */
export function classifyClaudePlanResult(
	result: SdkResultMessage,
	lastAssistant?: SdkAssistantMessage,
): ClaudePlanError | undefined {
	const terminalReason = result.terminal_reason;
	if (terminalReason === "aborted_streaming" || terminalReason === "aborted_tools") {
		return { kind: "aborted", message: "Request was aborted", terminalReason };
	}
	const assistantError = lastAssistant?.error;
	const refused = result.stop_reason === "refusal";
	if (!result.is_error && !assistantError && !refused) return undefined;

	const status = typeof result.api_error_status === "number" ? result.api_error_status : undefined;
	const message =
		assistantText(lastAssistant) ||
		resultText(result) ||
		(refused ? "Claude declined to respond" : "Claude Code failed");
	const base = { message, ...(status !== undefined ? { status } : {}), ...(terminalReason ? { terminalReason } : {}) };

	if (refused) return { kind: "refusal", ...base };
	if (terminalReason === "prompt_too_long" || /prompt is too long/i.test(message)) {
		return { kind: "prompt_too_long", ...base };
	}
	if (VERSION_TOO_OLD.test(message)) return { kind: "version_too_old", ...base };
	if (NOT_LOGGED_IN.test(message)) return { kind: "not_logged_in", ...base };
	switch (assistantError) {
		case "authentication_failed":
		case "oauth_org_not_allowed":
		case "account_on_hold":
		case "verification_required":
		case "cloud_credential_error":
			return { kind: "auth", ...base };
		case "billing_error":
			return { kind: "quota", ...base };
		case "rate_limit":
			return { kind: USAGE_LIMIT.test(message) ? "quota" : "rate_limit", ...base };
		case "overloaded":
			return { kind: "overloaded", ...base };
		case "invalid_request":
		case "model_not_found":
			return { kind: "invalid_request", ...base };
	}
	if (status === 401 || status === 403) return { kind: "auth", ...base };
	if (status === 429) return { kind: USAGE_LIMIT.test(message) ? "quota" : "rate_limit", ...base };
	if (status === 529 || /overloaded/i.test(message)) return { kind: "overloaded", ...base };
	// A 400 the CLI reports as `unknown` ("API Error: 400 <message>"), including a third-party-use refusal: verbatim.
	if (status === 400 || status === 404 || status === 413) return { kind: "invalid_request", ...base };
	return { kind: "unknown", ...base };
}

/**
 * A `rate_limit_event` that means the plan's allowance is used up (`status: "rejected"`), with when it lifts.
 * Warnings and allowed states are not errors.
 */
export function classifyRateLimitEvent(
	message: SdkRateLimitEvent | { type: string; [key: string]: unknown },
): ClaudePlanError | undefined {
	if (message.type !== "rate_limit_event") return undefined;
	const info = (message as SdkRateLimitEvent).rate_limit_info;
	if (!info || info.status !== "rejected") return undefined;
	const resetsAt = typeof info.resetsAt === "number" && info.resetsAt > 0 ? info.resetsAt : undefined;
	// The CLI reports resetsAt in epoch seconds; accept milliseconds too.
	const retryAt = resetsAt === undefined ? undefined : resetsAt < 1e12 ? resetsAt * 1000 : resetsAt;
	const window = typeof info.rateLimitType === "string" ? ` (${info.rateLimitType})` : "";
	const when = retryAt === undefined ? "" : `; it resets at ${new Date(retryAt).toISOString()}`;
	return {
		kind: "quota",
		message: `Claude plan usage limit reached${window}${when}`,
		status: 429,
		...(retryAt !== undefined ? { retryAt } : {}),
	};
}

/** Labels match @relay/ai's streamFailureMessage, so the same wording reaches the person whatever the provider. */
const KIND_LABELS: Record<ClaudePlanErrorKind, string> = {
	quota: "Provider usage limit reached",
	rate_limit: "Provider rate limit exceeded",
	auth: "Provider authentication failed",
	overloaded: "Provider overloaded",
	invalid_request: "Provider rejected the request",
	prompt_too_long: "Provider rejected the request",
	version_too_old: "Provider rejected the request",
	refusal: "Model refused to respond",
	aborted: "Request was aborted",
	not_logged_in: "Provider authentication failed",
	unknown: "Provider stream failed",
};

/**
 * The stopReason and errorMessage an AssistantMessage carries for this error. The message keeps the CLI's text verbatim
 * after the label, so agent-session's overflow check sees "prompt is too long" and the person sees the real cause.
 */
export function claudePlanErrorToStopReason(error: ClaudePlanError): {
	stopReason: "error" | "aborted";
	errorMessage: string;
} {
	if (error.kind === "aborted") return { stopReason: "aborted", errorMessage: "Request was aborted" };
	const qualifier = error.status !== undefined ? ` (${error.status})` : "";
	return { stopReason: "error", errorMessage: `${KIND_LABELS[error.kind]}${qualifier}: ${error.message}` };
}
