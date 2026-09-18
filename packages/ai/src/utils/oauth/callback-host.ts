/**
 * Where a sign-in's local callback server listens.
 *
 * The browser hands the authorization code to this server, so only this machine may reach it.
 * RELAY_OAUTH_CALLBACK_HOST (or the older PI_OAUTH_CALLBACK_HOST) can move it to another loopback address and
 * nowhere else: bound to 0.0.0.0 or a network address, anyone who can reach the port could answer the browser's
 * redirect first or read the code on its way in.
 */

const DEFAULT_CALLBACK_HOST = "127.0.0.1";
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);

type CallbackHostEnv = Record<string, string | undefined>;

/**
 * The host a sign-in's callback server binds to. Throws, before anything listens or goes over the network, when the
 * variable names a host that is not loopback.
 */
export function resolveOAuthCallbackHost(
	env: CallbackHostEnv = typeof process !== "undefined" ? process.env : {},
): string {
	// SAME PRECEDENCE AS BEFORE: a RELAY_ variable that is set, even to "", hides the PI_ one.
	const relayValue = env.RELAY_OAUTH_CALLBACK_HOST;
	const name = relayValue !== undefined ? "RELAY_OAUTH_CALLBACK_HOST" : "PI_OAUTH_CALLBACK_HOST";
	const value = (relayValue ?? env.PI_OAUTH_CALLBACK_HOST)?.trim();
	if (!value) return DEFAULT_CALLBACK_HOST;

	const host = value.toLowerCase();
	if (!LOOPBACK_HOSTS.has(host)) {
		throw new Error(
			`${name} is set to "${value}", which is not a loopback address, so the sign-in did not start. ` +
				`The sign-in only listens on 127.0.0.1, ::1 or localhost, so no other machine can receive its code. ` +
				`Unset ${name} or set it to one of those.`,
		);
	}
	return host;
}
