import { afterEach, describe, expect, it, vi } from "vitest";
import { refreshAnthropicToken } from "../src/utils/oauth/anthropic.js";
import { refreshGitHubCopilotToken } from "../src/utils/oauth/github-copilot.js";
import { loginOpenAICodex, refreshOpenAICodexToken } from "../src/utils/oauth/openai-codex.js";
import { describeProviderError, scrubSecrets } from "../src/utils/oauth/safe-error.js";

// Fake credentials in the shapes providers use: long opaque strings and a JSON Web Token.
const ACCESS_TOKEN = "fake-access-token-0123456789abcdefghijklmnopqrstuvwxyz";
const REFRESH_TOKEN = "fake-refresh-token-9876543210zyxwvutsrqponmlkjihgfedcba";
const ID_TOKEN = "eyJhbGciOiJub25lIn0.eyJzdWIiOiJmYWtlLXVzZXIifQ.ZmFrZS1zaWduYXR1cmU";
// Short enough to slip past the shape check, so only redacting what was sent catches it.
const SENT_REFRESH_TOKEN = "old-refresh-value";

const TOKEN_FIELDS = { access_token: ACCESS_TOKEN, refresh_token: REFRESH_TOKEN, id_token: ID_TOKEN };

function reply(body: string | object, status: number): Response {
	return new Response(typeof body === "string" ? body : JSON.stringify(body), {
		status,
		headers: { "Content-Type": "application/json" },
	});
}

function stubReply(body: string | object, status: number) {
	const fetchMock = vi.fn(async (): Promise<Response> => reply(body, status));
	vi.stubGlobal("fetch", fetchMock);
	return fetchMock;
}

async function errorMessageOf(promise: Promise<unknown>): Promise<string> {
	try {
		await promise;
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
	throw new Error("expected the promise to reject");
}

function expectNoTokenMaterial(message: string): void {
	for (const secret of [ACCESS_TOKEN, REFRESH_TOKEN, ID_TOKEN, SENT_REFRESH_TOKEN]) {
		expect(message).not.toContain(secret);
	}
	expect(message).not.toContain("0123456789abcdef");
	expect(message).not.toContain("eyJ");
	expect(message).not.toMatch(/access_token|refresh_token|id_token/);
}

describe.sequential("OAuth errors carry no token material", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it("Claude: a failed refresh keeps the status and the provider's error, not the body", async () => {
		stubReply(
			{
				error: "invalid_grant",
				error_description: `Refresh token ${SENT_REFRESH_TOKEN} is invalid`,
				...TOKEN_FIELDS,
			},
			400,
		);

		const message = await errorMessageOf(refreshAnthropicToken(SENT_REFRESH_TOKEN));

		expect(message).toContain("status=400");
		expect(message).toContain("invalid_grant: Refresh token [redacted] is invalid");
		expectNoTokenMaterial(message);
	});

	it("Claude: a refresh that never reaches the server says why, without the stack or what was sent", async () => {
		// A network error whose cause echoes the request, the way a proxy's error page can.
		const cause = new Error(`upstream rejected refresh_token=${SENT_REFRESH_TOKEN} with ${ACCESS_TOKEN}`);
		vi.stubGlobal(
			"fetch",
			vi.fn(async (): Promise<Response> => {
				throw new TypeError("fetch failed", { cause });
			}),
		);

		const message = await errorMessageOf(refreshAnthropicToken(SENT_REFRESH_TOKEN));

		expect(message).toContain("Anthropic token refresh request failed");
		expect(message).toContain("TypeError: fetch failed");
		expect(message).toContain("cause=Error: upstream rejected");
		expect(message).not.toContain("stack=");
		expect(message).not.toMatch(/\bat .+:\d+:\d+/);
		for (const secret of [ACCESS_TOKEN, SENT_REFRESH_TOKEN]) expect(message).not.toContain(secret);
	});

	it("Claude: a refresh reply that is not JSON is reported without its text", async () => {
		stubReply(`{"access_token":"${ACCESS_TOKEN}","refresh_token":"${REFRESH_TOKEN}","id_token":"${ID_TOKEN}"`, 200);

		const message = await errorMessageOf(refreshAnthropicToken(SENT_REFRESH_TOKEN));

		expect(message).toContain("Anthropic token refresh returned invalid JSON");
		expectNoTokenMaterial(message);
	});

	it("ChatGPT: a failed refresh keeps the status and the provider's error, not the body", async () => {
		stubReply(
			{
				error: {
					type: "invalid_request_error",
					message: `Could not validate refresh token ${SENT_REFRESH_TOKEN} (${ID_TOKEN})`,
				},
				...TOKEN_FIELDS,
			},
			401,
		);

		const message = await errorMessageOf(refreshOpenAICodexToken(SENT_REFRESH_TOKEN));

		expect(message).toContain("OpenAI Codex token refresh failed (401): invalid_request_error: Could not validate");
		expectNoTokenMaterial(message);
	});

	it("ChatGPT: a refresh reply missing a field names the field and nothing else", async () => {
		stubReply({ access_token: ACCESS_TOKEN, id_token: ID_TOKEN, expires_in: 3600 }, 200);

		const message = await errorMessageOf(refreshOpenAICodexToken(SENT_REFRESH_TOKEN));

		expect(message).toBe("OpenAI Codex token refresh response missing fields: refresh_token");
	});

	it("ChatGPT: a refresh reply that is not JSON is reported without its text", async () => {
		stubReply(`{"access_token":"${ACCESS_TOKEN}","id_token":"${ID_TOKEN}"`, 200);

		const message = await errorMessageOf(refreshOpenAICodexToken(SENT_REFRESH_TOKEN));

		expect(message).toBe("OpenAI Codex token refresh returned invalid JSON (200)");
	});

	it("ChatGPT: a failed sign-in exchange keeps the status and the provider's error, not the body", async () => {
		const fetchMock = stubReply({ error: "invalid_grant", error_description: "Code expired", ...TOKEN_FIELDS }, 400);
		let authUrl = "";

		const message = await errorMessageOf(
			loginOpenAICodex({
				onAuth: (info) => {
					authUrl = info.url;
				},
				onPrompt: async () => "",
				onManualCodeInput: async () => {
					const state = new URL(authUrl).searchParams.get("state");
					return `http://localhost:1455/auth/callback?code=fake-code&state=${state}`;
				},
			}),
		);

		expect(fetchMock).toHaveBeenCalledOnce();
		expect(message).toBe("OpenAI Codex token exchange failed (400): invalid_grant: Code expired");
	});

	it("GitHub Copilot: a failed token request keeps the status and GitHub's message, not the body", async () => {
		stubReply({ message: "Bad credentials", token: ACCESS_TOKEN, ...TOKEN_FIELDS }, 401);

		const message = await errorMessageOf(refreshGitHubCopilotToken(SENT_REFRESH_TOKEN));

		expect(message).toContain("401");
		expect(message).toContain("Bad credentials");
		expectNoTokenMaterial(message);
	});

	it("GitHub Copilot: a token reply that is not JSON is reported without its text", async () => {
		stubReply(`{"token":"${ACCESS_TOKEN}","expires_at":`, 200);

		const message = await errorMessageOf(refreshGitHubCopilotToken(SENT_REFRESH_TOKEN));

		expect(message).toBe("Invalid JSON response (HTTP 200)");
	});
});

