import { describe, expect, it } from "vitest";
import { buildClaudePlanEnv } from "../../src/core/claude-plan/env.js";

const SECRETS: Record<string, string> = {
	ANTHROPIC_API_KEY: "planted-anthropic-key",
	ANTHROPIC_AUTH_TOKEN: "planted",
	ANTHROPIC_BASE_URL: "https://gateway.example.com",
	ANTHROPIC_OAUTH_TOKEN: "planted",
	ANTHROPIC_CUSTOM_HEADERS: "x: y",
	ANTHROPIC_MODEL: "claude-opus-5-5",
	CLAUDE_CODE_OAUTH_TOKEN: "planted",
	CLAUDE_CODE_USE_BEDROCK: "1",
	CLAUDE_CODE_USE_VERTEX: "1",
	CLAUDE_CODE_USE_FOUNDRY: "1",
	CLAUDE_CODE_EXTRA_BODY: "{}",
	CLAUDECODE: "1",
	OPENAI_API_KEY: "planted-openai-key",
	OPENROUTER_API_KEY: "planted",
	GEMINI_API_KEY: "planted",
	AWS_ACCESS_KEY_ID: "planted",
	AWS_SECRET_ACCESS_KEY: "planted",
	AWS_SESSION_TOKEN: "planted",
	AWS_BEARER_TOKEN_BEDROCK: "planted",
	GOOGLE_APPLICATION_CREDENTIALS: "/x.json",
	E2B_API_KEY: "planted",
	GITHUB_TOKEN: "planted",
	GH_TOKEN: "planted",
	NPM_TOKEN: "planted",
	RELAY_API_KEY: "planted",
	DATABASE_URL: "postgres://u:p@h/db",
	XDG_SECRET_TOKEN: "planted",
	LC_AUTH_KEY: "planted",
	SSH_AUTH_SOCK: "/tmp/agent.sock",
	NODE_OPTIONS: "--require /tmp/evil.js",
	npm_config_registry: "https://registry.example.com",
};

const ALLOWED: Record<string, string> = {
	HOME: "/h/test",
	PATH: "/usr/bin:/bin",
	TMPDIR: "/tmp/x",
	LANG: "en_US.UTF-8",
	LC_ALL: "en_US.UTF-8",
	TERM: "xterm-256color",
	XDG_CONFIG_HOME: "/h/test/.config",
	HTTPS_PROXY: "http://proxy:8080",
	no_proxy: "localhost",
	NODE_EXTRA_CA_CERTS: "/etc/ca.pem",
	CLAUDE_CONFIG_DIR: "/h/test/.claude-work",
};

describe("buildClaudePlanEnv", () => {
	const env = buildClaudePlanEnv({
		relayVersion: "0.6.103",
		parentEnv: { ...SECRETS, ...ALLOWED },
		maxOutputTokens: 128_000,
		maxMcpOutputTokens: 40_000,
	});

	it.each(Object.keys(SECRETS))("drops %s", (name) => {
		expect(env[name]).toBeUndefined();
	});

	it("never carries a planted value", () => {
		const values = Object.values(env).join("\n");
		for (const value of Object.values(SECRETS)) {
			if (value === "1") continue;
			expect(values).not.toContain(value);
		}
	});

	it.each(Object.entries(ALLOWED))("keeps %s", (name, value) => {
		expect(env[name]).toBe(value);
	});

	it("sets the fixed flags", () => {
		expect(env).toMatchObject({
			CLAUDE_AGENT_SDK_CLIENT_APP: "relay/0.6.103",
			CLAUDE_AGENT_SDK_MCP_NO_PREFIX: "1",
			ENABLE_TOOL_SEARCH: "false",
			DISABLE_COMPACT: "1",
			CLAUDE_CODE_MAX_RETRIES: "3",
			CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
			CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1",
			CLAUDE_AGENT_SDK_DISABLE_BUILTIN_AGENTS: "1",
			CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
			CLAUDE_CODE_MAX_OUTPUT_TOKENS: "32000",
			MAX_MCP_OUTPUT_TOKENS: "40000",
		});
	});

	it("caps output tokens at the model's own limit when lower", () => {
		expect(buildClaudePlanEnv({ relayVersion: "1", parentEnv: {}, maxOutputTokens: 8192 })).toMatchObject({
			CLAUDE_CODE_MAX_OUTPUT_TOKENS: "8192",
		});
		expect(buildClaudePlanEnv({ relayVersion: "1", parentEnv: {} }).CLAUDE_CODE_MAX_OUTPUT_TOKENS).toBeUndefined();
	});

	it("does not let a parent override the fixed flags", () => {
		const overridden = buildClaudePlanEnv({
			relayVersion: "1",
			parentEnv: {
				DISABLE_COMPACT: "0",
				ENABLE_TOOL_SEARCH: "true",
				CLAUDE_AGENT_SDK_CLIENT_APP: "other/1",
				CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "0",
			},
		});
		// Without it the CLI calls api.anthropic.com for bootstrap and telemetry even with a custom base URL (S5 spike).
		expect(overridden.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC).toBe("1");
		expect(overridden.DISABLE_COMPACT).toBe("1");
		expect(overridden.ENABLE_TOOL_SEARCH).toBe("false");
		expect(overridden.CLAUDE_AGENT_SDK_CLIENT_APP).toBe("relay/1");
	});

	it("never sets CLAUDE_CONFIG_DIR itself", () => {
		expect(buildClaudePlanEnv({ relayVersion: "1", parentEnv: { HOME: "/h" } }).CLAUDE_CONFIG_DIR).toBeUndefined();
	});

	it("takes a loopback base URL only through the explicit test option", () => {
		const mocked = buildClaudePlanEnv({
			relayVersion: "1",
			parentEnv: { ANTHROPIC_BASE_URL: "https://gateway.example.com" },
			testAnthropicBaseUrl: "http://127.0.0.1:4010",
			testAnthropicApiKey: "fake",
		});
		expect(mocked.ANTHROPIC_BASE_URL).toBe("http://127.0.0.1:4010");
		expect(mocked.ANTHROPIC_API_KEY).toBe("fake");
		expect(() =>
			buildClaudePlanEnv({ relayVersion: "1", parentEnv: {}, testAnthropicBaseUrl: "https://api.anthropic.com" }),
		).toThrow(/loopback/);
	});

	it("uses process.env when no parent is given, still filtered", () => {
		const previous = process.env.ANTHROPIC_API_KEY;
		process.env.ANTHROPIC_API_KEY = "planted-from-process";
		try {
			expect(buildClaudePlanEnv({ relayVersion: "1" }).ANTHROPIC_API_KEY).toBeUndefined();
		} finally {
			if (previous === undefined) delete process.env.ANTHROPIC_API_KEY;
			else process.env.ANTHROPIC_API_KEY = previous;
		}
	});
});
