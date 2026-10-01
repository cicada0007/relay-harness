import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { buildApiMessage, buildStreamEvents, encodeSse, type ScriptedReply } from "./frames.js";

/**
 * A loopback stand-in for the Anthropic Messages API. The real Claude Code
 * binary runs against it with ANTHROPIC_BASE_URL=<url> and a fake key, so no
 * request leaves the machine and nothing is billed.
 *
 * It answers what CLI 2.1.286 calls on this path (see docs/claude-plan-spike.md):
 * `HEAD /api/hello` (connectivity probe) and `POST /v1/messages?beta=true`.
 * Every request is recorded with its headers and parsed body.
 */

export interface CapturedRequest {
	method: string;
	/** Path without the query string. */
	path: string;
	url: string;
	headers: Record<string, string>;
	/** Parsed JSON when the body is JSON, else the raw text ("" for no body). */
	body: unknown;
	receivedAt: number;
}

export interface MockErrorReply {
	error: { status: number; type: string; message: string; headers?: Record<string, string> };
}

/** Holds the stream open after `message_stop`'s predecessor until `release` resolves (for ordering tests). */
export interface MockHeldReply {
	reply: ScriptedReply;
	holdBeforeStop: Promise<void>;
}

export type MockResponse = ScriptedReply | MockErrorReply | MockHeldReply;

export type MockResponder = (request: CapturedRequest) => MockResponse | Promise<MockResponse>;

export interface MockMessagesServerOptions {
	/** Replies served in order to POST /v1/messages; used when no responder is set. */
	replies?: MockResponse[];
	responder?: MockResponder;
	/** Extra routes keyed by "METHOD /path"; they take precedence over the built-in ones. */
	routes?: Record<string, (request: CapturedRequest, res: ServerResponse) => void>;
}

export interface MockMessagesServer {
	readonly url: string;
	readonly port: number;
	readonly requests: CapturedRequest[];
	/** Only the POST /v1/messages requests. */
	messageRequests(): CapturedRequest[];
	enqueue(...replies: MockResponse[]): void;
	/** Drop every reply still queued. */
	clearQueue(): void;
	setResponder(responder: MockResponder | undefined): void;
	/** Requests to paths the mock does not know. */
	unknownRequests(): CapturedRequest[];
	close(): Promise<void>;
}

function isError(response: MockResponse): response is MockErrorReply {
	return "error" in response;
}

function isHeld(response: MockResponse): response is MockHeldReply {
	return "holdBeforeStop" in response;
}

function flattenHeaders(req: IncomingMessage): Record<string, string> {
	const out: Record<string, string> = {};
	for (const [key, value] of Object.entries(req.headers)) {
		if (value === undefined) continue;
		out[key] = Array.isArray(value) ? value.join(", ") : value;
	}
	return out;
}

function parseBody(text: string): unknown {
	if (!text) return "";
	try {
		return JSON.parse(text);
	} catch {
		return text;
	}
}

const KNOWN = new Set(["HEAD /api/hello", "GET /api/hello", "POST /v1/messages", "POST /v1/messages/count_tokens"]);

export async function startMockMessagesServer(options: MockMessagesServerOptions = {}): Promise<MockMessagesServer> {
	const requests: CapturedRequest[] = [];
	const queue: MockResponse[] = [...(options.replies ?? [])];
	let responder = options.responder;
	const sockets = new Set<Socket>();

	const nextResponse = async (request: CapturedRequest): Promise<MockResponse> => {
		if (responder) return responder(request);
		const next = queue.shift();
		if (next) return next;
		return { error: { status: 500, type: "api_error", message: "mock: no scripted reply left" } };
	};

	const serveMessages = async (request: CapturedRequest, res: ServerResponse) => {
		const body = (request.body ?? {}) as { model?: string; stream?: boolean };
		const model = typeof body.model === "string" ? body.model : "claude-mock";
		const response = await nextResponse(request);
		if (isError(response)) {
			res.writeHead(response.error.status, {
				"content-type": "application/json",
				"request-id": "req_mock_error",
				...response.error.headers,
			});
			res.end(
				JSON.stringify({ type: "error", error: { type: response.error.type, message: response.error.message } }),
			);
			return;
		}
		const reply = isHeld(response) ? response.reply : response;
		if (!body.stream) {
			res.writeHead(200, { "content-type": "application/json", "request-id": "req_mock" });
			res.end(JSON.stringify(buildApiMessage(reply, model)));
			return;
		}
		res.writeHead(200, {
			"content-type": "text/event-stream",
			"cache-control": "no-cache",
			"request-id": "req_mock",
		});
		const events = buildStreamEvents(reply, model);
		const last = events.pop()!;
		res.write(encodeSse(events));
		if (isHeld(response)) await response.holdBeforeStop;
		res.end(encodeSse([last]));
	};

	const server: Server = createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (chunk: Buffer) => chunks.push(chunk));
		req.on("end", () => {
			const url = req.url ?? "/";
			const path = url.split("?")[0];
			const request: CapturedRequest = {
				method: req.method ?? "GET",
				path,
				url,
				headers: flattenHeaders(req),
				body: parseBody(Buffer.concat(chunks).toString("utf8")),
				receivedAt: Date.now(),
			};
			requests.push(request);
			const key = `${request.method} ${path}`;
			const custom = options.routes?.[key];
			if (custom) {
				custom(request, res);
				return;
			}
			if (key === "HEAD /api/hello" || key === "GET /api/hello") {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(request.method === "HEAD" ? undefined : JSON.stringify({ message: "hello" }));
				return;
			}
			if (key === "POST /v1/messages/count_tokens") {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ input_tokens: 1 }));
				return;
			}
			if (key === "POST /v1/messages") {
				serveMessages(request, res).catch((error: unknown) => {
					if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
					res.end(JSON.stringify({ type: "error", error: { type: "api_error", message: String(error) } }));
				});
				return;
			}
			res.writeHead(404, { "content-type": "application/json" });
			res.end(JSON.stringify({ type: "error", error: { type: "not_found_error", message: `mock: ${key}` } }));
		});
	});
	server.on("connection", (socket) => {
		sockets.add(socket);
		socket.on("close", () => sockets.delete(socket));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
	const port = (server.address() as AddressInfo).port;

	return {
		url: `http://127.0.0.1:${port}`,
		port,
		requests,
		messageRequests: () => requests.filter((r) => r.method === "POST" && r.path === "/v1/messages"),
		unknownRequests: () =>
			requests.filter((r) => !KNOWN.has(`${r.method} ${r.path}`) && !options.routes?.[`${r.method} ${r.path}`]),
		enqueue: (...replies) => {
			queue.push(...replies);
		},
		clearQueue: () => {
			queue.length = 0;
		},
		setResponder: (next) => {
			responder = next;
		},
		close: () =>
			new Promise<void>((resolve) => {
				for (const socket of sockets) socket.destroy();
				server.close(() => resolve());
			}),
	};
}
