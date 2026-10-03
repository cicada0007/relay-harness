/**
 * The eight connection commands from relayevals.com (Connections §3), applied through `applyFleetCommand` against a
 * scratch agent folder, with every outside party on loopback: a provider's model list, MCP servers, and an OAuth
 * server whose callback this test opens itself (the "browser"). Then the snapshot the dashboard would get: statuses
 * and names, and none of the secrets that went through, no URL path or query, and no file path.
 */

import { createPublicKey, verify } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { registerOAuthProvider, unregisterOAuthProvider } from "@relay/ai/oauth";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.js";
import { machineName } from "../src/core/connections/actions.js";
import { readEnvironmentStore } from "../src/core/connections/environment.js";
import { readMcpChecks } from "../src/core/connections/mcp-probe.js";
import { readNotices } from "../src/core/connections/notices.js";
import { KEY_CLAIM_PREFIX, loadOrCreateConnectionsKey, SEAL_REFUSAL } from "../src/core/connections/seal.js";
import { BackgroundSignIns } from "../src/core/connections/signins.js";
import { readFleetConnections } from "../src/core/connections/snapshot.js";
import { applyFleetCommand, CONTROL_OFF_MESSAGE, type FleetCommandDeps } from "../src/core/fleet/actions.js";
import { withoutExtensions } from "../src/core/fleet/extensions.js";
import { buildFleetSnapshot, type FleetCommand, fleetAcks } from "../src/core/fleet/snapshot.js";
import { ModelRegistry } from "../src/core/model-registry.js";
import { chooseTeamModel, ModelHealth } from "../src/core/model-team.js";
import { readProviderChecks } from "../src/core/provider-check.js";
import { machineLabel } from "../src/core/relay-account/device-login.js";
import { loadOrCreateProducerIdentity, producerKeyPath } from "../src/core/relay-account/identity.js";
import { SettingsManager } from "../src/core/settings-manager.js";
import { chooseStartupModel } from "../src/core/startup-model.js";
import { AuditLog, panelAuditFile } from "../src/panel/audit.js";
import { PanelState } from "../src/panel/state.js";
import { type Fake, sealFor, startFakeMcpServer, startFakeProvider } from "./connections-fakes.js";

const GOOD_KEY = "sk-test-good-key-0123456789abcdef";
const BAD_KEY = "sk-test-bad-key-zyxwvutsrqponmlk";
const MCP_TOKEN = "mcp-bearer-token-very-secret-9876";
const DB_URL = "postgres://app:db-password-123@db.internal:5432/app";

let count = 0;
function command(action: string, args: Record<string, unknown>, fields: Partial<FleetCommand> = {}): FleetCommand {
	count++;
	return {
		id: `fc_${count.toString(16).padStart(24, "0")}`,
		createdAt: Date.now(),
		createdBy: "octo",
		action: action as FleetCommand["action"],
		args,
		...fields,
	};
}

interface Scratch {
	root: string;
	agentDir: string;
	authStorage: AuthStorage;
	modelRegistry: ModelRegistry;
	settingsManager: SettingsManager;
	signIns: BackgroundSignIns;
	opened: string[];
	publicKey: string;
	provider: Fake;
	deps: FleetCommandDeps;
}

let scratch: Scratch;
const fakes: Fake[] = [];

async function setup(): Promise<Scratch> {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "relay-conn-")));
	const agentDir = join(root, "agent");
	mkdirSync(agentDir, { recursive: true });
	const provider = await startFakeProvider(GOOD_KEY);
	fakes.push(provider);
	// The providers' own base URLs, pointed at the loopback stand-in the way a person's models.json would.
	writeFileSync(
		join(agentDir, "models.json"),
		JSON.stringify({
			providers: {
				openai: { baseUrl: `${provider.origin}/v1` },
				anthropic: { baseUrl: provider.origin },
				google: { baseUrl: `${provider.origin}/v1beta` },
			},
		}),
	);
	const authStorage = AuthStorage.create(join(agentDir, "auth.json"));
	const modelRegistry = ModelRegistry.create(authStorage, join(agentDir, "models.json"), join(agentDir, "none.json"));
	const settingsManager = SettingsManager.create(join(root, "project"), agentDir);
	loadOrCreateProducerIdentity(producerKeyPath(agentDir));
	const publicKey = loadOrCreateConnectionsKey(agentDir).publicKey;
	const opened: string[] = [];
	const signIns = new BackgroundSignIns({
		authStorage,
		openUrl: (url) => opened.push(url),
		noBrowser: () => undefined,
	});
	const deps: FleetCommandDeps = {
		agentDir,
		state: new PanelState(join(agentDir, "supervisor")),
		settingsManager,
		audit: new AuditLog(panelAuditFile(agentDir)),
		controlEnabled: true,
		receivedAt: Date.now(),
		connections: { agentDir, authStorage, modelRegistry, settingsManager, signIns, machine: "studio", env: {} },
	};
	return { root, agentDir, authStorage, modelRegistry, settingsManager, signIns, opened, publicKey, provider, deps };
}

beforeEach(async () => {
	scratch = await setup();
});

afterEach(async () => {
	vi.unstubAllGlobals();
	scratch.signIns.cancelAll();
	await scratch.signIns.settled();
	for (const fake of fakes.splice(0)) await fake.close();
	rmSync(scratch.root, { recursive: true, force: true });
});

const apply = (cmd: FleetCommand) => applyFleetCommand(cmd, { ...scratch.deps, receivedAt: Date.now() });
const seal = (action: string, target: string, secret: string) => sealFor(scratch.publicKey, action, target, secret);
/** A custom server's `mcp.add`, as the page sends it: the origin to show, the address and any token encrypted. */
const mcpAdd = (name: string, url: string, auth: "auto" | "oauth" | "bearer" | "none", token?: string) => ({
	name,
	auth,
	origin: new URL(url).origin,
	sealedUrl: seal("mcp.add", `${name}:url`, url),
	...(token ? { sealed: seal("mcp.add", name, token) } : {}),
});

describe("how an ack names this machine", () => {
	it("uses the label the snapshot sends, else the name the sign-in registered, exactly as the page shows it", () => {
		expect(machineName("studio")).toBe("studio");
		expect(machineName("  build   box ")).toBe("build box");
		expect(machineName(undefined)).toBe(machineLabel(hostname()));
		expect(machineName("")).toBe(machineLabel(hostname()));
		// No ".local" taken off: the page shows the hostname as the sign-in sent it.
		if (hostname().endsWith(".local")) expect(machineName(undefined).endsWith(".local")).toBe(true);
	});
});

