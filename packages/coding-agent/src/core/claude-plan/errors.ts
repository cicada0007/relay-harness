/**
 * How a failed Claude Code turn becomes a Relay error.
 *
 * The CLI reports every API failure as a `result` with `is_error: true` (subtype "success", spike-verified for CLI
 * 2.1.286), preceded by a synthetic `assistant` frame whose `error` field holds a coarse SDKAssistantMessageError and
 * whose text is the CLI's own wording. The enum alone is not enough: a generic 400 arrives as `unknown` and a 529 as
 * `server_error` (docs/claude-plan-spike.md, "Errors"), so classification reads `api_error_status`, the terminal
 * reason and the text as well.
 *
 * The result is turned into the same StreamFailureError that packages/ai's providers throw, so the message persists
 * with a `provider_stream_failure` diagnostic ({kind, status, retryAt, providerErrorType}). That diagnostic is what
 * agent-session's retry and usage-limit logic, model-team's refusal holds and the queue's requeue path read, and the
 * error text keeps the phrases overflow.ts and the auth-failure check match ("Prompt is too long", "401").
 */
import { StreamFailureError, type StreamFailureKind, streamFailureMessage } from "@relay/ai";
import { APP_NAME } from "../../config.js";
import type { SdkAssistantMessage, SdkRateLimitEvent, SdkResultMessage } from "./port.js";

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
	/** The CLI's or API's own words, verbatim where there are any. */
	message: string;
	/** The HTTP status of the failed API request, when the CLI reported one. */
	status?: number;
	/** When a usage limit lifts, in epoch milliseconds. */
	retryAt?: number;
	terminalReason?: string;
	/** The CLI's typed cause (SDKAssistantMessageError, or the internal `api_error` kind), for diagnostics. */
	providerErrorType?: string;
}

/** Fields the CLI stamps on API-error assistant frames; marked @internal in sdk.d.ts, so read defensively. */
interface ApiErrorFields {
	api_error?: unknown;
	api_error_status?: unknown;
	is_api_error_message?: unknown;
}

const NOT_LOGGED_IN = /not logged in/i;
const PROMPT_TOO_LONG = /prompt is too long/i;
/**
 * Claude Code below the minimum version Anthropic requires, in every wording seen: the API's
 * "claude_code_version_too_old" refusal, and the CLI's own refusal to start (`strings` on the 2.1.286 binary, 24 Nov
 * 2026): "It looks like your version of Claude Code (X) needs an update." / "A newer version (Y or higher) is required
 * to continue." / "Version Y or higher is required. Run `claude update` to update." / "… is older than the minimum
 * version required by your organization (…" / "Claude Code X does not support this model; version Y or newer is
 * required". The CLI exits 1 for every subcommand, `auth status` included, so it reads as anything but this unless
 * matched here.
 */
const VERSION_TOO_OLD =
	/claude_code_version_too_old|cli_version_too_old|version_too_old|needs an update|or higher\)? is required|or newer is required|older than the minimum version|below (?:a|the) (?:required )?minimum(?: required)? version|requires? a newer (?:version of )?claude code|update claude code|run `?claude update/i;

/** Whether Claude Code's or the API's words say this Claude Code is too old to run. */
export function isClaudeCodeUpdateRequired(text: string | undefined): boolean {
	return text !== undefined && VERSION_TOO_OLD.test(text);
}

/**
 * Which Claude Code is in use: the one in Relay's own pinned runtime, which only a newer Relay replaces, or the person's
 * own (the `claude.executable` override, or `claude` on the PATH), which `claude update` updates.
 */
export type ClaudeCodeSource = "bundled" | "own";

let claudeCodeSource: ClaudeCodeSource = "bundled";

/** Records which Claude Code this process runs, so an update refusal names the one fix that works for it. */
export function noteClaudeCodeSource(source: ClaudeCodeSource): void {
	claudeCodeSource = source;
}

/**
 * What to say when Claude Code is too old to run: what happened and the one fix. Relay's own Claude is replaced by
 * updating Relay; the person's own is updated with `claude update`. Never a sign-in, never a retry.
 */
export function claudeCodeUpdateMessage(source: ClaudeCodeSource = claudeCodeSource): string {
	return source === "own"
		? "Your Claude Code needs an update: run `claude update`."
		: `Claude needs an update. Run \`${APP_NAME} update\` to get the newer Claude this Relay uses.`;
}

