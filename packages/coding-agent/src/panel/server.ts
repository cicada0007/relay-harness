/**
 * `relay panel`'s HTTP server (D-54). Loopback only; one link signs a browser in; every write goes through the same
 * engine calls as `relay queue`; the page follows changes over server-sent events.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { QueueStore, type TaskPriority } from "@relay/supervisor";
import { VERSION } from "../config.js";
import { startUnattendedRun, stopQueueRun } from "../core/queue/control.js";
import { signOutOfRelay } from "../core/relay-account/sign-out.js";
import {
	allowedHost,
	cookieValue,
	PANEL_COOKIE,
	type PanelAccess,
	sameOrigin,
	sameSecret,
	sessionCookie,
} from "./access.js";
import { AuditLog } from "./audit.js";
import { CliJobs } from "./cli-jobs.js";
import { PANEL_CLIENT_JS } from "./client-bundle.generated.js";
import { PANEL_CSP, PANEL_CSS, panelPage, signedOutPage } from "./page.js";
import { RepoJobs } from "./repos.js";
import { ProviderSignIns, RelaySignIn, readSetup, type SetupServices, setDefaultModel } from "./setup.js";
import type { PanelState } from "./state.js";

const MAX_BODY_BYTES = 64 * 1024;
const STREAM_POLL_MS = 1000;
const STREAM_KEEPALIVE_MS = 15_000;
const PRIORITIES = new Set<TaskPriority>(["high", "normal", "low"]);

export interface PanelServerOptions {
	access: PanelAccess;
	state: PanelState;
	setup: Omit<SetupServices, "state">;
	auditFile: string;
	/** Tests replace the Relay sign-in and the CLI jobs. */
	relaySignIn?: RelaySignIn;
	cliJobs?: CliJobs;
	log?: (line: string) => void;
}

export interface PanelServer {
	server: Server;
	/** The token in the link that signs a browser in. */
	access: PanelAccess;
	/** Listens on 127.0.0.1 and resolves with the port. */
	listen(port: number): Promise<number>;
	close(): Promise<void>;
}

class HttpError extends Error {
	constructor(
		readonly status: number,
		message: string,
	) {
		super(message);
	}
}

