/**
 * What Relay says this machine's account belongs to.
 *
 * DISPLAY ONLY, and that is a promise rather than a limitation of today's code.
 * The pricing page says "the CLI never phones home to check a licence — those run
 * the same on every plan and always will", so nothing here may ever be consulted
 * on a path that decides what the agent does. It answers one question — which team
 * and plan is this machine on — for the sole purpose of printing the answer.
 *
 * Consequences that shape the whole module:
 *
 *   - It never throws. A caller that must `try` around a licence lookup is one
 *     refactor away from a licence lookup that can stop the agent.
 *   - Failure is not an error state. `unreachable` means "no information", which
 *     is the same state a machine with no account is in, and that state is fully
 *     supported. Nothing asks the user to fix it.
 *   - `unauthorized` is separated from `unreachable` because a revoked token IS
 *     something the user can act on (sign in again), and telling them "offline"
 *     when the truth is "that token is dead" would send them to their router.
 *
 * NO SIGNATURE VERIFICATION, deliberately. The claim carries an Ed25519 signature
 * and this module ignores it. A signature is worth checking when a forged claim
 * would buy an attacker something; here the only thing a claim can do is change a
 * line of text on the user's own screen, on a response their own TLS session
 * fetched. Verifying it would be theatre — and worse, it would be theatre that
 * implies the value is enforced somewhere, which is exactly the belief this
 * product's pricing promise depends on nobody holding.
 *
 * Injected ports, like device-login.ts, so the whole thing runs in a test with no
 * network and no clock.
 */

/**
 * Injected so tests can drive the wire and the clock.
 *
 * There is no `env` here, and the absence is the point. Where a request carrying a
 * live bearer token is addressed is not an ambient setting; it is a property of the
 * credential, and it arrives with the credential.
 */
export interface EntitlementsPorts {
	fetch: typeof globalThis.fetch;
	now: () => number;
}

/**
 * A stored token together with the origin that minted it.
 *
 * One value rather than two arguments, because these two facts must never be
 * assembled from different places: a token is a credential AT a server, and the
 * pair travels or neither does.
 */
export interface RelayCredential {
	server: string;
	token: string;
}

export interface RelayTeam {
	teamId: string;
	slug: string;
	role: string;
	plan: string;
}

export interface RelayEntitlement {
	teams: readonly RelayTeam[];
	/**
	 * What the plan adds ON THE SERVER. Never rendered as something the agent can
	 * do, because the agent does the same thing with or without any of them.
	 */
	features: readonly string[];
	/** The server's own clock. Reported if ever asked for; never used in a comparison. */
	serverTime: string | undefined;
	/** When the claim stops being fresh server-side. Informational only. */
	expiresAt: string | undefined;
	/** This machine's clock when the answer arrived, so the cache can age it. */
	fetchedAt: string;
}

export type EntitlementsOutcome =
	| { kind: "granted"; entitlement: RelayEntitlement }
	| { kind: "unauthorized" }
	| { kind: "unreachable"; detail: string };

/**
 * Shorter than device-login's ten seconds, and for the opposite reason.
 *
 * There, a user is watching a code and a slow server is still a login worth
 * finishing. Here nobody is waiting on the answer and the agent must never be
 * felt to pause for it, so a server that has not replied in six seconds has, for
 * this purpose, not replied.
 */
const REQUEST_TIMEOUT_MS = 6_000;

const ENTITLEMENTS_PATH = "/api/entitlements/refresh";

/**
 * Every request this module has sent and not yet heard back from.
 *
 * Unref-ing the timeout is not enough, and the claim that it was is what this set
 * exists to retire. `unref` stops the TIMER from holding the event loop open; the
 * open socket holds it open entirely by itself. A team lookup deliberately allowed
 * to outlive the sign-in screen (see relay-sign-in-flow.ts) therefore kept a
 * quitting process alive for the remainder of the six seconds — measured at six of
 * them against a server that never answers, and invisible in the shipping TUI only
 * because that quit path ends in process.exit(0), which is not a guarantee, it is a
 * bigger hammer.
 *
 * So the module keeps a handle on each one and shutdown abandons them all, the same
 * shape utils/shell.ts uses for detached children and for the same reason. Outlive
 * the screen, yes. Outlive the process, never.
 */
const inFlightLookups = new Set<() => void>();

/**
 * Drop every lookup still in flight, so nothing here can delay an exit.
 *
 * Wired into the agent's shutdown path. Losing an answer costs one cache write —
 * that is, one extra request the next time somebody asks — and nothing else:
 * nothing is gated on it, nobody is waiting for it, and the process is leaving.
 */
export function abandonInFlightEntitlementsLookups(): void {
	for (const abandon of [...inFlightLookups]) abandon();
	inFlightLookups.clear();
}

/**
 * Why an aborted request stopped, in the caller's vocabulary.
 *
 * Three different causes reach the same catch, and reporting a shutdown as a
 * timeout would be a small lie told in a log the next person has to trust.
 */
