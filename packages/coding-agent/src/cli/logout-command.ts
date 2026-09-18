/**
 * `relay logout`: sign this machine out of Relay, from the shell.
 *
 * The same sign-out as `/account logout` and the panel's button
 * (core/relay-account/logout.ts): the server revokes the machine's token, then
 * the account and its cached plan leave this machine whatever it answered.
 *
 * RELAY ONLY. Model providers keep their sign-ins; `/logout` inside the agent
 * is where those are removed, and nothing here touches auth.json.
 */

import { APP_NAME } from "../config.js";
import { describeRelayLogout, logOutOfRelay, type RelayLogoutOptions } from "../core/relay-account/logout.js";

/**
 * Runs `relay logout`. Returns the process exit code.
 *
 * ZERO WHEN THE MACHINE IS SIGNED OUT, which it always is afterwards. A token
 * the server did not revoke is said, not failed: a script that signs a machine
 * out before wiping it must not stop halfway because a network was down.
 */
export async function runLogoutCommand(args: string[], options: RelayLogoutOptions = {}): Promise<number> {
	if (args.length > 0) {
		throw new Error(`Usage: ${APP_NAME} logout`);
	}
	const result = await logOutOfRelay(options);
	const line = describeRelayLogout(result);
	if (result.kind === "signed-out" && !result.revoked) console.error(line);
	else console.log(line);
	return 0;
}
