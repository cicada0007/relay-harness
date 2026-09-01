import { describe, expect, it } from "vitest";
import {
	ACTIVITY_LIMIT,
	createStore,
	type HarnessState,
	initialState,
	type RelayAction,
} from "../src/state/harness-state.js";
import { reduce } from "../src/state/reducers.js";
import { selectActivity, selectContract, selectGate, selectStatus } from "../src/state/selectors.js";

/** Drive a sequence through the reducer with a fixed clock. */
function run(actions: readonly RelayAction[], from: HarnessState = initialState()): HarnessState {
	return actions.reduce((state, action, index) => reduce(state, action, 1_000 + index), from);
}

const started: RelayAction = { type: "session_start", reason: "startup" };
const toolStart = (id: string, name = "read", args: unknown = { path: "src/a.ts" }): RelayAction =>
	({ type: "tool_execution_start", toolCallId: id, toolName: name, args }) as RelayAction;
const toolEnd = (id: string, isError = false): RelayAction =>
	({ type: "tool_execution_end", toolCallId: id, toolName: "read", result: null, isError }) as RelayAction;

describe("session lifecycle", () => {
	it("marks the session started and records why", () => {
		const state = run([started]);
		expect(state.session.started).toBe(true);
		expect(state.session.startReason).toBe("startup");
	});

	it("clears prior work when a session restarts", () => {
		// A fork or reload replaces the session. Carrying activity across would
		// attribute the previous session's tool calls to this one.
		const first = run([started, toolStart("t1"), toolEnd("t1")]);
		expect(first.activity).toHaveLength(1);
		const second = run([{ type: "session_start", reason: "fork" } as RelayAction], first);
		expect(second.activity).toHaveLength(0);
		expect(second.session.startReason).toBe("fork");
	});

	it("records the shutdown reason without pretending the agent still runs", () => {
		const state = run([
			started,
			{ type: "agent_start" } as RelayAction,
			{ type: "session_shutdown", reason: "quit" } as RelayAction,
		]);
		expect(state.session.endedReason).toBe("quit");
		expect(state.session.agentRunning).toBe(false);
		expect(state.session.started).toBe(false);
	});

	it("tracks agent running state across start and end", () => {
		const running = run([started, { type: "agent_start" } as RelayAction]);
		expect(selectStatus(running).working).toBe(true);
		const done = run([{ type: "agent_end", messages: [] } as RelayAction], running);
		expect(selectStatus(done).working).toBe(false);
	});

	it("counts turns and reports the current one", () => {
		const state = run([
			started,
			{ type: "turn_start", turnIndex: 0, timestamp: 1 } as RelayAction,
			{ type: "turn_end", turnIndex: 0, message: {}, toolResults: [] } as unknown as RelayAction,
			{ type: "turn_start", turnIndex: 1, timestamp: 2 } as RelayAction,
		]);
		expect(state.session.turnsCompleted).toBe(1);
		expect(selectStatus(state).turnLabel).toBe("turn 2");
	});

	it("says so when no turn has happened", () => {
		expect(selectStatus(initialState()).turnLabel).toBe("no turn yet");
	});

	it("records a refinement summary", () => {
		const state = run([
			started,
			{
				type: "refine_complete",
				id: "r1",
				summary: "tightened the gate",
				appliedEdits: 3,
				scope: "local",
			} as RelayAction,
		]);
		expect(state.session.lastRefinement).toBe("tightened the gate");
	});
});

