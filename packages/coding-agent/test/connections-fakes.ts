/**
 * Loopback stand-ins for what connections talk to: an MCP server, a provider's model list, and the browser side of a
 * sealed secret. Nothing here reaches the network.
 */

import {
	createCipheriv,
	createPublicKey,
	diffieHellman,
	generateKeyPairSync,
	hkdfSync,
	randomBytes,
} from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { SEAL_INFO, type SealedSecret, sealAad } from "../src/core/connections/seal.js";

export interface Fake {
	url: string;
	origin: string;
	requests: Array<{ method: string; path: string; headers: IncomingMessage["headers"]; body: string }>;
	close(): Promise<void>;
}

function listen(server: Server, path: string): Promise<Fake & { server: Server }> {
	const requests: Fake["requests"] = [];
	server.prependListener("request", () => undefined);
	return new Promise((resolve) => {
		server.listen(0, "127.0.0.1", () => {
			const { port } = server.address() as AddressInfo;
			const origin = `http://127.0.0.1:${port}`;
			resolve({
				server,
				url: `${origin}${path}`,
				origin,
				requests,
				close: () => new Promise<void>((done) => server.close(() => done())),
			});
		});
	});
}

async function body(request: IncomingMessage): Promise<string> {
	const chunks: Buffer[] = [];
	for await (const chunk of request) chunks.push(chunk as Buffer);
	return Buffer.concat(chunks).toString("utf8");
}

/**
 * An MCP server on streamable HTTP: `initialize`, `notifications/initialized` and `tools/list`, paged two tools at a
 * time, answering JSON or an event stream. With `token`, a request without that bearer token is refused 401.
 */
export async function startFakeMcpServer(
	options: { token?: string; tools?: number; sse?: boolean; path?: string } = {},
): Promise<Fake> {
	const tools = options.tools ?? 3;
	const path = options.path ?? "/mcp?tenant=secret-query-value";
	const requests: Fake["requests"] = [];
	const server = createServer(async (request, response) => {
		const text = await body(request);
		requests.push({ method: request.method ?? "", path: request.url ?? "", headers: request.headers, body: text });
		if (request.method === "DELETE") {
			response.writeHead(200).end();
			return;
		}
		if (options.token && request.headers.authorization !== `Bearer ${options.token}`) {
			response.writeHead(401, { "content-type": "application/json" }).end('{"error":"unauthorized"}');
			return;
		}
		const message = JSON.parse(text) as { id?: number; method: string; params?: { cursor?: string } };
		if (message.method === "notifications/initialized") {
			response.writeHead(202).end();
			return;
		}
		let result: unknown;
		if (message.method === "initialize") {
			result = {
				protocolVersion: "2025-06-18",
				capabilities: { tools: {} },
				serverInfo: { name: "fake", version: "1" },
			};
		} else if (message.method === "tools/list") {
			const start = message.params?.cursor ? Number(message.params.cursor) : 0;
			const page = Array.from({ length: Math.max(0, Math.min(2, tools - start)) }, (_, index) => ({
				name: `tool_${start + index}`,
				inputSchema: { type: "object" },
			}));
			result = { tools: page, ...(start + 2 < tools ? { nextCursor: String(start + 2) } : {}) };
		} else {
			response.writeHead(400).end();
			return;
		}
		const reply = JSON.stringify({ jsonrpc: "2.0", id: message.id, result });
		const headers: Record<string, string> = { "mcp-session-id": "session-1" };
		if (options.sse) {
			response.writeHead(200, { ...headers, "content-type": "text/event-stream" });
			response.end(`event: message\ndata: ${reply}\n\n`);
		} else {
			response.writeHead(200, { ...headers, "content-type": "application/json" });
			response.end(reply);
		}
	});
	const fake = await listen(server, path);
	return { ...fake, requests };
}

/**
 * A provider's model list, answered only for `key`: OpenAI's Bearer header, Anthropic's x-api-key, Google's. A wrong
 * key is refused 401 the way OpenAI refuses one, quoting part of it back ("sk-…abc*****wxyz"). `failure` answers
 * every request with that status and message instead, as a provider in trouble would.
 */
export async function startFakeProvider(
	key: string,
	options: { failure?: { status: number; message: string } } = {},
): Promise<Fake> {
	const requests: Fake["requests"] = [];
	const server = createServer(async (request, response) => {
		requests.push({
			method: request.method ?? "",
			path: request.url ?? "",
			headers: request.headers,
			body: await body(request),
		});
		const given =
			request.headers.authorization?.replace(/^Bearer /u, "") ??
			(request.headers["x-api-key"] as string | undefined) ??
			(request.headers["x-goog-api-key"] as string | undefined);
		if (!request.url?.includes("/models")) {
			response.writeHead(404).end();
			return;
		}
		if (options.failure) {
			response
				.writeHead(options.failure.status, { "content-type": "application/json" })
				.end(JSON.stringify({ error: { message: options.failure.message } }));
			return;
		}
		if (given !== key) {
			const shown = `${(given ?? "").slice(0, 11)}*****${(given ?? "").slice(-4)}`;
			response.writeHead(401, { "content-type": "application/json" }).end(
				JSON.stringify({
					error: {
						message: `Incorrect API key provided: ${shown}. You can find your API key at https://platform.openai.com/account/api-keys.`,
					},
				}),
			);
			return;
		}
		response.writeHead(200, { "content-type": "application/json" }).end('{"data":[{"id":"gpt-test"}]}');
	});
	const fake = await listen(server, "");
	return { ...fake, requests };
}

/** What the browser does (Connections §1), with node:crypto, so a test can seal to a machine's key. */
export function sealFor(publicKey: string, action: string, target: string, secret: string): SealedSecret {
	const { privateKey: ephemeral } = generateKeyPairSync("x25519");
	const epk = Buffer.from(createPublicKey(ephemeral).export({ format: "jwk" }).x as string, "base64url");
	const machine = createPublicKey({ key: { kty: "OKP", crv: "X25519", x: publicKey }, format: "jwk" });
	const shared = diffieHellman({ privateKey: ephemeral, publicKey: machine });
	const key = Buffer.from(
		hkdfSync("sha256", shared, Buffer.concat([epk, Buffer.from(publicKey, "base64url")]), SEAL_INFO, 32),
	);
	const nonce = randomBytes(12);
	const cipher = createCipheriv("aes-256-gcm", key, nonce);
	cipher.setAAD(sealAad(action, target));
	const ct = Buffer.concat([cipher.update(secret, "utf8"), cipher.final(), cipher.getAuthTag()]);
	return { v: 1, epk: epk.toString("base64url"), nonce: nonce.toString("base64url"), ct: ct.toString("base64url") };
}
