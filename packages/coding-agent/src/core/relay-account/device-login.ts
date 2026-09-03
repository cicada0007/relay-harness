/**
 * The device-login client.
 *
 * Every side effect is injected, so the whole protocol is testable without a
 * network, a clock or a terminal. Nothing here imports the agent's run path, and
 * nothing on the agent's run path imports this: signing in is optional, and an
 * unreachable or retired login endpoint must never be able to stop the agent from
 * doing the work someone actually installed it for.
 */

import { VERSION as RELAY_VERSION } from "../../config.js";
import { claimMessage, relayServerOrigin } from "./constants.js";
import { type ProducerIdentity, signClaim } from "./identity.js";

/** Injected so tests can drive the clock and the wire. */
export interface DeviceLoginPorts {
	fetch: typeof globalThis.fetch;
	sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
	now: () => number;
	env?: NodeJS.ProcessEnv;
}

export interface DeviceStart {
	deviceCode: string;
	/** Shown to the user, e.g. RLAY-C8ZV-WFCS. */
	userCode: string;
	/** Carries no code on purpose: a prefilled link is a link an attacker can mail. */
	verificationUri: string;
	expiresInSeconds: number;
	intervalSeconds: number;
}

export type StartOutcome =
	| { kind: "started"; start: DeviceStart }
	| { kind: "rejected"; detail: string }
	| { kind: "rate-limited"; retryAfterSeconds?: number }
	| { kind: "unreachable"; detail: string };

export type PollOutcome =
	| { kind: "granted"; token: string; producerId: string; githubLogin: string | null }
	| { kind: "expired" }
	| { kind: "cancelled" }
	| { kind: "error"; detail: string };

const REQUEST_TIMEOUT_MS = 10_000;
/** The server caps a code at 15 minutes; never poll past that whatever it reports. */
const MAX_LIFETIME_SECONDS = 900;
/** Transport blips are not a reason to abandon a login the user is completing. */
const MAX_TRANSPORT_FAILURES = 5;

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
		const started = await postJson(
			ports,
			`${origin}/api/device/start`,
			{
				producer_id: identity.producerId,
				public_key_pem: identity.publicKeyPem,
				nonce,
				signature: signClaim(identity, message),
				platform: devicePlatform(),
				// The body schema is strict and the version is bounded; a version string
				// with an unexpected character must not be the reason a login fails.
				...(deviceVersion() ? { relay_version: deviceVersion() } : {}),
			},
			signal,
		);
		if (started.status === 429) return { kind: "rate-limited", retryAfterSeconds: started.retryAfter };
		if (started.status === 401) return { kind: "rejected", detail: "the machine's claim was not accepted" };
		if (started.status !== 200) {
			return { kind: "unreachable", detail: `start returned ${started.status}` };
		}
		const body = started.body;
		if (typeof body.device_code !== "string" || typeof body.user_code !== "string") {
			return { kind: "unreachable", detail: "start returned an unexpected body" };
		}
		return {
			kind: "started",
			start: {
				deviceCode: body.device_code,
				userCode: body.user_code,
				verificationUri: typeof body.verification_uri === "string" ? body.verification_uri : `${origin}/device`,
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
				return { kind: "error", detail: error instanceof Error ? error.message : String(error) };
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
		if (error === "access_denied") return { kind: "error", detail: "the request was declined" };
		// 409 producer_already_claimed: this machine's identity is bound to a different
		// account, and a device code cannot re-bind it. Said plainly — the raw error
		// name is the one thing the reader cannot act on.
		if (error === "producer_already_claimed") {
			return {
				kind: "error",
				detail: "this machine is already linked to another Relay account — sign in as that GitHub user",
			};
		}
		if (error) return { kind: "error", detail: error };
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

function deviceVersion(): string | undefined {
	// Bounded by the server's regex; omit rather than fail the login.
	return /^[0-9A-Za-z.\-+]{1,32}$/u.test(RELAY_VERSION) ? RELAY_VERSION : undefined;
}