/** The first line that says the version is too old, for the diagnostic: Claude Code's own words. */
function updateRequiredLine(text: string): string {
	const line = text
		.split("\n")
		.map((each) => each.trim())
		.find((each) => VERSION_TOO_OLD.test(each));
	return (line ?? text.trim()).slice(0, 300);
}

/**
 * The version_too_old error for a Claude Code process that stopped before or during a turn, read from what it said:
 * its stderr (the refusal is printed there before it exits 1) and the SDK's exit message. Undefined when nothing in it
 * says the version is too old.
 */
export function claudeCodeExitError(...said: ReadonlyArray<string | undefined>): ClaudePlanError | undefined {
	const text = said.filter((each): each is string => typeof each === "string" && each !== "").join("\n");
	if (!isClaudeCodeUpdateRequired(text)) return undefined;
	return {
		kind: "version_too_old",
		message: updateRequiredLine(text),
		providerErrorType: "claude_code_version_too_old",
	};
}

const STDERR_TAIL_CHARS = 4096;

/** The last few KB a Claude Code process wrote to stderr, kept to explain an exit; forwards every chunk to `forward`. */
export class ClaudeCodeStderrTail {
	private tail = "";

	constructor(private readonly forward?: (data: string) => void) {}

	readonly write = (data: string): void => {
		this.tail = (this.tail + data).slice(-STDERR_TAIL_CHARS);
		this.forward?.(data);
	};

	text(): string {
		return this.tail;
	}
}
/** A plan or spend allowance used up, as opposed to a short-term request rate limit. */
const USAGE_LIMIT =
	/hit your (?:[\w-]+ )*limit|usage limit reached|spend limit reached|out of (?:extra )?usage|limit reached[^.]*resets|usage_not_included/i;
/** The legacy CLI wording "Claude AI usage limit reached|<epoch seconds>". */
const USAGE_LIMIT_EPOCH = /usage limit reached\|(\d{9,13})/i;

function textOf(message: SdkAssistantMessage | undefined): string {
	const content = message?.message?.content;
	if (!Array.isArray(content)) return "";
	return content
		.filter(
			(block): block is { type: "text"; text: string } => block.type === "text" && typeof block.text === "string",
		)
		.map((block) => block.text)
		.join("\n")
		.trim();
}

function statusOf(result: SdkResultMessage, assistant: SdkAssistantMessage | undefined): number | undefined {
	const fromResult = result.api_error_status;
	if (typeof fromResult === "number") return fromResult;
	const fromAssistant = (assistant as (SdkAssistantMessage & ApiErrorFields) | undefined)?.api_error_status;
	return typeof fromAssistant === "number" ? fromAssistant : undefined;
}

/** Seconds or milliseconds since the epoch, as milliseconds. */
export function epochToMs(value: number): number {
	return value < 1e12 ? value * 1000 : value;
}

function byStatus(status: number | undefined): ClaudePlanErrorKind {
	if (status === undefined) return "unknown";
	if (status === 401 || status === 403) return "auth";
	if (status === 429) return "rate_limit";
	if (status === 400 || status === 404 || status === 413 || status === 422) return "invalid_request";
	if (status >= 500) return "overloaded";
	return "unknown";
}

/**
 * The error a finished Claude Code turn ended with, or undefined when it succeeded. `lastAssistant` is the turn's last
 * `assistant` frame (the synthetic API-error frame on failure). `rateLimit` is the turn's rejected `rate_limit_event`
 * (from {@link classifyRateLimitEvent}): a rate-limit failure after one is the plan's usage limit, lifting at its
 * `resetsAt`.
 */
