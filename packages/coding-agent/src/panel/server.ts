/**
 * `relay panel`'s HTTP server (D-54). Loopback only; one link signs a browser in; every write goes through the same
 * engine calls as `relay queue`; the page follows changes over server-sent events.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { VERSION } from "../config.js";
import { type RemoteAgentControl, remoteAgent } from "../core/fleet/remote.js";
import { checkProviderConnection } from "../core/provider-check.js";
import type { PushPorts } from "../core/queue/contract.js";
import type { startUnattendedRun } from "../core/queue/control.js";
import { createSetupAdvisor } from "../core/queue/setup-advisor.js";
import { cachedPlan } from "../core/relay-account/plan.js";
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
import { FleetReader } from "./fleet.js";
import { type GitHubHistorySource, GitHubReader } from "./github-reader.js";
import { HttpError } from "./http.js";
import { PANEL_CSP, PANEL_CSS, panelPage, signedOutPage } from "./page.js";
import { RepoJobs, type SetupAdvisorFor } from "./repos.js";
import { VerifyJobs } from "./repos-view.js";
import { auditCsv, auditFileName, type RouteServices, route } from "./routes.js";
import { ProviderSignIns, RelaySignIn, type SetupServices } from "./setup.js";
import type { PanelState } from "./state.js";
import { TaskSuggestions } from "./suggestions.js";

const MAX_BODY_BYTES = 256 * 1024;
const STREAM_POLL_MS = 1000;
const STREAM_KEEPALIVE_MS = 15_000;

export interface PanelServerOptions {
	access: PanelAccess;
	state: PanelState;
	setup: Omit<SetupServices, "state">;
	/** The agent folder: the org policy, learning, and the panel's own preferences live here. */
	agentDir: string;
	auditFile: string;
	/** Tests replace the Relay sign-in, the provider sign-ins, the CLI jobs, GitHub, the fleet and the remote agent. */
	relaySignIn?: RelaySignIn;
	providerSignIns?: ProviderSignIns;
	cliJobs?: CliJobs;
	github?: GitHubHistorySource;
	fleet?: FleetReader;
	/** The first-task suggestions (REPO-11); tests replace what reads them. */
	suggestions?: TaskSuggestions;
	/** Whether the person's token can push, for the contract (REPO-12); tests stand in for GitHub. */
	push?: PushPorts;
	/** Starts and stops `relay remote`'s background agent when Settings turns sync on or off. */
	remoteAgent?: RemoteAgentControl;
	/** Starts a queue run in the background; tests replace it. */
	startRun?: typeof startUnattendedRun;
	/** Setup's model pass for adding a repository (REPO-05); tests replace it, so none asks a real model. */
	setupAdvisor?: SetupAdvisorFor;
	log?: (line: string) => void;
}

export interface PanelServer {
	server: Server;
	/** The token in the link that signs a browser in. */
	access: PanelAccess;
	/** Listens on 127.0.0.1 and resolves with the port. */
	listen(port: number): Promise<number>;
	/** Stops the runs attached to the panel (Free, D-64), then the server. */
	close(): Promise<void>;
}

/** What shuts `relay panel` down: Ctrl+C, SIGTERM, and SIGHUP, which is the terminal closing. */
export const PANEL_SHUTDOWN_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

/**
 * Resolves with the first shutdown signal. A second one after it gets the default action, so a panel that hangs while
 * closing can still be stopped.
 *
 * Each of these shuts the panel down, and closing it stops the runs attached to it on Free (D-64). Anything that ends
 * it without a shutdown, a SIGKILL or a crash, those runs notice for themselves (`stopWhenAsked`).
 */
export function shutdownSignal(): Promise<NodeJS.Signals> {
	return new Promise((resolve) => {
		const stop = (signal: NodeJS.Signals) => {
			for (const each of PANEL_SHUTDOWN_SIGNALS) process.off(each, stop);
			resolve(signal);
		};
		for (const each of PANEL_SHUTDOWN_SIGNALS) process.on(each, stop);
	});
}

export function createPanelServer(options: PanelServerOptions): PanelServer {
	const { access, state } = options;
	const setup: SetupServices = { ...options.setup, state };
	const audit = new AuditLog(options.auditFile);
	const relaySignIn = options.relaySignIn ?? new RelaySignIn();
	// A person is on the page that signed in, so the sign-in is tested there (PROV-03), with the terminal's test.
	const providerSignIns =
		options.providerSignIns ??
		new ProviderSignIns(
			setup.authStorage,
			() => setup.modelRegistry.refresh(),
			(providerId, run) =>
				checkProviderConnection({
					registry: setup.modelRegistry,
					provider: providerId,
					agentDir: options.agentDir,
					...run,
				}),
		);
	// REPO-05: the model a repository's setup asks is the person's own, chosen as a queue run chooses it. The plan is the
	// one cached on this machine, since adding a repository should not wait on Relay (D-63: Free asks the default model).
	const repoJobs = new RepoJobs(
		state.home,
		options.setupAdvisor ??
			((log, signal) =>
				createSetupAdvisor({
					services: async () => setup,
					router: cachedPlan(options.agentDir).plan.limits.router,
					agentDir: options.agentDir,
					log,
					signal,
				})),
	);
	const verifyJobs = new VerifyJobs();
	const services: RouteServices = {
		state,
		setup,
		agentDir: options.agentDir,
		audit,
		relaySignIn,
		providerSignIns,
		repoJobs,
		cliJobs: options.cliJobs ?? new CliJobs(),
		github: options.github ?? new GitHubReader(),
		verifyJobs,
		fleet: options.fleet ?? new FleetReader(state, options.agentDir),
		remoteAgent: options.remoteAgent ?? remoteAgent,
		suggestions: options.suggestions ?? new TaskSuggestions(),
		...(options.push ? { push: options.push } : {}),
		...(options.startRun ? { startRun: options.startRun } : {}),
	};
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
		if (url.pathname === "/api/audit/export" && method === "GET") {
			const format = url.searchParams.get("format") === "jsonl" ? "jsonl" : "csv";
			const { entries } = await audit.read(Number.MAX_SAFE_INTEGER);
			const oldestFirst = [...entries].reverse();
			response.writeHead(200, {
				"content-type": format === "csv" ? "text/csv; charset=utf-8" : "application/x-ndjson; charset=utf-8",
				"content-disposition": `attachment; filename="${auditFileName(format)}"`,
			});
			response.end(
				format === "csv"
					? auditCsv(oldestFirst)
					: oldestFirst.map((entry) => JSON.stringify(entry)).join("\n") + (oldestFirst.length > 0 ? "\n" : ""),
			);
			return;
		}
		if (url.pathname.startsWith("/api/")) {
			const body = method === "GET" || method === "HEAD" ? {} : await readJson(request);
			const result = await route(services, method, url, body);
			sendJson(response, 200, result);
			return;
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
		async close() {
			// A run this panel started on Free lives as long as the panel (D-64): it goes first, as `queue stop` would.
			for (const pid of await state.attachedRuns.stopAll()) {
				options.log?.(
					`Stopped the run this panel started (pid ${pid}). Its running attempts go back to the queue.`,
				);
			}
			relaySignIn.dispose();
			providerSignIns.dispose();
			repoJobs.dispose();
			verifyJobs.dispose();
			for (const stream of streams) stream.end();
			return new Promise<void>((resolve) => server.close(() => resolve()));
		},
	};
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