export function createPanelServer(options: PanelServerOptions): PanelServer {
	const { access, state } = options;
	const setup: SetupServices = { ...options.setup, state };
	const audit = new AuditLog(options.auditFile);
	const relaySignIn = options.relaySignIn ?? new RelaySignIn();
	const providerSignIns = new ProviderSignIns(setup.authStorage, () => setup.modelRegistry.refresh());
	const repoJobs = new RepoJobs(state.home);
	const cliJobs = options.cliJobs ?? new CliJobs();
	const streams = new Set<ServerResponse>();
	let port = 0;

	const server = createServer((request, response) => {
		void handle(request, response).catch((error: unknown) => {
			const status = error instanceof HttpError ? error.status : 500;
			const message = error instanceof Error ? error.message : String(error);
			if (status >= 500) options.log?.(`panel: ${request.method} ${request.url}: ${message}`);
			if (!response.headersSent) {
				sendJson(response, status, { error: message });
			} else {
				response.end();
			}
		});
	});

	async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
		const host = request.headers.host;
		if (!allowedHost(host, port)) {
			response.writeHead(421, { "content-type": "text/plain; charset=utf-8" });
			response.end("This panel only answers on its own loopback address.");
			return;
		}
		const url = new URL(request.url ?? "/", `http://${host}`);
		const method = request.method ?? "GET";
		setCommonHeaders(response);

		if (url.pathname === "/login" && method === "GET") {
			if (!sameSecret(url.searchParams.get("token") ?? undefined, access.token)) {
				sendHtml(response, 403, signedOutPage());
				return;
			}
			response.writeHead(303, { "set-cookie": sessionCookie(access), location: "/" });
			response.end();
			return;
		}
		if (url.pathname === "/assets/panel.css") {
			send(response, 200, "text/css; charset=utf-8", PANEL_CSS);
			return;
		}

		const signedIn = sameSecret(cookieValue(request.headers.cookie, PANEL_COOKIE), access.session);
		if (!signedIn) {
			if (url.pathname.startsWith("/api/")) {
				throw new HttpError(401, "Open the panel from the link relay panel printed.");
			}
			sendHtml(response, 401, signedOutPage());
			return;
		}
		if (method !== "GET" && method !== "HEAD" && !sameOrigin(request.headers.origin, host)) {
			throw new HttpError(403, "Changes must come from the panel's own page.");
		}

		if (url.pathname === "/" || url.pathname === "/index.html") {
			sendHtml(response, 200, panelPage(VERSION));
			return;
		}
		if (url.pathname === "/assets/panel.js") {
			send(response, 200, "text/javascript; charset=utf-8", PANEL_CLIENT_JS);
			return;
		}
		if (url.pathname === "/api/stream") {
			openStream(request, response);
			return;
		}
		if (url.pathname.startsWith("/api/")) {
			const body = method === "GET" || method === "HEAD" ? {} : await readJson(request);
			const result = await route(method, url, body);
			sendJson(response, 200, result);
			return;
		}
		throw new HttpError(404, "Not found.");
	}

	async function route(method: string, url: URL, body: Record<string, unknown>): Promise<unknown> {
		const parts = url.pathname.split("/").filter(Boolean).slice(1).map(decodeURIComponent);
		const [area, ...rest] = parts;
		switch (area) {
			case "overview":
				return state.overview();
			case "setup":
				if (rest.length === 0 && method === "GET") return readSetup(setup);
				if (rest[0] === "model" && method === "POST") {
					const model = refused(() => setDefaultModel(setup, text(body.model, "model")));
					await audit.append("model.default", model);
					return readSetup(setup);
				}
				break;
			case "relay":
				if (rest[0] === "sign-out" && method === "POST") {
					const result = signOutOfRelay(setup.accountPath);
					await audit.append("relay.sign-out");
					return result;
				}
				if (rest[0] === "sign-in") {
					if (method === "GET") return relaySignIn.current();
					if (method === "POST") return relaySignIn.start();
					if (method === "DELETE") return relaySignIn.cancel();
				}
				break;
			case "providers":
				if (rest.length === 2 && rest[1] === "sign-in" && method === "POST") {
					const view = refused(() => providerSignIns.start(rest[0] ?? ""));
					await audit.append("provider.sign-in", rest[0]);
					return view;
				}
				break;
			case "sign-ins": {
				const id = rest[0] ?? "";
				if (rest.length === 1 && method === "GET") return providerSignIns.current(id) ?? notFound("sign-in");
				if (rest.length === 2 && rest[1] === "answer" && method === "POST") {
					return refused(() => providerSignIns.answer(id, text(body.value, "value", { allowEmpty: true })));
				}
				if (rest.length === 1 && method === "DELETE") {
					providerSignIns.cancel(id);
					return { ok: true };
				}
				break;
			}
			case "repos":
				if (rest.length === 0 && method === "POST") {
					const job = refused(() => repoJobs.start(text(body.path, "path")));
					await audit.append("repo.add", job.path);
					return job;
				}
				if (rest[0] === "jobs" && rest.length === 2 && method === "GET") {
					return repoJobs.current(rest[1] ?? "") ?? notFound("job");
				}
				break;
			case "jobs":
				if (rest.length === 1 && method === "GET") return cliJobs.current(rest[0] ?? "") ?? notFound("job");
				break;
			case "queues":
				return queueRoute(method, rest, body, url);
			case "brakes":
				return brakes(method, rest[0]);
			case "audit":
				if (method === "GET") return audit.read();
				break;
		}
		throw new HttpError(404, "Not found.");
	}

	async function queueRoute(
		method: string,
		rest: string[],
		body: Record<string, unknown>,
		url: URL,
	): Promise<unknown> {
		if (rest.length === 0 && method === "GET") {
			return state.queues();
		}
		const [owner, name, section, id, action] = rest;
		const key = `${owner}/${name}`;
		const dir = state.queueDir(key);
		const file = await state.readQueueFile(key);
		if (!dir || !file) {
			throw new HttpError(404, "No such queue on this machine.");
		}
		const store = openStore(dir);
		if (section === undefined && method === "GET") {
			return (await state.queueDetail(key)) ?? notFound("queue");
		}
		switch (section) {
			case "tasks": {
				if (id === undefined && method === "POST") {
					const brief = text(body.text, "text");
					const priority = priorityOf(body.priority);
					const turns = optionalInteger(body.turns, "turns");
					const added = await refusedAsync(() =>
						store.addTask({
							title: brief,
							brief,
							...(priority ? { priority } : {}),
							...(turns === undefined ? {} : { budgets: { turns } }),
						}),
					);
					await audit.append("task.add", `${key} ${added.task.id}`, { title: added.task.title });
					return added.task;
				}
				if (id && action === "retry" && method === "POST") {
					const turns = optionalInteger(body.turns, "turns");
					const usd = optionalNumber(body.usd, "usd");
					const note = typeof body.note === "string" ? body.note : undefined;
					const task = await refusedAsync(() =>
						store.retryTask(id, {
							...(note ? { note } : {}),
							budgets: { ...(turns === undefined ? {} : { turns }), ...(usd === undefined ? {} : { usd }) },
						}),
					);
					await audit.append("task.retry", `${key} ${id}`, {
						...(note ? { note } : {}),
						...(turns ? { turns } : {}),
						...(usd ? { usd } : {}),
					});
					return task;
				}
				if (id && action === "priority" && method === "POST") {
					const priority = priorityOf(body.priority);
					if (!priority) throw new HttpError(400, "Priority is high, normal or low.");
					const task = await refusedAsync(() => store.setPriority(id, priority));
					await audit.append("task.priority", `${key} ${id}`, { priority });
					return task;
				}
				if (id && action === undefined && method === "DELETE") {
					const task = await refusedAsync(() => store.removeTask(id));
					await audit.append("task.remove", `${key} ${id}`);
					return task;
				}
				break;
			}
			case "plan":
				if (method === "POST") {
					const job = await refusedAsync(() => cliJobs.plan(file.repo.path, text(body.text, "text")));
					await audit.append("queue.plan", key);
					return job;
				}
				break;
			case "pause":
				if (method === "POST") {
					const paused = await store.pause(
						typeof body.reason === "string" ? body.reason : "paused from the panel",
					);
					await audit.append("queue.pause", key, { ...(paused.reason ? { reason: paused.reason } : {}) });
					return paused;
				}
				break;
			case "resume":
				if (method === "POST") {
					const resumed = await store.resume();
					await audit.append("queue.resume", key);
					return { resumed };
				}
				break;
			case "stop":
				if (method === "POST") {
					const pid = await stopQueueRun(dir);
					await audit.append("queue.stop", key, { ...(pid ? { pid } : {}) });
					return { pid: pid ?? null };
				}
				break;
			case "run":
				if (method === "POST") {
					if ((await store.read()).paused) {
						throw new HttpError(409, "The queue is paused. Resume it first.");
					}
					const hours = optionalNumber(body.hours, "hours");
					const spendCapUsd = optionalNumber(body.spendCap, "spendCap");
					const started = await startUnattendedRun({
						repoPath: file.repo.path,
						queueDir: dir,
						...(hours === undefined ? {} : { deadline: Date.now() + hours * 3_600_000 }),
						...(spendCapUsd === undefined ? {} : { spendCapUsd }),
					});
					await audit.append("queue.run", key, {
						...(hours ? { hours } : {}),
						...(spendCapUsd ? { spendCapUsd } : {}),
						...(started.pid ? { pid: started.pid } : {}),
					});
					return started;
				}
				break;
			case "runs":
				if (id && method === "GET") {
					const from = Number.parseInt(url.searchParams.get("from") ?? "0", 10);
					return (await state.runDetail(key, id, Number.isFinite(from) ? from : 0)) ?? notFound("run");
				}
				break;
		}
		throw new HttpError(404, "Not found.");
	}

	async function brakes(method: string, which: string | undefined): Promise<unknown> {
		if (method !== "POST") throw new HttpError(404, "Not found.");
		const keys = await state.queueKeys();
		if (which === "pause-all") {
			for (const key of keys) {
				const dir = state.queueDir(key);
				if (dir) await openStore(dir).pause("paused from the panel: pause all");
			}
			await audit.append("brake.pause-all", undefined, { queues: keys.length });
			return { paused: keys.length };
		}
		if (which === "stop-all") {
			const stopped: number[] = [];
			for (const key of keys) {
				const dir = state.queueDir(key);
				if (!dir) continue;
				await openStore(dir).pause("paused from the panel: stop all");
				const pid = await stopQueueRun(dir);
				if (pid) stopped.push(pid);
			}
			await audit.append("brake.stop-all", undefined, { queues: keys.length, stopped });
			return { paused: keys.length, stopped };
		}
		throw new HttpError(404, "Not found.");
	}

	function openStream(request: IncomingMessage, response: ServerResponse): void {
		response.writeHead(200, {
			"content-type": "text/event-stream; charset=utf-8",
			"cache-control": "no-store",
			connection: "keep-alive",
		});
		response.write("retry: 2000\n\n");
		streams.add(response);
		let last = "";
		let polling = false;
		const poll = setInterval(() => {
			if (polling) return;
			polling = true;
			void state
				.fingerprint()
				.then((fingerprint) => {
					if (fingerprint !== last) {
						last = fingerprint;
						response.write(`event: change\ndata: ${Date.now()}\n\n`);
					}
				})
				.catch(() => {})
				.finally(() => {
					polling = false;
				});
		}, STREAM_POLL_MS);
		const keepalive = setInterval(() => response.write(": keepalive\n\n"), STREAM_KEEPALIVE_MS);
		const close = () => {
			clearInterval(poll);
			clearInterval(keepalive);
			streams.delete(response);
		};
		request.on("close", close);
		response.on("close", close);
	}

	return {
		server,
		access,
		listen(requested: number) {
			return new Promise<number>((resolve, reject) => {
				server.once("error", reject);
				server.listen(requested, "127.0.0.1", () => {
					server.off("error", reject);
					port = (server.address() as AddressInfo).port;
					resolve(port);
				});
			});
		},
		close() {
			relaySignIn.dispose();
			providerSignIns.dispose();
			repoJobs.dispose();
			for (const stream of streams) stream.end();
			return new Promise<void>((resolve) => server.close(() => resolve()));
		},
	};
}

