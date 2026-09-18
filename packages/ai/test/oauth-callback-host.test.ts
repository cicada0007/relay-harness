import { afterEach, describe, expect, it, vi } from "vitest";
import { createMcpOAuthProvider } from "../src/mcp/oauth.js";
import { loginAnthropic } from "../src/utils/oauth/anthropic.js";
import { resolveOAuthCallbackHost } from "../src/utils/oauth/callback-host.js";
import { loginOpenAICodex } from "../src/utils/oauth/openai-codex.js";

describe("OAuth callback host", () => {
	it("listens on 127.0.0.1 when neither variable is set, or one is blank", () => {
		expect(resolveOAuthCallbackHost({})).toBe("127.0.0.1");
		expect(resolveOAuthCallbackHost({ RELAY_OAUTH_CALLBACK_HOST: "" })).toBe("127.0.0.1");
		expect(resolveOAuthCallbackHost({ PI_OAUTH_CALLBACK_HOST: "  " })).toBe("127.0.0.1");
	});

	it.each(["127.0.0.1", "::1", "localhost", "LocalHost", " ::1 "])("accepts the loopback host %j", (host) => {
		expect(resolveOAuthCallbackHost({ RELAY_OAUTH_CALLBACK_HOST: host })).toBe(host.trim().toLowerCase());
		expect(resolveOAuthCallbackHost({ PI_OAUTH_CALLBACK_HOST: host })).toBe(host.trim().toLowerCase());
	});

	it.each(["0.0.0.0", "::", "192.168.1.20", "10.0.0.5", "127.0.0.1.example.com", "example.com"])(
		"refuses the non-loopback host %j and names the variable",
		(host) => {
			expect(() => resolveOAuthCallbackHost({ RELAY_OAUTH_CALLBACK_HOST: host })).toThrow(
				/^RELAY_OAUTH_CALLBACK_HOST is set to ".*", which is not a loopback address/,
			);
			expect(() => resolveOAuthCallbackHost({ PI_OAUTH_CALLBACK_HOST: host })).toThrow(
				/^PI_OAUTH_CALLBACK_HOST is set to ".*", which is not a loopback address/,
			);
		},
	);

	it("reads RELAY_OAUTH_CALLBACK_HOST before PI_OAUTH_CALLBACK_HOST", () => {
		expect(resolveOAuthCallbackHost({ RELAY_OAUTH_CALLBACK_HOST: "::1", PI_OAUTH_CALLBACK_HOST: "0.0.0.0" })).toBe(
			"::1",
		);
		expect(() =>
			resolveOAuthCallbackHost({ RELAY_OAUTH_CALLBACK_HOST: "0.0.0.0", PI_OAUTH_CALLBACK_HOST: "127.0.0.1" }),
		).toThrow(/RELAY_OAUTH_CALLBACK_HOST/);
	});
});

describe.sequential("sign-in with a non-loopback callback host", () => {
	afterEach(() => {
		vi.unstubAllEnvs();
		vi.unstubAllGlobals();
	});

	function stubNetwork() {
		const fetchMock = vi.fn(async (): Promise<Response> => {
			throw new Error("the sign-in should not reach the network");
		});
		vi.stubGlobal("fetch", fetchMock);
		return fetchMock;
	}

	const callbacks = () => ({
		onAuth: vi.fn(),
		onPrompt: vi.fn(async () => ""),
		onManualCodeInput: vi.fn(async () => ""),
	});

	it("refuses to start the Claude sign-in", async () => {
		vi.stubEnv("RELAY_OAUTH_CALLBACK_HOST", "0.0.0.0");
		const fetchMock = stubNetwork();
		const options = callbacks();

		await expect(loginAnthropic(options)).rejects.toThrow(/RELAY_OAUTH_CALLBACK_HOST .*not a loopback address/);
		expect(options.onAuth).not.toHaveBeenCalled();
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("refuses to start the ChatGPT sign-in", async () => {
		vi.stubEnv("RELAY_OAUTH_CALLBACK_HOST", "192.168.1.20");
		const fetchMock = stubNetwork();
		const options = callbacks();

		await expect(loginOpenAICodex(options)).rejects.toThrow(/RELAY_OAUTH_CALLBACK_HOST .*not a loopback address/);
		expect(options.onAuth).not.toHaveBeenCalled();
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("refuses to start an MCP server's sign-in before discovery", async () => {
		vi.stubEnv("RELAY_OAUTH_CALLBACK_HOST", "0.0.0.0");
		const fetchMock = stubNetwork();
		const options = callbacks();
		const provider = createMcpOAuthProvider({ server: "linear", label: "Linear", url: "https://srv.test/mcp" });

		await expect(provider.login(options)).rejects.toThrow(/RELAY_OAUTH_CALLBACK_HOST .*not a loopback address/);
		expect(options.onAuth).not.toHaveBeenCalled();
		expect(fetchMock).not.toHaveBeenCalled();
	});
});
