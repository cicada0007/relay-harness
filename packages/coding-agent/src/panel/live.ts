/**
 * The panel's server-sent event streams (D-54, DASH-03).
 *
 * - `/api/stream` says only that something on disk changed (`change`), for the pages that read again when it does.
 * - A run's stream, `/api/queues/<owner>/<name>/runs/<id>/stream`, pushes the records appended to its log
 *   (`records`), so the run page adds them without asking again.
 * - A queue's stream, `/api/queues/<owner>/<name>/stream`, pushes the queue's view (`queue`) and its commands
 *   (`control`) when they change, so the queue page shows them without asking again.
 *
 * Each message is what the matching GET would answer at that moment, never more. A page's stream starts with the page's
 * state as it stands, which also brings a page that reconnected up to date. The page streams carry the `change` ping
 * too, so a page holds one connection: a browser opens only six to one host.
 *
 * Every stream polls once a second, a stat of each log (D-54), and builds a page's message only when that changed, or
 * every 15 seconds for what time alone changes (a run whose process died without a last word). A comment every 15
 * seconds keeps the connection open, and closing the page ends the stream.
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import type { PanelRunTail } from "./api-types.js";
import { HttpError } from "./http.js";
import { controlView } from "./routes.js";
import type { PanelState } from "./state.js";

const STREAM_POLL_MS = 1000;
const STREAM_KEEPALIVE_MS = 15_000;
/** How often a page's stream builds its message even when nothing on disk changed. */
const STREAM_REFRESH_MS = 15_000;

/** A stream, as its path names it. */
export type StreamRoute =
	| { kind: "changes" }
	| { kind: "queue"; key: string }
	| { kind: "run"; key: string; runId: string };

/** Sends one message: an event name, its data already as JSON, and the id a reconnect resumes from. */
type Send = (event: string, json: string, id?: string) => void;

/** What a page's own stream sends besides the `change` ping. */
type Push = (send: Send) => Promise<void>;

export interface LiveStreamContext {
	request: IncomingMessage;
	response: ServerResponse;
	url: URL;
	state: PanelState;
	/** The open streams, so the server can end them when it closes. */
	streams: Set<ServerResponse>;
}

/** The stream a GET path names, or undefined when it names none. */
export function streamRoute(pathname: string): StreamRoute | undefined {
	if (pathname === "/api/stream") return { kind: "changes" };
	const parts = pathname.split("/").filter(Boolean);
	if (parts[0] !== "api" || parts[1] !== "queues" || parts.at(-1) !== "stream") return undefined;
	let decoded: string[];
	try {
		decoded = parts.slice(2, -1).map(decodeURIComponent);
	} catch {
		return undefined;
	}
	const [owner, name, section, runId] = decoded;
	if (decoded.length === 2) return { kind: "queue", key: `${owner}/${name}` };
	if (decoded.length === 4 && section === "runs" && runId) return { kind: "run", key: `${owner}/${name}`, runId };
	return undefined;
}

/**
 * Opens the stream a route names. A queue or run this home does not hold is a 404 before anything streams, as its GET
 * would be. The caller has already checked the session, as for every other route.
 */
export async function openLiveStream(route: StreamRoute, context: LiveStreamContext): Promise<void> {
	const { state } = context;
	if (route.kind === "changes") {
		openStream(context);
		return;
	}
	const dir = state.queueDir(route.key);
	if (!dir || !(await state.readQueueFile(route.key))) throw new HttpError(404, "No such queue on this machine.");
	if (route.kind === "queue") {
		openStream(context, queuePush(state, route.key, dir));
		return;
	}
	const log = await state.runLog(route.key, route.runId);
	if (!log || log.events.length === 0) throw new HttpError(404, "No such run.");
	openStream(context, runPush(state, route.key, route.runId, resumeFrom(context)));
}

/** Where a run's stream starts: after `next` records of the log as it stood at `generation`, when that is known. */
interface Resume {
	next: number;
	generation?: number;
}

/**
 * The record a run's stream starts after: the last id the browser saw when it reconnects, or else the `from` the page
 * asked for, which is the `next` of the answer it already has. An id is `<generation>.<count>`, so a browser that
 * reconnects after its log was read again from the start gets it whole rather than records at old indexes.
 */
