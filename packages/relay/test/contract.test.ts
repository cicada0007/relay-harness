import { describe, expect, it } from "vitest";
import { parseContract } from "../src/contract/schema.js";
import { initialState, type RelayAction } from "../src/state/harness-state.js";
import { reduce } from "../src/state/reducers.js";
import { selectContract, selectPlan, selectSchedule } from "../src/state/selectors.js";

const MIN = 60_000;

const valid = {
	taskId: "#0142",
	goal: "Add offline queue + retry to the sync engine.",
	successCriteria: ["all 214 tests green", "no new deps"],
	budgetMinutes: 60,
	scopeLocked: true,
	memoryNote: "3 prior sessions loaded",
	schedule: [
		{ name: "Gather context", minutes: 6, state: "done" },
		{ name: "Build", minutes: 26, state: "active" },
	],
	plan: [
		{ text: "Map repo", state: "done" },
		{ text: "Write tests", state: "active", assignee: "agent-2" },
		{ text: "Run gate" },
	],
};

const ok = (raw: unknown) => {
	const result = parseContract(raw, "session-1");
	if (!result.ok) throw new Error(`expected success, got: ${result.error}`);
	return result.value;
};

describe("parsing a contract file", () => {
	it("reads goal, criteria, budget and scope", () => {
		const { contract } = ok(valid);
		expect(contract.taskId).toBe("#0142");
		expect(contract.goal).toBe("Add offline queue + retry to the sync engine.");
		expect(contract.successCriteria).toEqual(["all 214 tests green", "no new deps"]);
		expect(contract.budgetMs).toBe(60 * MIN);
		expect(contract.scopeLocked).toBe(true);
		expect(contract.memoryNote).toBe("3 prior sessions loaded");
	});

	it("falls back to the session id when no taskId is given", () => {
		const { contract } = ok({ goal: "x" });
		expect(contract.taskId).toBe("session-1");
	});

	it("converts schedule minutes to milliseconds and defaults state to planned", () => {
		const { schedule } = ok(valid);
		expect(schedule).toHaveLength(2);
		expect(schedule[0]).toEqual({ name: "Gather context", plannedMs: 6 * MIN, state: "done" });
		const { schedule: defaulted } = ok({ goal: "x", schedule: [{ name: "Only", minutes: 5 }] });
		expect(defaulted[0]?.state).toBe("planned");
	});

	it("defaults a to-do without a state to pending, and keeps assignees", () => {
		const { plan } = ok(valid);
		expect(plan[2]).toEqual({ text: "Run gate", state: "pending" });
		expect(plan[1]?.assignee).toBe("agent-2");
		expect(plan[0]).not.toHaveProperty("assignee");
	});

	it("ignores an unknown state rather than trusting it", () => {
		const { plan } = ok({ goal: "x", plan: [{ text: "t", state: "nonsense" }] });
		expect(plan[0]?.state).toBe("pending");
	});

	it("never reads elapsed from the file", () => {
		// A hand-written elapsed figure is wrong the moment it is saved; it is
		// measured from session start instead.
		const { contract } = ok({ goal: "x", elapsedMs: 999_999, elapsedMinutes: 42 });
		expect(contract.elapsedMs).toBe(0);
	});
});

describe("rejections name the field", () => {
	const bad = (raw: unknown): string => {
		const result = parseContract(raw, "s");
		if (result.ok) throw new Error("expected failure");
		return result.error;
	};

	it("rejects a non-object", () => {
		expect(bad("just a string")).toContain("JSON object");
		expect(bad([1, 2])).toContain("JSON object");
	});

	it("requires a non-empty goal", () => {
		expect(bad({})).toContain("goal");
		expect(bad({ goal: "   " })).toContain("goal");
		expect(bad({ goal: 42 })).toContain("goal");
	});

	it("rejects a nonsense budget", () => {
		for (const budgetMinutes of [0, -5, "sixty", Number.NaN]) {
			expect(bad({ goal: "x", budgetMinutes })).toContain("budgetMinutes");
		}
	});

	it("names the offending schedule index", () => {
		expect(bad({ goal: "x", schedule: [{ name: "ok", minutes: 1 }, { minutes: 2 }] })).toContain("schedule[1]");
		expect(bad({ goal: "x", schedule: [{ name: "ok" }] })).toContain("minutes");
		expect(bad({ goal: "x", schedule: "not an array" })).toContain("schedule");
	});

	it("names the offending plan index", () => {
		expect(bad({ goal: "x", plan: [{ text: "ok" }, { nope: true }] })).toContain("plan[1]");
		expect(bad({ goal: "x", plan: {} })).toContain("plan");
	});
});

describe("a bound contract populates all three panels", () => {
	it("moves every panel from empty to available", () => {
		const start = reduce(initialState(), { type: "session_start", reason: "startup" } as RelayAction, 1_000);
		expect(selectContract(start, 1_000).available).toBe(false);
		expect(selectSchedule(start, 1_000).available).toBe(false);
		expect(selectPlan(start).available).toBe(false);

		const { contract, schedule, plan } = ok(valid);
		const bound = reduce(start, { type: "relay.contract", contract, schedule, plan, gate: [] }, 2_000);

		expect(selectContract(bound, 2_000).available).toBe(true);
		expect(selectSchedule(bound, 2_000).available).toBe(true);
		expect(selectPlan(bound).available).toBe(true);
		expect(selectPlan(bound).done).toBe(1);
		expect(selectPlan(bound).total).toBe(3);
	});

	it("measures elapsed from session start, not from the file", () => {
		const start = reduce(initialState(), { type: "session_start", reason: "startup" } as RelayAction, 0);
		const { contract, schedule, plan } = ok(valid);
		const bound = reduce(start, { type: "relay.contract", contract, schedule, plan, gate: [] }, 0);
		expect(selectContract(bound, 22 * MIN).budgetLabel).toBe("22:00 / 60:00");
	});

	it("reports over budget only once the planned phases are exceeded", () => {
		const start = reduce(initialState(), { type: "session_start", reason: "startup" } as RelayAction, 0);
		const { contract, schedule, plan } = ok(valid);
		const bound = reduce(start, { type: "relay.contract", contract, schedule, plan, gate: [] }, 0);
		// The two phases total 32 minutes.
		expect(selectSchedule(bound, 31 * MIN).overBudget).toBe(false);
		expect(selectSchedule(bound, 33 * MIN).overBudget).toBe(true);
	});

	it("clears the panels when the contract is unbound", () => {
		const { contract, schedule, plan } = ok(valid);
		const bound = reduce(initialState(), { type: "relay.contract", contract, schedule, plan, gate: [] }, 0);
		const cleared = reduce(bound, { type: "relay.contract", contract: null, schedule: [], plan: [], gate: [] }, 0);
		expect(selectContract(cleared, 0).available).toBe(false);
		expect(cleared.schedule).toHaveLength(0);
		expect(cleared.plan).toHaveLength(0);
	});

	it("a session restart drops the contract, since the file is re-read on bind", () => {
		const { contract, schedule, plan } = ok(valid);
		const bound = reduce(initialState(), { type: "relay.contract", contract, schedule, plan, gate: [] }, 0);
		const restarted = reduce(bound, { type: "session_start", reason: "fork" } as RelayAction, 1);
		expect(restarted.contract).toBeNull();
	});
});
