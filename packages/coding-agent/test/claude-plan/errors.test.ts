import { type AssistantMessage, classifyStreamFailure, isContextOverflow, StreamFailureError } from "@relay/ai";
import { describe, expect, it } from "vitest";
import {
	ClaudeCodeStderrTail,
	type ClaudePlanError,
	classifyClaudePlanResult,
	classifyRateLimitEvent,
	claudeCodeExitError,
	claudeCodeUpdateMessage,
	claudePlanErrorToStopReason,
	claudePlanErrorToStreamFailure,
	isClaudeCodeUpdateRequired,
	noteClaudeCodeSource,
} from "../../src/core/claude-plan/errors.js";
import type {
	SdkAssistantMessage,
	SdkAssistantMessageError,
	SdkRateLimitEvent,
	SdkResultMessage,
	SdkTerminalReason,
} from "../../src/core/claude-plan/port.js";
import { friendlyProviderError } from "../../src/core/friendly-errors.js";
import { modelRefusal } from "../../src/core/model-team.js";
import {
	CLAUDE_PLAN_SESSION_LOCKED,
	CLAUDE_PLAN_SESSION_LOCKED_WHAT,
	lastModelFailure,
} from "../../src/core/queue/task-runner.js";

/** The `result` frame CLI 2.1.286 ends a turn with (spike: every API failure is subtype "success", is_error true). */
function result(overrides: Partial<SdkResultMessage> = {}): SdkResultMessage {
	return {
		type: "result",
		subtype: "success",
		is_error: true,
		num_turns: 1,
		duration_ms: 1,
		duration_api_ms: 1,
		stop_reason: null,
		total_cost_usd: 0,
		usage: { input_tokens: 0, output_tokens: 0 },
		modelUsage: {},
		terminal_reason: "api_error",
		uuid: "r",
		session_id: "s",
		...overrides,
	};
}

/** The synthetic API-error assistant frame the CLI emits before that result. */
function apiError(
	error: SdkAssistantMessageError | undefined,
	text: string,
	extra: Record<string, unknown> = {},
): SdkAssistantMessage {
	return {
		type: "assistant",
		message: {
			id: "m",
			type: "message",
			role: "assistant",
			model: "<synthetic>",
			content: [{ type: "text", text }],
			stop_reason: "stop_sequence",
			stop_sequence: "",
			usage: { input_tokens: 0, output_tokens: 0 },
		},
		parent_tool_use_id: null,
		...(error ? { error } : {}),
		uuid: "a",
		session_id: "s",
		...extra,
	};
}

/** What a provider stream leaves on the message for this error, as the session and the queue read it back. */
function failedMessage(err: ClaudePlanError): AssistantMessage {
	const failure = claudePlanErrorToStreamFailure(err);
	const { stopReason, errorMessage } = claudePlanErrorToStopReason(err);
	return {
		role: "assistant",
		content: [],
		api: "claude-agent-sdk",
		provider: "claude-plan",
		model: "claude-sonnet-5-5",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		errorMessage,
		diagnostics: [
			{
				type: "provider_stream_failure",
				timestamp: 0,
				error: { message: failure.message },
				details: { ...failure.info },
			},
		],
		timestamp: 0,
	};
}

function terminal(reason: SdkTerminalReason, status?: number) {
	return result({ terminal_reason: reason, ...(status === undefined ? {} : { api_error_status: status }) });
}

