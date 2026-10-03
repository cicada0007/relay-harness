/**
 * IS THIS MCP SERVER REALLY CONNECTED? (Connections §4, "real checks, never invented status").
 *
 * An http server is asked what a session would ask first: `initialize`, then `tools/list`, over MCP's streamable HTTP
 * transport, with the credential a session would send (the OAuth token stored as `mcp:<name>`, or the bearer token its
 * `bearerTokenEnvVar` names). The answer is the evidence: connected with N tools, or the reason it is not.
 *
 * The check runs in the sync agent when a server is added or changed, after a sign-in, and otherwise at most every 15
 * minutes; its result is kept in `<agentDir>/mcp-checks.json` with a fingerprint of what was checked (the address, the
 * kind of credential, a hash of the credential), so a change of any of them makes the old result stale rather than
 * wrong. A stdio server is never started here: running a person's command to learn its status is not this agent's to
 * do, so it stays "unchecked" until something real says otherwise.
 *
 * The token goes in the request's Authorization header and nowhere else: not in a log, an error or the kept result.
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getCatalogEntry, mcpOAuthAvailable } from "@relay/ai/mcp";
import { scrubSecrets } from "@relay/ai/oauth";
import { VERSION } from "../../config.js";
import { writeFileAtomicSync } from "../../utils/atomic-write.js";
import type { AuthStorage } from "../auth-storage.js";
import type { McpServerConfig } from "../settings-manager.js";
import { environmentFor } from "./environment.js";

export const MCP_CHECKS_FILE = "mcp-checks.json";
/** How often a server that has not changed is asked again. */
export const MCP_RECHECK_MS = 15 * 60 * 1000;
const PROBE_TIMEOUT_MS = 10_000;
const PROTOCOL_VERSION = "2025-06-18";
const MAX_PAGES = 20;
const MAX_MESSAGE = 200;

export type McpCheckStatus = "connected" | "needs_signin" | "failed";

/** The latest real check of one server. Holds no secret: the fingerprint is a truncated hash. */
export interface McpCheck {
	status: McpCheckStatus;
	at: string;
	tools?: number;
	message?: string;
	fingerprint: string;
}

/** What a check of one server needs: where it is and how a session would sign its requests. */
export interface McpTarget {
	name: string;
	url: string;
	auth: "oauth" | "bearer" | "none";
	bearerTokenEnvVar?: string;
	headers?: Record<string, string>;
	/** A user-declared server's OAuth token must have been issued for this exact address; a built-in's need not. */
	bindToUrl: boolean;
}

/** The part of an address after its origin, when there is more than "/". */
function pathAndQuery(url: string): string {
	try {
		const parsed = new URL(url);
		const rest = `${parsed.pathname}${parsed.search}`;
		return rest.length > 1 ? rest : "";
	} catch {
		return "";
	}
}

export function mcpChecksPath(agentDir: string): string {
	return join(agentDir, MCP_CHECKS_FILE);
}

export function readMcpChecks(agentDir: string): Record<string, McpCheck> {
	try {
		const path = mcpChecksPath(agentDir);
		if (!existsSync(path)) return {};
		const parsed = JSON.parse(readFileSync(path, "utf8")) as { servers?: unknown };
		const servers = parsed?.servers;
		if (!servers || typeof servers !== "object") return {};
		const checks: Record<string, McpCheck> = {};
		for (const [name, value] of Object.entries(servers as Record<string, unknown>)) {
			const check = value as Partial<McpCheck> | null;
			if (!check || typeof check !== "object") continue;
			if (check.status !== "connected" && check.status !== "needs_signin" && check.status !== "failed") continue;
			if (typeof check.at !== "string" || typeof check.fingerprint !== "string") continue;
			checks[name] = {
				status: check.status,
				at: check.at,
				fingerprint: check.fingerprint,
				...(typeof check.tools === "number" && Number.isInteger(check.tools) && check.tools >= 0
					? { tools: check.tools }
					: {}),
				...(typeof check.message === "string" ? { message: check.message } : {}),
			};
		}
		return checks;
	} catch {
		return {};
	}
}

function writeMcpChecks(agentDir: string, checks: Record<string, McpCheck>): void {
	try {
		mkdirSync(agentDir, { recursive: true });
		writeFileAtomicSync(mcpChecksPath(agentDir), `${JSON.stringify({ version: 1, servers: checks }, null, "\t")}\n`);
	} catch {
		// A check that could not be kept is made again at the next sync.
	}
}

