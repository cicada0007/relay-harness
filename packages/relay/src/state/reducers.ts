import {
	ACTIVITY_LIMIT,
	type ActivityItem,
	type HarnessState,
	initialState,
	type RelayAction,
} from "./harness-state.js";

/**
 * Tool arguments arrive typed `any` from the extension API. They are narrowed
 * through `unknown` here rather than trusted, so a tool that reports a
 * differently-shaped payload produces a plain title instead of a crash.
 */
function readString(source: unknown, key: string): string | undefined {
	if (typeof source !== "object" || source === null) return undefined;
	const value = (source as Record<string, unknown>)[key];
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** Longest detail worth carrying on one activity line; the panel truncates anyway. */
const DETAIL_LIMIT = 60;

/**
 * The one detail worth showing next to a tool name: which file, which command,
 * or the first line of code.
 *
 * `code` is included because ipython is prime-agent's primary tool. Measured on
 * a real run against gpt-5.5: every activity row read a bare "ipython" without
 * it. Only the first non-empty line is used -- cell code is routinely many
 * lines, and the remainder would be truncated away regardless.
 */
function describe(toolName: string, args: unknown): string {
	const firstCodeLine = readString(args, "code")
		?.split("\n")
		.find((line) => line.trim().length > 0)
		?.trim();
	const detail =
		readString(args, "path") ??
		readString(args, "file_path") ??
		readString(args, "command") ??
		readString(args, "pattern") ??
		firstCodeLine;
	if (detail === undefined || detail.length === 0) return toolName;
	const clipped = detail.length > DETAIL_LIMIT ? `${detail.slice(0, DETAIL_LIMIT - 1)}…` : detail;
	return `${toolName} ${clipped}`;
}

function appendActivity(activity: readonly ActivityItem[], item: ActivityItem): readonly ActivityItem[] {
	const next = [...activity, item];
	return next.length > ACTIVITY_LIMIT ? next.slice(next.length - ACTIVITY_LIMIT) : next;
}

function finishActivity(state: HarnessState, toolCallId: string, outcome: "ok" | "error", now: number): HarnessState {
	const index = state.activity.findIndex((item) => item.id === toolCallId);
	if (index === -1) return state;
	const existing = state.activity[index];
	if (existing === undefined) return state;
	const activity = [...state.activity];
	activity[index] = { ...existing, state: outcome, endedAt: now };
	return { ...state, activity };
}

/**
 * Pure reduction of one action.
 *
 * Returns the SAME state object when an action changes nothing. The store
 * relies on that identity check to avoid waking every widget on an event the
 * harness does not model.
 *
 * `now` is injected rather than read from the clock so reducer tests are
 * deterministic.
 */
export function reduce(state: HarnessState, action: RelayAction, now: number = Date.now()): HarnessState {
	switch (action.type) {
		case "session_start": {
			// A reload or a fork replaces the session; carrying activity across
			// would attribute the previous session's work to this one.
			return {
				...initialState(),
				session: { ...initialState().session, started: true, startedAt: now, startReason: action.reason },
			};
		}

		case "session_shutdown":
			return {
				...state,
				session: { ...state.session, started: false, agentRunning: false, endedReason: action.reason },
			};

		case "agent_start":
			return { ...state, session: { ...state.session, agentRunning: true } };

		case "agent_end":
			return { ...state, session: { ...state.session, agentRunning: false } };

		case "turn_start":
			return { ...state, session: { ...state.session, turnIndex: action.turnIndex } };

		case "turn_end":
			return {
				...state,
				session: { ...state.session, turnsCompleted: state.session.turnsCompleted + 1 },
			};

		case "tool_execution_start":
			return {
				...state,
				activity: appendActivity(state.activity, {
					id: action.toolCallId,
					toolName: action.toolName,
					title: describe(action.toolName, action.args as unknown),
					state: "running",
					startedAt: now,
				}),
			};

		case "tool_execution_update":
			// Partial results stream continuously. Re-rendering the activity panel
			// on every chunk costs a full render for a line that does not change,
			// so the update is deliberately not modelled.
			return state;

		case "tool_execution_end":
			return finishActivity(state, action.toolCallId, action.isError ? "error" : "ok", now);

		case "refine_complete":
			return { ...state, session: { ...state.session, lastRefinement: action.summary } };

		case "relay.contract":
			return { ...state, contract: action.contract, schedule: action.schedule, plan: action.plan };

		case "relay.telemetry":
			return { ...state, telemetry: action.telemetry };

		default:
			// Every other extension event is real but has nothing to change in this
			// state shape. Returning the same object keeps it a genuine no-op.
			return state;
	}
}
