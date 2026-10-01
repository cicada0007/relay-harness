/**
 * What a session cost, reported once, to the account this machine is signed in to.
 *
 * WHY THIS EXISTS. Somebody signed in wants to see what their agents spend, and
 * nothing else can tell them: the telemetry installation id carries no token,
 * producer or login. The CLI bearer token is the only thing that already
 * resolves to a user and a machine, so it is the only place money and an
 * account can be joined.
 *
 * ── COUNTS AND MONEY ONLY ──
 *
 * The payload is numbers and one UUID. There is no field for a path, a prompt,
 * a branch, a repository, a model or a task, and the server's schema is closed
 * so adding one here would be rejected rather than quietly accepted. The
 * developer already has all of that in their own terminal, and the restraint
 * is the point.
 *
 * ── IT MUST NEVER COST THE USER ANYTHING ──
 *
 * Never throws, never retries, and never delays a turn. A usage row is worth
 * less than a second of somebody's attention, so every failure — offline,
 * rate-limited, signed out, server down — is swallowed and the report is simply
 * lost. That is not a defect to be fixed later with a retry queue; a queue
 * would make this feature capable of slowing a session down, which is the one
 * thing it may not do.
 *
 * MONEY IS ROUNDED EXACTLY ONCE, HERE. The harness accumulates cost as a
 * floating-point dollar amount. Sent as a float it would be summed over
 * thousands of rows into a total that depends on the order of the rows — and
 * this is a figure somebody reconciles against an invoice. It becomes an
 * integer number of micro-dollars before it leaves the machine.
 */

import { VERSION } from "../../config.js";
import type { SettingsManager } from "../settings-manager.js";
import type { SessionUsage } from "../telemetry.js";
import { loadRelayAccount, relayAccountPath } from "./store.js";

const USAGE_PATH = "/api/usage";

/**
 * Short on purpose.
 *
 * Nothing waits on this. A request still in flight when the process wants to
 * exit is a request that should be abandoned, not awaited.
 */
const REQUEST_TIMEOUT_MS = 2_000;

/**
 * Bounds that MIRROR THE SERVER'S SCHEMA, and the reason they are repeated.
 *
 * The two live in different repositories and cannot share a constant. If a
 * value exceeds what the server accepts, the whole report is refused with a
 * 400 and the session is lost — so the numbers are clamped to the server's
 * range rather than sent hopefully. They are absurd on purpose: a session with
 * a million tool calls has already gone wrong, and reporting a clamped figure
 * for it is better than reporting nothing for it.
 */
const MAX_COUNT = 1_000_000;
const MAX_TOTAL = 1_000_000_000_000;

/** Injected so tests can drive the wire. */
export interface UsageReportPorts {
	fetch: typeof globalThis.fetch;
}

/** Where a report goes and what it authenticates with: the account's own server and token. */
export interface RelayCredential {
	server: string;
	token: string;
}

export interface UsagePayload {
	readonly session_id: string;
	readonly duration_ms: number;
	readonly prompt_count: number;
	readonly run_count: number;
	readonly tool_call_count: number;
	readonly model_call_count: number;
	readonly input_tokens: number;
	readonly output_tokens: number;
	readonly cache_read_tokens: number;
	readonly cache_write_tokens: number;
	readonly cost_micros: number;
	/** Sandbox minutes a check used (D-50). Sent only when there are some, so older servers still take every other report. */
	readonly sandbox_minutes?: number;
	/**
	 * "claude-plan" for a session on the Claude plan route, whose cost is an estimate at API list price (the person pays
	 * through their Claude plan). Sent only then, so other reports are unchanged; it never names the account.
	 */
	readonly via?: "claude-plan";
}

/** Whole, non-negative, and within what the server will accept. */
function bounded(value: number, max: number): number {
	if (!Number.isFinite(value) || value <= 0) {
		return 0;
	}
	return Math.min(Math.floor(value), max);
}

/**
 * The wire form of a finished session.
 *
 * Pure, and separate from the request, because the property worth testing is
 * what this produces rather than whether fetch was called.
 */