export function recordMcpCheck(agentDir: string, name: string, check: McpCheck): void {
	writeMcpChecks(agentDir, { ...readMcpChecks(agentDir), [name]: check });
}

export function forgetMcpCheck(agentDir: string, name: string): void {
	const checks = readMcpChecks(agentDir);
	if (!(name in checks)) return;
	delete checks[name];
	writeMcpChecks(agentDir, checks);
}

/** The target a user-declared http server, or a built-in integration, is checked as. */
export function mcpTargetOf(name: string, config: McpServerConfig | undefined): McpTarget | undefined {
	if (!config) {
		const entry = getCatalogEntry(name);
		return entry ? { name, url: entry.url, auth: "oauth", bindToUrl: false } : undefined;
	}
	if (config.type !== "http") return undefined;
	return {
		name,
		url: config.url,
		auth: config.oauth === true ? "oauth" : config.bearerTokenEnvVar ? "bearer" : "none",
		...(config.bearerTokenEnvVar ? { bearerTokenEnvVar: config.bearerTokenEnvVar } : {}),
		...(config.headers ? { headers: config.headers } : {}),
		bindToUrl: true,
	};
}

interface Credential {
	token?: string;
	/** What identifies the credential for the fingerprint: a hash, never the secret. */
	identity: string;
	/** Why there is none, when there is none. */
	missing?: { status: McpCheckStatus; message: string };
}