describe("activity", () => {
	it("opens an item on tool start and closes it on end", () => {
		const state = run([started, toolStart("t1"), toolEnd("t1")]);
		expect(state.activity).toHaveLength(1);
		expect(state.activity[0]?.state).toBe("ok");
		expect(state.activity[0]?.endedAt).toBeDefined();
	});

	it("marks a failed tool as an error, not a success", () => {
		const state = run([started, toolStart("t1"), toolEnd("t1", true)]);
		expect(state.activity[0]?.state).toBe("error");
	});

	it("titles an item with the file or command, not just the tool name", () => {
		const read = run([started, toolStart("t1", "read", { path: "src/sync/OfflineQueue.ts" })]);
		expect(read.activity[0]?.title).toBe("read src/sync/OfflineQueue.ts");
		const bash = run([started, toolStart("t2", "bash", { command: "npm test" })]);
		expect(bash.activity[0]?.title).toBe("bash npm test");
	});

	it("shows the first line of code for ipython, the primary tool", () => {
		const state = run([started, toolStart("t1", "ipython", { code: "p = Path('package.json')\np.read_text()" })]);
		expect(state.activity[0]?.title).toBe("ipython p = Path('package.json')");
	});

	it("skips leading blank lines in code rather than showing an empty detail", () => {
		const state = run([started, toolStart("t1", "ipython", { code: "\n\n   \nimport json\njson.load(f)" })]);
		expect(state.activity[0]?.title).toBe("ipython import json");
	});

	it("clips a very long detail instead of carrying the whole cell", () => {
		const state = run([started, toolStart("t1", "ipython", { code: "x".repeat(500) })]);
		const title = state.activity[0]?.title ?? "";
		expect(title.length).toBeLessThanOrEqual("ipython ".length + 60);
		expect(title.endsWith("\u2026")).toBe(true);
	});

	it("falls back to the tool name when arguments are an unexpected shape", () => {
		// Built inline rather than through the toolStart helper: its default
		// parameter would substitute a valid args object for an explicit
		// `undefined`, so the helper silently made this case untested.
		for (const args of [null, undefined, 42, "a string", {}, { path: 7 }, { path: "" }, []]) {
			const action = { type: "tool_execution_start", toolCallId: "t1", toolName: "mystery", args } as RelayAction;
			const state = run([started, action]);
			expect(state.activity[0]?.title).toBe("mystery");
		}
	});

	it("counts still-running items", () => {
		const state = run([started, toolStart("t1"), toolStart("t2"), toolEnd("t1")]);
		expect(selectActivity(state).running).toBe(1);
	});

	it("ignores an end for a tool call it never saw", () => {
		const before = run([started]);
		const after = reduce(before, toolEnd("never-started"), 1);
		expect(after).toBe(before);
	});

	it(`keeps at most ${ACTIVITY_LIMIT} items`, () => {
		const many: RelayAction[] = [started];
		for (let i = 0; i < ACTIVITY_LIMIT + 50; i++) many.push(toolStart(`t${i}`));
		const state = run(many);
		expect(state.activity).toHaveLength(ACTIVITY_LIMIT);
		// The tail is kept, not the head: the panel shows recent work.
		expect(state.activity[state.activity.length - 1]?.id).toBe(`t${ACTIVITY_LIMIT + 49}`);
	});

	it("does not churn state on streaming partial results", () => {
		const before = run([started, toolStart("t1")]);
		const after = reduce(
			before,
			{
				type: "tool_execution_update",
				toolCallId: "t1",
				toolName: "read",
				args: {},
				partialResult: "chunk",
			} as RelayAction,
			1,
		);
		expect(after).toBe(before);
	});
});

describe("unmodelled events are genuine no-ops", () => {
	it("returns the identical state object", () => {
		const before = run([started]);
		for (const type of ["message_start", "model_select", "input", "context", "user_bash"]) {
			expect(reduce(before, { type } as RelayAction, 1)).toBe(before);
		}
	});
});

describe("fields with no source stay empty rather than invented", () => {
	it("reports the contract as unavailable after a full realistic sequence", () => {
		const state = run([
			started,
			{ type: "agent_start" } as RelayAction,
			{ type: "turn_start", turnIndex: 0, timestamp: 1 } as RelayAction,
			toolStart("t1"),
			toolEnd("t1"),
			{ type: "turn_end", turnIndex: 0, message: {}, toolResults: [] } as unknown as RelayAction,
			{ type: "agent_end", messages: [] } as RelayAction,
		]);
		// Everything observable moved; nothing unobservable was fabricated.
		expect(state.activity).toHaveLength(1);
		expect(state.session.turnsCompleted).toBe(1);
		expect(selectContract(state).available).toBe(false);
		expect(selectGate(state).available).toBe(false);
		expect(state.schedule).toHaveLength(0);
		expect(state.plan).toHaveLength(0);
		expect(state.agents.size).toBe(0);
		expect(state.evidence).toHaveLength(0);
		expect(state.approval).toBeNull();
		expect(state.recommendation).toBeNull();
		expect(state.sandbox).toBeNull();
	});
});

describe("store", () => {
	it("notifies subscribers only when state actually changes", () => {
		const store = createStore(reduce);
		let notified = 0;
		store.subscribe(() => notified++);

		store.dispatch(started);
		expect(notified).toBe(1);

		store.dispatch({ type: "message_start" } as RelayAction);
		expect(notified).toBe(1);

		store.dispatch(toolStart("t1"));
		expect(notified).toBe(2);
	});

	it("stops notifying after unsubscribe", () => {
		const store = createStore(reduce);
		let notified = 0;
		const off = store.subscribe(() => notified++);
		store.dispatch(started);
		off();
		store.dispatch(toolStart("t1"));
		expect(notified).toBe(1);
	});

	it("exposes telemetry sampled from ctx", () => {
		const store = createStore(reduce);
		store.dispatch({
			type: "relay.telemetry",
			telemetry: { tokens: 1234, contextPct: 23, costUsd: 0.35, model: "claude-opus-5" },
		});
		expect(store.getState().telemetry.model).toBe("claude-opus-5");
		expect(selectStatus(store.getState()).modelLabel).toBe("claude-opus-5");
	});
});
