/**
 * `relay mcp add <name> --url <url>`, as one step (founder, 4 Oct 2026): with no auth flag the server is asked what it
 * needs (`detectMcpAuth`), and when it turns out to sign in, a person at this terminal signs in right here, as
 * `relay login` does: the page opens in the browser, this waits (at most 10 minutes; Ctrl-C stops it), and the server
 * is checked once the sign-in lands. The server stays saved either way, so a sign-in stopped or failed is finished
 * later with `relay mcp login <name>`, which runs the same sign-in; `relay mcp logout <name>` removes the sign-in and
 * keeps the server.
 *
 * Nobody at the terminal (a pipe, a script, CI): nothing waits, and the reply says to run `relay mcp login <name>`.
 */

import { createMcpOAuthProvider, getCatalogEntry, registerBuiltinMcpOAuthProviders } from "@relay/ai/mcp";
import { registerOAuthProvider } from "@relay/ai/oauth";
import { APP_NAME, getAgentDir } from "../config.js";
import type { AuthStorage } from "../core/auth-storage.js";
import { checkMcpServer, type McpTarget } from "../core/connections/mcp-probe.js";
import { BackgroundSignIns, type SignInEnd } from "../core/connections/signins.js";
import { countBlocked } from "../core/counts/sender.js";
import { nudgeRemoteSync } from "../core/fleet/nudge.js";
import type { McpManagementResult } from "../core/mcp/mcp-command.js";
import type { McpServerConfig } from "../core/settings-manager.js";

export interface McpSignInHereOptions {
	name: string;
	url: string;
	authStorage: AuthStorage;
	agentDir?: string;
	/** The sign-ins this waits on; tests pass theirs, with a browser that answers. */
	signIns?: BackgroundSignIns;
	/** Calls `cancel` on Ctrl-C; returns what stops listening. SIGINT by default. */
	onInterrupt?: (cancel: () => void) => () => void;
	fetch?: typeof globalThis.fetch;
	log?: (line: string) => void;
	error?: (line: string) => void;
}

function onSigint(cancel: () => void): () => void {
	process.on("SIGINT", cancel);
	return () => process.off("SIGINT", cancel);
}

/**
 * Signs in to a server `relay mcp add` just saved, here, and checks it. Resolves the exit code: 0 when it is connected,
 * 130 when the person stopped it, 1 when it could not finish.
 */
export async function signInAddedMcpServer(options: McpSignInHereOptions): Promise<number> {
	const { name, url, authStorage } = options;
	const log = options.log ?? ((line: string) => console.log(line));
	const error = options.error ?? ((line: string) => console.error(line));
	const later = `${name} is saved and needs a sign-in: run ${APP_NAME} mcp login ${name}.`;
	const builtin = getCatalogEntry(name) !== undefined && url === getCatalogEntry(name)?.url;
	// Linear and Notion sign in with their own registered settings; any other server with the generic ones.
	if (builtin) registerBuiltinMcpOAuthProviders();
	else registerOAuthProvider(createMcpOAuthProvider({ server: name, label: name, url }));
	const signIns = options.signIns ?? new BackgroundSignIns({ authStorage });
	let end: SignInEnd | undefined;
	let cancelled = false;
	const stopListening = (options.onInterrupt ?? onSigint)(() => {
		cancelled = true;
		signIns.cancelAll();
	});
	try {
		try {
			await signIns.start(`mcp:${name}`, (finished) => {
				end = finished;
			});
		} catch (failure) {
			countBlocked("MCP_SIGNIN_FAILED", options.agentDir ? { agentDir: options.agentDir } : {});
			error(`The sign-in could not open: ${failure instanceof Error ? failure.message : String(failure)} ${later}`);
			return 1;
		}
		log(`Opened ${name} sign-in in your browser. Finish it there… (Ctrl-C stops waiting)`);
		await signIns.settled();
	} finally {
		stopListening();
	}
	if (cancelled) {
		log(`Stopped. ${later}`);
		return 130;
	}
	if (!end?.ok) {
		countBlocked("MCP_SIGNIN_FAILED", options.agentDir ? { agentDir: options.agentDir } : {});
		const reason = end?.ok === false ? end.reason : "no answer";
		// A refusal the server gave is already a sentence ("Higgsfield refused the sign-in: …"); anything else is said so.
		error(`${/[.!?]$/u.test(reason) ? reason : `The sign-in did not finish: ${reason}.`} ${later}`);
		return 1;
	}
	nudgeRemoteSync("connections");
	const target: McpTarget = { name, url, auth: "oauth", bindToUrl: !builtin };
	authStorage.reload();
	const check = await checkMcpServer(target, {
		agentDir: options.agentDir ?? getAgentDir(),
		authStorage,
		...(options.fetch ? { fetch: options.fetch } : {}),
	});
	if (check.status === "connected") {
		const tools = check.tools ?? 0;
		log(`Connected ${name}. It answers with ${tools} ${tools === 1 ? "tool" : "tools"}.`);
		return 0;
	}
	countBlocked(
		check.status === "needs_signin" ? "MCP_SIGNIN_FAILED" : "MCP_UNREACHABLE",
		options.agentDir ? { agentDir: options.agentDir } : {},
	);
	error(`Signed in to ${name}, but it is not working yet: ${check.message ?? "it did not answer"}`);
	return 1;
}