function hash(value: string): string {
	return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

/** The token a session would send to `target`, read the way the kernel reads it. */
export async function mcpCredential(
	target: McpTarget,
	deps: { agentDir: string; authStorage: AuthStorage; env?: NodeJS.ProcessEnv },
): Promise<Credential> {
	if (target.auth === "none") return { identity: "none" };
	if (target.auth === "bearer") {
		const name = target.bearerTokenEnvVar ?? "";
		const value = (environmentFor(deps.agentDir, undefined)[name] ?? (deps.env ?? process.env)[name] ?? "").trim();
		return value
			? { token: value, identity: `bearer:${name}:${hash(value)}` }
			: {
					identity: `bearer:${name}:none`,
					missing: { status: "failed", message: `No token: ${name} is not set on this machine.` },
				};
	}
	const provider = `mcp:${target.name}`;
	const stored = deps.authStorage.get(provider) as { endpoint?: unknown; refresh?: unknown } | undefined;
	const signIn = { status: "needs_signin" as const, message: "Not signed in on this machine." };
	if (!stored) return { identity: "oauth:none", missing: signIn };
	if (target.bindToUrl && stored.endpoint !== target.url) {
		return {
			identity: "oauth:unbound",
			missing: { status: "needs_signin", message: "Its address changed since the sign-in. Sign in again." },
		};
	}
	const token = await deps.authStorage.getApiKey(provider).catch(() => undefined);
	if (!token) {
		return {
			identity: "oauth:expired",
			missing: { status: "needs_signin", message: "The sign-in expired and could not be renewed. Sign in again." },
		};
	}
	const anchor = typeof stored.refresh === "string" && stored.refresh ? stored.refresh : token;
	return { token, identity: `oauth:${hash(anchor)}` };
}

export function mcpFingerprint(target: McpTarget, credential: Credential): string {
	return hash(JSON.stringify([target.url, target.auth, target.bearerTokenEnvVar ?? "", credential.identity]));
}

function oneLine(text: string, secrets: readonly string[]): string {
	const line = scrubSecrets(text, [...secrets])
		.replace(/[\u0000-\u001f\u007f-\u009f]+/gu, " ")
		.replace(/\s+/gu, " ")
		.trim();
	return line.length <= MAX_MESSAGE ? line : `${line.slice(0, MAX_MESSAGE - 1)}…`;
}

class ProbeRefusal extends Error {
	constructor(
		message: string,
		readonly status: McpCheckStatus,
	) {
		super(message);
	}
}

/** One JSON-RPC message from a response that is JSON, or the first matching one from an event stream. */
async function rpcResult(response: Response, id: number): Promise<Record<string, unknown>> {
	const type = (response.headers.get("content-type") ?? "").toLowerCase();
	const text = await response.text();
	const messages: unknown[] = [];
	if (type.includes("text/event-stream")) {
		for (const event of text.split(/\r?\n\r?\n/u)) {
			const data = event
				.split(/\r?\n/u)
				.filter((line) => line.startsWith("data:"))
				.map((line) => line.slice(5).trimStart())
				.join("\n");
			if (!data) continue;
			try {
				messages.push(JSON.parse(data));
			} catch {
				// Not a message; keep reading.
			}
		}
	} else {
		try {
			const parsed: unknown = JSON.parse(text);
			messages.push(...(Array.isArray(parsed) ? parsed : [parsed]));
		} catch {
			throw new ProbeRefusal("It answered with something that is not MCP.", "failed");
		}
	}
	for (const message of messages) {
		if (!message || typeof message !== "object") continue;
		const record = message as { id?: unknown; result?: unknown; error?: { message?: unknown } };
		if (record.id !== id) continue;
		if (record.error) {
			const said = typeof record.error.message === "string" ? record.error.message : "an error";
			throw new ProbeRefusal(`It refused: ${said}.`, "failed");
		}
		if (record.result && typeof record.result === "object") return record.result as Record<string, unknown>;
	}
	throw new ProbeRefusal("It did not answer the request.", "failed");
}

/**
 * Asks `target` for `initialize` and `tools/list` with `token`. Resolves the number of tools, or throws a ProbeRefusal
 * whose message is plain words and holds no secret.
 */
async function probe(
	target: McpTarget,
	token: string | undefined,
	fetchImpl: typeof globalThis.fetch,
	signal: AbortSignal,
): Promise<number> {
	const base: Record<string, string> = {
		...(target.headers ?? {}),
		"content-type": "application/json",
		accept: "application/json, text/event-stream",
		...(token ? { authorization: `Bearer ${token}` } : {}),
	};
	let session: string | undefined;
	let version = PROTOCOL_VERSION;
	let nextId = 1;
	const send = async (body: Record<string, unknown>): Promise<Response> => {
		const response = await fetchImpl(target.url, {
			method: "POST",
			headers: {
				...base,
				...(session ? { "mcp-session-id": session } : {}),
				...(nextId > 1 ? { "mcp-protocol-version": version } : {}),
			},
			body: JSON.stringify({ jsonrpc: "2.0", ...body }),
			signal,
			redirect: "error",
		});
		if (response.status === 401 || response.status === 403) {
			await response.body?.cancel().catch(() => undefined);
			throw new ProbeRefusal(
				target.auth === "oauth"
					? `It did not accept the sign-in (${response.status}). Sign in again.`
					: target.auth === "bearer"
						? `It did not accept the token (${response.status}).`
						: `It asks for a sign-in or a token (${response.status}).`,
				target.auth === "bearer" ? "failed" : "needs_signin",
			);
		}
		if (!response.ok && response.status !== 202) {
			await response.body?.cancel().catch(() => undefined);
			throw new ProbeRefusal(`It answered ${response.status}.`, "failed");
		}
		return response;
	};
	try {
		const initId = nextId++;
		const initialized = await send({
			id: initId,
			method: "initialize",
			params: {
				protocolVersion: PROTOCOL_VERSION,
				capabilities: {},
				clientInfo: { name: "relay", version: VERSION },
			},
		});
		session = initialized.headers.get("mcp-session-id") ?? undefined;
		const init = await rpcResult(initialized, initId);
		if (typeof init.protocolVersion === "string") version = init.protocolVersion;
		const note = await send({ method: "notifications/initialized" });
		await note.body?.cancel().catch(() => undefined);
		let tools = 0;
		let cursor: string | undefined;
		for (let page = 0; page < MAX_PAGES; page++) {
			const listId = nextId++;
			const listed = await rpcResult(
				await send({ id: listId, method: "tools/list", ...(cursor ? { params: { cursor } } : {}) }),
				listId,
			);
			if (!Array.isArray(listed.tools)) throw new ProbeRefusal("It did not list its tools.", "failed");
			tools += listed.tools.length;
			cursor = typeof listed.nextCursor === "string" && listed.nextCursor ? listed.nextCursor : undefined;
			if (!cursor) break;
		}
		return tools;
	} finally {
		if (session) {
			// Politeness: end the session the probe opened. Its answer changes nothing.
			void fetchImpl(target.url, {
				method: "DELETE",
				headers: { ...base, "mcp-session-id": session },
				signal: AbortSignal.timeout(2_000),
			})
				.then((response) => response.body?.cancel())
				.catch(() => undefined);
		}
	}
}

export interface McpCheckDeps {
	agentDir: string;
	authStorage: AuthStorage;
	fetch?: typeof globalThis.fetch;
	env?: NodeJS.ProcessEnv;
	now?: () => number;
	timeoutMs?: number;
}

/** Checks one server now, keeps the result, and returns it. Never throws. */
export async function checkMcpServer(target: McpTarget, deps: McpCheckDeps): Promise<McpCheck> {
	const now = deps.now ?? Date.now;
	const credential = await mcpCredential(target, deps).catch(
		(): Credential => ({
			identity: "error",
			missing: { status: "failed", message: "Its credential could not be read on this machine." },
		}),
	);
	const fingerprint = mcpFingerprint(target, credential);
	let check: McpCheck;
	if (credential.missing) {
		check = {
			status: credential.missing.status,
			at: new Date(now()).toISOString(),
			message: credential.missing.message,
			fingerprint,
		};
	} else {
		const signal = AbortSignal.timeout(deps.timeoutMs ?? PROBE_TIMEOUT_MS);
		// The address too: its path or query can hold a secret, and a message never repeats it.
		const secrets = [
			credential.token ?? "",
			...Object.values(target.headers ?? {}),
			target.url,
			pathAndQuery(target.url),
		].filter(Boolean);
		try {
			const tools = await probe(target, credential.token, deps.fetch ?? globalThis.fetch.bind(globalThis), signal);
			check = { status: "connected", at: new Date(now()).toISOString(), tools, fingerprint };
		} catch (error) {
			const message =
				error instanceof ProbeRefusal
					? error.message
					: signal.aborted
						? `It did not answer within ${Math.round((deps.timeoutMs ?? PROBE_TIMEOUT_MS) / 1000)} s.`
						: `It could not be reached: ${(error as { cause?: { message?: string } }).cause?.message ?? (error instanceof Error ? error.message : String(error))}`;
			check = {
				status: error instanceof ProbeRefusal ? error.status : "failed",
				at: new Date(now()).toISOString(),
				message: oneLine(message, secrets),
				fingerprint,
			};
		}
	}
	recordMcpCheck(deps.agentDir, target.name, check);
	return check;
}

/** Whether `target`'s kept check is missing, stale for its current credential, or older than the recheck interval. */
export async function mcpCheckDue(
	target: McpTarget,
	kept: McpCheck | undefined,
	deps: McpCheckDeps,
): Promise<{ due: boolean; fingerprint: string }> {
	const credential = await mcpCredential(target, deps).catch((): Credential => ({ identity: "error" }));
	const fingerprint = mcpFingerprint(target, credential);
	const now = (deps.now ?? Date.now)();
	const due = !kept || kept.fingerprint !== fingerprint || now - Date.parse(kept.at) >= MCP_RECHECK_MS;
	return { due, fingerprint };
}

// ---------------------------------------------------------------------------
// Working out how a server signs in (auth "auto")
// ---------------------------------------------------------------------------

/** What a server new to this machine needs, as `initialize` without credentials and its OAuth metadata say. */
export type McpAuthDetection =
	| { kind: "none"; tools: number; usedUrl?: string }
	| { kind: "oauth"; usedUrl?: string }
	| { kind: "token"; usedUrl?: string }
	| { kind: "unreachable"; reason: string }
	| { kind: "not_mcp"; reason: string }
	/** The address is the older SSE kind, and the server offers no current one beside it. */
	| { kind: "sse_only"; host: string };

export interface McpAuthDetectionDeps {
	fetch?: typeof globalThis.fetch;
	/** Whether the server's OAuth sign-in can run (`mcpOAuthAvailable`); tests stand in for it. */
	oauthAvailable?: (url: string) => Promise<boolean>;
	timeoutMs?: number;
}

/**
 * HOW A SERVER SIGNS IN, WORKED OUT RATHER THAN ASKED. The person gives a name and an address; this asks the server
 * `initialize` and `tools/list` with no credential at all:
 * - it answers: it needs nothing (`none`), and the tools are counted;
 * - it says 401 or 403: when its OAuth metadata is found and it lets a client register itself, the sign-in Relay already
 *   runs will work (`oauth`); otherwise it wants a token the person has to supply (`token`);
 * - it cannot be reached, or answers as something other than MCP: said in plain words, without the address's path or
 *   query, where a secret may be.
 * Nothing is saved or sent here beyond those requests.
 */
export async function detectMcpAuth(url: string, deps: McpAuthDetectionDeps = {}): Promise<McpAuthDetection> {
	// AN OLDER SSE ADDRESS (`…/sse`) IS NOT ONE RELAY USES: the same server's current address (`…/mcp`) is asked
	// instead, and used when it answers as MCP (`usedUrl`, which a reply names by its origin only).
	const current = currentMcpAddresses(url);
	if (current.length === 0) return detectAt(url, deps);
	for (const candidate of current) {
		const found = await detectAt(candidate, deps);
		if (found.kind === "none" || found.kind === "oauth" || found.kind === "token")
			return { ...found, usedUrl: candidate };
	}
	return { kind: "sse_only", host: new URL(url).host };
}

/**
 * The current addresses to try for an older SSE address: its path with the final `/sse` as `/mcp`, then the origin's
 * `/mcp`, each with the address's query (which may carry its key). None for an address that is not an SSE one.
 */
export function currentMcpAddresses(url: string): string[] {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return [];
	}
	if (!/\/sse\/?$/iu.test(parsed.pathname)) return [];
	const replaced = `${parsed.origin}${parsed.pathname.replace(/\/sse\/?$/iu, "/mcp")}${parsed.search}`;
	const root = `${parsed.origin}/mcp${parsed.search}`;
	return replaced === root ? [root] : [replaced, root];
}