describe("classifyClaudePlanResult: the spike's observed failures", () => {
	it("returns nothing for a successful turn", () => {
		expect(
			classifyClaudePlanResult(result({ is_error: false, terminal_reason: "completed", stop_reason: "end_turn" })),
		).toBeUndefined();
	});

	it("prompt_too_long: kind, 400, and text overflow.ts recognises", () => {
		const err = classifyClaudePlanResult(
			terminal("prompt_too_long", 400),
			apiError("invalid_request", "Prompt is too long"),
		);
		expect(err).toMatchObject({ kind: "prompt_too_long", status: 400, terminalReason: "prompt_too_long" });
		const message = failedMessage(err!);
		expect(message.stopReason).toBe("error");
		expect(message.errorMessage).toMatch(/Prompt is too long/);
		expect(isContextOverflow(message, 200_000)).toBe(true);
	});

	it("generic 400: invalid_request with the API's words verbatim", () => {
		const text = "API Error: 400 spike: some third-party request rejection";
		const err = classifyClaudePlanResult(terminal("api_error", 400), apiError("unknown", text));
		expect(err).toMatchObject({ kind: "invalid_request", status: 400, message: text });
		const { errorMessage } = claudePlanErrorToStopReason(err!);
		expect(errorMessage).toContain(text);
		expect(errorMessage).toMatch(/^Provider rejected the request \(api_error, 400\)/);
		expect(claudePlanErrorToStreamFailure(err!).info.kind).toBe("invalid_request");
	});

	it("401 authentication_failed: auth with a 401 the session's auth-failure check sees", () => {
		const err = classifyClaudePlanResult(
			terminal("api_error", 401),
			apiError("authentication_failed", "Invalid API key · Fix external API key"),
		);
		expect(err).toMatchObject({ kind: "auth", status: 401 });
		expect(claudePlanErrorToStreamFailure(err!).info).toMatchObject({ kind: "auth", status: 401 });
		expect(claudePlanErrorToStopReason(err!).errorMessage).toMatch(/^Provider authentication failed \(.*401\)/);
	});

	it("429 rate_limit without a usage-limit signal: rate_limit, retryable", () => {
		const err = classifyClaudePlanResult(
			terminal("api_error", 429),
			apiError("rate_limit", "API Error: Request rejected (429) · rate limited"),
		);
		expect(err).toMatchObject({ kind: "rate_limit", status: 429 });
		const failure = claudePlanErrorToStreamFailure(err!);
		expect(failure.info.kind).toBe("rate_limit");
		expect(failure.message).toMatch(/^Provider rate limit exceeded/);
		const message = failedMessage(err!);
		expect(isContextOverflow(message)).toBe(false);
		expect(modelRefusal(message)).toBeUndefined();
	});

	it("429 after a rejected rate_limit_event: quota, retryAt = resetsAt", () => {
		const resetsAt = 1_790_000_000; // epoch seconds, as the CLI sends it
		const event: SdkRateLimitEvent = {
			type: "rate_limit_event",
			rate_limit_info: { status: "rejected", resetsAt, rateLimitType: "five_hour" },
			uuid: "u",
			session_id: "s",
		};
		const limit = classifyRateLimitEvent(event);
		expect(limit).toMatchObject({ kind: "quota", retryAt: resetsAt * 1000 });
		const err = classifyClaudePlanResult(
			terminal("api_error", 429),
			apiError("rate_limit", "You've hit your limit · resets 3pm"),
			limit,
		);
		expect(err).toMatchObject({ kind: "quota", status: 429, retryAt: resetsAt * 1000 });
		const message = failedMessage(err!);
		expect(message.diagnostics?.[0]?.details).toMatchObject({ kind: "quota", retryAt: resetsAt * 1000 });
		// The queue requeues until the reset; model-team holds the model until then.
		expect(lastModelFailure([message])?.providerLimit).toEqual({
			message: message.errorMessage,
			retryAt: resetsAt * 1000,
		});
		expect(modelRefusal(message, resetsAt * 1000 - 60_000)?.until).toBe(resetsAt * 1000);
	});

	it("a session open in another Relay process stops the queue run as that, with what to do, not as a usage limit", () => {
		const message = {
			role: "assistant",
			stopReason: "error",
			errorMessage: "Claude plan: this session is open in another Relay process",
			diagnostics: [
				{
					type: "provider_stream_failure",
					details: { kind: "unknown", providerErrorType: CLAUDE_PLAN_SESSION_LOCKED },
				},
			],
		};
		expect(lastModelFailure([message])).toEqual({
			error: message.errorMessage,
			providerLimit: {
				message: message.errorMessage,
				what: "this task's Claude plan session is open in another Relay process",
				nextStep: "Close that Relay session, or let it finish, then run `relay queue run` again",
			},
		});
		expect(CLAUDE_PLAN_SESSION_LOCKED_WHAT).toBe("this task's Claude plan session is open in another Relay process");
	});

	it("a usage-limit text alone is quota, and the legacy '|<epoch>' form carries its reset", () => {
		expect(
			classifyClaudePlanResult(terminal("api_error", 429), apiError("rate_limit", "You've hit your weekly limit")),
		).toMatchObject({ kind: "quota" });
		expect(
			classifyClaudePlanResult(
				terminal("api_error", 429),
				apiError("rate_limit", "Claude AI usage limit reached|1790000000"),
			),
		).toMatchObject({ kind: "quota", retryAt: 1_790_000_000_000 });
		expect(
			classifyClaudePlanResult(terminal("api_error", 400), apiError("billing_error", "Credit balance too low")),
		).toMatchObject({ kind: "quota" });
	});

	it("529 server_error: overloaded, kind the retry loop waits out", () => {
		const err = classifyClaudePlanResult(
			terminal("api_error", 529),
			apiError("server_error", "API Error: 529 Overloaded. Check your inference gateway (127.0.0.1:4010)."),
		);
		expect(err).toMatchObject({ kind: "overloaded", status: 529 });
		const failure = claudePlanErrorToStreamFailure(err!);
		expect(failure.info.kind).toBe("overloaded");
		expect(failure.message).toMatch(/^Provider overloaded \(server_error, 529\)/);
		expect(classifyStreamFailure("server_error", 529)).toBe("overloaded");
	});

	it("a 500 is a server error, not overloaded", () => {
		const err = classifyClaudePlanResult(terminal("api_error", 500), apiError("server_error", "API Error: 500"));
		expect(err?.kind).toBe("overloaded");
		expect(claudePlanErrorToStreamFailure(err!).info.kind).toBe("server_error");
	});

	it("no credential: not_logged_in, an auth failure with a sign-in hint", () => {
		const err = classifyClaudePlanResult(
			result({ terminal_reason: "api_error" }),
			apiError("authentication_failed", "Not logged in · Please run /login"),
		);
		expect(err).toMatchObject({ kind: "not_logged_in", status: 401 });
		const failure = claudePlanErrorToStreamFailure(err!);
		expect(failure.info).toMatchObject({ kind: "auth", status: 401 });
		// One plain sentence and the fix: no "Provider authentication failed (…, 401)" and not the CLI's "Please run
		// /login", which names Claude Code's own command.
		expect(failure.message).toBe(
			"Claude isn't signed in on this computer. To sign in again, choose Claude Pro/Max in /connect (or run `relay login claude` in a terminal).",
		);
		expect(failure.message).not.toMatch(/Provider authentication failed|401|Not logged in/);
	});

	it("version too old: by the CLI's typed api_error, and by the wording", () => {
		const byKind = classifyClaudePlanResult(
			terminal("api_error", 400),
			apiError("invalid_request", "API Error: 400 This model requires a newer client.", {
				api_error: "claude_code_version_too_old",
			}),
		);
		expect(byKind).toMatchObject({ kind: "version_too_old", providerErrorType: "claude_code_version_too_old" });
		// No HTTP status rides along: nothing downstream may read it as a sign-in failure.
		expect(byKind?.status).toBeUndefined();
		const byText = classifyClaudePlanResult(
			terminal("api_error", 400),
			apiError("unknown", "API Error: 400 claude_code_version_too_old: Claude Code 2.1.200 is below the minimum"),
		);
		expect(byText?.kind).toBe("version_too_old");
		const failure = claudePlanErrorToStreamFailure(byKind!);
		expect(failure.info).toMatchObject({ kind: "invalid_request", providerErrorType: "claude_code_version_too_old" });
		expect(failure.info.status).toBeUndefined();
		expect(failure.message).toBe(
			"Claude needs an update. Run `relay update` to get the newer Claude this Relay uses.",
		);
	});

	it("version too old even when the API answers 401 or 403 and the CLI says to log in: never signed out", () => {
		for (const [status, error, text] of [
			[
				401,
				"authentication_failed",
				"API Error: 401 Claude Code 2.1.286 is older than the minimum version required by your organization's policy · Please run /login",
			],
			[
				403,
				"authentication_failed",
				"Claude Code 2.1.286 does not support this model; version 2.1.293 or newer is required",
			],
		] as const) {
			const err = classifyClaudePlanResult(terminal("api_error", status), apiError(error, text));
			expect(err).toMatchObject({ kind: "version_too_old", providerErrorType: "claude_code_version_too_old" });
			const message = failedMessage(err!);
			const failure = claudePlanErrorToStreamFailure(err!);
			expect(failure.info.kind).not.toBe("auth");
			expect(failure.info.status).toBeUndefined();
			expect(message.errorMessage).not.toMatch(/sign|log ?in|401|403/i);
			// The chat shows the update as it is, never "did not accept your sign-in" or "/model".
			expect(friendlyProviderError(message)).toBe(message.errorMessage);
			expect(classifyStreamFailure(message.errorMessage)).not.toBe("auth");
		}
	});

	it("the CLI's typed startup failure: cli_version_too_old, even with no wording Relay knows", () => {
		const err = classifyClaudePlanResult(
			result({
				subtype: "error_during_execution",
				terminal_reason: undefined,
				errors: ["Claude Code can't start."],
				startup_failure_reason: "cli_version_too_old",
			}),
		);
		expect(err).toMatchObject({ kind: "version_too_old", message: "Claude Code can't start." });
	});

	it("names the fix for whose Claude Code it is: Relay's own, or the person's", () => {
		try {
			expect(claudeCodeUpdateMessage("own")).toBe("Your Claude Code needs an update: run `claude update`.");
			noteClaudeCodeSource("own");
			const failure = claudePlanErrorToStreamFailure({ kind: "version_too_old", message: "needs an update" });
			expect(failure.message).toBe("Your Claude Code needs an update: run `claude update`.");
		} finally {
			noteClaudeCodeSource("bundled");
		}
		expect(claudeCodeUpdateMessage()).toBe(
			"Claude needs an update. Run `relay update` to get the newer Claude this Relay uses.",
		);
	});

	it("an unrecognisable 400 stays invalid_request verbatim", () => {
		expect(friendlyProviderError(failedMessage({ kind: "invalid_request", message: "x", status: 400 }))).toBe(
			"Claude could not use this request. Type /model to try another model.",
		);
		const err = classifyClaudePlanResult(
			terminal("api_error", 400),
			apiError("invalid_request", "API Error: 400 Third-party apps now draw from your extra usage"),
		);
		expect(err).toMatchObject({ kind: "invalid_request" });
		expect(claudePlanErrorToStopReason(err!).errorMessage).toContain(
			"API Error: 400 Third-party apps now draw from your extra usage",
		);
	});

	it("model_not_found: invalid_request that model-team holds as a refusal", () => {
		const err = classifyClaudePlanResult(
			terminal("api_error", 404),
			apiError("model_not_found", "API Error: 404 model: claude-nope not found"),
		);
		expect(err?.kind).toBe("invalid_request");
		expect(modelRefusal(failedMessage(err!))).toBeDefined();
	});

	it("refusal: a stop_reason refusal on a successful result", () => {
		const err = classifyClaudePlanResult(
			result({ is_error: false, terminal_reason: "completed", stop_reason: "refusal" }),
		);
		expect(err?.kind).toBe("refusal");
		expect(claudePlanErrorToStreamFailure(err!).info.kind).toBe("refusal");
		// The same text anthropic.ts gives a refusal (streamFailureFromStopReason("refusal")).
		expect(claudePlanErrorToStopReason(err!)).toEqual({
			stopReason: "error",
			errorMessage: "Model refused to respond (refusal)",
		});
	});

	it.each(["aborted_streaming", "aborted_tools"] as const)("%s: aborted", (reason) => {
		const err = classifyClaudePlanResult(
			result({
				subtype: reason === "aborted_tools" ? "error_during_execution" : "success",
				terminal_reason: reason,
			}),
		);
		expect(err).toMatchObject({ kind: "aborted", terminalReason: reason });
		expect(claudePlanErrorToStopReason(err!)).toEqual({ stopReason: "aborted", errorMessage: "Request was aborted" });
	});

	it("error_during_execution with errors[] and no status: unknown, words kept", () => {
		const err = classifyClaudePlanResult(
			result({
				subtype: "error_during_execution",
				terminal_reason: undefined,
				errors: ["Resume rejected by --resume-drops-turn: range holds turn 3"],
			}),
		);
		expect(err).toMatchObject({
			kind: "unknown",
			message: "Resume rejected by --resume-drops-turn: range holds turn 3",
		});
		const failure = claudePlanErrorToStreamFailure(err!);
		expect(failure).toBeInstanceOf(StreamFailureError);
		expect(failure.message).toBe("Resume rejected by --resume-drops-turn: range holds turn 3");
	});

	it("falls back to the status when the enum is missing", () => {
		expect(classifyClaudePlanResult(terminal("api_error", 429), apiError(undefined, "x"))?.kind).toBe("rate_limit");
		expect(classifyClaudePlanResult(terminal("api_error", 403), apiError(undefined, "x"))?.kind).toBe("auth");
		expect(classifyClaudePlanResult(terminal("api_error", 503), apiError(undefined, "x"))?.kind).toBe("overloaded");
	});
});

