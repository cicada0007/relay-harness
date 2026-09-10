/**
 * The Relay server's signing keys, PINNED.
 *
 * ── A COPY. The original is src/infrastructure/entitlements/server-keys.ts in
 *    the relayevals repository (github.com/paranormal07/relayevals). ──
 *
 * PINNED RATHER THAN FETCHED, deliberately, and the reason is worth keeping
 * next to the bytes: a CLI that downloads the key it will verify with has no
 * security property left to lose, because whoever can serve the key can serve
 * the claim. That is why this is a literal here and not an endpoint.
 *
 * PUBLIC key material. Nothing here is secret; the private halves live only in
 * the deployment's environment, which is why copying it across repositories is
 * a release-coordination problem rather than a disclosure one.
 *
 * ROTATION IS NOW A TWO-REPOSITORY RELEASE, and that is the cost this copy
 * buys. The gate builds its verify map from its own array; if these two ever
 * disagree, a CI attestation this binary wrote is one the gate refuses. The
 * order that works is the order the gate already documents: the server learns
 * to verify a new kid first, then every CLI ships pinning both, and only then
 * does the server start signing with the new one.
 */

export interface PinnedServerKey {
	readonly kid: string;
	readonly spkiPem: string;
}

export const SERVER_KEYS: readonly PinnedServerKey[] = [
	{
		kid: "2026-08",
		spkiPem:
			"-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAdo8dFcr9KGVeBMq+FwAIa3egwvpbvik+6e3QOSwrOa8=\n-----END PUBLIC KEY-----\n",
	},
];

/** The kids this binary can verify. Used to detect "too old for this server". */
export const PINNED_KIDS: readonly string[] = SERVER_KEYS.map((key) => key.kid);