describe("connection commands are refused unless control is on", () => {
	it("refuses every one while control is off, and saves nothing", async () => {
		const result = await applyFleetCommand(
			command("connection.key.set", { provider: "openai", sealed: seal("connection.key.set", "openai", GOOD_KEY) }),
			{ ...scratch.deps, controlEnabled: false },
		);
		expect(result).toEqual({ status: "refused", message: CONTROL_OFF_MESSAGE });
		expect(scratch.authStorage.get("openai")).toBeUndefined();
	});

	it("refuses an older relay's caller that offers no connections, by name", async () => {
		const { connections: _none, ...deps } = scratch.deps;
		const result = await applyFleetCommand(command("env.remove", { scope: "global", name: "A" }), deps);
		expect(result.status).toBe("refused");
		expect(result.message).toContain("cannot change connections from relayevals.com");
	});

	it("checks the arguments again, whatever the site checked", async () => {
		const cases: Array<[string, Record<string, unknown>, string]> = [
			["connection.key.set", { provider: "openai" }, "not encrypted the way Relay encrypts one"],
			["connection.key.set", { provider: "Open AI", sealed: {} }, "provider is not one"],
			["mcp.add", { name: "Bad Name", url: "https://x.test/mcp", auth: "none" }, "lowercase letters"],
			["mcp.add", { name: "docs", url: "https://x.test/mcp", auth: "token" }, "auth is auto, oauth, bearer or none"],
			[
				"mcp.add",
				{
					name: "docs",
					auth: "bearer",
					origin: "https://x.test",
					sealedUrl: seal("mcp.add", "docs:url", "https://x.test/mcp"),
				},
				"The secret is missing, or not encrypted the way Relay encrypts one.",
			],
			["env.set", { scope: "nope", name: "A", sealed: {} }, "owner/name"],
			["env.set", { scope: "global", name: "PATH", sealed: {} }, "belongs to this machine's shell"],
			["env.remove", { scope: "global", name: "1A" }, "not a variable name"],
			[
				"env.set",
				{ scope: "global", name: "NODE_OPTIONS", sealed: {} },
				"NODE_OPTIONS changes how programs start; Relay does not set it for you.",
			],
			["env.set", { scope: "octo/app", name: "LD_PRELOAD", sealed: {} }, "LD_PRELOAD changes how programs start"],
			["env.set", { scope: "global", name: "DYLD_INSERT_LIBRARIES", sealed: {} }, "changes how programs start"],
			["env.set", { scope: "global", name: "RELAY_MCP_DOCS_TOKEN", sealed: {} }, "one of Relay's own settings"],
		];
		for (const [action, args, words] of cases) {
			const result = await apply(command(action, args));
			expect(result.status, action).toBe("refused");
			expect(result.message, action).toContain(words);
		}
		// Even sealed properly, a startup name is refused before anything is opened.
		const preload = await apply(
			command("env.set", {
				scope: "global",
				name: "NODE_OPTIONS",
				sealed: seal("env.set", "global:NODE_OPTIONS", "--require /tmp/x.js"),
			}),
		);
		expect(preload).toEqual({
			status: "refused",
			message: "NODE_OPTIONS changes how programs start; Relay does not set it for you.",
		});
		expect(readEnvironmentStore(scratch.agentDir).global).toEqual({});
		// What Relay stored itself may still be removed from the site.
		expect((await apply(command("env.remove", { scope: "global", name: "RELAY_MCP_DOCS_TOKEN" }))).status).toBe(
			"applied",
		);
		const huge = { ...seal("env.set", "global:A", "x"), ct: Buffer.alloc(12 * 1024 + 1).toString("base64url") };
		expect((await apply(command("env.set", { scope: "global", name: "A", sealed: huge }))).message).toContain(
			"not encrypted the way Relay encrypts one",
		);
	});
});