function describeAbort(abandoned: boolean, callerSignal: AbortSignal | undefined): string {
	if (abandoned) return "abandoned at shutdown";
	return callerSignal?.aborted ? "cancelled" : "timed out";
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function asString(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

/**
 * Teams, skipping anything malformed rather than rejecting the whole answer.
 *
 * A row the client cannot read is one row it cannot show. It is not a reason to
 * throw away the teams it CAN read, and it is certainly not a reason to report an
 * outage that is not happening.
 */
function parseTeams(value: unknown): RelayTeam[] {
	if (!Array.isArray(value)) return [];
	const teams: RelayTeam[] = [];
	for (const entry of value) {
		const record = asRecord(entry);
		if (!record) continue;
		const teamId = asString(record.team_id);
		const slug = asString(record.slug);
		if (teamId === undefined || slug === undefined) continue;
		teams.push({
			teamId,
			slug,
			role: asString(record.role) ?? "member",
			plan: asString(record.plan) ?? "free",
		});
	}
	return teams;
}

function parseFeatures(value: unknown): string[] {
	return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

/**
 * Narrow the response body.
 *
 * `teams: []` and `features: []` are a perfectly valid answer — the server issues
 * exactly that to a user in no teams, and says so in its own comments. So an empty
 * claim is success, and only a missing or non-object `entitlement` is not.
 */
function parseBody(body: unknown, fetchedAt: string): RelayEntitlement | undefined {
	const root = asRecord(body);
	const claim = root ? asRecord(root.entitlement) : undefined;
	if (!claim) return undefined;
	return {
		teams: parseTeams(claim.teams),
		features: parseFeatures(claim.features),
		serverTime: root ? asString(root.server_time) : undefined,
		expiresAt: asString(claim.exp),
		fetchedAt,
	};
}

/**
 * The one origin a stored token may be sent to.
 *
 * Read from the credential, never from the environment. The token in account.json
 * was minted by one server and is a live secret there; taking the destination from
 * RELAY_SERVER instead is how a production token ends up in an Authorization header
 * addressed at somebody's staging box, and how a staging token ends up at
 * relayevals.com. A credential that does not record its origin is not sent
 * anywhere — this module already has a fully supported name for knowing nothing.
 */
function credentialOrigin(server: string): string | undefined {
	const trimmed = server.trim().replace(/\/+$/u, "");
	if (trimmed.length === 0) return undefined;
	try {
		const parsed = new URL(trimmed);
		return parsed.protocol === "https:" || parsed.protocol === "http:" ? trimmed : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Ask the server what this token's account belongs to.
 *
 * Resolves once, always, with one of three answers. The caller renders whichever
 * it gets and carries on in every case.
 */
export async function fetchEntitlements(
	credential: RelayCredential,
	ports: EntitlementsPorts,
	signal?: AbortSignal,
): Promise<EntitlementsOutcome> {
	const origin = credentialOrigin(credential.server);
	// No request at all, rather than a guessed one. Nothing is gated on the answer,
	// so declining to ask costs a line of display text; asking the wrong host costs
	// a live credential.
	if (!origin) {
		return { kind: "unreachable", detail: "this machine's account does not record which server issued it" };
	}
	const timeout = new AbortController();
	const timer = setTimeout(() => timeout.abort(), REQUEST_TIMEOUT_MS);
	// Half of "never a reason for a process to stay up": the timer stops counting
	// against the event loop. The socket is the other half, and it is the registry
	// below — not this line — that deals with it.
	timer.unref?.();
	let abandoned = false;
	const abandon = () => {
		abandoned = true;
		timeout.abort();
	};
	inFlightLookups.add(abandon);
	const onAbort = () => timeout.abort();
	signal?.addEventListener("abort", onAbort, { once: true });
	try {
		const response = await ports.fetch(`${origin}${ENTITLEMENTS_PATH}`, {
			method: "POST",
			headers: { "content-type": "application/json", authorization: `Bearer ${credential.token}` },
			// The server's body schema is strict and every field in it is optional.
			body: "{}",
			signal: timeout.signal,
		});
		// The server answers every auth failure with one undifferentiated 401 —
		// missing, malformed, unknown, revoked — so this client cannot say which,
		// and must not guess. "That token is no longer good" is the whole truth.
		if (response.status === 401) return { kind: "unauthorized" };
		// 429 and 503 land here with the rest. Rate-limited and down are different
		// causes of the same effect: no information this time, ask again later.
		if (response.status !== 200) {
			return { kind: "unreachable", detail: `refresh returned ${response.status}` };
		}
		let body: unknown;
		try {
			body = await response.json();
		} catch {
			return { kind: "unreachable", detail: "refresh returned a body that is not JSON" };
		}
		const entitlement = parseBody(body, new Date(ports.now()).toISOString());
		return entitlement
			? { kind: "granted", entitlement }
			: { kind: "unreachable", detail: "refresh returned an unexpected body" };
	} catch (error) {
		if (timeout.signal.aborted) {
			return { kind: "unreachable", detail: describeAbort(abandoned, signal) };
		}
		return { kind: "unreachable", detail: error instanceof Error ? error.message : String(error) };
	} finally {
		clearTimeout(timer);
		inFlightLookups.delete(abandon);
		signal?.removeEventListener("abort", onAbort);
	}
}