export function toUsagePayload(usage: SessionUsage): UsagePayload {
	return {
		session_id: usage.sessionId,
		duration_ms: bounded(usage.durationMs, MAX_TOTAL),
		prompt_count: bounded(usage.promptCount, MAX_COUNT),
		run_count: bounded(usage.runCount, MAX_COUNT),
		tool_call_count: bounded(usage.toolCallCount, MAX_COUNT),
		model_call_count: bounded(usage.modelCallCount, MAX_COUNT),
		input_tokens: bounded(usage.inputTokens, MAX_TOTAL),
		output_tokens: bounded(usage.outputTokens, MAX_TOTAL),
		cache_read_tokens: bounded(usage.cacheReadTokens, MAX_TOTAL),
		cache_write_tokens: bounded(usage.cacheWriteTokens, MAX_TOTAL),
		// The single rounding. Dollars in, micro-dollars out.
		cost_micros: bounded(usage.costUsd * 1_000_000, MAX_TOTAL),
		// Whole minutes, rounded up as the service books them; absent when there are none (D-50).
		...(usage.sandboxMinutes !== undefined && usage.sandboxMinutes > 0
			? { sandbox_minutes: bounded(Math.ceil(usage.sandboxMinutes), MAX_COUNT) }
			: {}),
		...(usage.via === "claude-plan" ? { via: "claude-plan" as const } : {}),
	};
}

export type UsageReportOutcome = { kind: "sent" } | { kind: "refused"; status: number } | { kind: "unreachable" };

/**
 * Post one session's usage. Resolves; never rejects.
 *
 * The outcome is returned rather than logged so a caller that wants to say
 * something can, and the default caller can ignore it entirely.
 */
export async function reportSessionUsage(
	ports: UsageReportPorts,
	credential: RelayCredential,
	usage: SessionUsage,
): Promise<UsageReportOutcome> {
	const timeout = new AbortController();
	const timer = setTimeout(() => timeout.abort(), REQUEST_TIMEOUT_MS);
	try {
		const response = await ports.fetch(`${credential.server}${USAGE_PATH}`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				authorization: `Bearer ${credential.token}`,
				// So the founders' machine list shows what this machine runs now, not what it signed in with (D-58).
				"x-relay-version": VERSION,
			},
			body: JSON.stringify(toUsagePayload(usage)),
			signal: timeout.signal,
		});
		return response.ok ? { kind: "sent" } : { kind: "refused", status: response.status };
	} catch {
		/* Offline, DNS failure, timeout, a proxy returning nonsense. All the
		   same thing from here: the row is lost and the session is unaffected. */
		return { kind: "unreachable" };
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Report a finished session, if this machine is signed in and has not opted out.
 *
 * FIRE AND FORGET, DELIBERATELY. Returns void rather than a promise so no
 * caller can accidentally await it. A session is ending; nothing about telling
 * the account what it cost may hold that up, and there is no retry because a
 * queue would make this feature capable of delaying a session.
 *
 * TWO WAYS TO SEND NOTHING, and both are silent. Not signed in means there is
 * no account to attribute spend to and no token to authenticate with — the
 * common case for anyone using the harness offline and unaccounted for, which
 * is a supported way to use it. Opted out means somebody said no, which is the
 * end of the matter.
 */
export function reportSessionUsageInBackground(input: {
	readonly agentDir: string;
	readonly settingsManager: Pick<SettingsManager, "getRelayUsageReporting">;
	readonly usage: SessionUsage;
	/** Injected for tests; the real one uses global fetch. */
	readonly ports?: UsageReportPorts;
}): void {
	try {
		if (!input.settingsManager.getRelayUsageReporting()) {
			return;
		}
		const account = loadRelayAccount(relayAccountPath(input.agentDir));
		if (account === undefined) {
			return;
		}
		const ports = input.ports ?? { fetch: globalThis.fetch.bind(globalThis) };
		void reportSessionUsage(ports, { server: account.server, token: account.token }, input.usage);
	} catch {
		/* Reading settings or the account file can fail on a machine with an
		   unreadable home directory. That is not a reason to disturb a session
		   that has already finished its work. */
	}
}
