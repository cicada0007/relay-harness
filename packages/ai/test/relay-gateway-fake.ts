/**
 * A fake Relay models gateway for tests (D-117): a local HTTP server that answers `POST /api/models/model/<slug>/
 * converse-stream` the way Bedrock's Converse stream does (AWS event-stream frames), or with the gateway's JSON errors,
 * and `GET /api/models` with a roster. It records every request it was sent. No model, no network beyond 127.0.0.1.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { crc32 } from "node:zlib";

export interface FakeRequest {
	method: string;
	path: string;
	headers: Record<string, string>;
	body: unknown;
	/** The slug in `/model/<slug>/converse-stream`, when it was one. */
	slug?: string;
}

export type FakeAnswer =
	| { kind: "text"; text: string; input?: number; output?: number }
	/** Added for D-118's tests: a reply that calls one tool, so a session does work a test can see. */
	| { kind: "tool"; name: string; args: Record<string, unknown>; input?: number; output?: number }
	/** `headers`: what the real gateway adds to a refusal (`x-amzn-errortype: <code>`, gateway.ts `refuse`). */
	| { kind: "error"; status: number; body: unknown; headers?: Record<string, string> };

export interface FakeGateway {
	/** `http://127.0.0.1:<port>/api/models`. */
	base: string;
	requests: FakeRequest[];
	/** What a converse call to this slug answers; a function of the call's index for this slug. Default: text "ok". */
	answer: (slug: string, nth: number) => FakeAnswer;
	/** The roster `GET /api/models` answers with, or an error. */
	roster: { status: number; body: unknown };
	close(): Promise<void>;
}

export async function startFakeGateway(): Promise<FakeGateway> {
	const counts = new Map<string, number>();
	const gateway: FakeGateway = {
		base: "",
		requests: [],
		answer: () => ({ kind: "text", text: "ok" }),
		roster: { status: 200, body: { models: [] } },
		close: async () => {},
	};
	const server: Server = createServer((request: IncomingMessage, response: ServerResponse) => {
		const chunks: Buffer[] = [];
		request.on("data", (chunk: Buffer) => chunks.push(chunk));
		request.on("end", () => {
			const text = Buffer.concat(chunks).toString("utf8");
			let body: unknown;
			try {
				body = text ? JSON.parse(text) : undefined;
			} catch {
				body = text;
			}
			const path = (request.url ?? "").split("?")[0] ?? "";
			const match = /\/model\/([^/]+)\/converse-stream$/u.exec(path);
			const slug = match ? decodeURIComponent(match[1] ?? "") : undefined;
			const headers: Record<string, string> = {};
			for (const [name, value] of Object.entries(request.headers)) {
				if (typeof value === "string") headers[name] = value;
			}
			gateway.requests.push({ method: request.method ?? "", path, headers, body, ...(slug ? { slug } : {}) });
			if (request.method === "GET") {
				response.writeHead(gateway.roster.status, { "content-type": "application/json" });
				response.end(JSON.stringify(gateway.roster.body));
				return;
			}
			if (!slug) {
				response.writeHead(404, { "content-type": "application/json" });
				response.end(JSON.stringify({ error: "not_found" }));
				return;
			}
			const nth = counts.get(slug) ?? 0;
			counts.set(slug, nth + 1);
			const answer = gateway.answer(slug, nth);
			if (answer.kind === "error") {
				response.writeHead(answer.status, { "content-type": "application/json", ...answer.headers });
				response.end(JSON.stringify(answer.body));
				return;
			}
			response.writeHead(200, { "content-type": "application/vnd.amazon.eventstream" });
			const frames =
				answer.kind === "tool"
					? toolFrames(answer.name, answer.args, answer.input ?? 1000, answer.output ?? 100, `tool-${slug}-${nth}`)
					: converseFrames(answer.text, answer.input ?? 1000, answer.output ?? 100);
			for (const frame of frames) {
				response.write(frame);
			}
			response.end();
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const port = (server.address() as AddressInfo).port;
	gateway.base = `http://127.0.0.1:${port}/api/models`;
	gateway.close = () => new Promise<void>((resolve) => server.close(() => resolve()));
	return gateway;
}

/** A Converse stream's frames for one text reply. */
export function converseFrames(text: string, input: number, output: number): Buffer[] {
	return [
		frame("messageStart", { role: "assistant" }),
		frame("contentBlockDelta", { contentBlockIndex: 0, delta: { text } }),
		frame("contentBlockStop", { contentBlockIndex: 0 }),
		frame("messageStop", { stopReason: "end_turn" }),
		frame("metadata", {
			usage: { inputTokens: input, outputTokens: output, totalTokens: input + output },
			metrics: { latencyMs: 1 },
		}),
	];
}

/** A Converse stream's frames for one reply that calls one tool. */
export function toolFrames(
	name: string,
	args: Record<string, unknown>,
	input: number,
	output: number,
	id: string,
): Buffer[] {
	return [
		frame("messageStart", { role: "assistant" }),
		frame("contentBlockStart", { contentBlockIndex: 0, start: { toolUse: { toolUseId: id, name } } }),
		frame("contentBlockDelta", { contentBlockIndex: 0, delta: { toolUse: { input: JSON.stringify(args) } } }),
		frame("contentBlockStop", { contentBlockIndex: 0 }),
		frame("messageStop", { stopReason: "tool_use" }),
		frame("metadata", {
			usage: { inputTokens: input, outputTokens: output, totalTokens: input + output },
			metrics: { latencyMs: 1 },
		}),
	];
}

/** One AWS event-stream message: prelude, headers, JSON payload, CRCs. */
function frame(eventType: string, payload: unknown): Buffer {
	const headers = Buffer.concat([
		header(":event-type", eventType),
		header(":content-type", "application/json"),
		header(":message-type", "event"),
	]);
	const body = Buffer.from(JSON.stringify(payload), "utf8");
	const total = 12 + headers.length + body.length + 4;
	const prelude = Buffer.alloc(8);
	prelude.writeUInt32BE(total, 0);
	prelude.writeUInt32BE(headers.length, 4);
	const preludeCrc = Buffer.alloc(4);
	preludeCrc.writeUInt32BE(crc32(prelude) >>> 0, 0);
	const withoutCrc = Buffer.concat([prelude, preludeCrc, headers, body]);
	const messageCrc = Buffer.alloc(4);
	messageCrc.writeUInt32BE(crc32(withoutCrc) >>> 0, 0);
	return Buffer.concat([withoutCrc, messageCrc]);
}

function header(name: string, value: string): Buffer {
	const nameBytes = Buffer.from(name, "utf8");
	const valueBytes = Buffer.from(value, "utf8");
	const out = Buffer.alloc(1 + nameBytes.length + 1 + 2 + valueBytes.length);
	let at = 0;
	out.writeUInt8(nameBytes.length, at);
	at += 1;
	nameBytes.copy(out, at);
	at += nameBytes.length;
	out.writeUInt8(7, at);
	at += 1;
	out.writeUInt16BE(valueBytes.length, at);
	at += 2;
	valueBytes.copy(out, at);
	return out;
}
