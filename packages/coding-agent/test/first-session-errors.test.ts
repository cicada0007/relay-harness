/**
 * Every error a new person can meet in their first session is one plain sentence and the next thing to type, with no
 * file path, no stack and no internal word. The first prompt before connecting an AI used to answer "No API key found
 * for the selected model. Use /login to log into a provider via OAuth or API key. See:" and two paths inside the
 * installed package (24 Oct 2026, the customer-journey audit).
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { AssistantMessage } from "@relay/ai";
import { describe, expect, it } from "vitest";
import { daemonUnavailableNotice } from "../src/cli/daemon-startup-wait.js";
import {
	formatAuthenticationFailedMessage,
	formatNoApiKeyFoundMessage,
	formatNoModelSelectedMessage,
	formatNoModelsAvailableMessage,
	getProviderLoginHelp,
	LOGIN_RECOVERY_MESSAGE,
} from "../src/core/auth-guidance.js";
import {
	BACKGROUND_SERVICE_RECONNECTED,
	BACKGROUND_SERVICE_RECONNECTING,
	backgroundServiceLostMessage,
	chatConnectionClosedMessage,
	FRIENDLY_PROVIDER_ERRORS,
	friendlyProviderError,
	looksLikeRawError,
} from "../src/core/friendly-errors.js";

/** A Unix, home-relative or Windows path anywhere in the text. */
const LOCAL_PATH = /(?:^|[\s"'(=])(?:~|\.{1,2})?\/(?:[\w.@+-]+\/)+[\w.@+-]*|[A-Za-z]:\\/u;
const STACK = /\n\s+at\s|Traceback|Error:/u;
const JARGON = /\b(?:daemon|socket|OAuth|EINVAL|ENOENT|ECONN\w*|undefined|null|providers\.md|models\.json|stack)\b/iu;
/** The next step: a command to type, or a thing to do. */
const NEXT_STEP = /\b(?:Type \/\w+|Run \w+|Wait|Check|Try|Send|Add)\b/u;

const PROVIDERS = ["unknown", "anthropic", "openai", "google", "claude-plan", "openai-codex", "github-copilot"];

function firstSessionErrors(): Array<[string, string]> {
	const errors: Array<[string, string]> = [
		["no AI connected", formatNoModelsAvailableMessage()],
		["Relay models not answered yet", formatNoModelsAvailableMessage({ relayModels: "no-answer" })],
		["no AI chosen", formatNoModelSelectedMessage()],
		["login help", getProviderLoginHelp()],
		["sign in again", LOGIN_RECOVERY_MESSAGE],
		["background service lost", backgroundServiceLostMessage()],
		["chat connection closed", chatConnectionClosedMessage()],
	];
	for (const provider of PROVIDERS) {
		errors.push([`not connected: ${provider}`, formatNoApiKeyFoundMessage(provider)]);
		errors.push([`sign-in refused: ${provider}`, formatAuthenticationFailedMessage(provider)]);
	}
	for (const [code, sentence] of Object.entries(FRIENDLY_PROVIDER_ERRORS)) {
		errors.push([`provider ${code}`, sentence?.("Anthropic") ?? ""]);
	}
	return errors;
}

function errorMessage(errorText: string, provider = "anthropic"): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: "anthropic-messages",
		provider,
		model: "claude-sonnet-4-5",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "error",
		errorMessage: errorText,
		timestamp: 0,
	};
}

describe("errors a new person meets in the first session", () => {
	it.each(firstSessionErrors())("%s: one plain sentence and the next step", (_name, text) => {
		expect(text.length).toBeGreaterThan(0);
		expect(text).not.toMatch(LOCAL_PATH);
		expect(text).not.toMatch(STACK);
		expect(text).not.toMatch(JARGON);
		expect(text).not.toContain("\n");
		expect(text).toMatch(NEXT_STEP);
	});

	it("names the first prompt with no AI the way the plan says", () => {
		expect(formatNoApiKeyFoundMessage("unknown")).toBe(
			"No AI connected yet. Type /login to connect Claude, ChatGPT or an API key.",
		);
	});

	it("calls subscriptions by the names people know", () => {
		expect(formatNoApiKeyFoundMessage("claude-plan")).toMatch(/^Claude is not connected yet\./u);
		expect(formatNoApiKeyFoundMessage("openai-codex")).toMatch(/^ChatGPT is not connected yet\./u);
	});

	it("says the background states without internal words (nothing to type: the chat goes on)", () => {
		for (const text of [
			BACKGROUND_SERVICE_RECONNECTED,
			BACKGROUND_SERVICE_RECONNECTING,
			daemonUnavailableNotice("slow"),
			daemonUnavailableNotice("failed"),
		]) {
			expect(text).not.toMatch(JARGON);
			expect(text).not.toMatch(LOCAL_PATH);
		}
	});
});

describe("a provider's raw error", () => {
	const raw: Array<[string, string]> = [
		["a socket error with a path", "connect ECONNREFUSED /var/folders/zz/abc/T/relay-501/daemon.sock"],
		["a JSON body", '429 {"type":"error","error":{"type":"rate_limit_error","message":"Number of requests"}}'],
		["a stack", "TypeError: fetch failed\n    at node:internal/deps/undici (/Users/someone/.relay/x.js:1:2)"],
		["a status with no body", "500 status code (no body)"],
		["an expired key", "401 invalid x-api-key"],
		["a Windows path", "EPERM: operation not permitted, open 'C:\\Users\\someone\\.relay\\agent\\auth.json'"],
	];

	it.each(raw)("%s becomes one plain sentence with no path", (_name, text) => {
		const friendly = friendlyProviderError(errorMessage(text));
		expect(friendly).toBeDefined();
		expect(friendly).not.toMatch(LOCAL_PATH);
		expect(friendly).not.toMatch(STACK);
		expect(friendly).not.toMatch(JARGON);
		expect(friendly).toMatch(NEXT_STEP);
		expect(looksLikeRawError(text)).toBe(true);
	});

	it("names the provider and the kind of failure", () => {
		expect(friendlyProviderError(errorMessage("401 invalid x-api-key"))).toBe(
			"Anthropic did not accept your sign-in or key. Type /login to sign in again.",
		);
		expect(friendlyProviderError(errorMessage("fetch failed: ECONNRESET", "openai-codex"))).toBe(
			"Relay could not reach ChatGPT. Check your internet connection, then send your message again.",
		);
	});

	it("leaves a message already in plain words, and a turn that did not fail", () => {
		expect(friendlyProviderError(errorMessage("The model stopped before it finished."))).toBeUndefined();
		expect(friendlyProviderError({ ...errorMessage("500"), stopReason: "stop" })).toBeUndefined();
	});
});

describe("the source", () => {
	it("never points a person at a file inside the installed package", () => {
		const src = join(import.meta.dirname, "..", "src");
		const offenders: string[] = [];
		const walk = (dir: string) => {
			for (const name of readdirSync(dir)) {
				const path = join(dir, name);
				if (statSync(path).isDirectory()) walk(path);
				else if (
					/\.tsx?$/u.test(name) &&
					name !== "config.ts" &&
					/getDocsPath\(\)/u.test(readFileSync(path, "utf8"))
				) {
					offenders.push(path.slice(src.length + 1));
				}
			}
		};
		walk(src);
		expect(offenders).toEqual([]);
	});
});