/** A current address as a person is shown it: its origin, and `/mcp`; any other path and the query left out. */
export function shownMcpAddress(url: string): string {
	const parsed = new URL(url);
	return `${parsed.origin}${parsed.pathname === "/mcp" ? "/mcp" : "/…/mcp"}`;
}

/** What is said when an older SSE address was swapped for the current one. */
export function sseAddressNote(usedUrl: string): string {
	return `Using ${shownMcpAddress(usedUrl)}: …/sse is the older kind of MCP address, which Relay does not use.`;
}

/** What is said when only the older SSE kind is offered. */
export function sseOnlyRefusal(host: string): string {
	return `${host} only offers the older SSE kind of MCP address, which Relay does not support yet.`;
}

async function detectAt(url: string, deps: McpAuthDetectionDeps): Promise<McpAuthDetection> {
	const timeoutMs = deps.timeoutMs ?? PROBE_TIMEOUT_MS;
	const signal = AbortSignal.timeout(timeoutMs);
	const hidden = [url, pathAndQuery(url)].filter(Boolean);
	const target: McpTarget = { name: "new", url, auth: "none", bindToUrl: true };
	try {
		const tools = await probe(target, undefined, deps.fetch ?? globalThis.fetch.bind(globalThis), signal);
		return { kind: "none", tools };
	} catch (error) {
		if (error instanceof ProbeRefusal) {
			if (error.status === "needs_signin") {
				const available = await (deps.oauthAvailable ?? mcpOAuthAvailable)(url).catch(() => false);
				return { kind: available ? "oauth" : "token" };
			}
			return { kind: "not_mcp", reason: plainReason(error.message, hidden) };
		}
		if (signal.aborted)
			return { kind: "unreachable", reason: `it did not answer within ${Math.round(timeoutMs / 1000)} s` };
		const cause = (error as { cause?: { message?: string; code?: string } }).cause;
		const said =
			networkWords(cause?.code) ?? cause?.message ?? (error instanceof Error ? error.message : String(error));
		return { kind: "unreachable", reason: plainReason(said, hidden) };
	}
}