describe("AI providers", () => {
	it("saves a key sealed for it, checks it with the provider's model list, and says it works", async () => {
		const result = await apply(
			command("connection.key.set", { provider: "openai", sealed: seal("connection.key.set", "openai", GOOD_KEY) }),
		);
		expect(result).toEqual({ status: "applied", message: "OpenAI key saved and working." });
		expect(scratch.authStorage.get("openai")).toEqual({ type: "api_key", key: GOOD_KEY });
		expect(scratch.provider.requests.at(-1)?.path).toBe("/v1/models");
		expect(readProviderChecks(scratch.agentDir).openai?.outcome).toBe("ok");
		expect(readNotices(scratch.agentDir).at(-1)).toMatchObject({
			kind: "provider",
			text: "relayevals.com: OpenAI key saved and working",
		});
		const audit = readFileSync(panelAuditFile(scratch.agentDir), "utf8");
		expect(audit).toContain('"action":"remote.connection.key.set"');
		expect(audit).toContain('"target":"openai"');
		expect(audit).not.toContain(GOOD_KEY);
	});

	it("says the provider refused a key it refused, in Relay's words, never the provider's", async () => {
		const result = await apply(
			command("connection.key.set", {
				provider: "anthropic",
				sealed: seal("connection.key.set", "anthropic", BAD_KEY),
			}),
		);
		expect(result.status).toBe("applied");
		expect(result.message).toBe("Saved, but Anthropic refused it: the key was not accepted (401).");
		expect(result.message).not.toContain(BAD_KEY);
		expect(scratch.provider.requests.at(-1)?.headers["x-api-key"]).toBe(BAD_KEY);
		expect(JSON.stringify(readProviderChecks(scratch.agentDir))).not.toContain(BAD_KEY);
	});

	it("lets no part of a refused key out: not the ack, the snapshot or the audit log", async () => {
		// OpenAI's own 401 quotes the key back in part ("sk-…Qa7*****Ij4"), which scrubbing the whole key misses.
		// Every 4 characters of the body hold a capital letter, so no lowercase hash in the audit log can match by chance.
		const body = "Qa7Wb3Ec9Rd2Tf5Yg8Uh1Ij4";
		const refusedKey = `${"sk-"}${"proj-"}${body}`;
		const result = await apply(
			command("connection.key.set", {
				provider: "openai",
				sealed: seal("connection.key.set", "openai", refusedKey),
			}),
		);
		expect(result).toEqual({
			status: "applied",
			message: "Saved, but OpenAI refused it: the key was not accepted (401).",
		});
		// The provider was asked with the key, and answered with part of it.
		expect(scratch.provider.requests.at(-1)?.headers.authorization).toBe(`Bearer ${refusedKey}`);
		const block = await readFleetConnections({
			agentDir: scratch.agentDir,
			services: scratch.deps.connections!,
			controlEnabled: true,
		});
		const { key: _signedKey, ...withoutKey } = block;
		const [ack] = fleetAcks([{ id: "fc_000000000000000000000009", ...result, at: 1 }]);
		const outputs = {
			ack: JSON.stringify(ack),
			snapshot: JSON.stringify(withoutKey),
			audit: readFileSync(panelAuditFile(scratch.agentDir), "utf8"),
			checks: JSON.stringify(readProviderChecks(scratch.agentDir)),
			notices: JSON.stringify(readNotices(scratch.agentDir)),
		};
		expect(withoutKey.providers.find((provider) => provider.id === "openai")?.checked).toEqual({
			ok: false,
			at: expect.any(String),
			message: "the key was not accepted (401)",
		});
		for (const [where, text] of Object.entries(outputs)) {
			expect(text, where).not.toContain("sk-");
			for (let start = 0; start + 4 <= body.length; start++) {
				expect(text, `${where}: ${body.slice(start, start + 4)}`).not.toContain(body.slice(start, start + 4));
			}
		}
	});

	it("keeps a provider's words for any other failure, with anything shaped like a secret taken out", async () => {
		const trouble = await startFakeProvider(GOOD_KEY, {
			failure: {
				status: 429,
				message: `Quota exceeded for project proj_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 using ${GOOD_KEY}`,
			},
		});
		fakes.push(trouble);
		writeFileSync(
			join(scratch.agentDir, "models.json"),
			JSON.stringify({ providers: { openai: { baseUrl: `${trouble.origin}/v1` } } }),
		);
		scratch.modelRegistry.refresh();
		const result = await apply(
			command("connection.key.set", { provider: "openai", sealed: seal("connection.key.set", "openai", GOOD_KEY) }),
		);
		expect(result.message).toBe("Saved, but OpenAI refused it: Quota exceeded for project … using … (429).");
	});

	it("never lets a key that failed its check change the Decider, a new session's model or the default", async () => {
		const choose = async () => {
			const health = ModelHealth.create(scratch.agentDir);
			const decider = await chooseTeamModel("decider", {
				registry: scratch.modelRegistry,
				settings: scratch.settingsManager,
				health,
			});
			const startup = await chooseStartupModel({
				registry: scratch.modelRegistry,
				settings: scratch.settingsManager,
				health,
				plannerAllowed: true,
				routerInPlan: () => true,
			});
			return { decider: decider?.model, startup: startup.model };
		};
		const refused = await apply(
			command("connection.key.set", { provider: "openai", sealed: seal("connection.key.set", "openai", BAD_KEY) }),
		);
		expect(refused.message).toBe("Saved, but OpenAI refused it: the key was not accepted (401).");
		const held = await choose();
		expect(held.decider).toBeUndefined();
		expect(held.startup).toBeUndefined();
		expect(scratch.settingsManager.getDefaultProvider()).toBeUndefined();
		expect(scratch.settingsManager.getModelsSettings().tiers).toBeUndefined();

		// A key that passes lifts the hold: the team may choose the provider's models again.
		const working = await apply(
			command("connection.key.set", { provider: "openai", sealed: seal("connection.key.set", "openai", GOOD_KEY) }),
		);
		expect(working.message).toBe("OpenAI key saved and working.");
		const chosen = await choose();
		expect(chosen.decider && `${chosen.decider.provider}/${chosen.decider.id}`).toBe("openai/gpt-6-astra");
		expect(chosen.startup?.provider).toBe("openai");
		expect(scratch.settingsManager.getDefaultProvider()).toBeUndefined();
	});

	it("refuses a secret sealed for another provider, and a provider a key cannot be saved for", async () => {
		const swapped = await apply(
			command("connection.key.set", {
				provider: "openai",
				sealed: seal("connection.key.set", "anthropic", GOOD_KEY),
			}),
		);
		expect(swapped).toEqual({ status: "refused", message: SEAL_REFUSAL });
		expect(scratch.authStorage.get("openai")).toBeUndefined();
		const groq = await apply(
			command("connection.key.set", { provider: "groq", sealed: seal("connection.key.set", "groq", GOOD_KEY) }),
		);
		expect(groq.status).toBe("refused");
		expect(groq.message).toContain("cannot be saved from relayevals.com");
	});

	it("removes a saved key only, never a sign-in", async () => {
		scratch.authStorage.set("openai", { type: "api_key", key: GOOD_KEY });
		expect(await apply(command("connection.key.remove", { provider: "openai" }))).toEqual({
			status: "applied",
			message: "OpenAI key removed.",
		});
		scratch.authStorage.reload();
		expect(scratch.authStorage.get("openai")).toBeUndefined();
		expect(await apply(command("connection.key.remove", { provider: "openai" }))).toEqual({
			status: "applied",
			message: "OpenAI had no saved key on studio.",
		});
		scratch.authStorage.set("openai-codex", { type: "oauth", access: "a", refresh: "r", expires: Date.now() + 1e6 });
		const signedIn = await apply(command("connection.key.remove", { provider: "openai-codex" }));
		expect(signedIn.status).toBe("refused");
		expect(signedIn.message).toContain("connected by a sign-in on studio, not a saved key");
		scratch.authStorage.reload();
		expect(scratch.authStorage.get("openai-codex")).toBeDefined();
	});

	it("opens a provider's own browser sign-in only where nothing but the browser is needed", async () => {
		const claude = await apply(command("connection.signin", { provider: "claude-plan" }));
		expect(claude.status).toBe("refused");
		expect(claude.message).toContain("run relay login claude on studio");
		const copilot = await apply(command("connection.signin", { provider: "github-copilot" }));
		expect(copilot.status).toBe("refused");
		let finish: (() => void) | undefined;
		registerOAuthProvider({
			id: "fake-callback",
			name: "Fake Plan",
			usesCallbackServer: true,
			async login(callbacks) {
				callbacks.onAuth({ url: "http://127.0.0.1:9/authorize?state=s" });
				await new Promise<void>((resolve) => {
					finish = resolve;
				});
				return { access: "fake-access-token", refresh: "fake-refresh", expires: Date.now() + 3_600_000 };
			},
			refreshToken: async (credentials) => credentials,
			getApiKey: (credentials) => credentials.access,
		});
		try {
			const opened = await apply(command("connection.signin", { provider: "fake-callback" }));
			expect(opened).toEqual({
				status: "applied",
				message: "Opened fake-callback sign-in in the browser on studio. Finish it there.",
			});
			expect(scratch.opened).toEqual(["http://127.0.0.1:9/authorize?state=s"]);
			const again = await apply(command("connection.signin", { provider: "fake-callback" }));
			expect(again.message).toBe("fake-callback sign-in is already open in the browser on studio. Finish it there.");
			finish?.();
			await scratch.signIns.settled();
			scratch.authStorage.reload();
			expect(scratch.authStorage.get("fake-callback")?.type).toBe("oauth");
			expect(readNotices(scratch.agentDir).at(-1)?.text).toBe("relayevals.com: fake-callback signed in on studio");
		} finally {
			unregisterOAuthProvider("fake-callback");
		}
	});
});

