/**
 * The device-login client.
 *
 * Every side effect is injected, so the whole protocol is testable without a
 * network, a clock or a terminal. Nothing here imports the agent's run path, and
 * nothing on the agent's run path imports this: signing in is optional, and an
 * unreachable or retired login endpoint must never be able to stop the agent from
 * doing the work someone actually installed it for.
 */

import { hostname } from "node:os";
import { VERSION as RELAY_VERSION } from "../../config.js";
import { claimMessage, relayServerOrigin } from "./constants.js";
import { type ProducerIdentity, signClaim } from "./identity.js";
import { displayNameOf } from "./plan.js";

/** Injected so tests can drive the clock and the wire. */
export interface DeviceLoginPorts {
	fetch: typeof globalThis.fetch;
	sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
	now: () => number;
	env?: NodeJS.ProcessEnv;
	/** The machine's name; `os.hostname()` unless a test says otherwise. */
	hostname?: () => string;
}

export interface DeviceStart {
	deviceCode: string;
	/** Shown to the user, e.g. RLAY-C8ZV-WFCS. */
	userCode: string;
	/** The short page, with no code in it: the one printed, for typing on another device. */
	verificationUri: string;
	/**
	 * The same page with this code filled in (RFC 8628 §3.3.1), when the server sends one: the page a sign-in OPENS in
	 * the browser here, so nobody has to type the code. Never printed. A prefilled link is one an attacker could mail,
	 * which is why the page only fills the field: it still shows the machine asking and waits for Approve.
	 */
	verificationUriComplete?: string;
	expiresInSeconds: number;
	intervalSeconds: number;
}

/**
 * Why a sign-in was started, sent with the code request so relayevals.com can count which moments bring people in
 * (D-71). Only ever sent when the person chose to sign in.
 */
export type DeviceLoginReason = "spend-gate" | "heads-up" | "grace" | "first-run" | "login";

/**
 * The ways in relayevals.com offers, as its sign-in providers are named (D-81, amended 24 Oct 2026): GitHub, Google,
 * Agent ID (AgentMail's "Sign in with AgentID") and an email sign-in link. The one a person picks in the terminal goes to
 * the site as `?via=` on the page the browser opens, so the site shows that one's button first. The site decides
 * what it offers: a provider it does not offer is ignored there and its own choice stands.
 */
export type SignInProvider = "github" | "google" | "agentid" | "email";

/** The query parameter that carries the choice. */
export const SIGN_IN_PROVIDER_PARAM = "via";

/**
 * The page to open with the person's choice on it: `page` with `?via=<choice>` added, or `page` as it is when
 * there is no choice or it is not a URL. Only the opened page carries it; the short page a person types stays short.
 */
export function signInPageFor(page: string, provider: SignInProvider | undefined): string {
	if (provider === undefined) return page;
	try {
		const url = new URL(page);
		url.searchParams.set(SIGN_IN_PROVIDER_PARAM, provider);
		return url.toString();
	} catch {
		return page;
	}
}

export type StartOutcome =
	| { kind: "started"; start: DeviceStart }
	| { kind: "rejected"; detail: string }
	| { kind: "rate-limited"; retryAfterSeconds?: number }
	| { kind: "unreachable"; detail: string };

export type PollOutcome =
	| {
			kind: "granted";
			token: string;
			producerId: string;
			githubLogin: string | null;
			/** The name the site says for an account with no GitHub login (Google, Agent ID): plan.md item 14. */
			displayName?: string;
	  }
	| { kind: "expired" }
	/** The person declined the code on the sign-in page. Like "expired", a new code is one keypress away. */
	| { kind: "denied" }
	| { kind: "cancelled" }
	/** `cause` says whether the site was out of reach, refused the machine, or answered something else (D-72). */
	| { kind: "error"; detail: string; cause?: "transport" | "already-claimed" | "server" };

const REQUEST_TIMEOUT_MS = 10_000;
/** The server caps a code at 15 minutes; never poll past that whatever it reports. */
const MAX_LIFETIME_SECONDS = 900;
/** Transport blips are not a reason to abandon a login the user is completing. */
const MAX_TRANSPORT_FAILURES = 5;
/** The longest machine label the server stores. */
const MAX_LABEL_CHARACTERS = 64;

