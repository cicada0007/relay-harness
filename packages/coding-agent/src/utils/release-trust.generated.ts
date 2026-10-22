// Written by scripts/sync-release-trust.mjs from scripts/release-trust.json. Do not edit here (D-78).

import type { ReleaseTrust } from "./release-signature.js";

export const RELEASE_TRUST: ReleaseTrust = {
	namespace: "release@relayevals.com",
	withdrawnNamespace: "withdrawn@relayevals.com",
	required: 2,
	requireSignatureByDefault: false,
	checkWithdrawnByDefault: false,
	allowedSigners: [],
};
