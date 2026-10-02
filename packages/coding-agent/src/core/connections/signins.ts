/**
 * SIGN-INS STARTED FROM relayevals.com, finished in this machine's browser (Connections §3: `mcp.signin`,
 * `connection.signin`, and `mcp.add` with OAuth).
 *
 * The sign-in is the one the terminal runs (`authStorage.login`: PKCE, with the callback on localhost), run in the sync
 * agent's own process without blocking its loop: the command is acked as soon as the browser page is open, and the
 * sign-in finishes, fails or times out (10 minutes) on its own. When it ends, a notice says so in every running
 * terminal (`notices.ts`), the server or provider is checked for real, and a sync is woken so the dashboard hears it.
 *
 * WHO CAN SIGN IN THIS WAY. Only a sign-in that needs nothing but the browser on this machine: an MCP server's OAuth,
 * and a provider whose sign-in waits for its own localhost callback (ChatGPT's). A device-code sign-in needs its code
 * read off a screen, and Claude Pro/Max signs in through Claude's own program in a terminal; neither can be finished
 * from here, so neither is offered (`canSignIn` is false for them).
 */

import { getOAuthProvider, type OAuthLoginCallbacks } from "@relay/ai/oauth";
import { describeNoBrowser, detectNoBrowser } from "../../utils/headless.js";
import { openUrl } from "../../utils/open-url.js";
import type { AuthStorage } from "../auth-storage.js";
import { CLAUDE_PLAN_PROVIDER } from "../claude-plan/provider.js";

export const SIGN_IN_TIMEOUT_MS = 10 * 60 * 1000;
/** How long to wait for the sign-in to say which page to open before reporting that it could not start. */
const OPEN_WAIT_MS = 30_000;

export type SignInEnd = { ok: true } | { ok: false; reason: string };

export interface SignInStart {
	/** "opened": the page is open now; "running": one was already open, and it still waits. */
	state: "opened" | "running";
}

export interface BackgroundSignInDeps {
	authStorage: AuthStorage;
	/** Opens a page in this machine's browser; `open`/`xdg-open` by default. */
	openUrl?: (url: string) => void;
	/** Why no browser opens here, or undefined; read from this process's environment by default. */
	noBrowser?: () => string | undefined;
	timeoutMs?: number;
}

/** Whether a provider's own sign-in can finish with nothing but this machine's browser. */
export function canSignInFromHere(providerId: string, env: NodeJS.ProcessEnv = process.env): boolean {
	if (providerId === CLAUDE_PLAN_PROVIDER || providerId.startsWith("mcp:")) return false;
	if (detectNoBrowser(env)) return false;
	const provider = getOAuthProvider(providerId);
	return provider !== undefined && provider.usesCallbackServer === true && provider.usesDeviceCode !== true;
}

/** Why no browser opens on this machine, as a sentence, or undefined when one does. */
export function noBrowserHere(env: NodeJS.ProcessEnv = process.env): string | undefined {
	const reason = detectNoBrowser(env);
	return reason ? describeNoBrowser(reason) : undefined;
}

interface Running {
	abort: AbortController;
	/** Settles once the sign-in has ended and what follows it (the check, the notice) is done. */
	finished: Promise<void>;
}

/** One sign-in per provider at a time, for the life of the sync agent. */
export class BackgroundSignIns {
	private readonly running = new Map<string, Running>();

	constructor(private readonly deps: BackgroundSignInDeps) {}

	isRunning(providerId: string): boolean {
		return this.running.has(providerId);
	}

	/** Resolves when every sign-in running now has ended; for tests and for a clean stop. */
	async settled(): Promise<void> {
		await Promise.all([...this.running.values()].map((entry) => entry.finished));
	}

	cancelAll(): void {
		for (const entry of this.running.values()) entry.abort.abort();
	}

	/**
	 * Starts `providerId`'s sign-in and resolves once its page is open in the browser (or one already was). Rejects with
	 * plain words when it cannot start. `onEnd` is called once, when it finishes, fails or times out.
	 */
	async start(providerId: string, onEnd: (end: SignInEnd) => void | Promise<void>): Promise<SignInStart> {
		if (this.running.has(providerId)) return { state: "running" };
		const noBrowser = (this.deps.noBrowser ?? noBrowserHere)();
		if (noBrowser) throw new Error(noBrowser);
		if (!getOAuthProvider(providerId)) throw new Error("This machine has no sign-in for it.");
		const abort = new AbortController();
		const timer = setTimeout(() => abort.abort(), this.deps.timeoutMs ?? SIGN_IN_TIMEOUT_MS);
		timer.unref?.();
		const open = this.deps.openUrl ?? openUrl;
		let opened: (() => void) | undefined;
		const pageOpen = new Promise<void>((resolve) => {
			opened = resolve;
		});
		const stopped = new Promise<never>((_resolve, reject) => {
			abort.signal.addEventListener(
				"abort",
				() => reject(new Error("The sign-in was not finished within 10 minutes. Start it again.")),
				{ once: true },
			);
		});
		const callbacks: OAuthLoginCallbacks = {
			onAuth: (info) => {
				open(info.url);
				opened?.();
			},
			// Nobody is at this process to answer a question or paste a code: the browser's callback is the only way in.
			onPrompt: () => Promise.reject(new Error("The sign-in did not come back from the browser. Start it again.")),
			// Never answered, only given up: when the time is up this ends the wait for the browser's callback, which is
			// what lets the sign-in close its localhost port instead of holding it for the life of this process.
			onManualCodeInput: () =>
				new Promise<string>((_resolve, reject) => {
					abort.signal.addEventListener("abort", () => reject(new Error("Sign-in cancelled.")), { once: true });
				}),
			onSelect: (prompt) => Promise.resolve(prompt.options[0]?.id),
			signal: abort.signal,
		};
		const login = this.deps.authStorage.login(providerId, callbacks);
		const done = Promise.race([login, stopped]).then(
			(saved): SignInEnd =>
				saved.saved
					? { ok: true }
					: { ok: false, reason: `The sign-in could not be saved: ${saved.error.message}` },
			(error: unknown): SignInEnd => ({ ok: false, reason: error instanceof Error ? error.message : String(error) }),
		);
		// A login that never resolves (a callback that never comes) is let go once the time is up.
		login.catch(() => undefined);
		const finished = done.then(async (end) => {
			clearTimeout(timer);
			try {
				await onEnd(end);
			} catch {
				// What happens after a sign-in never undoes it.
			} finally {
				this.running.delete(providerId);
			}
		});
		this.running.set(providerId, { abort, finished });
		const outcome = await Promise.race([
			pageOpen.then(() => "open" as const),
			done.then((end) => end),
			new Promise<"slow">((resolve) => setTimeout(() => resolve("slow"), OPEN_WAIT_MS).unref?.()),
		]);
		if (outcome === "open") return { state: "opened" };
		if (outcome === "slow") {
			abort.abort();
			throw new Error("The sign-in page did not open within 30 seconds.");
		}
		if (outcome.ok) return { state: "opened" };
		throw new Error(outcome.reason);
	}
}
