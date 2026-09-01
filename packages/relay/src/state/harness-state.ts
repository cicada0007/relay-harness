import type { ExtensionEvent } from "@earendil-works/pi-coding-agent";

export type PhaseState = "planned" | "active" | "done";
export type TodoState = "pending" | "active" | "done";
export type AgentState = "running" | "blocked" | "done";
export type ActivityState = "running" | "ok" | "error";
export type GateStatus = "pass" | "wait" | "fail";
export type EvidenceKind = "CODE" | "TEST" | "RUN" | "MEM";
export type SandboxLifecycle = "creating" | "ready" | "paused" | "gone";

export interface Contract {
	readonly taskId: string;
	readonly goal: string;
	readonly successCriteria: readonly string[];
	readonly budgetMs: number;
	readonly elapsedMs: number;
	readonly scopeLocked: boolean;
	readonly memoryNote?: string;
}

export interface Phase {
	readonly name: string;
	readonly state: PhaseState;
	readonly plannedMs: number;
}

export interface TodoItem {
	readonly text: string;
	readonly state: TodoState;
	readonly assignee?: string;
}

export interface AgentCard {
	readonly name: string;
	readonly role?: string;
	readonly file?: string;
	readonly state: AgentState;
}

export interface ActivityItem {
	readonly id: string;
	readonly toolName: string;
	readonly title: string;
	readonly state: ActivityState;
	readonly startedAt: number;
	readonly endedAt?: number;
	/** A bounded tail of what the tool actually printed, for the outcome cards. */
	readonly outcome?: string;
	/** The raw command or cell source, kept so the gate can match on it. */
	readonly command?: string;
}

export interface GateCheck {
	readonly name: string;
	readonly status: GateStatus;
	readonly note?: string;
	/**
	 * The command whose exit status decides this check.
	 *
	 * A check is WAIT until that command has actually run. Nothing the model says
	 * moves it: the verdict comes from an exit status, which is the only part of
	 * a run that cannot be claimed.
	 */
	readonly command?: string;
}

export interface EvidenceRow {
	readonly kind: EvidenceKind;
	readonly claim: string;
	readonly location: string;
}

export interface ApprovalRequest {
	readonly id: string;
	readonly title: string;
	readonly detail: string;
	readonly command?: string;
}

export interface Recommendation {
	readonly id: string;
	readonly message: string;
	readonly why?: string;
	readonly confidence?: number;
}

export interface SandboxInfo {
	readonly id: string;
	readonly net: boolean;
	readonly state: SandboxLifecycle;
	readonly costCents: number;
}

export interface Telemetry {
	readonly tokens: number;
	readonly contextPct: number | null;
	readonly costUsd: number;
	readonly model: string | null;
}

/**
 * Lifecycle facts the extension API actually reports.
 *
 * Not in the plan's interface, added because without it the event wiring in
 * section 3.2 reduces to nothing. session_start, session_shutdown, turn_start,
 * turn_end, agent_start and agent_end are all wired there, and every one of
 * them carries information that has no home in the eleven specified fields —
 * so subscribing to them would be a no-op that merely looks like coverage.
 */
export interface SessionInfo {
	readonly started: boolean;
	/** When this session began, so elapsed time is measured rather than declared. */
	readonly startedAt: number | null;
	readonly startReason: string | null;
	readonly agentRunning: boolean;
	readonly turnIndex: number;
	/** Where this turn's activity starts, so a turn summary covers one turn. */
	readonly turnActivityFrom: number;
	readonly turnsCompleted: number;
	readonly lastRefinement: string | null;
	readonly endedReason: string | null;
}

/**
 * The single store the whole harness renders from.
 *
 * Fields with no source in this release are typed exactly as the plan
 * specifies and stay null or empty. That is deliberate: an empty `gate` means
 * "nothing has reported a gate", which is true, and a widget can render a
 * designed empty state for it. Inventing values would make the panel a
 * decoration rather than a report.
 *
 * Which fields those are, and why, is recorded in README.md.
 */
export interface HarnessState {
	readonly contract: Contract | null;
	readonly schedule: readonly Phase[];
	readonly plan: readonly TodoItem[];
	readonly agents: ReadonlyMap<string, AgentCard>;
	readonly activity: readonly ActivityItem[];
	readonly gate: readonly GateCheck[];
	readonly evidence: readonly EvidenceRow[];
	readonly approval: ApprovalRequest | null;
	readonly recommendation: Recommendation | null;
	readonly sandbox: SandboxInfo | null;
	readonly telemetry: Telemetry;
	readonly session: SessionInfo;
}

/** A contract bound from relay.contract.json, with the schedule and plan it carries. */
export interface ContractBound {
	readonly type: "relay.contract";
	readonly contract: Contract | null;
	readonly schedule: readonly Phase[];
	readonly plan: readonly TodoItem[];
	readonly gate: readonly GateCheck[];
}

/** An approval the harness is currently waiting on, or null when it is not. */
export interface ApprovalChanged {
	readonly type: "relay.approval";
	readonly approval: ApprovalRequest | null;
}

/** Telemetry is sampled from ctx rather than announced by an event. */
export interface TelemetrySampled {
	readonly type: "relay.telemetry";
	readonly telemetry: Telemetry;
}

export type RelayAction = ExtensionEvent | TelemetrySampled | ContractBound | ApprovalChanged;

/**
 * Activity is unbounded over a long session, and the panel shows a tail.
 * Trimming in the reducer keeps the store from growing without limit during a
 * run that lasts hours.
 */
export const ACTIVITY_LIMIT = 200;

/** Lines of tool output kept per activity item. A card shows a tail, not a log. */
export const OUTCOME_LINES = 6;

export const EMPTY_TELEMETRY: Telemetry = { tokens: 0, contextPct: null, costUsd: 0, model: null };

export const EMPTY_SESSION: SessionInfo = {
	started: false,
	startedAt: null,
	startReason: null,
	agentRunning: false,
	turnIndex: -1,
	turnActivityFrom: 0,
	turnsCompleted: 0,
	lastRefinement: null,
	endedReason: null,
};

export function initialState(): HarnessState {
	return {
		contract: null,
		schedule: [],
		plan: [],
		agents: new Map(),
		activity: [],
		gate: [],
		evidence: [],
		approval: null,
		recommendation: null,
		sandbox: null,
		telemetry: EMPTY_TELEMETRY,
		session: EMPTY_SESSION,
	};
}

export interface Store {
	getState(): HarnessState;
	dispatch(action: RelayAction): void;
	subscribe(listener: () => void): () => void;
}

/**
 * Create the store.
 *
 * `reduce` is injected so the store itself has nothing to test beyond
 * subscription bookkeeping, and so reducers stay pure functions tested
 * directly.
 */
export function createStore(reduce: (state: HarnessState, action: RelayAction) => HarnessState): Store {
	let state = initialState();
	const listeners = new Set<() => void>();

	return {
		getState: () => state,
		dispatch(action: RelayAction): void {
			const next = reduce(state, action);
			// Reducers return the same object when an action changes nothing, so
			// an unrelated event does not wake every widget in the harness.
			if (next === state) return;
			state = next;
			for (const listener of listeners) listener();
		},
		subscribe(listener: () => void): () => void {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
	};
}