/** A network error's code in words a person reads, or undefined for one without a plain meaning. */
function networkWords(code: string | undefined): string | undefined {
	switch (code) {
		case "ECONNREFUSED":
			return "nothing is listening there";
		case "ENOTFOUND":
		case "EAI_AGAIN":
			return "no such host";
		case "ECONNRESET":
		case "UND_ERR_SOCKET":
			return "the connection was dropped";
		case "ETIMEDOUT":
		case "UND_ERR_CONNECT_TIMEOUT":
			return "it did not answer";
		case "CERT_HAS_EXPIRED":
		case "DEPTH_ZERO_SELF_SIGNED_CERT":
		case "SELF_SIGNED_CERT_IN_CHAIN":
		case "UNABLE_TO_VERIFY_LEAF_SIGNATURE":
		case "ERR_TLS_CERT_ALTNAME_INVALID":
			return "its certificate is not one this machine trusts";
		default:
			return undefined;
	}
}

/** A reason as the middle of a sentence: one line, no address, no closing full stop, starting in lower case. */
function plainReason(text: string, hidden: readonly string[]): string {
	const line = oneLine(text, hidden).replace(/\.$/u, "");
	return line ? `${line.charAt(0).toLowerCase()}${line.slice(1)}` : "it gave no reason";
}