function openStore(dir: string): QueueStore {
	return new QueueStore(dir);
}

/** What the engine refuses (a task in the wrong state, a folder that is not a repository) is the caller's to fix: 400. */
function refused<T>(action: () => T): T {
	try {
		return action();
	} catch (error) {
		if (error instanceof HttpError) throw error;
		throw new HttpError(400, error instanceof Error ? error.message : String(error));
	}
}

async function refusedAsync<T>(action: () => Promise<T>): Promise<T> {
	try {
		return await action();
	} catch (error) {
		if (error instanceof HttpError) throw error;
		throw new HttpError(400, error instanceof Error ? error.message : String(error));
	}
}

function notFound(what: string): never {
	throw new HttpError(404, `No such ${what}.`);
}

function text(value: unknown, field: string, options: { allowEmpty?: boolean } = {}): string {
	if (typeof value !== "string" || (!options.allowEmpty && !value.trim())) {
		throw new HttpError(400, `${field} is required.`);
	}
	return value;
}

function optionalInteger(value: unknown, field: string): number | undefined {
	if (value === undefined || value === null || value === "") return undefined;
	const number = typeof value === "number" ? value : Number(value);
	if (!Number.isInteger(number) || number < 1) throw new HttpError(400, `${field} must be a positive whole number.`);
	return number;
}