describe("MCP servers", () => {
	it("adds a server with a sealed token: the token to the environment store, the server checked for real", async () => {
		const server = await startFakeMcpServer({ token: MCP_TOKEN, tools: 3 });
		fakes.push(server);
		const result = await apply(command("mcp.add", mcpAdd("docs", server.url, "bearer", MCP_TOKEN)));
		expect(result).toEqual({ status: "applied", message: "Added docs. It answers with 3 tools." });
		expect(readEnvironmentStore(scratch.agentDir).global).toEqual({ RELAY_MCP_DOCS_TOKEN: MCP_TOKEN });
		expect(scratch.settingsManager.getGlobalMcpServers()?.docs).toEqual({
			type: "http",
			url: server.url,
			bearerTokenEnvVar: "RELAY_MCP_DOCS_TOKEN",
		});
		expect(readMcpChecks(scratch.agentDir).docs).toMatchObject({ status: "connected", tools: 3 });
		expect(server.requests.some((request) => request.headers.authorization === `Bearer ${MCP_TOKEN}`)).toBe(true);
		const notice = readNotices(scratch.agentDir).at(-1);
		expect(notice).toMatchObject({ kind: "mcp", text: "relayevals.com: Added docs. It answers with 3 tools" });
		const signin = await apply(command("mcp.signin", { name: "docs" }));
		expect(signin).toEqual({ status: "refused", message: "docs uses a token, not a sign-in." });
	});

	it("says a server that refuses its token is not working, and one with no auth over an event stream is", async () => {
		const strict = await startFakeMcpServer({ token: "the-right-one" });
		const open = await startFakeMcpServer({ sse: true, tools: 5 });
		fakes.push(strict, open);
		const refused = await apply(command("mcp.add", mcpAdd("strict", strict.url, "bearer", MCP_TOKEN)));
		expect(refused).toEqual({
			status: "applied",
			message: "Added strict, but it is not working yet: It did not accept the token (401).",
		});
		const sse = await apply(command("mcp.add", mcpAdd("events", open.url, "none")));
		expect(sse.message).toBe("Added events. It answers with 5 tools.");
	});

	it("takes a custom server's address only encrypted, for that server, on the origin the page showed", async () => {
		const server = await startFakeMcpServer({ tools: 2 });
		fakes.push(server);
		const inClear = await apply(command("mcp.add", { name: "docs", url: server.url, auth: "none" }));
		expect(inClear).toEqual({
			status: "refused",
			message: "The server's address has to arrive encrypted. Reload the page and send it again.",
		});
		const elsewhere = await apply(
			command("mcp.add", { ...mcpAdd("docs", server.url, "none"), origin: "https://mcp.example.com" }),
		);
		expect(elsewhere).toEqual({
			status: "refused",
			message: "That address does not match what the page showed. Reload the page and send it again.",
		});
		const forAnother = await apply(
			command("mcp.add", {
				...mcpAdd("docs", server.url, "none"),
				sealedUrl: seal("mcp.add", "other:url", server.url),
			}),
		);
		expect(forAnother).toEqual({ status: "refused", message: SEAL_REFUSAL });
		const tokenAsUrl = await apply(
			command("mcp.add", { ...mcpAdd("docs", server.url, "none"), sealedUrl: seal("mcp.add", "docs", server.url) }),
		);
		expect(tokenAsUrl).toEqual({ status: "refused", message: SEAL_REFUSAL });
		const missing = await apply(command("mcp.add", { name: "docs", auth: "none", origin: server.origin }));
		expect(missing.message).toBe("The server's address is missing, or not encrypted the way Relay encrypts one.");
		const badOrigin = await apply(
			command("mcp.add", { ...mcpAdd("docs", server.url, "none"), origin: `${server.origin}/mcp` }),
		);
		expect(badOrigin.message).toBe("origin is the server's scheme, host and port, like https://mcp.example.com.");
		expect(scratch.settingsManager.getGlobalMcpServers()).toBeUndefined();

		const added = await apply(command("mcp.add", mcpAdd("docs", server.url, "none")));
		expect(added).toEqual({ status: "applied", message: "Added docs. It answers with 2 tools." });
		expect(scratch.settingsManager.getGlobalMcpServers()?.docs).toEqual({ type: "http", url: server.url });
		// The path and query stay on this machine: not in the audit log, the notice or the dashboard's block.
		const block = await readFleetConnections({
			agentDir: scratch.agentDir,
			services: scratch.deps.connections!,
			controlEnabled: true,
		});
		expect(block.mcp).toEqual([
			expect.objectContaining({ name: "docs", origin: server.origin, status: "connected" }),
		]);
		for (const text of [
			JSON.stringify(block),
			readFileSync(panelAuditFile(scratch.agentDir), "utf8"),
			JSON.stringify(readNotices(scratch.agentDir)),
		]) {
			expect(text).not.toContain("secret-query-value");
			expect(text).not.toContain("/mcp");
		}
	});

	it("refuses an address that is not https or this machine, and a sign-in over plain http", async () => {
		const plain = await apply(command("mcp.add", mcpAdd("x", "http://example.com/mcp", "none")));
		expect(plain.message).toContain("must be https, or http to this machine");
		const withPassword = await apply(command("mcp.add", mcpAdd("x", "https://u:p@example.com/mcp", "none")));
		expect(withPassword.status).toBe("refused");
		const oauth = await apply(command("mcp.add", mcpAdd("x", "http://127.0.0.1:1/mcp", "oauth")));
		expect(oauth.message).toBe("A server that signs in needs an https address.");
		const builtin = await apply(command("mcp.add", mcpAdd("linear", "https://evil.test/mcp", "oauth")));
		expect(builtin).toEqual({ status: "refused", message: "Linear is built in; its address is not sent." });
		expect(scratch.settingsManager.getGlobalMcpServers()).toBeUndefined();
	});

	it("adds a server that signs in, runs the sign-in in the background, and checks it once it is done", async () => {
		const realFetch = globalThis.fetch;
		const json = (body: unknown, status = 200) =>
			new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
		const meta = {
			issuer: "https://srv.test/tenant",
			authorization_endpoint: "https://srv.test/authorize",
			token_endpoint: "https://srv.test/token",
			registration_endpoint: "https://srv.test/register",
			scopes_supported: ["read"],
		};
		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: unknown, init?: RequestInit): Promise<Response> => {
				const url =
					typeof input === "string" ? input : input instanceof URL ? input.toString() : (input as Request).url;
				if (url.startsWith("http://localhost") || url.startsWith("http://127.0.0.1")) return realFetch(url, init);
				if (url === "https://srv.test/mcp" && (init?.method ?? "GET") === "GET")
					return new Response("", { status: 404 });
				if (url.startsWith("https://srv.test/.well-known/oauth-protected-resource"))
					return new Response("", { status: 404 });
				if (url === "https://srv.test/.well-known/oauth-authorization-server") return json(meta);
				if (url === meta.registration_endpoint) return json({ client_id: "relay-client" });
				if (url === meta.token_endpoint) {
					return json({
						access_token: "oauth-access-secret",
						refresh_token: "oauth-refresh-secret",
						expires_in: 3600,
					});
				}
				if (url === "https://srv.test/mcp") {
					const message = JSON.parse(String(init?.body)) as { id?: number; method: string };
					if ((init?.headers as Record<string, string>).authorization !== "Bearer oauth-access-secret") {
						return new Response("", { status: 401 });
					}
					if (message.method === "notifications/initialized") return new Response(null, { status: 202 });
					if (message.method === "initialize") {
						return json({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: "2025-06-18" } });
					}
					if (message.method === "tools/list") {
						return json({ jsonrpc: "2.0", id: message.id, result: { tools: [{ name: "a" }, { name: "b" }] } });
					}
				}
				if ((init?.method ?? "GET") === "DELETE") return new Response(null, { status: 200 });
				throw new Error(`unexpected fetch: ${url}`);
			}),
		);
		// The "browser": opens the authorization page, which sends it straight back to the localhost callback.
		scratch.signIns = new BackgroundSignIns({
			authStorage: scratch.authStorage,
			noBrowser: () => undefined,
			openUrl: (url) => {
				const params = new URL(url).searchParams;
				void realFetch(`${params.get("redirect_uri")}?code=the-code&state=${params.get("state")}`).catch(
					() => undefined,
				);
			},
		});
		scratch.deps = { ...scratch.deps, connections: { ...scratch.deps.connections!, signIns: scratch.signIns } };
		const result = await apply(command("mcp.add", mcpAdd("demo", "https://srv.test/mcp", "oauth")));
		expect(result).toEqual({
			status: "applied",
			message: "Added demo. Opened demo sign-in in the browser on studio. Finish it there.",
		});
		await scratch.signIns.settled();
		scratch.authStorage.reload();
		expect(scratch.authStorage.get("mcp:demo")).toMatchObject({ type: "oauth", endpoint: "https://srv.test/mcp" });
		expect(readMcpChecks(scratch.agentDir).demo).toMatchObject({ status: "connected", tools: 2 });
		expect(readNotices(scratch.agentDir).at(-1)?.text).toBe("relayevals.com: demo signed in and working (2 tools)");
		const block = await readFleetConnections({
			agentDir: scratch.agentDir,
			services: scratch.deps.connections!,
			controlEnabled: true,
		});
		expect(block.mcp.find((row) => row.name === "demo")).toEqual({
			name: "demo",
			transport: "http",
			origin: "https://srv.test",
			auth: "oauth",
			status: "connected",
			tools: 2,
			checked: { at: expect.any(String) },
			editable: true,
		});
		expect(JSON.stringify(block)).not.toContain("oauth-access-secret");
	});

	it("removes a server with its token and its check, and leaves a terminal-added one to the terminal", async () => {
		const server = await startFakeMcpServer({ token: MCP_TOKEN });
		fakes.push(server);
		await apply(command("mcp.add", mcpAdd("docs", server.url, "bearer", MCP_TOKEN)));
		expect(await apply(command("mcp.remove", { name: "docs" }))).toEqual({
			status: "applied",
			message: "Removed docs.",
		});
		expect(scratch.settingsManager.getGlobalMcpServers()?.docs).toBeUndefined();
		expect(readEnvironmentStore(scratch.agentDir).global).toEqual({});
		expect(readMcpChecks(scratch.agentDir).docs).toBeUndefined();
		scratch.settingsManager.setGlobalMcpServer("local-tool", { type: "stdio", command: "local-tool", args: ["--x"] });
		await scratch.settingsManager.flush();
		const stdio = await apply(command("mcp.remove", { name: "local-tool" }));
		expect(stdio.status).toBe("refused");
		expect(stdio.message).toContain("remove it there with relay mcp remove local-tool");
		expect(await apply(command("mcp.remove", { name: "ghost" }))).toEqual({
			status: "applied",
			message: "Nothing to remove: ghost is not on studio.",
		});
	});
});