export function resumeFrom({ request, url }: Pick<LiveStreamContext, "request" | "url">): Resume {
	const lastEventId = request.headers["last-event-id"];
	const resumed = typeof lastEventId === "string" ? /^(\d+)\.(\d+)$/.exec(lastEventId) : null;
	if (resumed) return { generation: Number(resumed[1]), next: Number(resumed[2]) };
	const from = Number.parseInt(url.searchParams.get("from") ?? "0", 10);
	return { next: Number.isInteger(from) && from > 0 ? from : 0 };
}

/** Pushes the records appended to a run's log, with its summary and state when they change. */
function runPush(state: PanelState, key: string, runId: string, resume: Resume): Push {
	let next = resume.next;
	let generation = resume.generation;
	let reportSent = false;
	let shown = "";
	return async (send) => {
		const log = await state.runLog(key, runId);
		if (!log) return;
		// A log read again from the start (truncated or replaced) has new indexes, so the page gets it whole.
		const start = (generation !== undefined && log.generation !== generation) || next > log.events.length ? 0 : next;
		generation = log.generation;
		const detail = await state.runDetailOf(key, runId, log, start, { report: !reportSent });
		if (!detail) return;
		// DASH-10: the controls change with the queue and its channel, not the log, so they are part of what is compared.
		const header = JSON.stringify([
			detail.run,
			detail.state,
			detail.attached ?? false,
			detail.queueName,
			detail.controls,
		]);
		if (start === next && detail.events.length === 0 && header === shown && !detail.reportHtml) return;
		shown = header;
		next = detail.next;
		if (detail.reportHtml) reportSent = true;
		const tail: PanelRunTail = { ...detail, from: start };
		send("records", JSON.stringify(tail), `${log.generation}.${detail.next}`);
	};
}

/** Pushes a queue's view and its commands, each when it changed. */
function queuePush(state: PanelState, key: string, dir: string): Push {
	let lastQueue = "";
	let lastControl = "";
	return async (send) => {
		const detail = await state.queueDetail(key);
		const queue = detail ? JSON.stringify(detail) : "";
		if (queue && queue !== lastQueue) {
			lastQueue = queue;
			send("queue", queue);
		}
		const control = JSON.stringify(await controlView({ state }, key, dir));
		if (control !== lastControl) {
			lastControl = control;
			send("control", control);
		}
	};
}

function openStream(context: LiveStreamContext, push?: Push): void {
	const { request, response, state, streams } = context;
	response.writeHead(200, {
		"content-type": "text/event-stream; charset=utf-8",
		"cache-control": "no-store",
		connection: "keep-alive",
	});
	response.write("retry: 2000\n\n");
	streams.add(response);
	let closed = false;
	const open = () => !closed && !response.writableEnded && !response.destroyed;
	const send: Send = (event, json, id) => {
		if (open()) response.write(`${id === undefined ? "" : `id: ${id}\n`}event: ${event}\ndata: ${json}\n\n`);
	};
	let fingerprint = "";
	let pushedAt = 0;
	let polling = false;
	const poll = async () => {
		// A page that is not reading what it was sent gets nothing more until it has: nothing piles up in memory, and
		// what it missed arrives in the next message, since each is built from the log as it stands.
		if (response.writableNeedDrain) return;
		const now = await state.fingerprint();
		const changed = now !== fingerprint;
		if (changed) {
			fingerprint = now;
			send("change", JSON.stringify(Date.now()));
		}
		if (push && (changed || Date.now() - pushedAt >= STREAM_REFRESH_MS)) {
			pushedAt = Date.now();
			await push(send);
		}
	};
	const timer = setInterval(() => {
		if (polling || !open()) return;
		polling = true;
		void poll()
			.catch(() => {})
			.finally(() => {
				polling = false;
			});
	}, STREAM_POLL_MS);
	const keepalive = setInterval(() => {
		if (open()) response.write(": keepalive\n\n");
	}, STREAM_KEEPALIVE_MS);
	const close = () => {
		closed = true;
		clearInterval(timer);
		clearInterval(keepalive);
		streams.delete(response);
	};
	request.on("close", close);
	response.on("close", close);
}
