/**
 * Talking to GitHub's OIDC endpoint and to Relay's exchange.
 *
 * `relay ci auth` is a setup step a workflow runs once, before verifying.
 * Everything after it must still work when this endpoint is unreachable — the
 * job simply has no CI credential, which is the free behaviour and not a
 * failure of the agent.
 *
 * WRITTEN AGAINST THE WIRE, not ported. The request and response shapes below
 * are the server's contract (POST /api/ci/exchange is `.strict()`: exactly
 * `token` and `public_key_spki`), so the authority for this file is the server,
 * not the gate's copy of the same client. Two clients of one strict endpoint
 * cannot drift in a way the endpoint will accept.
 */

import { DEFAULT_RELAY_ORIGIN } from "../relay-account/constants.js";

/**
 * The OIDC audience. Same bytes as the account origin, and read from it so the
 * two cannot drift — a token minted for one and checked against the other is
 * rejected with an error that names no cause.
 */
export const CI_AUDIENCE_DEFAULT = DEFAULT_RELAY_ORIGIN;

const OIDC_TIMEOUT_MS = 10_000;
const EXCHANGE_TIMEOUT_MS = 15_000;

export interface ExchangeResult {
	readonly attestation: Record<string, unknown>;
	readonly credentialId: string;
	readonly expiresIn: number;
	/** The org baseline, so the gate can compare it offline. Undefined when none. */
	readonly orgPolicy: Record<string, unknown> | undefined;
}

/**
 * Ask the runner for an OIDC token.
 *
 * GitHub injects ACTIONS_ID_TOKEN_REQUEST_URL and _TOKEN into a job that
 * declared `permissions: id-token: write`. Their ABSENCE is the single most
 * common misconfiguration and it surfaces much later as a confusing refusal,
 * so it is detected here and reported as the missing permission it is.
 */
export async function requestOidcToken(input: {
	readonly audience: string;
	readonly env?: NodeJS.ProcessEnv;
}): Promise<{ readonly token: string } | { readonly error: string }> {
	const env = input.env ?? process.env;
	const url = env.ACTIONS_ID_TOKEN_REQUEST_URL;
	const requestToken = env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
	if (!url || !requestToken) {
		return {
			error: "This job cannot request an OIDC token. Add `permissions:` with `id-token: write` to the workflow or job.",
		};
	}

	const controller = new AbortController();
	const timer = setTimeout(() => {
		controller.abort();
	}, OIDC_TIMEOUT_MS);
	try {
		/* THE SIGNAL IS PASSED, and the original this was written from does not
         pass it: it builds the controller and the timer, then calls fetch with
         headers alone, so the abort fires into nothing and a hung endpoint
         hangs the step forever. A timeout that cannot time anything out is
         worse than no timeout, because it reads like a solved problem. */
		const response = await fetch(`${url}&audience=${encodeURIComponent(input.audience)}`, {
			headers: { authorization: `Bearer ${requestToken}` },
			signal: controller.signal,
		});
		if (!response.ok) {
			return { error: `GitHub refused an OIDC token (HTTP ${response.status}).` };
		}
		const json = (await response.json()) as { value?: unknown };
		if (typeof json.value !== "string" || json.value.length === 0) {
			return { error: "GitHub returned no OIDC token." };
		}
		return { token: json.value };
	} catch (error) {
		return { error: error instanceof Error ? error.message : "could not reach GitHub" };
	} finally {
		clearTimeout(timer);
	}
}

/** Exchange the OIDC token for an attestation over the ephemeral public key. */
export async function exchangeForAttestation(input: {
	readonly server: string;
	readonly token: string;
	readonly publicKeySpki: string;
}): Promise<ExchangeResult | { readonly error: string }> {
	const controller = new AbortController();
	const timer = setTimeout(() => {
		controller.abort();
	}, EXCHANGE_TIMEOUT_MS);
	try {
		/* NO AUTHORIZATION HEADER, and that is deliberate on the server's side:
         the OIDC token in the body IS the credential. */
		const response = await fetch(`${input.server}/api/ci/exchange`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ token: input.token, public_key_spki: input.publicKeySpki }),
			signal: controller.signal,
		});
		if (!response.ok) {
			/* The server answers undifferentiated on purpose — an endpoint that
            distinguished "unregistered" from "unpaid" would be a way to ask
            who the customers are — so only the two statuses a person can act
            on become sentences. */
			const hint =
				response.status === 401
					? "the OIDC token was refused — check the workflow's `audience` matches the server"
					: response.status === 403
						? "this repository is not registered to a team on the Team plan"
						: `HTTP ${response.status}`;
			return { error: `Exchange failed: ${hint}.` };
		}
		const json = (await response.json()) as {
			attestation?: unknown;
			credential_id?: unknown;
			expires_in?: unknown;
			org_policy?: unknown;
		};
		if (json.attestation === null || typeof json.attestation !== "object") {
			return { error: "The server returned no attestation." };
		}
		const orgPolicy = json.org_policy;
		return {
			/* The attestation is OPAQUE here. This binary never parses, validates
            or verifies it — all schema knowledge lives on the server that signs
            it and in the verifier that checks it, so passing the blob through
            verbatim is the whole contract. */
			attestation: json.attestation as Record<string, unknown>,
			credentialId: String(json.credential_id ?? ""),
			expiresIn: typeof json.expires_in === "number" ? json.expires_in : 900,
			orgPolicy:
				orgPolicy !== null && typeof orgPolicy === "object" ? (orgPolicy as Record<string, unknown>) : undefined,
		};
	} catch (error) {
		return { error: error instanceof Error ? error.message : "could not reach the server" };
	} finally {
		clearTimeout(timer);
	}
}