describe("describeProviderError", () => {
	it("reads nothing from a body that is not JSON", () => {
		expect(describeProviderError(`<html>${ACCESS_TOKEN}</html>`)).toBeUndefined();
		expect(describeProviderError(`access_token=${ACCESS_TOKEN}&token_type=bearer`)).toBeUndefined();
	});

	it("reads nothing but the error fields of a JSON body", () => {
		expect(describeProviderError(JSON.stringify(TOKEN_FIELDS))).toBeUndefined();
		expect(describeProviderError(JSON.stringify({ error: "access_denied", ...TOKEN_FIELDS }))).toBe("access_denied");
	});

	it("drops an error code that is not code-shaped", () => {
		expect(describeProviderError(JSON.stringify({ error: "not a code", error_description: "Denied" }))).toBe(
			"Denied",
		);
	});
});

describe("scrubSecrets", () => {
	it("redacts what was sent, JSON Web Tokens and long token-shaped runs, and keeps the words", () => {
		const scrubbed = scrubSecrets(
			`Token ${ID_TOKEN} for ${SENT_REFRESH_TOKEN} was replaced by ${ACCESS_TOKEN}; please sign in again.`,
			[SENT_REFRESH_TOKEN],
		);

		expect(scrubbed).toBe("Token [redacted] for [redacted] was replaced by [redacted]; please sign in again.");
	});

	it("ignores short sent values, which are not secrets", () => {
		expect(scrubSecrets("grant_type code is invalid", ["code", ""])).toBe("grant_type code is invalid");
	});

	it("keeps a message short and on one line", () => {
		const scrubbed = scrubSecrets(`first line\nsecond line ${"word ".repeat(100)}`);

		expect(scrubbed).not.toContain("\n");
		expect(scrubbed.length).toBeLessThanOrEqual(200);
		expect(scrubbed.endsWith("…")).toBe(true);
	});
});
