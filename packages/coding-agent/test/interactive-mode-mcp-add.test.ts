/**
 * `/mcp add <name> --url <url>` in the TUI, as one step: a server that turns out to sign in goes straight into the
 * `/mcp login` flow and ends with a real check ("Connected <name>. It answers with N tools."), instead of telling the
 * person to type /mcp login. The network is stood in for: the detection and the check are mocked, and the login flow
 * is the harness's own stand-in.
 */

import { describe, expect, test, vi } from "vitest";
import { SettingsManager } from "../src/core/settings-manager.js";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.js";

const network = vi.hoisted(() => ({
	detected: { kind: "oauth" } as { kind: string; tools?: number },
	checked: { status: "connected", tools: 3 } as { status: string; tools?: number; message?: string },
	checks: [] as Array<{ name: string; url: string }>,
}));

vi.mock("../src/core/connections/mcp-probe.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../src/core/connections/mcp-probe.js")>()),
	detectMcpAuth: async () => network.detected,
	checkMcpServer: async (target: { name: string; url: string }) => {
		network.checks.push({ name: target.name, url: target.url });
		return { ...network.checked, at: new Date().toISOString(), fingerprint: "f" };
	},
}));

type Harness = {
	handleMcpCommand(args: string): Promise<void>;
	settingsManager: SettingsManager;
	events: string[];
	login: ReturnType<typeof vi.fn>;
};

function harness(loginStatus: "success" | "cancelled"): Harness {
	const events: string[] = [];
	const login = vi.fn(async (server: string) => {
		events.push(`login ${server}`);
		return loginStatus === "success"
			? { status: "success", providerId: `mcp:${server}`, providerName: server, authType: "oauth" }
			: { status: "cancelled" };
	});
	const proto = InteractiveMode.prototype as unknown as Record<string, unknown>;
	const fake = {
		modelRegistry: { authStorage: { get: vi.fn(() => undefined), removeVerified: vi.fn() } },
		settingsManager: SettingsManager.inMemory({}),
		uiServices: { refreshMcpProviders: vi.fn(() => events.push("refresh")) },
		createAuthFlows: () => ({ runMcpLogin: login }),
		showStatus: (message: string) => events.push(`status: ${message}`),
		showWarning: (message: string) => events.push(`warning: ${message}`),
		showError: (message: string) => events.push(`error: ${message}`),
		handleReloadCommand: vi.fn(async () => {
			events.push("reload");
			return true;
		}),
		isAgentStreaming: () => false,
		isAgentCompacting: () => false,
		reloadAfterMcpChange: proto.reloadAfterMcpChange,
		signInAfterMcpAdd: proto.signInAfterMcpAdd,
		events,
		login,
	};
	return {
		...fake,
		handleMcpCommand: (args: string) =>
			(proto.handleMcpCommand as (this: unknown, args: string) => Promise<void>).call(fake, args),
	} as unknown as Harness;
}

describe("/mcp add with no auth flag, for a server that signs in", () => {
	test("goes straight into the sign-in and ends connected, with its tools", async () => {
		network.checks.length = 0;
		const tui = harness("success");
		await tui.handleMcpCommand("add docs --url https://mcp.example.com/u/path-secret-9");
		expect(tui.login).toHaveBeenCalledWith("docs", "docs");
		expect(tui.events).toEqual([
			"refresh",
			'status: Added MCP server "docs". It signs in: opening its sign-in…',
			"login docs",
			"reload",
			"status: Connected docs. It answers with 3 tools.",
		]);
		expect(network.checks).toEqual([{ name: "docs", url: "https://mcp.example.com/u/path-secret-9" }]);
		expect(tui.settingsManager.getGlobalMcpServers()?.docs).toMatchObject({ oauth: true });
		expect(tui.events.join("\n")).not.toContain("path-secret-9");
	});

	test("leaves the server saved and says how to sign in later when the sign-in does not finish", async () => {
		const tui = harness("cancelled");
		await tui.handleMcpCommand("add docs --url https://mcp.example.com/mcp");
		expect(tui.events.at(-1)).toBe(
			'warning: MCP server "docs" is saved, but not signed in. Run /mcp login docs to connect.',
		);
		expect(tui.events).not.toContain("reload");
		expect(tui.settingsManager.getGlobalMcpServers()?.docs).toMatchObject({ oauth: true });
	});

	test("says plainly when the server is signed in but not working", async () => {
		network.checked = { status: "failed", message: "It answered 500." };
		const tui = harness("success");
		await tui.handleMcpCommand("add docs --url https://mcp.example.com/mcp");
		expect(tui.events.at(-1)).toBe("status: Signed in to docs, but it is not working yet: It answered 500.");
		network.checked = { status: "connected", tools: 3 };
	});

	test("never asks to sign in when the server needs none, or when a flag said how", async () => {
		network.detected = { kind: "none", tools: 2 };
		const open = harness("success");
		await open.handleMcpCommand("add open --url https://mcp.example.com/mcp");
		expect(open.login).not.toHaveBeenCalled();
		expect(open.events.at(-1)).toBe('status: Added MCP server "open" (http). Available next turn through mcp.');
		network.detected = { kind: "oauth" };
		const flagged = harness("success");
		await flagged.handleMcpCommand("add remote --url https://mcp.example.com/mcp --oauth");
		expect(flagged.login).not.toHaveBeenCalled();
		expect(flagged.events.join("\n")).toContain("Run /mcp login remote to connect.");
	});
});
