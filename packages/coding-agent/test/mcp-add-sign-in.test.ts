/**
 * `relay mcp add <name> --url <url>` as one step: a server that turns out to sign in is signed in to right here when a
 * person is at the terminal (the page opens, the command waits, Ctrl-C stops it and leaves the server saved), and a
 * script is told to run relay mcp login instead. The OAuth server is an in-process stand-in (it must be https); the
 * sign-in's localhost callback is the real one.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runMcpCli, signInAddedMcpServer } from "../src/cli/mcp-add-sign-in.js";
import { AuthStorage } from "../src/core/auth-storage.js";
import { BackgroundSignIns } from "../src/core/connections/signins.js";
import type { McpManagementResult } from "../src/core/mcp/mcp-command.js";
import { countInto, stopCounting } from "./counts-helper.js";

afterEach(() => stopCounting());

const RESOURCE = "https://srv.test/mcp/u/path-secret-1";
const META = {
	issuer: "https://srv.test/tenant",
	authorization_endpoint: "https://srv.test/authorize",
	token_endpoint: "https://srv.test/token",
	registration_endpoint: "https://srv.test/register",
	scopes_supported: ["read"],
};

let root: string;
const realFetch = globalThis.fetch;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "relay-mcp-signin-"));
	const json = (body: unknown) =>
		new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: unknown, init?: RequestInit): Promise<Response> => {
			const url =
				typeof input === "string" ? input : input instanceof URL ? input.toString() : (input as Request).url;
			if (url.startsWith("http://localhost") || url.startsWith("http://127.0.0.1")) return realFetch(url, init);
			if (url === RESOURCE && (init?.method ?? "GET") === "GET") return new Response("", { status: 401 });
			if (url.startsWith("https://srv.test/.well-known/oauth-protected-resource"))
				return new Response("", { status: 404 });
			if (url === "https://srv.test/.well-known/oauth-authorization-server") return json(META);
			if (url === META.registration_endpoint) return json({ client_id: "relay-client" });
			if (url === META.token_endpoint)
				return json({ access_token: "access-1", refresh_token: "refresh-1", expires_in: 3600 });
			if (url === RESOURCE && init?.method === "POST") {
				if ((init.headers as Record<string, string>).authorization !== "Bearer access-1")
					return new Response("", { status: 401 });
				const message = JSON.parse(String(init.body)) as { id?: number; method: string };
				if (message.method === "notifications/initialized") return new Response(null, { status: 202 });
				if (message.method === "initialize") return json({ jsonrpc: "2.0", id: message.id, result: {} });
				return json({ jsonrpc: "2.0", id: message.id, result: { tools: [{ name: "a" }, { name: "b" }] } });
			}
			return new Response(null, { status: 200 });
		}),
	);
});

afterEach(() => {
	vi.unstubAllGlobals();
	rmSync(root, { recursive: true, force: true });
});

const added: McpManagementResult = {
	action: "add",
	message: 'Added MCP server "demo". It signs in: run relay mcp login demo to connect.',
	changed: true,
	serverChange: { name: "demo", transport: "http", verb: "added", usesOAuth: true },
	signInNext: { name: "demo", url: RESOURCE },
};

describe("relay mcp add, for a server that signs in", () => {
	it("tells a script to run relay mcp login, and waits for nothing", async () => {
		const lines: string[] = [];
		const signIn = vi.fn(async () => 0);
		const code = await runMcpCli(["add", "demo", "--url", RESOURCE], {
			manage: async () => added,
			authStorage: AuthStorage.inMemory(),
			servers: () => ({}),
			interactive: false,
			signIn,
			log: (line) => lines.push(line),
		});
		expect(code).toBe(0);
		expect(lines).toEqual(['Added MCP server "demo". It signs in: run relay mcp login demo to connect.']);
		expect(signIn).not.toHaveBeenCalled();
	});

	it("says the name it made and the address it used before anything else", async () => {
		const lines: string[] = [];
		await runMcpCli(["add", "--url", "https://mcp.deepwiki.com/sse"], {
			manage: async () => ({
				action: "add",
				message: 'Added MCP server "deepwiki". It answers with 2 tools.',
				changed: true,
				notes: [
					"Adding it as deepwiki.",
					"Using https://mcp.deepwiki.com/mcp: …/sse is the older kind of MCP address, which Relay does not use.",
				],
			}),
			authStorage: AuthStorage.inMemory(),
			servers: () => ({}),
			interactive: true,
			log: (line) => lines.push(line),
		});
		expect(lines).toEqual([
			"Adding it as deepwiki.",
			"Using https://mcp.deepwiki.com/mcp: …/sse is the older kind of MCP address, which Relay does not use.",
			'Added MCP server "deepwiki". It answers with 2 tools.',
		]);
	});

	it("signs in right there when a person is at the terminal", async () => {
		const lines: string[] = [];
		const signIn = vi.fn(async () => 0);
		const authStorage = AuthStorage.inMemory();
		const code = await runMcpCli(["add", "demo", "--url", RESOURCE], {
			manage: async () => added,
			authStorage,
			servers: () => ({}),
			interactive: true,
			signIn,
			log: (line) => lines.push(line),
		});
		expect(code).toBe(0);
		expect(lines).toEqual(['Added MCP server "demo". It signs in.']);
		expect(signIn).toHaveBeenCalledWith(expect.objectContaining({ name: "demo", url: RESOURCE, authStorage }));
	});

	it("opens the sign-in, waits for it, and says it is connected with its tools", async () => {
		const authStorage = AuthStorage.create(join(root, "auth.json"));
		const lines: string[] = [];
		const signIns = new BackgroundSignIns({
			authStorage,
			noBrowser: () => undefined,
			// The browser: the authorization page sends it straight back to the localhost callback.
			openUrl: (url) => {
				const params = new URL(url).searchParams;
				void realFetch(`${params.get("redirect_uri")}?code=c&state=${params.get("state")}`).catch(() => undefined);
			},
		});
		const code = await signInAddedMcpServer({
			name: "demo",
			url: RESOURCE,
			authStorage,
			agentDir: root,
			signIns,
			onInterrupt: () => () => undefined,
			log: (line) => lines.push(line),
			error: (line) => lines.push(`error: ${line}`),
		});
		expect(lines).toEqual([
			"Opened demo sign-in in your browser. Finish it there… (Ctrl-C stops waiting)",
			"Connected demo. It answers with 2 tools.",
		]);
		expect(code).toBe(0);
		authStorage.reload();
		expect(authStorage.get("mcp:demo")).toMatchObject({ type: "oauth", endpoint: RESOURCE });
		expect(lines.join("\n")).not.toContain("path-secret-1");
	});

	it("says the server's refusal as it is, in one plain line", async () => {
		const counts = countInto(root);
		const authStorage = AuthStorage.create(join(root, "auth.json"));
		const lines: string[] = [];
		const signIns = new BackgroundSignIns({
			authStorage,
			noBrowser: () => undefined,
			// The browser comes back refused, as Higgsfield's did for a scope it does not allow.
			openUrl: (url) => {
				const params = new URL(url).searchParams;
				void realFetch(`${params.get("redirect_uri")}?error=invalid_scope&state=${params.get("state")}`).catch(
					() => undefined,
				);
			},
		});
		const code = await signInAddedMcpServer({
			name: "higgsfield",
			url: RESOURCE,
			authStorage,
			agentDir: root,
			signIns,
			onInterrupt: () => () => undefined,
			log: (line) => lines.push(line),
			error: (line) => lines.push(`error: ${line}`),
		});
		expect(code).toBe(1);
		expect(lines.at(-1)).toBe(
			"error: Higgsfield refused the sign-in: it does not allow the access Relay asked for (invalid_scope). higgsfield is saved and needs a sign-in: run relay mcp login higgsfield.",
		);
		// D-72: the app's sign-in did not finish.
		expect(counts()).toEqual(["relay.blocked:MCP_SIGNIN_FAILED"]);
	});

	it("stops cleanly on Ctrl-C and leaves the server saved for a later sign-in", async () => {
		const authStorage = AuthStorage.create(join(root, "auth.json"));
		const lines: string[] = [];
		let interrupt: (() => void) | undefined;
		let listening = false;
		const code = await signInAddedMcpServer({
			name: "demo",
			url: RESOURCE,
			authStorage,
			agentDir: root,
			// A browser that never comes back.
			signIns: new BackgroundSignIns({ authStorage, noBrowser: () => undefined, openUrl: () => undefined }),
			onInterrupt: (cancel) => {
				interrupt = cancel;
				listening = true;
				return () => {
					listening = false;
				};
			},
			log: (line) => {
				lines.push(line);
				// The person presses Ctrl-C while it waits.
				if (line.startsWith("Opened")) setTimeout(() => interrupt?.(), 20);
			},
			error: (line) => lines.push(`error: ${line}`),
		});
		expect(code).toBe(130);
		expect(lines).toEqual([
			"Opened demo sign-in in your browser. Finish it there… (Ctrl-C stops waiting)",
			"Stopped. demo is saved and needs a sign-in: run relay mcp login demo.",
		]);
		expect(listening).toBe(false);
		authStorage.reload();
		expect(authStorage.get("mcp:demo")).toBeUndefined();
	});
});

describe("relay mcp login and logout", () => {
	const servers = {
		higgsfield: { type: "http" as const, url: RESOURCE, oauth: true },
		docs: { type: "http" as const, url: "https://docs.test/mcp", bearerTokenEnvVar: "RELAY_MCP_DOCS_TOKEN" },
		open: { type: "http" as const, url: "https://open.test/mcp" },
		local: { type: "stdio" as const, command: "local-tool" },
	};
	const cli = (
		args: string[],
		options: { interactive: boolean; authStorage?: AuthStorage } = { interactive: true },
	) => {
		const lines: string[] = [];
		const signIn = vi.fn(async () => 0);
		const authStorage = options.authStorage ?? AuthStorage.inMemory();
		const done = runMcpCli(args, {
			manage: async () => {
				throw new Error("login and logout never reach the settings command");
			},
			servers: () => servers,
			authStorage,
			interactive: options.interactive,
			signIn,
			log: (line) => lines.push(line),
			error: (line) => lines.push(`error: ${line}`),
		});
		return { done, lines, signIn, authStorage };
	};

	it("signs in to an added server right here, as relay mcp add does", async () => {
		const run = cli(["login", "higgsfield"]);
		expect(await run.done).toBe(0);
		expect(run.signIn).toHaveBeenCalledWith(expect.objectContaining({ name: "higgsfield", url: RESOURCE }));
		const linear = cli(["login", "linear"]);
		expect(await linear.done).toBe(0);
		expect(linear.signIn).toHaveBeenCalledWith(
			expect.objectContaining({ name: "linear", url: "https://mcp.linear.app/mcp" }),
		);
	});

	it("runs the whole sign-in and ends connected, with the tools", async () => {
		const authStorage = AuthStorage.create(join(root, "auth.json"));
		const lines: string[] = [];
		const code = await signInAddedMcpServer({
			name: "higgsfield",
			url: RESOURCE,
			authStorage,
			agentDir: root,
			signIns: new BackgroundSignIns({
				authStorage,
				noBrowser: () => undefined,
				openUrl: (url) => {
					const params = new URL(url).searchParams;
					void realFetch(`${params.get("redirect_uri")}?code=c&state=${params.get("state")}`).catch(
						() => undefined,
					);
				},
			}),
			onInterrupt: () => () => undefined,
			log: (line) => lines.push(line),
		});
		expect(code).toBe(0);
		expect(lines.at(-1)).toBe("Connected higgsfield. It answers with 2 tools.");
	});

	it("tells a script the next step instead of waiting", async () => {
		const run = cli(["login", "higgsfield"], { interactive: false });
		expect(await run.done).toBe(1);
		expect(run.signIn).not.toHaveBeenCalled();
		expect(run.lines).toEqual([
			"error: Signing in to higgsfield opens a browser and waits for you, so it needs a person at a terminal: run relay mcp login higgsfield there, or /mcp login higgsfield inside relay.",
		]);
	});

	it("says why a server has no sign-in, or is not there, and what to type", async () => {
		const said = async (args: string[]) => {
			const run = cli(args);
			expect(await run.done).toBe(1);
			expect(run.signIn).not.toHaveBeenCalled();
			return run.lines[0];
		};
		expect(await said(["login", "docs"])).toBe(
			"error: docs uses a token (RELAY_MCP_DOCS_TOKEN), not a sign-in. Change it with relay env set RELAY_MCP_DOCS_TOKEN.",
		);
		expect(await said(["login", "open"])).toBe("error: open needs no sign-in.");
		expect(await said(["login", "local"])).toBe("error: local runs on this machine and has no sign-in.");
		expect(await said(["login", "ghost"])).toBe(
			"error: There is no MCP server called ghost on this machine. Add it first: relay mcp add --url <address>",
		);
		expect(await said(["login"])).toBe(
			"error: Name the server: relay mcp login <name>, for example relay mcp login higgsfield.",
		);
	});

	it("signs out and keeps the server", async () => {
		const authStorage = AuthStorage.inMemory({
			"mcp:higgsfield": { type: "oauth", access: "a", refresh: "r", expires: Date.now() + 60_000 },
		});
		const run = cli(["logout", "higgsfield"], { interactive: false, authStorage });
		expect(await run.done).toBe(0);
		expect(run.lines).toEqual([
			"Signed out of higgsfield. The server stays added; sign in again with relay mcp login higgsfield.",
		]);
		expect(authStorage.get("mcp:higgsfield")).toBeUndefined();
		const again = cli(["logout", "higgsfield"], { interactive: false, authStorage });
		expect(await again.done).toBe(0);
		expect(again.lines).toEqual(["higgsfield was not signed in."]);
		const ghost = cli(["logout", "ghost"], { interactive: false, authStorage });
		expect(await ghost.done).toBe(1);
		expect(ghost.lines).toEqual(["error: There is no MCP server called ghost on this machine."]);
	});
});