async function postJson(
	ports: DeviceLoginPorts,
	url: string,
	body: unknown,
	signal: AbortSignal,
): Promise<{ status: number; body: Record<string, unknown>; retryAfter?: number }> {
	const timeout = new AbortController();
	const timer = setTimeout(() => timeout.abort(), REQUEST_TIMEOUT_MS);
	const onAbort = () => timeout.abort();
	signal.addEventListener("abort", onAbort, { once: true });
	try {
		const response = await ports.fetch(url, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
			signal: timeout.signal,
		});
		const retryAfterHeader = response.headers.get("retry-after");
		let parsed: Record<string, unknown> = {};
		try {
			parsed = (await response.json()) as Record<string, unknown>;
		} catch {
			// A body-less or non-JSON response is still a status worth acting on.
		}
		return {
			status: response.status,
			body: parsed,
			retryAfter: retryAfterHeader ? Number(retryAfterHeader) : undefined,
		};
	} finally {
		clearTimeout(timer);
		signal.removeEventListener("abort", onAbort);
	}
}

/**
 * Fetch a nonce and immediately spend it.
 *
 * These are one round trip on purpose: the nonce lives 60 seconds and the server
 * consumes it with a DELETE … RETURNING, so there is no version of this that
 * fetches a nonce, renders a screen, waits for a keypress, and then starts.
 */
export async function startDeviceLogin(
	identity: ProducerIdentity,
	ports: DeviceLoginPorts,
	signal: AbortSignal,
	reason?: DeviceLoginReason,
): Promise<StartOutcome> {
	const origin = relayServerOrigin(ports.env ?? process.env);
	try {
		const challenge = await postJson(ports, `${origin}/api/device/challenge`, {}, signal);
		if (challenge.status === 429) {
			return { kind: "rate-limited", retryAfterSeconds: challenge.retryAfter };
		}
		const nonce = typeof challenge.body.nonce === "string" ? challenge.body.nonce : undefined;
		if (!nonce) return { kind: "unreachable", detail: `challenge returned ${challenge.status}` };

		const message = claimMessage({ origin, producerId: identity.producerId, nonce });
		const label = labelOf(ports);
		const startBody = (optional: { label: boolean; reason: boolean }): Record<string, string> => ({
			producer_id: identity.producerId,
			public_key_pem: identity.publicKeyPem,
			nonce,
			signature: signClaim(identity, message),
			platform: devicePlatform(),
			// The body schema is strict and the version is bounded; a version string
			// with an unexpected character must not be the reason a login fails.
			...(deviceVersion() ? { relay_version: deviceVersion() } : {}),
			...(optional.label && label !== undefined ? { machine_label: label } : {}),
			...(optional.reason && reason !== undefined ? { reason } : {}),
		});
		/* AN OLDER SERVER REFUSES WHAT IT DOES NOT KNOW. Its schema is strict, so
		   an unknown field is a 400 — and the 400 comes before the nonce is spent,
		   so the same request with less in it is one it would have accepted. The
		   reason goes first (D-71), then the label: why someone signed in, and a
		   name on a card, are never the reason a sign-in fails. */
		const bodies = [
			{ label: true, reason: true },
			...(reason !== undefined ? [{ label: true, reason: false }] : []),
			...(label !== undefined ? [{ label: false, reason: false }] : []),
		];
		let started = await postJson(ports, `${origin}/api/device/start`, startBody(bodies[0]!), signal);
		for (const optional of bodies.slice(1)) {
			if (started.status !== 400) break;
			started = await postJson(ports, `${origin}/api/device/start`, startBody(optional), signal);
		}
		if (started.status === 429) return { kind: "rate-limited", retryAfterSeconds: started.retryAfter };
		if (started.status === 401) return { kind: "rejected", detail: "the machine's claim was not accepted" };
		if (started.status !== 200) {
			return { kind: "unreachable", detail: `start returned ${started.status}` };
		}
		const body = started.body;
		if (typeof body.device_code !== "string" || typeof body.user_code !== "string") {
			return { kind: "unreachable", detail: "start returned an unexpected body" };
		}
		const verificationUriComplete = onOrigin(body.verification_uri_complete, origin);
		return {
			kind: "started",
			start: {
				deviceCode: body.device_code,
				userCode: body.user_code,
				verificationUri: typeof body.verification_uri === "string" ? body.verification_uri : `${origin}/device`,
				...(verificationUriComplete ? { verificationUriComplete } : {}),
				expiresInSeconds: typeof body.expires_in === "number" ? body.expires_in : MAX_LIFETIME_SECONDS,
				intervalSeconds: typeof body.interval === "number" ? body.interval : 5,
			},
		};
	} catch (error) {
		if (signal.aborted) return { kind: "unreachable", detail: "cancelled" };
		return { kind: "unreachable", detail: error instanceof Error ? error.message : String(error) };
	}
}