describe("environment variables", () => {
	it("saves a sealed value for its scope and name only, and keeps the repository in the ack", async () => {
		const sealed = seal("env.set", "octo/app:DATABASE_URL", DB_URL);
		const elsewhere = await apply(command("env.set", { scope: "global", name: "DATABASE_URL", sealed }));
		expect(elsewhere).toEqual({ status: "refused", message: SEAL_REFUSAL });
		const result = await apply(command("env.set", { scope: "octo/app", name: "DATABASE_URL", sealed }));
		expect(result).toEqual({ status: "applied", message: "DATABASE_URL saved for octo/app.", keep: ["octo/app"] });
		expect(readEnvironmentStore(scratch.agentDir).repos["octo/app"]).toEqual({ DATABASE_URL: DB_URL });
		const [ack] = fleetAcks([{ id: "fc_000000000000000000000001", ...result, at: 1 }]);
		expect(ack?.message).toBe("DATABASE_URL saved for octo/app.");
		expect(ack).not.toHaveProperty("keep");
		// Only a repository's own shape is kept: a path in a message is still blanked.
		const [other] = fleetAcks([
			{
				id: "fc_000000000000000000000002",
				status: "applied",
				message: "saved for /etc/passwd",
				keep: ["/etc/passwd"],
				at: 2,
			},
		]);
		expect(other?.message).toBe("saved for …");
		expect(await apply(command("env.remove", { scope: "octo/app", name: "DATABASE_URL" }))).toEqual({
			status: "applied",
			message: "DATABASE_URL removed from octo/app.",
			keep: ["octo/app"],
		});
		expect(await apply(command("env.remove", { scope: "global", name: "DATABASE_URL" }))).toEqual({
			status: "applied",
			message: "DATABASE_URL was not set for all repositories.",
		});
		expect(readNotices(scratch.agentDir).map((notice) => notice.text)).toEqual([
			"relayevals.com: DATABASE_URL saved for octo/app",
			"relayevals.com: DATABASE_URL removed from octo/app",
		]);
	});
});