export function classifyClaudePlanResult(
	result: SdkResultMessage,
	lastAssistant?: SdkAssistantMessage,
	rateLimit?: ClaudePlanError,
): ClaudePlanError | undefined {
	const terminalReason = result.terminal_reason;
	const terminal = terminalReason ? { terminalReason } : {};
	if (terminalReason === "aborted_streaming" || terminalReason === "aborted_tools") {
		return { kind: "aborted", message: "Request was aborted", providerErrorType: terminalReason, ...terminal };
	}
	const failed = result.is_error || result.subtype !== "success";
	if (!failed) {
		if (result.stop_reason === "refusal") {
			return { kind: "refusal", message: "Model refused to respond", providerErrorType: "refusal", ...terminal };
		}
		return undefined;
	}

	const status = statusOf(result, lastAssistant);
	const statusField = status === undefined ? {} : { status };
	const assistantText = textOf(lastAssistant);
	const resultText = typeof result.result === "string" ? result.result.trim() : "";
	const errorsText = Array.isArray(result.errors) ? result.errors.join("\n").trim() : "";
	const message = assistantText || resultText || errorsText || `Claude Code turn failed (${result.subtype})`;
	const apiError = (lastAssistant as (SdkAssistantMessage & ApiErrorFields) | undefined)?.api_error;
	const assistantError = lastAssistant?.error;
	// "unknown" says nothing; the terminal reason ("api_error") says more.
	const providerErrorType =
		typeof apiError === "string"
			? apiError
			: assistantError && assistantError !== "unknown"
				? assistantError
				: (terminalReason ?? result.subtype);
	const base = { message, providerErrorType, ...statusField, ...terminal };

	if (result.stop_reason === "refusal") return { ...base, kind: "refusal" };
	if (
		apiError === "claude_code_version_too_old" ||
		result.startup_failure_reason === "cli_version_too_old" ||
		VERSION_TOO_OLD.test(message)
	) {
		// Never a sign-in problem, whatever status the API answered with: no 401 reaches the auth-failure check.
		return {
			...terminal,
			message: updateRequiredLine(message),
			kind: "version_too_old",
			providerErrorType: "claude_code_version_too_old",
		};
	}
	if (terminalReason === "prompt_too_long" || PROMPT_TOO_LONG.test(message)) {
		return { ...base, kind: "prompt_too_long", status: status ?? 400 };
	}
	if (NOT_LOGGED_IN.test(message)) return { ...base, kind: "not_logged_in", status: status ?? 401 };

	const usageLimit = (): ClaudePlanError => {
		const epoch = USAGE_LIMIT_EPOCH.exec(message)?.[1];
		const retryAt = rateLimit?.retryAt ?? (epoch ? epochToMs(Number(epoch)) : undefined);
		return { ...base, kind: "quota", ...(retryAt === undefined ? {} : { retryAt }) };
	};

	switch (assistantError) {
		case "authentication_failed":
		case "oauth_org_not_allowed":
		case "account_on_hold":
		case "verification_required":
		case "cloud_credential_error":
			return { ...base, kind: "auth", status: status ?? 401 };
		case "billing_error":
			return usageLimit();
		case "rate_limit":
			return rateLimit || USAGE_LIMIT.test(message) ? usageLimit() : { ...base, kind: "rate_limit" };
		case "overloaded":
		case "server_error":
			return { ...base, kind: "overloaded" };
		case "invalid_request":
		case "model_not_found":
			return { ...base, kind: "invalid_request" };
		default:
			break;
	}
	if (USAGE_LIMIT.test(message) || (rateLimit && status === 429)) return usageLimit();
	return { ...base, kind: byStatus(status) };
}

/**
 * A `rate_limit_event` that rejects requests: the plan's usage limit, lifting at `resetsAt`. Undefined for "allowed"
 * and "allowed_warning", and while the account is running on extra usage (the request goes through).
 */
