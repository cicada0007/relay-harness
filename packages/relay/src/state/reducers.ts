import {
	ACTIVITY_LIMIT,
	type ActivityItem,
	type GateCheck,
	type HarnessState,
	initialState,
	OUTCOME_LINES,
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

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Pull displayable text out of a tool result.
 *
 * `result` is typed `any` by the extension API and its shape differs per tool,
 * so every branch is a guess that is checked rather than trusted. Anything
 * unrecognised yields no outcome, and the card falls back to showing only
 * whether the tool succeeded -- which is still true.
 */
export function readResultText(result: unknown): string | undefined {
	if (typeof result === "string") return result.length > 0 ? result : undefined;
	if (!isRecord(result)) return undefined;

	const content = result.content;
	if (typeof content === "string" && content.length > 0) return content;
	if (Array.isArray(content)) {
		const texts = content
			.filter(isRecord)
			.map((part) => part.text)
			.filter((text): text is string => typeof text === "string" && text.length > 0);
		if (texts.length > 0) return texts.join("\n");
	}

	for (const key of ["output", "stdout", "text"]) {
		const value = result[key];
		if (typeof value === "string" && value.length > 0) return value;
	}
	return undefined;
}

/** The raw command a tool is about to run, if it has one. */
function commandOf(toolName: string, args: unknown): string | undefined {
	if (!isRecord(args)) return undefined;
	const source = toolName === "ipython" ? args.code : args.command;
	return typeof source === "string" && source.length > 0 ? source : undefined;
}

/**
 * Compare commands ignoring how they were quoted.
 *
 * A declared command rarely reaches the tool verbatim. The agent may run it
 * through the kernel, where it arrives inside a Python string literal with its
 * quotes escaped, so `node -e "require('./x').version"` becomes
 * `bash("node -e \\"require('./x').version\\"")`. Measured live: exact
 * substring matching missed that and left a check on WAIT after its command had
 * actually run and passed -- the worst failure this panel can have, since it
 * under-reports success and invites someone to settle it by hand.
 *
 * Quotes and backslashes are dropped and whitespace collapsed on both sides.
 * What remains is the command's shape, which is what identifies it.
 */
function normalizeCommand(text: string): string {
	return text
		.replace(/[\\'"`]/gu, "")
		.replace(/\s+/gu, " ")
		.trim();
}

/**
 * Settle any gate check whose command just finished.
 *
 * Matching is substring in either direction, so a declared `npm run check`
 * settles when the agent runs `npm run check 2>&1 | tail -5`. The status comes
 * from isError -- the process's own exit -- and never from anything said about
 * it.
 */
function settleGate(gate: readonly GateCheck[], command: string | undefined, isError: boolean): readonly GateCheck[] {
	if (command === undefined || gate.length === 0) return gate;
	const ran = normalizeCommand(command);
	let changed = false;
	const next = gate.map((check) => {
		if (check.command === undefined) return check;
		const declared = normalizeCommand(check.command);
		if (declared.length === 0) return check;
		if (!ran.includes(declared) && !declared.includes(ran)) return check;
		const status: GateCheck["status"] = isError ? "fail" : "pass";
		if (check.status === status) return check;
		changed = true;
		return { ...check, status };
	});
	return changed ? next : gate;
}

/** Keep the tail: the end of a test run says what happened, the start does not. */
function boundOutcome(text: string | undefined): string | undefined {
	if (text === undefined) return undefined;
	const lines = text.split("\n").filter((line) => line.trim().length > 0);
	if (lines.length === 0) return undefined;
	return lines.slice(-OUTCOME_LINES).join("\n");
}

function appendActivity(activity: readonly ActivityItem[], item: ActivityItem): readonly ActivityItem[] {
	const next = [...activity, item];
	return next.length > ACTIVITY_LIMIT ? next.slice(next.length - ACTIVITY_LIMIT) : next;
}

function finishActivity(
	state: HarnessState,
	toolCallId: string,
	outcome: "ok" | "error",
	now: number,
	text: string | undefined,
): HarnessState {
	const index = state.activity.findIndex((item) => item.id === toolCallId);
	if (index === -1) return state;
	const existing = state.activity[index];
	if (existing === undefined) return state;
	const activity = [...state.activity];
	activity[index] = { ...existing, state: outcome, endedAt: now, ...(text === undefined ? {} : { outcome: text }) };
	const gate = settleGate(state.gate, existing.command, outcome === "error");
	return { ...state, activity, gate };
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
			return {
				...state,
				session: { ...state.session, turnIndex: action.turnIndex, turnActivityFrom: state.activity.length },
			};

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
					...(() => {
						const command = commandOf(action.toolName, action.args as unknown);
						return command === undefined ? {} : { command };
					})(),
				}),
			};

		case "tool_execution_update":
			// Partial results stream continuously. Re-rendering the activity panel
			// on every chunk costs a full render for a line that does not change,
			// so the update is deliberately not modelled.
			return state;

		case "tool_execution_end":
			return finishActivity(
				state,
				action.toolCallId,
				action.isError ? "error" : "ok",
				now,
				boundOutcome(readResultText(action.result as unknown)),
			);

		case "refine_complete":
			return { ...state, session: { ...state.session, lastRefinement: action.summary } };

		case "relay.contract":
			return {
				...state,
				contract: action.contract,
				schedule: action.schedule,
				plan: action.plan,
				gate: action.gate,
			};

		case "relay.approval":
			return { ...state, approval: action.approval };

		case "relay.telemetry":
			return { ...state, telemetry: action.telemetry };

		default:
			// Every other extension event is real but has nothing to change in this
			// state shape. Returning the same object keeps it a genuine no-op.
			return state;
	}
}