describe("classifyRateLimitEvent", () => {
	const event = (info: SdkRateLimitEvent["rate_limit_info"]): SdkRateLimitEvent => ({
		type: "rate_limit_event",
		rate_limit_info: info,
		uuid: "u",
		session_id: "s",
	});

	it("ignores allowed and allowed_warning", () => {
		expect(classifyRateLimitEvent(event({ status: "allowed" }))).toBeUndefined();
		expect(classifyRateLimitEvent(event({ status: "allowed_warning", utilization: 0.9 }))).toBeUndefined();
	});

	it("ignores a rejection the account rides out on extra usage", () => {
		expect(classifyRateLimitEvent(event({ status: "rejected", isUsingOverage: true }))).toBeUndefined();
	});

	it("rejected: quota, resetsAt in seconds or milliseconds becomes retryAt in ms", () => {
		expect(classifyRateLimitEvent(event({ status: "rejected", resetsAt: 1_790_000_000 }))?.retryAt).toBe(
			1_790_000_000_000,
		);
		expect(classifyRateLimitEvent(event({ status: "rejected", resetsAt: 1_790_000_000_000 }))?.retryAt).toBe(
			1_790_000_000_000,
		);
		const noReset = classifyRateLimitEvent(event({ status: "rejected", rateLimitType: "seven_day" }));
		expect(noReset).toMatchObject({ kind: "quota", message: "Claude plan usage limit reached (seven day)" });
		expect(noReset?.retryAt).toBeUndefined();
	});

	it("ignores other frames", () => {
		expect(classifyRateLimitEvent({ type: "assistant" })).toBeUndefined();
	});
});