export interface McpCliDeps {
	/** What `relay mcp <args>` does to the settings; `runMcpManagementCommand` with this machine's stores. */
	manage: (args: string[]) => Promise<McpManagementResult>;
	/** The servers added on this machine (global settings), for `login` and `logout`. */
	servers: () => Record<string, McpServerConfig> | undefined;
	authStorage: AuthStorage;
	/** Whether a person is at this terminal (stdin and stdout terminals, not CI). */
	interactive: boolean;
	signIn?: (options: McpSignInHereOptions) => Promise<number>;
	log?: (line: string) => void;
	error?: (line: string) => void;
}

/** `relay mcp <args>`: the change, then, for a server that turned out to sign in, the sign-in here. The exit code. */
export async function runMcpCli(args: string[], deps: McpCliDeps): Promise<number> {
	const log = deps.log ?? ((line: string) => console.log(line));
	const error = deps.error ?? ((line: string) => console.error(line));
	if (args[0] === "login" || args[0] === "logout") {
		if (args.length !== 2 || !args[1] || args[1].startsWith("-")) {
			error(
				`Name the server: ${APP_NAME} mcp ${args[0]} <name>, for example ${APP_NAME} mcp ${args[0]} higgsfield.`,
			);
			return 1;
		}
		return args[0] === "login" ? mcpLogin(args[1], deps, log, error) : mcpLogout(args[1], deps, log, error);
	}
	const result = await deps.manage(args);
	// relayevals.com lists this machine's MCP servers: the sync agent sends the change now rather than on its timer.
	if (result.changed) nudgeRemoteSync("connections");
	// First what was worked out for the person: the name made from the address, the current address used.
	for (const note of result.notes ?? []) log(note);
	const next = result.signInNext;
	if (!next || !deps.interactive) {
		log(result.message);
		return 0;
	}
	log(`${result.serverChange?.verb === "replaced" ? "Replaced" : "Added"} MCP server "${next.name}". It signs in.`);
	return (deps.signIn ?? signInAddedMcpServer)({
		name: next.name,
		url: next.url,
		authStorage: deps.authStorage,
		log,
		...(deps.error ? { error: deps.error } : {}),
	});
}

/** Where a server signs in, or why it does not: an added http server with OAuth, or Linear or Notion. */
function signInTarget(name: string, servers: Record<string, McpServerConfig>): { url: string } | { refusal: string } {
	const config = servers[name];
	const catalog = getCatalogEntry(name);
	if (config?.type === "stdio") return { refusal: `${name} runs on this machine and has no sign-in.` };
	if (config?.type === "http") {
		if (config.oauth === true) return { url: config.url };
		return {
			refusal: config.bearerTokenEnvVar
				? `${name} uses a token (${config.bearerTokenEnvVar}), not a sign-in. Change it with ${APP_NAME} env set ${config.bearerTokenEnvVar}.`
				: `${name} needs no sign-in.`,
		};
	}
	if (catalog) return { url: catalog.url };
	return {
		refusal: `There is no MCP server called ${name} on this machine. Add it first: ${APP_NAME} mcp add --url <address>`,
	};
}

/** `relay mcp login <name>`: the same sign-in `relay mcp add` runs, for a server already added. */
async function mcpLogin(
	name: string,
	deps: McpCliDeps,
	log: (line: string) => void,
	error: (line: string) => void,
): Promise<number> {
	const found = signInTarget(name, deps.servers() ?? {});
	if ("refusal" in found) {
		error(found.refusal);
		return 1;
	}
	if (!deps.interactive) {
		error(
			`Signing in to ${name} opens a browser and waits for you, so it needs a person at a terminal: run ${APP_NAME} mcp login ${name} there, or /mcp login ${name} inside ${APP_NAME}.`,
		);
		return 1;
	}
	return (deps.signIn ?? signInAddedMcpServer)({
		name,
		url: found.url,
		authStorage: deps.authStorage,
		log,
		error,
	});
}

/** `relay mcp logout <name>`: the sign-in goes, the server stays. */
function mcpLogout(name: string, deps: McpCliDeps, log: (line: string) => void, error: (line: string) => void): number {
	const servers = deps.servers() ?? {};
	if (!servers[name] && !getCatalogEntry(name)) {
		error(`There is no MCP server called ${name} on this machine.`);
		return 1;
	}
	deps.authStorage.reload();
	if (!deps.authStorage.get(`mcp:${name}`)) {
		log(`${name} was not signed in.`);
		return 0;
	}
	try {
		deps.authStorage.removeVerified(`mcp:${name}`);
	} catch (failure) {
		error(`The sign-in could not be removed: ${failure instanceof Error ? failure.message : String(failure)}`);
		return 1;
	}
	nudgeRemoteSync("connections");
	log(`Signed out of ${name}. The server stays added; sign in again with ${APP_NAME} mcp login ${name}.`);
	return 0;
}
