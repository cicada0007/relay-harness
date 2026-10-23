/**
 * `relay panel`'s HTTP server (D-54). Loopback only; one link signs a browser in; every write goes through the same
 * engine calls as `relay queue`; the page follows changes over server-sent events (`live.ts`), which need the session
 * as every other route does.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { APP_NAME, VERSION } from "../config.js";
import { type RemoteAgentControl, remoteAgent } from "../core/fleet/remote.js";
import { checkProviderConnection } from "../core/provider-check.js";
import type { PushPorts } from "../core/queue/contract.js";
import type { startUnattendedRun } from "../core/queue/control.js";
import { createSetupAdvisor } from "../core/queue/setup-advisor.js";
import { cachedPlan } from "../core/relay-account/plan.js";
import { SelfMemory } from "../core/self/self-record.js";
import {
	allowedHost,
	CHAT_LINK,
	clearNextChatCookie,
	cookieValue,
	localProof,
	nextChat,
	nextChatCookie,
	ONE_TIME_LINK_MS,
	OneTimeLinks,
	PANEL_COOKIE,
	type PanelAccess,
	sameOrigin,
	sameSecret,
	sentByBrowser,
	sessionCookie,
} from "./access.js";
import { RawAnswer } from "./artifacts.js";
import { AuditLog } from "./audit.js";
import { CliJobs } from "./cli-jobs.js";
import { PANEL_CLIENT_JS, PANEL_WINDOW_JS, WINDOW_FONT_LICENSES, WINDOW_FONTS } from "./client-bundle.generated.js";
import { FleetReader } from "./fleet.js";
import { type GitHubHistorySource, GitHubReader } from "./github-reader.js";
import { HttpError } from "./http.js";
import { openLiveStream, streamRoute } from "./live.js";
import { chatLockedPage, chatOpeningPage, PANEL_CSP, PANEL_CSS, panelPage, signedOutPage } from "./page.js";
import { PanelReports } from "./reports.js";
import { RepoJobs, type SetupAdvisorFor } from "./repos.js";
import { VerifyJobs } from "./repos-view.js";
import { auditCsv, auditFileName, type RouteServices, route } from "./routes.js";
import { LOCAL_HEALTH_PATH, LOCAL_LINK_PATH, PANEL_HEALTH_NAME } from "./running.js";
import type { ScheduledJobsReader } from "./schedules-view.js";
import { SessionLogTail } from "./session-log.js";
import { ProviderSignIns, RelaySignIn, type SetupServices } from "./setup.js";
import type { PanelState } from "./state.js";
import { SessionSummaries } from "./subagents.js";
import { TaskSuggestions } from "./suggestions.js";
import { WINDOW_CSS, windowPage, windowSignedOutPage } from "./window-page.js";
import { WindowSetup } from "./window-project.js";
import { ClaudeConnect, type ClaudeLogin } from "./window-routes.js";

const MAX_BODY_BYTES = 256 * 1024;
/** A nonce shorter than this is too easy to repeat; one longer is not a nonce. */
const MIN_NONCE_CHARS = 16;
const MAX_NONCE_CHARS = 128;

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
	/** Reads the scheduled jobs for the Schedules page (PRO-01); tests stand in for the daemons. */
	scheduledJobs?: ScheduledJobsReader;
	/**
	 * The Relay window (D-82): whether its pages and routes are served, which is the window's switch, and the folder
	 * `relay` was typed in. Absent, there is no window.
	 */
	window?: PanelWindowOptions;
	log?: (line: string) => void;
}

export interface PanelWindowOptions {
	enabled: boolean;
	/** Where `relay` was typed: the project Home opens on when it is in a repository. */
	cwd: string;
	/** Claude Pro/Max's sign-in steps; tests replace them, so nothing asks Claude. */
	claudeLogin?: ClaudeLogin;
	/** Where a fresh project's folder goes: `~/Relay` unless a test says otherwise. */
	projectsDir?: string;
}

