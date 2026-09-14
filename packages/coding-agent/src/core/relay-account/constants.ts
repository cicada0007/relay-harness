/**
 * Identifiers for the Relay account this machine is linked to.
 *
 * Shaped after websearch-credential.ts, the existing precedent for a credential
 * that is not a model provider.
 */

export const RELAY_ACCOUNT_CREDENTIAL_ID = "relay-account";
export const RELAY_ACCOUNT_CREDENTIAL_NAME = "Relay account";
export const RELAY_ACCOUNT_SERVER_ENV = "RELAY_SERVER";

export const DEFAULT_RELAY_ORIGIN = "https://relayevals.com";

/**
 * The origin the account lives on — one function, because it is used twice and the
 * two uses must agree.
 *
 * The origin is part of the signed claim as well as the URL posted to, and the
 * server rejects a claim signed for a different origin with a single
 * `invalid_claim` that names none of its six possible causes. A client that read an
 * env var in one place and a literal in the other would fail every login with an
 * error that says nothing.
 */
export function relayServerOrigin(env: NodeJS.ProcessEnv = process.env): string {
	const configured = env[RELAY_ACCOUNT_SERVER_ENV]?.trim();
	return (configured && configured.length > 0 ? configured : DEFAULT_RELAY_ORIGIN).replace(/\/+$/u, "");
}

/** The message the device claim signs. Byte-for-byte what the server rebuilds. */
export function claimMessage(input: { origin: string; producerId: string; nonce: string }): string {
	return `relay-device-claim:v1:${input.origin}:${input.producerId}:${input.nonce}`;
}
