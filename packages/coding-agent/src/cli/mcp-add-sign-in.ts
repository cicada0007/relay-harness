/**
 * `relay mcp add <name> --url <url>`, as one step (founder, 4 Oct 2026): with no auth flag the server is asked what it
 * needs (`detectMcpAuth`), and when it turns out to sign in, a person at this terminal signs in right here, as
 * `relay login` does: the page opens in the browser, this waits (at most 10 minutes; Ctrl-C stops it), and the server
 * is checked once the sign-in lands. The server stays saved either way, so a sign-in stopped or failed is finished
 * later with /mcp login.
 *
 * Nobody at the terminal (a pipe, a script, CI): nothing waits, and the reply says to run /mcp login.
 */

import { createMcpOAuthProvider } from "@relay/ai/mcp";
import { registerOAuthProvider } from "@relay/ai/oauth";
import { APP_NAME, getAgentDir } from "../config.js";
import type { AuthStorage } from "../core/auth-storage.js";
import { checkMcpServer, type McpTarget } from "../core/connections/mcp-probe.js";
import { BackgroundSignIns, type SignInEnd } from "../core/connections/signins.js";
import { nudgeRemoteSync } from "../core/fleet/nudge.js";
import type { McpManagementResult } from "../core/mcp/mcp-command.js";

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
	const later = `${name} is saved and needs a sign-in: run /mcp login ${name} in ${APP_NAME}.`;
	registerOAuthProvider(createMcpOAuthProvider({ server: name, label: name, url }));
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
		const reason = end?.ok === false ? end.reason : "no answer";
		// A refusal the server gave is already a sentence ("Higgsfield refused the sign-in: …"); anything else is said so.
		error(`${/[.!?]$/u.test(reason) ? reason : `The sign-in did not finish: ${reason}.`} ${later}`);
		return 1;
	}
	nudgeRemoteSync("connections");
	const target: McpTarget = { name, url, auth: "oauth", bindToUrl: true };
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
	error(`Signed in to ${name}, but it is not working yet: ${check.message ?? "it did not answer"}`);
	return 1;
}

export interface McpCliDeps {
	/** What `relay mcp <args>` does to the settings; `runMcpManagementCommand` with this machine's stores. */
	manage: (args: string[]) => Promise<McpManagementResult>;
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
