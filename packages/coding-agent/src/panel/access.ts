/**
 * Who may use `relay panel` (D-54).
 *
 * The panel listens on loopback only. The link it prints carries a random token; opening it once swaps the token for
 * a cookie, so the address bar and history stop holding the secret. Every request must name this server's own
 * loopback host (a page elsewhere that points its own name at 127.0.0.1 is refused), and every write must come from
 * the panel's own page.
 */

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

export const PANEL_COOKIE = "relay_panel";

export interface PanelAccess {
	/** In the link `relay panel` prints. */
	token: string;
	/** What the cookie carries: derived from the token, so the token itself is never stored by the browser. */
	session: string;
}

export function createPanelAccess(token: string = randomBytes(24).toString("base64url")): PanelAccess {
	return { token, session: createHash("sha256").update(`relay-panel-session\0${token}`).digest("base64url") };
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

/** The loopback names this server answers to. */
export function allowedHost(host: string | undefined, port: number): boolean {
	return host === `127.0.0.1:${port}` || host === `localhost:${port}` || host === `[::1]:${port}`;
}

/** A write must come from a page this server served. */
export function sameOrigin(origin: string | undefined, host: string | undefined): boolean {
	return origin !== undefined && host !== undefined && origin === `http://${host}`;
}