export interface PanelServer {
	server: Server;
	/** The token in the link that signs a browser in, and the key a second start proves it holds (DASH-14). */
	access: PanelAccess;
	/** Listens on 127.0.0.1 and resolves with the port. */
	listen(port: number): Promise<number>;
	/** Stops the runs attached to the panel (Free, D-64), then the server. */
	close(): Promise<void>;
	/** How many live streams are open: closing a page must end its stream here too. */
	openStreams(): number;
	/**
	 * The panel's API asked from this process, with no HTTP, port or cookie: the terminal's screens (D-86) ask the same
	 * routes the Relay window's pages do, `call("GET", "/api/window")`, and get what the page would.
	 */
	call<T>(method: string, path: string, body?: Record<string, unknown>): Promise<T>;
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
					claudeExecutable: setup.settingsManager.getClaudeExecutable(),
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
	const cliJobs = options.cliJobs ?? new CliJobs();
	const services: RouteServices = {
		state,
		setup,
		agentDir: options.agentDir,
		audit,
		relaySignIn,
		providerSignIns,
		repoJobs,
		cliJobs,
		github: options.github ?? new GitHubReader(),
		verifyJobs,
		fleet: options.fleet ?? new FleetReader(state, options.agentDir),
		remoteAgent: options.remoteAgent ?? remoteAgent,
		suggestions: options.suggestions ?? new TaskSuggestions(),
		self: new SelfMemory(),
		reports: new PanelReports(state),
		sessions: new SessionLogTail(),
		subagents: new SessionSummaries(),
		...(options.push ? { push: options.push } : {}),
		...(options.startRun ? { startRun: options.startRun } : {}),
		...(options.scheduledJobs ? { scheduledJobs: options.scheduledJobs } : {}),
		...(options.window?.enabled
			? {
					window: {
						cwd: options.window.cwd,
						claude: new ClaudeConnect(setup, options.agentDir, options.window.claudeLogin),
						setup: new WindowSetup({
							agentDir: options.agentDir,
							cliJobs,
							repoJobs,
							...(options.window.projectsDir ? { projectsDir: options.window.projectsDir } : {}),
						}),
					},
				}
			: {}),
	};
	const streams = new Set<ServerResponse>();
	const oneTimeLinks = new OneTimeLinks();
	const windowOn = options.window?.enabled === true;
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
			const given = url.searchParams.get("token") ?? undefined;
			// The printed link works as long as the panel runs; one given to a second start works once (DASH-14).
			if (!sameSecret(given, access.token) && !oneTimeLinks.redeem(given)) {
				sendHtml(response, 403, signedOutPage());
				return;
			}
			// The window's link lands on the window (D-82); a chat's link that found this browser locked lands on that chat.
			const toWindow = windowOn && url.searchParams.get("to") === "window";
			const chat = toWindow ? undefined : nextChat(request.headers.cookie);
			response.writeHead(303, {
				"set-cookie": chat ? [sessionCookie(access), clearNextChatCookie()] : sessionCookie(access),
				location: toWindow ? WINDOW_PATH : chat ? chatRoute(chat) : "/",
			});
			response.end();
			return;
		}
		if (url.pathname === "/assets/panel.css") {
			send(response, 200, "text/css; charset=utf-8", PANEL_CSS);
			return;
		}
		// The window's look is public, like the panel's stylesheet: its signed-out page needs it too.
		if (windowOn && url.pathname === "/assets/window.css") {
			send(response, 200, "text/css; charset=utf-8", WINDOW_CSS);
			return;
		}
		if (windowOn && url.pathname.startsWith(FONTS_PATH)) {
			sendFont(response, url.pathname.slice(FONTS_PATH.length));
			return;
		}
		if (url.pathname === LOCAL_HEALTH_PATH || url.pathname === LOCAL_LINK_PATH) {
			await answerLocal(request, response, url.pathname, method);
			return;
		}

		const signedIn = sameSecret(cookieValue(request.headers.cookie, PANEL_COOKIE), access.session);
		const chat = method === "GET" ? CHAT_LINK.exec(url.pathname)?.[1] : undefined;
		if (chat !== undefined) {
			openChatLink(request, response, url, chat, signedIn);
			return;
		}
		if (!signedIn) {
			if (windowOn && url.pathname === WINDOW_PATH) {
				sendHtml(response, 401, windowSignedOutPage());
				return;
			}
			if (url.pathname.startsWith("/api/")) {
				throw new HttpError(
					401,
					`Open the panel from the link ${APP_NAME} panel printed, or run it again for a new one.`,
				);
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
		if (windowOn && url.pathname === WINDOW_PATH && method === "GET") {
			sendHtml(response, 200, windowPage(VERSION));
			return;
		}
		if (windowOn && url.pathname === "/assets/window.js") {
			send(response, 200, "text/javascript; charset=utf-8", PANEL_WINDOW_JS);
			return;
		}
		const stream = method === "GET" ? streamRoute(url.pathname) : undefined;
		if (stream) {
			await openLiveStream(stream, { request, response, url, state, streams });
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
			if (result instanceof RawAnswer) {
				// DASH-12: a file a check kept, with the headers `artifacts.ts` gives it (text/plain or a download, sandboxed).
				response.writeHead(200, { ...result.headers });
				response.end(result.body);
				return;
			}
			sendJson(response, 200, result);
			return;
		}
		throw new HttpError(404, "Not found.");
	}

	/**
	 * A chat's link, `/sessions/<id>`, as relayevals.com's chat list opens it. Signed in, it is the Sessions page's
	 * read-only view of that chat. Without the cookie it is first opened once more from this page, since a browser keeps
	 * a `SameSite=Strict` cookie back on a link from another site; still without it, the browser is one the panel never
	 * signed in, and is told how to open the panel, which then lands on the chat. Nothing of the chat is in either page.
	 */
	function openChatLink(
		request: IncomingMessage,
		response: ServerResponse,
		url: URL,
		chat: string,
		signedIn: boolean,
	): void {
		if (signedIn) {
			response.writeHead(303, {
				location: chatRoute(chat),
				...(nextChat(request.headers.cookie) ? { "set-cookie": clearNextChatCookie() } : {}),
			});
			response.end();
			return;
		}
		if (url.searchParams.get("checked") !== "1") {
			sendHtml(response, 200, chatOpeningPage(chat));
			return;
		}
		response.setHeader("set-cookie", nextChatCookie(chat));
		sendHtml(response, 401, chatLockedPage());
	}

	/**
	 * DASH-14: a second `panel` or `dashboard` on this machine asks here, never a page. Neither route needs the cookie,
	 * and neither is under /api, whose every route does. `running.ts` explains the handshake and why it is safe.
	 */
	async function answerLocal(
		request: IncomingMessage,
		response: ServerResponse,
		pathname: string,
		method: string,
	): Promise<void> {
		if (sentByBrowser(request.headers)) {
			throw new HttpError(403, "This route is for a program on this machine, not a page.");
		}
		if (pathname === LOCAL_HEALTH_PATH && method === "GET") {
			sendJson(response, 200, { panel: PANEL_HEALTH_NAME, pid: process.pid });
			return;
		}
		if (pathname !== LOCAL_LINK_PATH || method !== "POST") {
			throw new HttpError(405, "Not allowed.");
		}
		const { nonce, proof } = await readJson(request);
		if (
			typeof nonce !== "string" ||
			nonce.length < MIN_NONCE_CHARS ||
			nonce.length > MAX_NONCE_CHARS ||
			typeof proof !== "string"
		) {
			throw new HttpError(400, "Send a nonce and its proof.");
		}
		if (!sameSecret(proof, localProof(access.localKey, "caller", nonce))) {
			throw new HttpError(403, "That proof was not made with this panel's key.");
		}
		const token = oneTimeLinks.mint();
		sendJson(response, 200, {
			token,
			proof: localProof(access.localKey, "panel", nonce, token),
			expiresInSeconds: ONE_TIME_LINK_MS / 1000,
		});
		options.log?.("Gave a one-time sign-in link to a second start on this machine.");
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
			services.window?.claude.dispose();
			repoJobs.dispose();
			verifyJobs.dispose();
			for (const stream of streams) stream.end();
			return new Promise<void>((resolve) => server.close(() => resolve()));
		},
		openStreams() {
			return streams.size;
		},
		async call<T>(method: string, path: string, body: Record<string, unknown> = {}) {
			return (await route(services, method, new URL(path, "http://127.0.0.1"), body)) as T;
		},
	};
}

/** The Relay window's page (D-82). */
export const WINDOW_PATH = "/window";

const FONTS_PATH = "/assets/fonts/";

/** One of the window's fonts, or their licenses; anything else under the folder is not found. */
function sendFont(response: ServerResponse, name: string): void {
	if (name === "LICENSE.txt") {
		send(response, 200, "text/plain; charset=utf-8", WINDOW_FONT_LICENSES);
		return;
	}
	const font = Object.hasOwn(WINDOW_FONTS, name) ? WINDOW_FONTS[name] : undefined;
	if (font === undefined) {
		sendJson(response, 404, { error: "Not found." });
		return;
	}
	response.writeHead(200, { "content-type": "font/woff2" });
	response.end(Buffer.from(font, "base64"));
}

/** Where the panel's page shows one chat, read-only (DASH-09). */
function chatRoute(chat: string): string {
	return `/#/sessions/${encodeURIComponent(chat)}`;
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