/** Claude Code 2.1.286's own words when it is below Anthropic's minimum (`strings` on the binary, 24 Nov 2026). */
const CLI_UPDATE_REFUSAL = [
	"It looks like your version of Claude Code (2.1.286) needs an update.",
	"A newer version (2.1.300 or higher) is required to continue.",
	"",
	"To update, please run:",
	"    claude update",
].join("\n");

describe("Claude Code too old to run: its refusal to start", () => {
	it("recognises every wording the CLI and the API use, and nothing else", () => {
		for (const text of [
			CLI_UPDATE_REFUSAL,
			"Version 2.1.300 or higher is required. Run `claude update` to update.",
			"Claude Code 2.1.286 is older than the minimum version required by your organization (2.1.300).",
			"Claude Code 2.1.286 does not support this model; version 2.1.293 or newer is required",
			"claude_code_version_too_old",
		]) {
			expect(isClaudeCodeUpdateRequired(text), text).toBe(true);
		}
		for (const text of [
			"Not logged in · Please run /login",
			"Claude Code process exited with code 1",
			"API Error: 400 Third-party apps now draw from your extra usage",
			undefined,
		]) {
			expect(isClaudeCodeUpdateRequired(text), String(text)).toBe(false);
		}
	});

	it("an exit explained by stderr is version_too_old with the CLI's own first line", () => {
		expect(claudeCodeExitError(CLI_UPDATE_REFUSAL, "Claude Code process exited with code 1")).toEqual({
			kind: "version_too_old",
			message: "It looks like your version of Claude Code (2.1.286) needs an update.",
			providerErrorType: "claude_code_version_too_old",
		});
		// The SDK's own spawn puts stderr in its exit error.
		expect(claudeCodeExitError(`Claude Code process exited with code 1. stderr: ${CLI_UPDATE_REFUSAL}`)?.kind).toBe(
			"version_too_old",
		);
		expect(claudeCodeExitError("", "Claude Code process exited with code 1")).toBeUndefined();
	});

	it("the stderr tail keeps the last few KB and forwards every chunk", () => {
		const forwarded: string[] = [];
		const tail = new ClaudeCodeStderrTail((data) => forwarded.push(data));
		tail.write("x".repeat(10_000));
		tail.write(CLI_UPDATE_REFUSAL);
		expect(tail.text().length).toBe(4096);
		expect(tail.text().endsWith(CLI_UPDATE_REFUSAL)).toBe(true);
		expect(forwarded).toHaveLength(2);
	});
});