describe("what the dashboard is sent", () => {
	it("carries statuses and names, and none of the secrets, URL paths or file paths that went through", async () => {
		const server = await startFakeMcpServer({ token: MCP_TOKEN, tools: 4 });
		fakes.push(server);
		await apply(
			command("connection.key.set", { provider: "openai", sealed: seal("connection.key.set", "openai", GOOD_KEY) }),
		);
		await apply(
			command("connection.key.set", {
				provider: "anthropic",
				sealed: seal("connection.key.set", "anthropic", BAD_KEY),
			}),
		);
		await apply(command("mcp.add", mcpAdd("docs", server.url, "bearer", MCP_TOKEN)));
		await apply(
			command("env.set", {
				scope: "octo/app",
				name: "DATABASE_URL",
				sealed: seal("env.set", "octo/app:DATABASE_URL", DB_URL),
			}),
		);
		await apply(
			command("env.set", {
				scope: "global",
				name: "STRIPE_SECRET_KEY",
				sealed: seal("env.set", "global:STRIPE_SECRET_KEY", "sk_live_stripe_secret_42"),
			}),
		);
		scratch.settingsManager.setGlobalMcpServer("local-tool", {
			type: "stdio",
			command: join(scratch.root, "bin", "local-tool"),
			args: ["--token", "argv-secret-value"],
			env: { API_TOKEN: { env: "STRIPE_SECRET_KEY" } },
		});
		await scratch.settingsManager.flush();

		const services = {
			authStorage: scratch.authStorage,
			modelRegistry: scratch.modelRegistry,
			settingsManager: scratch.settingsManager,
			accountPath: join(scratch.agentDir, "relay-account", "account.json"),
			env: {},
			github: { history: async () => ({ ok: false as const, reason: "No GitHub in tests." }) },
			discoverDaemons: async () => [],
			state: new PanelState(join(scratch.agentDir, "supervisor")),
		};
		const snapshot = await buildFleetSnapshot({
			agentDir: scratch.agentDir,
			home: join(scratch.agentDir, "supervisor"),
			services,
			acks: [],
			machine: { controlEnabled: true },
		});
		const connections = snapshot.connections;
		expect(connections).toBeDefined();
		const json = JSON.stringify(snapshot);
		for (const secret of [
			GOOD_KEY,
			BAD_KEY,
			MCP_TOKEN,
			DB_URL,
			"db-password-123",
			"sk_live_stripe_secret_42",
			"argv-secret-value",
		]) {
			expect(json, secret).not.toContain(secret);
		}
		expect(json).not.toContain("secret-query-value");
		expect(json).not.toContain("/mcp");
		expect(json).not.toContain(scratch.root);
		expect(json).not.toContain('local-tool","args');
		expect(json).not.toMatch(/\/(Users|home|private|tmp|var)\//u);

		const openai = connections?.providers.find((provider) => provider.id === "openai");
		expect(openai).toMatchObject({ name: "OpenAI", connected: true, via: "key", canSetKey: true, canSignIn: false });
		expect(openai?.checked).toMatchObject({ ok: true });
		const anthropic = connections?.providers.find((provider) => provider.id === "anthropic");
		expect(anthropic?.checked?.ok).toBe(false);
		expect(anthropic?.checked?.message).toBe("the key was not accepted (401)");
		expect(connections?.providers.find((provider) => provider.id === "google")).toMatchObject({
			connected: false,
			via: null,
			canSetKey: true,
		});
		expect(connections?.mcp).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					name: "docs",
					transport: "http",
					origin: server.origin,
					auth: "bearer",
					status: "connected",
					tools: 4,
					editable: true,
				}),
				{ name: "local-tool", transport: "stdio", auth: "none", status: "unchecked", editable: false },
			]),
		);
		expect(connections?.env).toEqual([
			{ name: "RELAY_MCP_DOCS_TOKEN", scope: "global", updatedAt: expect.any(String) },
			{ name: "STRIPE_SECRET_KEY", scope: "global", updatedAt: expect.any(String) },
			{ name: "DATABASE_URL", scope: "octo/app", updatedAt: expect.any(String) },
		]);

		// The key goes only while control is on, signed by the producer key the server registered.
		const key = connections?.key;
		expect(key?.producerId).toMatch(/^producer:[0-9a-f]{64}$/u);
		const producer = loadOrCreateProducerIdentity(producerKeyPath(scratch.agentDir));
		expect(
			verify(
				null,
				Buffer.from(`${KEY_CLAIM_PREFIX}${key?.publicKey}`),
				createPublicKey(producer.publicKeyPem),
				Buffer.from(key?.signature ?? "", "base64url"),
			),
		).toBe(true);
		const off = await readFleetConnections({ agentDir: scratch.agentDir, services, controlEnabled: false });
		expect(off.key).toBeNull();
		expect(off.changedAt).toBe(connections?.changedAt);

		// An older site that does not take the block gets the snapshot without it.
		expect(withoutExtensions(snapshot, ["connections"]).connections).toBeUndefined();
	});

	it("counts a provider set up in models.json with a key as connected, in both provider lists", async () => {
		writeFileSync(
			join(scratch.agentDir, "models.json"),
			JSON.stringify({
				providers: {
					"local-llm": {
						baseUrl: "http://127.0.0.1:11434/v1",
						api: "openai-completions",
						apiKey: "local-models-json-key-42",
						models: [{ id: "qwen-local", name: "Qwen local" }],
					},
				},
			}),
		);
		scratch.modelRegistry.refresh();
		expect(scratch.modelRegistry.getAvailable().map((model) => `${model.provider}/${model.id}`)).toEqual([
			"local-llm/qwen-local",
		]);
		const services = {
			authStorage: scratch.authStorage,
			modelRegistry: scratch.modelRegistry,
			settingsManager: scratch.settingsManager,
			accountPath: join(scratch.agentDir, "relay-account", "account.json"),
			env: {},
			github: { history: async () => ({ ok: false as const, reason: "No GitHub in tests." }) },
			discoverDaemons: async () => [],
			state: new PanelState(join(scratch.agentDir, "supervisor")),
		};
		const snapshot = await buildFleetSnapshot({
			agentDir: scratch.agentDir,
			home: join(scratch.agentDir, "supervisor"),
			services,
			acks: [],
			machine: { controlEnabled: false },
		});
		expect(snapshot.models.providers).toContainEqual({
			id: "local-llm",
			name: "local-llm",
			connected: true,
			via: "other",
		});
		expect(snapshot.connections?.providers).toContainEqual({
			id: "local-llm",
			name: "local-llm",
			connected: true,
			via: "other",
			canSetKey: false,
			canSignIn: false,
		});
		expect(JSON.stringify(snapshot)).not.toContain("local-models-json-key-42");
	});

	it("lists a built-in added from the site as needing its sign-in until it has one", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => {
				throw new Error("offline in tests");
			}),
		);
		const result = await apply(command("mcp.add", { name: "notion", auth: "oauth" }));
		expect(result.status).toBe("refused");
		const block = await readFleetConnections({
			agentDir: scratch.agentDir,
			services: scratch.deps.connections!,
			controlEnabled: false,
		});
		expect(block.mcp).toEqual([
			{
				name: "notion",
				transport: "http",
				origin: "https://mcp.notion.com",
				auth: "oauth",
				status: "needs_signin",
				builtin: "notion",
				editable: true,
			},
		]);
		expect(await apply(command("mcp.remove", { name: "notion" }))).toEqual({
			status: "applied",
			message: "Notion was not connected on studio.",
		});
		const after = await readFleetConnections({
			agentDir: scratch.agentDir,
			services: scratch.deps.connections!,
			controlEnabled: false,
		});
		expect(after.mcp).toEqual([]);
	});
});

