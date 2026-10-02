/**
 * Who may use `relay panel` (D-54).
 *
 * The panel listens on loopback only. The link it prints carries a random token; opening it once swaps the token for
 * a cookie, so the address bar and history stop holding the secret. Every request must name this server's own
 * loopback host (a page elsewhere that points its own name at 127.0.0.1 is refused), and every write must come from
 * the panel's own page.
 *
 * A second `panel` or `dashboard` on the same machine opens the running panel rather than starting another (DASH-14).
 * It gets a link of its own, good once, by proving it holds the key the running panel wrote to the agent folder
 * (`running.ts` says why that is safe).
 */

import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";

export const PANEL_COOKIE = "relay_panel";

export interface PanelAccess {
	/** In the link `relay panel` prints. */
	token: string;
	/** What the cookie carries: derived from the token, so the token itself is never stored by the browser. */
	session: string;
	/**
	 * Proves that a caller can read this machine's agent folder (DASH-14). The running panel writes it to a 0600 file, and
	 * a second start proves it holds it to be given a one-time link. Unrelated to the token, and never sent: each side
	 * proves it with an HMAC (`localProof`).
	 */
	localKey: string;
}

export function createPanelAccess(token: string = randomSecret(), localKey: string = randomSecret()): PanelAccess {
	return {
		token,
		session: createHash("sha256").update(`relay-panel-session\0${token}`).digest("base64url"),
		localKey,
	};
}

/** Compares two secrets in time that does not depend on where they differ. */
export function sameSecret(given: string | undefined, expected: string): boolean {
	if (given === undefined) {
		return false;
	}
	const left = createHash("sha256").update(given).digest();
	const right = createHash("sha256").update(expected).digest();
	return timingSafeEqual(left, right);
}

export function cookieValue(header: string | undefined, name: string): string | undefined {
	if (!header) {
		return undefined;
	}
	for (const part of header.split(";")) {
		const index = part.indexOf("=");
		if (index > 0 && part.slice(0, index).trim() === name) {
			return decodeURIComponent(part.slice(index + 1).trim());
		}
	}
	return undefined;
}

export function sessionCookie(access: PanelAccess): string {
	return `${PANEL_COOKIE}=${encodeURIComponent(access.session)}; Path=/; HttpOnly; SameSite=Strict`;
}

/**
 * A chat's own link, `/sessions/<id>`, which relayevals.com's chat list opens ("Open in Relay panel"). The id is a
 * session file's name, as the Sessions page opens it.
 */
export const CHAT_LINK = /^\/sessions\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})\/?$/u;

/**
 * The chat a locked browser asked for, kept until the panel's link signs it in, so it lands on that chat. It says
 * where to go, never who may: only the panel's own link signs a browser in.
 */
export const PANEL_NEXT_COOKIE = "relay_panel_next";
const NEXT_COOKIE_SECONDS = 10 * 60;

export function nextChatCookie(id: string): string {
	return `${PANEL_NEXT_COOKIE}=${encodeURIComponent(id)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${NEXT_COOKIE_SECONDS}`;
}

export function clearNextChatCookie(): string {
	return `${PANEL_NEXT_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`;
}

/** The chat a `relay_panel_next` cookie names, when it names one in the shape of a chat's link. */
export function nextChat(header: string | undefined): string | undefined {
	const id = cookieValue(header, PANEL_NEXT_COOKIE);
	return id !== undefined && CHAT_LINK.test(`/sessions/${id}`) ? id : undefined;
}

/** The loopback names this server answers to. */
export function allowedHost(host: string | undefined, port: number): boolean {
	return host === `127.0.0.1:${port}` || host === `localhost:${port}` || host === `[::1]:${port}`;
}

/** A write must come from a page this server served. */
export function sameOrigin(origin: string | undefined, host: string | undefined): boolean {
	return origin !== undefined && host !== undefined && origin === `http://${host}`;
}

/** A request a browser sent. Browsers add Origin or Sec-Fetch-* headers to what a page asks for; a program does not. */
export function sentByBrowser(headers: IncomingHttpHeaders): boolean {
	return (
		headers.origin !== undefined || headers["sec-fetch-site"] !== undefined || headers["sec-fetch-mode"] !== undefined
	);
}

/**
 * An HMAC of the parts under the local key. The caller and the running panel each show they hold the key this way, so
 * the key never crosses the socket.
 */
export function localProof(key: string, ...parts: string[]): string {
	return createHmac("sha256", key).update(parts.join("\0")).digest("base64url");
}

/** How long a one-time link lasts: time to open it, and short enough that a copy left in scrollback is soon worthless. */
export const ONE_TIME_LINK_MS = 5 * 60_000;
/** A caller that asks again and again only ever holds the newest few. */
const MAX_ONE_TIME_LINKS = 16;

/**
 * The links a running panel gives a second `panel` or `dashboard` (DASH-14). The link printed at start lasts as long as
 * the panel; each of these signs one browser in, once, within ONE_TIME_LINK_MS.
 */
export class OneTimeLinks {
	private links: Array<{ token: string; expiresAt: number }> = [];

	constructor(private readonly now: () => number = Date.now) {}

	mint(): string {
		this.prune();
		const token = randomSecret();
		this.links.push({ token, expiresAt: this.now() + ONE_TIME_LINK_MS });
		if (this.links.length > MAX_ONE_TIME_LINKS) this.links.shift();
		return token;
	}

	/** True once for a live link: using it spends it. */
	redeem(given: string | undefined): boolean {
		if (given === undefined) return false;
		this.prune();
		const index = this.links.findIndex((link) => sameSecret(given, link.token));
		if (index === -1) return false;
		this.links.splice(index, 1);
		return true;
	}

	private prune(): void {
		const now = this.now();
		this.links = this.links.filter((link) => link.expiresAt > now);
	}
}

function randomSecret(): string {
	return randomBytes(24).toString("base64url");
}