/**
 * A page from the server that is on the server's own origin, or undefined.
 *
 * The prefilled page is opened in a browser without anyone reading it first, so it must be on the origin this sign-in
 * talks to: one anywhere else is ignored, and the short page is opened instead. Starting with the origin and a slash
 * also keeps it from reading as an option to `open` or `xdg-open`.
 */
function onOrigin(value: unknown, origin: string): string | undefined {
	if (typeof value !== "string" || !value.startsWith(`${origin}/`)) return undefined;
	try {
		return new URL(value).origin === new URL(origin).origin ? value : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Poll until the person approves, the code dies, or the caller gives up.
 *
 * Resolves once and never throws — the caller renders an outcome, and a login that
 * threw into a TUI would take the setup flow with it.
 */
export async function awaitDeviceGrant(
	start: DeviceStart,
	ports: DeviceLoginPorts,
	signal: AbortSignal,
): Promise<PollOutcome> {
	const origin = relayServerOrigin(ports.env ?? process.env);
	let intervalMs = Math.max(start.intervalSeconds, 1) * 1000;
	const deadline = ports.now() + Math.min(start.expiresInSeconds, MAX_LIFETIME_SECONDS) * 1000;
	let transportFailures = 0;

	for (;;) {
		if (signal.aborted) return { kind: "cancelled" };
		if (ports.now() >= deadline) return { kind: "expired" };
		// Sleep first: the code was created moments ago and cannot already be approved,
		// so an immediate poll only spends rate-limit budget.
		await ports.sleep(intervalMs, signal);
		if (signal.aborted) return { kind: "cancelled" };

		let response: Awaited<ReturnType<typeof postJson>>;
		try {
			response = await postJson(ports, `${origin}/api/device/token`, { device_code: start.deviceCode }, signal);
		} catch (error) {
			if (signal.aborted) return { kind: "cancelled" };
			transportFailures += 1;
			if (transportFailures > MAX_TRANSPORT_FAILURES) {
				return {
					kind: "error",
					detail: error instanceof Error ? error.message : String(error),
					cause: "transport",
				};
			}
			continue;
		}
		transportFailures = 0;

		if (response.status === 200 && typeof response.body.access_token === "string") {
			return {
				kind: "granted",
				token: response.body.access_token,
				producerId: typeof response.body.producer_id === "string" ? response.body.producer_id : start.deviceCode,
				githubLogin: typeof response.body.github_login === "string" ? response.body.github_login : null,
				...displayNameOf(response.body),
			};
		}
		if (response.status === 429) {
			intervalMs = Math.max(intervalMs, (response.retryAfter ?? 0) * 1000, intervalMs + 5_000);
			continue;
		}
		const error = typeof response.body.error === "string" ? response.body.error : "";
		if (error === "authorization_pending") continue;
		if (error === "slow_down") {
			intervalMs += 5_000;
			continue;
		}
		if (error === "expired_token") return { kind: "expired" };
		if (error === "access_denied") return { kind: "denied" };
		// 409 producer_already_claimed: this machine's identity is bound to a different
		// account, and a device code cannot re-bind it. Said plainly — the raw error
		// name is the one thing the reader cannot act on.
		if (error === "producer_already_claimed") {
			return {
				kind: "error",
				detail: "this machine is already linked to another Relay account — sign in as that GitHub user",
				cause: "already-claimed",
			};
		}
		if (error) return { kind: "error", detail: error, cause: "server" };
	}
}

/* ── the email way in (relayevals.com's POST /api/device/email and /email/verify) ─────────────────────────────────── */

/**
 * What asking for a sign-in email came to. The site answers every well-formed address the same way, so "sent" says
 * nothing about whether the address has an account. A site without the email way (it answers 404, or 503
 * `not_configured`) is "unavailable": the terminal offers another way, never an error.
 */
export type EmailSendOutcome =
	| { kind: "sent"; expiresInSeconds: number; codeLength: number }
	| { kind: "invalid-email" }
	| { kind: "expired" }
	| { kind: "rate-limited"; retryAfterSeconds?: number }
	| { kind: "unavailable" }
	| { kind: "unreachable"; detail: string };

/** What sending the typed code came to. Five wrong codes and that email's code is dead; its link still works. */
export type EmailVerifyOutcome =
	| { kind: "approved" }
	| { kind: "wrong" }
	| { kind: "too-many" }
	| { kind: "unavailable" }
	| { kind: "unreachable"; detail: string };

/**
 * Asks relayevals.com to email a sign-in link and a code for this device code (D-81, amended 24 Oct 2026). Never
 * throws. The device code is the only credential, and only this terminal holds it.
 */
export async function sendSignInEmail(
	start: Pick<DeviceStart, "deviceCode">,
	email: string,
	ports: DeviceLoginPorts,
	signal: AbortSignal,
): Promise<EmailSendOutcome> {
	const origin = relayServerOrigin(ports.env ?? process.env);
	try {
		const response = await postJson(
			ports,
			`${origin}/api/device/email`,
			{ device_code: start.deviceCode, email },
			signal,
		);
		const error = typeof response.body.error === "string" ? response.body.error : "";
		if (response.status === 200 && response.body.sent === true) {
			return {
				kind: "sent",
				expiresInSeconds: typeof response.body.expires_in === "number" ? response.body.expires_in : 900,
				codeLength: typeof response.body.code_length === "number" ? response.body.code_length : 6,
			};
		}
		if (response.status === 404 || error === "not_configured") return { kind: "unavailable" };
		if (response.status === 429) {
			return { kind: "rate-limited", ...(response.retryAfter ? { retryAfterSeconds: response.retryAfter } : {}) };
		}
		if (error === "invalid_email") return { kind: "invalid-email" };
		if (error === "expired_token") return { kind: "expired" };
		return { kind: "unreachable", detail: `the email request returned ${response.status}` };
	} catch (error) {
		return { kind: "unreachable", detail: error instanceof Error ? error.message : String(error) };
	}
}

/** Sends the code the person typed. The next token poll gets the token once it is approved. Never throws. */
export async function verifySignInEmailCode(
	start: Pick<DeviceStart, "deviceCode">,
	code: string,
	ports: DeviceLoginPorts,
	signal: AbortSignal,
): Promise<EmailVerifyOutcome> {
	const origin = relayServerOrigin(ports.env ?? process.env);
	try {
		const response = await postJson(
			ports,
			`${origin}/api/device/email/verify`,
			{ device_code: start.deviceCode, code },
			signal,
		);
		if (response.status === 200 && response.body.approved === true) return { kind: "approved" };
		if (response.status === 404) return { kind: "unavailable" };
		if (response.status === 429 || response.body.error === "too_many_attempts") return { kind: "too-many" };
		if (response.status === 400) return { kind: "wrong" };
		return { kind: "unreachable", detail: `the code check returned ${response.status}` };
	} catch (error) {
		return { kind: "unreachable", detail: error instanceof Error ? error.message : String(error) };
	}
}

function devicePlatform(): string {
	switch (process.platform) {
		case "darwin":
		case "linux":
		case "win32":
			return process.platform;
		default:
			return "other";
	}
}

/**
 * What the machine is called, for its owner's list of machines on relayevals.com.
 *
 * The hostname, with anything that is not printable taken out, runs of
 * whitespace made one space, and cut to 64 characters — the server's limit, in
 * characters rather than bytes, so a name is cut where a person would cut it.
 * Undefined when nothing printable is left, and then nothing is sent.
 *
 * A hostname often carries a person's name ("Dana's MacBook Pro"), which is
 * why the server shows it to that account alone and to no team or staff page.
 */
export function machineLabel(name: string): string | undefined {
	// Whitespace first, so a tab or a newline becomes a space rather than vanishing with the other control characters.
	const printable = name
		.replace(/\s/gu, " ")
		.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, "")
		.replace(/ {2,}/gu, " ")
		.trim();
	const label = Array.from(printable).slice(0, MAX_LABEL_CHARACTERS).join("").trim();
	return label.length > 0 ? label : undefined;
}

function labelOf(ports: DeviceLoginPorts): string | undefined {
	try {
		return machineLabel((ports.hostname ?? hostname)());
	} catch {
		return undefined;
	}
}

function deviceVersion(): string | undefined {
	// Bounded by the server's regex; omit rather than fail the login.
	return /^[0-9A-Za-z.\-+]{1,32}$/u.test(RELAY_VERSION) ? RELAY_VERSION : undefined;
}