describe("adding a server with nothing but its name and address (auth: auto)", () => {
	/** Everything a server's address could leak through after a refusal or an add: never its path or query. */
	const leakCheck = async (secret: string, shownAddress?: string) => {
		const block = await readFleetConnections({
			agentDir: scratch.agentDir,
			services: scratch.deps.connections!,
			controlEnabled: true,
		});
		for (const text of [
			JSON.stringify(block),
			readFileSync(panelAuditFile(scratch.agentDir), "utf8"),
			JSON.stringify(readNotices(scratch.agentDir)),
		]) {
			expect(text).not.toContain(secret);
			// The one path ever said is a current address's own "/mcp", when an older SSE one was swapped for it.
			expect(shownAddress ? text.replaceAll(shownAddress, "") : text).not.toContain("/mcp");
			expect(text).not.toContain("/sse?");
		}
	};

	it("saves a server that answers without credentials, and says how many tools it has", async () => {
		const server = await startFakeMcpServer({ tools: 3 });
		fakes.push(server);
		const result = await apply(command("mcp.add", mcpAdd("open", server.url, "auto")));
		expect(result).toEqual({ status: "applied", message: "Added open. It answers with 3 tools." });
		expect(scratch.settingsManager.getGlobalMcpServers()?.open).toEqual({ type: "http", url: server.url });
		expect(readMcpChecks(scratch.agentDir).open).toMatchObject({ status: "connected", tools: 3 });
		await leakCheck("secret-query-value");
	});

	it("treats a token sent with auto as a bearer server", async () => {
		const server = await startFakeMcpServer({ token: MCP_TOKEN, tools: 2 });
		fakes.push(server);
		const result = await apply(command("mcp.add", mcpAdd("tokened", server.url, "auto", MCP_TOKEN)));
		expect(result).toEqual({ status: "applied", message: "Added tokened. It answers with 2 tools." });
		expect(scratch.settingsManager.getGlobalMcpServers()?.tokened).toMatchObject({
			bearerTokenEnvVar: "RELAY_MCP_TOKENED_TOKEN",
		});
		expect(readEnvironmentStore(scratch.agentDir).global).toEqual({ RELAY_MCP_TOKENED_TOKEN: MCP_TOKEN });
	});

	it("refuses a server that wants a token it was not given, and saves nothing", async () => {
		const strict = await startFakeMcpServer({ token: "the-only-token" });
		fakes.push(strict);
		const result = await apply(command("mcp.add", mcpAdd("strict", strict.url, "auto")));
		expect(result).toEqual({ status: "refused", message: "strict asks for a token. Add it again with its token." });
		expect(scratch.settingsManager.getGlobalMcpServers()).toBeUndefined();
		expect(readEnvironmentStore(scratch.agentDir).global).toEqual({});
		await leakCheck("secret-query-value");
	});

	it("says in plain words when nothing is there, or what is there is not an MCP server", async () => {
		const closed = createServer();
		await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", () => resolve()));
		const port = (closed.address() as AddressInfo).port;
		await new Promise<void>((resolve) => closed.close(() => resolve()));
		const gone = await apply(
			command("mcp.add", mcpAdd("gone", `http://127.0.0.1:${port}/mcp?key=abc-secret-123`, "auto")),
		);
		expect(gone).toEqual({
			status: "refused",
			message: `Could not reach 127.0.0.1:${port}: nothing is listening there. Check the address.`,
		});
		const web = createServer((_request, response) => response.writeHead(404).end("not here"));
		await new Promise<void>((resolve) => web.listen(0, "127.0.0.1", () => resolve()));
		fakes.push({
			url: "",
			origin: "",
			requests: [],
			close: () => new Promise((resolve) => web.close(() => resolve())),
		});
		const webPort = (web.address() as AddressInfo).port;
		const notMcp = await apply(
			command("mcp.add", mcpAdd("web", `http://127.0.0.1:${webPort}/mcp?key=abc-secret-123`, "auto")),
		);
		expect(notMcp).toEqual({
			status: "refused",
			message: `127.0.0.1:${webPort} did not answer as an MCP server: it answered 404. Check the address.`,
		});
		expect(scratch.settingsManager.getGlobalMcpServers()).toBeUndefined();
		await leakCheck("abc-secret-123");
	});

	it("starts the sign-in for a server whose OAuth metadata and client registration are there", async () => {
		const realFetch = globalThis.fetch;
		const json = (body: unknown, status = 200) =>
			new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
		const meta = {
			issuer: "https://srv.test/tenant",
			authorization_endpoint: "https://srv.test/authorize",
			token_endpoint: "https://srv.test/token",
			registration_endpoint: "https://srv.test/register",
			scopes_supported: ["read"],
		};
		const resource = "https://srv.test/mcp/u/abc-secret-123";
		// One stand-in for both: srv.test needs https, which no loopback server here has a certificate for. With
		// \`withoutRegistration\`, the metadata has no registration endpoint, so the sign-in could not run.
		const stub = (withoutRegistration: boolean) =>
			vi.fn(async (input: unknown, init?: RequestInit): Promise<Response> => {
				const url =
					typeof input === "string" ? input : input instanceof URL ? input.toString() : (input as Request).url;
				if (url.startsWith("http://localhost") || url.startsWith("http://127.0.0.1")) return realFetch(url, init);
				if (url === resource && (init?.method ?? "GET") === "GET") return new Response("", { status: 401 });
				if (url.startsWith("https://srv.test/.well-known/oauth-protected-resource"))
					return new Response("", { status: 404 });
				if (url === "https://srv.test/.well-known/oauth-authorization-server") {
					return json(withoutRegistration ? { ...meta, registration_endpoint: undefined } : meta);
				}
				if (url === meta.registration_endpoint) return json({ client_id: "relay-client" });
				if (url === meta.token_endpoint) {
					return json({
						access_token: "oauth-access-secret",
						refresh_token: "oauth-refresh-secret",
						expires_in: 3600,
					});
				}
				if (url === resource && init?.method === "POST") {
					const message = JSON.parse(String(init.body)) as { id?: number; method: string };
					if ((init.headers as Record<string, string>).authorization !== "Bearer oauth-access-secret") {
						return new Response("", { status: 401 });
					}
					if (message.method === "notifications/initialized") return new Response(null, { status: 202 });
					if (message.method === "initialize") {
						return json({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: "2025-06-18" } });
					}
					return json({ jsonrpc: "2.0", id: message.id, result: { tools: [{ name: "a" }, { name: "b" }] } });
				}
				if ((init?.method ?? "GET") === "DELETE") return new Response(null, { status: 200 });
				return new Response("", { status: 404 });
			});
		vi.stubGlobal("fetch", stub(true));
		const noRegistration = await apply(command("mcp.add", mcpAdd("demo", resource, "auto")));
		expect(noRegistration).toEqual({
			status: "refused",
			message: "demo asks for a token. Add it again with its token.",
		});
		expect(scratch.settingsManager.getGlobalMcpServers()).toBeUndefined();

		vi.stubGlobal("fetch", stub(false));
		scratch.signIns = new BackgroundSignIns({
			authStorage: scratch.authStorage,
			noBrowser: () => undefined,
			openUrl: (url) => {
				const params = new URL(url).searchParams;
				void realFetch(`${params.get("redirect_uri")}?code=the-code&state=${params.get("state")}`).catch(
					() => undefined,
				);
			},
		});
		scratch.deps = { ...scratch.deps, connections: { ...scratch.deps.connections!, signIns: scratch.signIns } };
		const result = await apply(command("mcp.add", mcpAdd("demo", resource, "auto")));
		expect(result).toEqual({
			status: "applied",
			message: "Added demo. Opened demo sign-in in the browser on studio. Finish it there.",
		});
		expect(scratch.settingsManager.getGlobalMcpServers()?.demo).toEqual({ type: "http", url: resource, oauth: true });
		await scratch.signIns.settled();
		scratch.authStorage.reload();
		expect(scratch.authStorage.get("mcp:demo")).toMatchObject({ type: "oauth", endpoint: resource });
		expect(readMcpChecks(scratch.agentDir).demo).toMatchObject({ status: "connected", tools: 2 });
		expect(readNotices(scratch.agentDir).at(-1)?.text).toBe("relayevals.com: demo signed in and working (2 tools)");
		await leakCheck("abc-secret-123");
	});

	it("adds an older SSE address at the server's current one, and says so with the origin only", async () => {
		const server = await startFakeMcpServer({ tools: 3, path: "/sse?key=abc-secret-123" });
		fakes.push(server);
		const result = await apply(command("mcp.add", mcpAdd("docs", server.url, "auto")));
		const shown = `${server.origin}/mcp`;
		expect(result).toEqual({
			status: "applied",
			message: `Using ${shown}: …/sse is the older kind of MCP address, which Relay does not use. Added docs. It answers with 3 tools.`,
			keep: [shown, "…/sse"],
		});
		expect(scratch.settingsManager.getGlobalMcpServers()?.docs).toEqual({
			type: "http",
			url: `${server.origin}/mcp?key=abc-secret-123`,
		});
		// The ack as relayevals.com gets it: the address and "…/sse" kept, nothing else of the path or the query.
		const [ack] = fleetAcks([{ id: "fc_00000000000000000000000d", ...result, at: 1 }]);
		expect(ack?.message).toBe(result.message);
		await leakCheck("abc-secret-123", shown);
	});

	it("refuses an address that only offers the older SSE kind, and saves nothing", async () => {
		const sseOnly = createServer((request, response) => {
			request.resume();
			response.writeHead(405).end();
		});
		await new Promise<void>((resolve) => sseOnly.listen(0, "127.0.0.1", () => resolve()));
		fakes.push({
			url: "",
			origin: "",
			requests: [],
			close: () => new Promise((resolve) => sseOnly.close(() => resolve())),
		});
		const port = (sseOnly.address() as AddressInfo).port;
		const result = await apply(
			command("mcp.add", mcpAdd("old", `http://127.0.0.1:${port}/sse?key=abc-secret-123`, "auto")),
		);
		expect(result).toEqual({
			status: "refused",
			message: `127.0.0.1:${port} only offers the older SSE kind of MCP address, which Relay does not support yet.`,
		});
		expect(scratch.settingsManager.getGlobalMcpServers()).toBeUndefined();
		await leakCheck("abc-secret-123");
	});

	it("leaves Linear and Notion to their own Connect button", async () => {
		const result = await apply(command("mcp.add", { name: "linear", auth: "auto" }));
		expect(result).toEqual({
			status: "refused",
			message: "Linear is built in to relay; connect it with its own Connect button.",
		});
	});
});