function optionalNumber(value: unknown, field: string): number | undefined {
	if (value === undefined || value === null || value === "") return undefined;
	const number = typeof value === "number" ? value : Number(value);
	if (!Number.isFinite(number) || number <= 0) throw new HttpError(400, `${field} must be a positive number.`);
	return number;
}

function priorityOf(value: unknown): TaskPriority | undefined {
	return typeof value === "string" && PRIORITIES.has(value as TaskPriority) ? (value as TaskPriority) : undefined;
}

function setCommonHeaders(response: ServerResponse): void {
	response.setHeader("content-security-policy", PANEL_CSP);
	response.setHeader("x-content-type-options", "nosniff");
	response.setHeader("referrer-policy", "no-referrer");
	response.setHeader("cache-control", "no-store");
	response.setHeader("x-frame-options", "DENY");
}

function send(response: ServerResponse, status: number, type: string, body: string): void {
	response.writeHead(status, { "content-type": type });
	response.end(body);
}

function sendHtml(response: ServerResponse, status: number, body: string): void {
	send(response, status, "text/html; charset=utf-8", body);
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
	send(response, status, "application/json; charset=utf-8", JSON.stringify(body));
}

async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of request) {
		const buffer = chunk as Buffer;
		size += buffer.length;
		if (size > MAX_BODY_BYTES) throw new HttpError(413, "The request is too large.");
		chunks.push(buffer);
	}
	if (size === 0) return {};
	if (!(request.headers["content-type"] ?? "").includes("application/json")) {
		throw new HttpError(415, "Send JSON.");
	}
	try {
		const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
		if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("not an object");
		return value as Record<string, unknown>;
	} catch {
		throw new HttpError(400, "The request body is not valid JSON.");
	}
}

/** Where the panel keeps its audit log. */
export function panelAuditFile(agentDir: string): string {
	return join(agentDir, "audit.jsonl");
}
