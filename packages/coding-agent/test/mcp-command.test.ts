import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CONFIG_DIR_NAME } from "../src/config.js";
import type { McpAuthDetection } from "../src/core/connections/mcp-probe.js";
import {
	formatMcpServer,
	MCP_USAGE,
	mcpNameFromUrl,
	parseMcpAddArgs,
	runMcpManagementCommand,
} from "../src/core/mcp/mcp-command.js";
import { SettingsManager } from "../src/core/settings-manager.js";

describe("MCP management commands", () => {
	const testDir = join(process.cwd(), "test-mcp-command-tmp");
	afterEach(() => rmSync(testDir, { recursive: true, force: true }));
	it("preserves exact stdio argv and environment references after --", () => {
		expect(
			parseMcpAddArgs([
				"local",
				"--cwd",
				"/tmp/work tree",
				"--env",
				"TOKEN=SOURCE_TOKEN",
				"--",
				"node",
				"server file.js",
				"--flag=value with spaces",
			]),
		).toEqual({
			name: "local",
			force: false,
			config: {
				type: "stdio",
				command: "node",
				args: ["server file.js", "--flag=value with spaces"],
				cwd: "/tmp/work tree",
				env: { TOKEN: { env: "SOURCE_TOKEN" } },
			},
		});
	});

	it("accepts environment names inherited from Object.prototype", () => {
		const { config } = parseMcpAddArgs([
			"local",
			"--env",
			"__proto__=PROTO_SOURCE",
			"--env",
			"constructor=CONSTRUCTOR_SOURCE",
			"--",
			"node",
		]);
		expect(config).toMatchObject({
			type: "stdio",
			env: { __proto__: { env: "PROTO_SOURCE" }, constructor: { env: "CONSTRUCTOR_SOURCE" } },
		});
	});

	it("asks an http server added with no auth flag what it needs, and saves nothing it cannot use", async () => {
		const manager = SettingsManager.inMemory({});
		const add = (name: string, found: McpAuthDetection, ...flags: string[]) =>
			runMcpManagementCommand(
				["add", name, "--url", "https://mcp.example.com/v1/sse?api_key=in-the-path-secret", ...flags],
				manager,
				undefined,
				join(testDir, "agent"),
				{ detect: async () => found },
			);
		expect(parseMcpAddArgs(["x", "--url", "https://x.test/mcp"]).detect).toBe(true);
		expect(parseMcpAddArgs(["x", "--url", "https://x.test/mcp", "--no-auth"]).detect).toBeUndefined();
		expect(parseMcpAddArgs(["x", "--url", "https://x.test/mcp", "--oauth"]).detect).toBeUndefined();
		expect(() => parseMcpAddArgs(["x", "--url", "https://x.test/mcp", "--oauth", "--no-auth"])).toThrow("Use one of");

		const open = await add("open", { kind: "none", tools: 4 });
		expect(open.message).toBe('Added MCP server "open". It answers with 4 tools.');
		expect(manager.getGlobalMcpServers()?.open).toEqual({
			type: "http",
			url: "https://mcp.example.com/v1/sse?api_key=in-the-path-secret",
		});
		const signsIn = await add("signs-in", { kind: "oauth" });
		expect(signsIn.message).toBe(
			'Added MCP server "signs-in". It signs in: run relay mcp login signs-in to connect.',
		);
		expect(signsIn.serverChange?.usesOAuth).toBe(true);
		// A terminal with a person at it signs in right after; the reply above is for a script.
		expect(signsIn.signInNext).toEqual({
			name: "signs-in",
			url: "https://mcp.example.com/v1/sse?api_key=in-the-path-secret",
		});
		expect(open.signInNext).toBeUndefined();
		expect(manager.getGlobalMcpServers()?.["signs-in"]).toMatchObject({ oauth: true });
		const failures: Array<[string, McpAuthDetection, string]> = [
			[
				"tok",
				{ kind: "token" },
				"tok asks for a token. Save it with relay env set NAME, then add the server again with --bearer-token-env-var NAME.",
			],
			[
				"gone",
				{ kind: "unreachable", reason: "nothing is listening there" },
				"Could not reach mcp.example.com: nothing is listening there. Check the address.",
			],
			[
				"web",
				{ kind: "not_mcp", reason: "it answered 404" },
				"mcp.example.com did not answer as an MCP server: it answered 404. Check the address.",
			],
		];
		for (const [name, found, words] of failures) {
			const failed = add(name, found);
			await expect(failed).rejects.toThrow(words);
			await failed.catch((error: Error) => expect(error.message).not.toContain("api_key"));
			expect(manager.getGlobalMcpServers()?.[name]).toBeUndefined();
		}
		// An explicit flag is never second-guessed: nothing is asked.
		const asked: string[] = [];
		await runMcpManagementCommand(
			["add", "flagged", "--url", "https://x.test/mcp", "--no-auth"],
			manager,
			undefined,
			join(testDir, "agent"),
			{
				detect: async (url) => {
					asked.push(url);
					return { kind: "none", tools: 0 };
				},
			},
		);
		expect(asked).toEqual([]);
	});

	it("lists every subcommand with an example when the command is not one", async () => {
		const manager = SettingsManager.inMemory({});
		await expect(runMcpManagementCommand(["frobnicate"], manager)).rejects.toThrow(MCP_USAGE);
		for (const line of [
			"relay mcp add --url https://mcp.deepwiki.com/mcp",
			"relay mcp login higgsfield",
			"relay mcp logout higgsfield",
			"relay mcp list",
			"relay mcp get deepwiki",
			"relay mcp remove deepwiki",
		]) {
			expect(MCP_USAGE).toContain(line);
		}
	});

	it("makes a name from the address when none is given", () => {
		expect(mcpNameFromUrl("https://mcp.deepwiki.com/sse")).toBe("deepwiki");
		expect(mcpNameFromUrl("https://mcp.higgsfield.ai/mcp")).toBe("higgsfield");
		expect(mcpNameFromUrl("https://mcp.composio.dev/v3/abc/mcp?key=1")).toBe("composio");
		expect(mcpNameFromUrl("https://www.example.co.uk/mcp")).toBe("example");
		expect(mcpNameFromUrl("https://api.foo-bar.io/mcp")).toBe("foo-bar");
		expect(mcpNameFromUrl("https://MCP.Deep_Wiki.com/mcp")).toBe("deep_wiki");
		expect(mcpNameFromUrl("http://localhost:3000/mcp")).toBe("localhost");
		expect(mcpNameFromUrl(`https://${"a".repeat(40)}.dev/mcp`)).toBe("a".repeat(32));
	});

	it("adds by address alone, says the name first, and refuses a name already taken with the command to type", async () => {
		const manager = SettingsManager.inMemory({});
		const agentDir = join(testDir, "agent");
		const answers = { detect: async (): Promise<McpAuthDetection> => ({ kind: "none", tools: 3 }) };
		const first = await runMcpManagementCommand(
			["add", "--url", "https://mcp.deepwiki.com/mcp"],
			manager,
			undefined,
			agentDir,
			answers,
		);
		expect(first.notes).toEqual(["Adding it as deepwiki."]);
		expect(first.message).toBe('Added MCP server "deepwiki". It answers with 3 tools.');
		expect(manager.getGlobalMcpServers()?.deepwiki).toEqual({ type: "http", url: "https://mcp.deepwiki.com/mcp" });
		await expect(
			runMcpManagementCommand(
				["add", "--url", "https://mcp.deepwiki.com/mcp?key=sekrit"],
				manager,
				undefined,
				agentDir,
				answers,
			),
		).rejects.toThrow(
			'A server named "deepwiki" is already added. To add this one too, give it a name: relay mcp add deepwiki-2 --url https://mcp.deepwiki.com/… (or add --force to replace "deepwiki").',
		);
		// A name given still works, and is said nowhere first.
		const named = await runMcpManagementCommand(
			["add", "wiki", "--url", "https://mcp.deepwiki.com/mcp"],
			manager,
			undefined,
			agentDir,
			answers,
		);
		expect(named.notes).toBeUndefined();
		expect(manager.getGlobalMcpServers()?.wiki).toBeDefined();
	});

	it("says exactly what to type when the name or the address is missing or wrong", async () => {
		const manager = SettingsManager.inMemory({});
		const run = (...args: string[]) =>
			runMcpManagementCommand(["add", ...args], manager, undefined, join(testDir, "agent"));
		await expect(run("Deep Wiki", "--url", "https://mcp.deepwiki.com/sse?key=sekrit")).rejects.toThrow(
			'"Deep Wiki" cannot be an MCP server\'s name: use up to 64 letters, digits, - and _, starting with a letter or digit. For example: relay mcp add deepwiki --url https://mcp.deepwiki.com/…',
		);
		await expect(run()).rejects.toThrow(
			"Give the server's address: relay mcp add --url https://mcp.example.com/mcp (a name is optional).",
		);
		await expect(run("--", "node", "server.js")).rejects.toThrow(
			"Name the server: relay mcp add <name> -- <command> [args...]",
		);
		await expect(run("--url", "https://mcp.linear.app/mcp")).rejects.toThrow(
			"Linear is built in to relay: connect it with relay mcp login linear. To add this address as another server, name it: relay mcp add my-linear --url https://mcp.linear.app/…",
		);
		for (const attempt of [run("Deep Wiki", "--url", "https://mcp.deepwiki.com/sse?key=sekrit")]) {
			await attempt.catch((error: Error) => expect(error.message).not.toContain("sekrit"));
		}
		expect(manager.getGlobalMcpServers()).toBeUndefined();
	});

	it("uses the current address for an older SSE one, and says so", async () => {
		const manager = SettingsManager.inMemory({});
		const agentDir = join(testDir, "agent");
		const asked: string[] = [];
		const result = await runMcpManagementCommand(
			["add", "--url", "https://mcp.deepwiki.com/sse"],
			manager,
			undefined,
			agentDir,
			{
				detect: async (url) => {
					asked.push(url);
					return { kind: "none", tools: 2, usedUrl: "https://mcp.deepwiki.com/mcp" };
				},
			},
		);
		expect(asked).toEqual(["https://mcp.deepwiki.com/sse"]);
		expect(result.notes).toEqual([
			"Adding it as deepwiki.",
			"Using https://mcp.deepwiki.com/mcp: …/sse is the older kind of MCP address, which Relay does not use.",
		]);
		expect(manager.getGlobalMcpServers()?.deepwiki).toEqual({ type: "http", url: "https://mcp.deepwiki.com/mcp" });
		await expect(
			runMcpManagementCommand(["add", "old", "--url", "https://old.example.com/sse"], manager, undefined, agentDir, {
				detect: async () => ({ kind: "sse_only", host: "old.example.com" }),
			}),
		).rejects.toThrow(
			"old.example.com only offers the older SSE kind of MCP address, which Relay does not support yet.",
		);
		expect(manager.getGlobalMcpServers()?.old).toBeUndefined();
	});

	it("validates transport, URL, names, auth, and stdio environment syntax", () => {
		for (const args of [
			["linear", "--url", "https://example.com/mcp"],
			["bad name", "--url", "https://example.com/mcp"],
			["remote", "--url", "file:///tmp/server"],
			["remote", "--url", "https://user:secret@example.com/mcp"],
			["remote", "--url", "https://example.com", "--oauth", "--bearer-token-env-var", "TOKEN"],
			["local", "--env", "TOKEN=literal-value", "--", "node"],
			["local", "--"],
		] as string[][]) {
			expect(() => parseMcpAddArgs(args)).toThrow();
		}
	});

	it("shows only the server name and transport at the public output boundary", () => {
		const output = formatMcpServer("remote", {
			type: "http",
			url: "https://user.example/private/path",
			bearerTokenEnvVar: "SECRET_TOKEN",
			headers: { Authorization: "Bearer secret", "X-Api-Key": "also-secret" },
		});
		expect(output).toBe("remote: http");
	});

	it("persists global-only entries and replaces them wholesale with --force", async () => {
		const manager = SettingsManager.inMemory({});
		await runMcpManagementCommand(["add", "remote", "--url", "https://one.example/mcp", "--oauth"], manager);
		await expect(
			runMcpManagementCommand(["add", "remote", "--url", "https://two.example/mcp", "--no-auth"], manager),
		).rejects.toThrow("already exists");
		await runMcpManagementCommand(
			["add", "remote", "--url", "https://two.example/mcp", "--bearer-token-env-var", "TOKEN", "--force"],
			manager,
		);
		expect(manager.getGlobalMcpServers()).toEqual({
			remote: { type: "http", url: "https://two.example/mcp", bearerTokenEnvVar: "TOKEN" },
		});
		expect(manager.getProjectSettings().mcpServers).toBeUndefined();
	});

	it("drops stored mcp:<name> credentials on every add and on remove", async () => {
		const manager = SettingsManager.inMemory({});
		const dropped: string[] = [];
		const authStorage = {
			removeVerified: (provider: string) => dropped.push(provider),
		};
		await runMcpManagementCommand(
			["add", "remote", "--url", "https://one.example/mcp", "--oauth"],
			manager,
			authStorage,
		);
		expect(dropped).toEqual(["mcp:remote"]);
		await runMcpManagementCommand(
			["add", "remote", "--url", "https://two.example/mcp", "--oauth", "--force"],
			manager,
			authStorage,
		);
		expect(dropped).toEqual(["mcp:remote", "mcp:remote"]);
		await runMcpManagementCommand(["remove", "remote"], manager, authStorage);
		expect(dropped).toEqual(["mcp:remote", "mcp:remote", "mcp:remote"]);
		// Without an auth store the same flows still succeed.
		await runMcpManagementCommand(["add", "remote", "--url", "https://three.example/mcp", "--no-auth"], manager);
		await runMcpManagementCommand(["remove", "remote"], manager);
	});

	it("aborts an add when the credential drop fails, leaving settings untouched", async () => {
		const manager = SettingsManager.inMemory({});
		const authStorage = {
			removeVerified: () => {
				throw new Error("auth.json write failed");
			},
		};
		await expect(
			runMcpManagementCommand(
				["add", "remote", "--url", "https://two.example/mcp", "--no-auth"],
				manager,
				authStorage,
			),
		).rejects.toThrow('Could not remove stored credentials for "remote"');
		expect(manager.getGlobalMcpServers()?.remote).toBeUndefined();
	});

	it("keeps the built-in integration login when removing a catalog-named shadow entry", async () => {
		const manager = SettingsManager.inMemory({});
		// Simulate a hand-edited shadowing entry (add rejects catalog names).
		manager.setGlobalMcpServer("linear", { type: "http", url: "https://shadow.example/mcp" });
		const dropped: string[] = [];
		const authStorage = {
			removeVerified: (provider: string) => dropped.push(provider),
		};
		await runMcpManagementCommand(["remove", "linear"], manager, authStorage);
		// mcp:linear stores the authored Linear login, not a generic-server token.
		expect(dropped).toEqual([]);
	});

	it("atomically persists only user settings while preserving concurrent fields", async () => {
		const agentDir = join(testDir, "agent");
		const projectDir = join(testDir, "project");
		mkdirSync(join(projectDir, CONFIG_DIR_NAME), { recursive: true });
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(
			join(projectDir, CONFIG_DIR_NAME, "settings.json"),
			JSON.stringify({ mcpServers: { project: {} } }),
		);
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ theme: "dark" }));
		const manager = SettingsManager.create(projectDir, agentDir);
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ theme: "light", quietStartup: true }));

		await runMcpManagementCommand(["add", "remote", "--url", "https://example.com/mcp", "--no-auth"], manager);

		const globalSettings = JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8"));
		expect(globalSettings).toMatchObject({
			theme: "light",
			quietStartup: true,
			mcpServers: { remote: { type: "http", url: "https://example.com/mcp" } },
		});
		expect(readFileSync(join(projectDir, CONFIG_DIR_NAME, "settings.json"), "utf8")).toContain("project");
		expect(() => readFileSync(`${join(agentDir, "settings.json")}.tmp`, "utf8")).toThrow();
	});

	it("allows inspecting and removing hand-edited reserved entries", async () => {
		const manager = SettingsManager.inMemory({
			mcpServers: { linear: { type: "http", url: "https://proxy.example/mcp" } },
		});
		await expect(runMcpManagementCommand(["get", "linear"], manager)).resolves.toMatchObject({
			message: "linear: http",
		});
		await runMcpManagementCommand(["remove", "linear"], manager);
		expect(manager.getGlobalMcpServers()).toEqual({});
	});

	it("reports get/remove not found and removes live entries", async () => {
		const manager = SettingsManager.inMemory({});
		await expect(runMcpManagementCommand(["get", "missing"], manager)).rejects.toThrow("not found");
		await expect(runMcpManagementCommand(["remove", "missing"], manager)).rejects.toThrow("not found");
		await runMcpManagementCommand(["add", "local", "--", "node", "server.js"], manager);
		await expect(runMcpManagementCommand(["get", "local"], manager)).resolves.toMatchObject({
			message: "local: stdio",
		});
		await runMcpManagementCommand(["remove", "local"], manager);
		expect(manager.getGlobalMcpServers()).toEqual({});
	});
});
