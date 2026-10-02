/**
 * Everything `/account status` does, minus the printing.
 *
 * Kept out of interactive-mode.ts so a test can reach the one wiring that is
 * correct by inspection and pinned by nothing else: the status block is handed
 * the ambient origin, and only so that a disagreement between it and the
 * account's own server can be STATED. Drop it and the block silently describes
 * one server while a sign-in would go to another.
 *
 * Reads the account file and nothing else. It never asks the server, so
 * `/account` answers at once and works offline.
 */

import { relayServerOrigin } from "./constants.js";
import { loadExpiredRelaySignIn, loadRelayAccount } from "./store.js";
import { describeRelayAccount, type RelayAccountStatus } from "./summary.js";

export interface RelayStatusRequest {
	/** Where a NEW sign-in would go. Read here rather than in summary.ts, which has no env. */
	env?: NodeJS.ProcessEnv;
	/**
	 * Whether this machine reports what its sessions cost.
	 *
	 * Handed in because the settings store lives with the caller. Absent means the
	 * status block describes the default.
	 */
	usageReporting?: boolean;
	/** For tests; the real account file lives under the agent directory. */
	accountPath?: string;
}

export function resolveRelayAccountStatus(request: RelayStatusRequest = {}): RelayAccountStatus {
	const account = loadRelayAccount(request.accountPath);
	const expired = account ? undefined : loadExpiredRelaySignIn(request.accountPath);
	return describeRelayAccount(account, {
		ambientServer: relayServerOrigin(request.env),
		...(expired ? { expired } : {}),
		...(request.usageReporting === undefined ? {} : { usageReporting: request.usageReporting }),
	});
}