export function classifyRateLimitEvent(
	msg: SdkRateLimitEvent | { type: string; [key: string]: unknown },
): ClaudePlanError | undefined {
	if (msg.type !== "rate_limit_event") return undefined;
	const info = (msg as SdkRateLimitEvent).rate_limit_info;
	if (!info || info.status !== "rejected") return undefined;
	if (info.isUsingOverage === true || info.overageInUse === true) return undefined;
	const retryAt = typeof info.resetsAt === "number" && info.resetsAt > 0 ? epochToMs(info.resetsAt) : undefined;
	const window = typeof info.rateLimitType === "string" ? ` (${info.rateLimitType.replace(/_/g, " ")})` : "";
	const resets = retryAt === undefined ? "" : `; resets at ${new Date(retryAt).toISOString()}`;
	return {
		kind: "quota",
		message: `Claude plan usage limit reached${window}${resets}`,
		status: 429,
		providerErrorType: typeof info.rateLimitType === "string" ? info.rateLimitType : "rate_limit",
		...(retryAt === undefined ? {} : { retryAt }),
	};
}

/** What a turn says when Claude on this computer is signed out: what happened and the one way back. */
export const CLAUDE_PLAN_SIGNED_OUT_MESSAGE = `Claude isn't signed in on this computer. To sign in again, choose Claude Pro/Max in /connect (or run \`${APP_NAME} login claude\` in a terminal).`;

function streamFailureKind(err: ClaudePlanError): StreamFailureKind {
	switch (err.kind) {
		case "quota":
			return "quota";
		case "rate_limit":
			return "rate_limit";
		case "auth":
		case "not_logged_in":
			return "auth";
		case "overloaded":
			return err.status === undefined || err.status === 529 ? "overloaded" : "server_error";
		case "invalid_request":
		case "prompt_too_long":
		case "version_too_old":
			return "invalid_request";
		case "refusal":
			return "refusal";
		default:
			return "unknown";
	}
}

function detailFor(err: ClaudePlanError): string | undefined {
	switch (err.kind) {
		case "refusal":
		case "aborted":
			return undefined;
		default:
			return err.message;
	}
}

/**
 * The StreamFailureError for a Claude-plan error. Throw it inside a provider stream and let the shared catch set
 * `errorMessage` (formatStreamFailureMessage) and record the diagnostic (recordStreamFailure), exactly as anthropic.ts
 * does for its own failures.
 */
export function claudePlanErrorToStreamFailure(err: ClaudePlanError): StreamFailureError {
	const kind = streamFailureKind(err);
	// A Claude Code too old to run carries no HTTP status: whatever the API answered, it is never read as a sign-in.
	const status = err.kind === "version_too_old" ? undefined : err.status;
	const info = {
		kind,
		...(err.providerErrorType ? { providerErrorType: err.providerErrorType } : {}),
		...(status !== undefined ? { status } : {}),
		...(err.retryAt !== undefined ? { retryAt: err.retryAt } : {}),
	};
	// streamFailureMessage("unknown") would hide the CLI's words behind "Provider stream failed"; keep them. A signed-out
	// Claude gets one plain sentence and the fix instead of "Provider authentication failed (…, 401)" and the CLI's own
	// "Please run /login"; the 401 stays in the diagnostic, which is what the session's auth-failure check reads. A Claude
	// Code too old to run gets the one fix (update) and no status, so nothing reads it as signed out or retries it.
	const message =
		err.kind === "aborted"
			? "Request was aborted"
			: err.kind === "not_logged_in"
				? CLAUDE_PLAN_SIGNED_OUT_MESSAGE
				: err.kind === "version_too_old"
					? claudeCodeUpdateMessage()
					: kind === "unknown"
						? err.message
						: streamFailureMessage(info, detailFor(err));
	return new StreamFailureError(message, info);
}

/**
 * The stop reason and error text an AssistantMessage gets for a Claude-plan error. Pair it with the
 * `provider_stream_failure` diagnostic (recordStreamFailure with {@link claudePlanErrorToStreamFailure}'s error) so the
 * retry and usage-limit logic sees the structured kind too.
 */
export function claudePlanErrorToStopReason(err: ClaudePlanError): {
	stopReason: "error" | "aborted";
	errorMessage: string;
} {
	if (err.kind === "aborted") return { stopReason: "aborted", errorMessage: "Request was aborted" };
	return { stopReason: "error", errorMessage: claudePlanErrorToStreamFailure(err).message };
}
