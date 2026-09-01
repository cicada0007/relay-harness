/**
 * Namespaced `_meta` payloads for relay capabilities that ACP has no
 * native concept for (Python cell semantics, RLM subagents, autonomous gates,
 * goals, heartbeats, continual harness state).
 *
 * ACP reserves `_meta` on capability objects, notifications, tool calls, and
 * content blocks precisely so agents can carry non-standard data. Vanilla ACP
 * clients ignore these keys; a relay-aware client (or the verifiers
 * harness) reads them. Never add non-standard fields to an ACP object root.
 */

/** Reverse-domain namespace for every relay `_meta` payload. */
export const RELAY_META_NAMESPACE = "com.relayevals.relay";

export interface RelaySubagentMeta {
	id: string;
	sessionName?: string;
	status: string;
	model?: string;
	depth?: number;
	tokenCount?: number;
	error?: string;
}

export interface RelayAutonomousMeta {
	enabled: boolean;
	continuationsUsed: number;
	turnsUsed: number;
	tokensUsed: number;
	gateAttempt?: number;
	gateFailure?: string;
	limitReason?: string;
}

export interface RelayIpythonAttachmentMeta {
	mimeType?: string;
	path?: string;
	bytes?: number;
}

export interface RelayIpythonMeta {
	/** Media the cell loaded into context, as reported by the ipython tool. */
	attachments?: RelayIpythonAttachmentMeta[];
	/** Number of diffs the cell displayed. */
	diffCount?: number;
}

export interface RelayGoalMeta {
	status: string;
	objective?: string;
	tokenBudget?: number;
	tokensUsed?: number;
}

export interface RelayRefinementMeta {
	status: "complete" | "failed";
	summary?: string;
	changes?: string[];
	error?: string;
}

export interface RelayQuiescenceMeta {
	/** Subagents that have not reached a terminal state at the observation point. */
	outstandingSubagents: number;
	/** Autonomous continuation slots still available at the observation point. */
	remainingAutonomousContinuations: number;
}

export interface RelayAgentMessageMeta {
	toolCallId: string;
	target?: string;
	deliveryStatus?: string;
}

export interface RelayCwdMeta {
	/** The cwd the client asked for. */
	requested: string;
	/** The cwd relay is actually running in, fixed at startup. */
	actual: string;
}

/**
 * Producer-side ordering and causality for ACP updates.
 *
 * `promptTurnId` is allocated when ACP accepts a prompt, never inferred from
 * whichever prompt happens to be running when an update is delivered. `0`
 * means a session-scoped event with no prompt origin (for example a heartbeat
 * change before the first prompt). `eventSequence` is connection-wide and
 * strictly increases for every update Relay publishes.
 */
export type RelayEventPhase = "event" | "responseBoundary" | "terminalQuiescence";

/** The outcome carried by a correlated response boundary and terminal envelope. */
export type RelayResponseOutcome = "result" | "error";

export interface RelaySessionMeta {
	/** Monotonically increasing ACP prompt turn which caused this update. */
	promptTurnId?: number;
	/** Strictly increasing producer sequence, across all ACP updates. */
	eventSequence?: number;
	/** Whether this is ordinary work, the prompt response boundary, or final quiescence. */
	phase?: RelayEventPhase;
	/**
	 * The boundary/terminal outcome. This deliberately has only `result` and
	 * `error`: ACP's transport stop reasons (including `end_turn`) are never a
	 * causal completion signal.
	 */
	outcome?: RelayResponseOutcome;
	/** Whether an accepted response boundary promises a later terminal-quiescence envelope. */
	terminalQuiescenceExpected?: boolean;
	/** Present when a client-requested cwd differs from the agent's real cwd. */
	cwd?: RelayCwdMeta;
	/** Set when the session's heartbeat or cron schedule changed. */
	heartbeatsChanged?: boolean;
	goal?: RelayGoalMeta;
	refinement?: RelayRefinementMeta;
	agentMessage?: RelayAgentMessageMeta;
	sessionId?: string;
	rlmDepth?: number;
	rlmMaxDepth?: number;
	compaction?: { tokensBefore?: number; summary?: string };
	subagents?: RelaySubagentMeta[];
	autonomous?: RelayAutonomousMeta;
	/** Observed subagent and autonomous-continuation counts at completion. */
	quiescence?: RelayQuiescenceMeta;
	ipython?: RelayIpythonMeta;
}

/** Wrap a relay payload in its reverse-domain `_meta` envelope. */
export function relayMeta(payload: RelaySessionMeta): Record<string, unknown> {
	return { [RELAY_META_NAMESPACE]: payload };
}
