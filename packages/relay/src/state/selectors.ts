import type { ActivityItem, EvidenceRow, GateCheck, HarnessState, Phase, TodoItem } from "./harness-state.js";

/**
 * Every panel selector reports whether it has anything to say.
 *
 * `available: false` is not an error state. Several fields of HarnessState have
 * no source in this release, so "the contract panel has no contract" is the
 * normal case, not a failure — and the widget renders a designed empty state
 * rather than a blank box or a fabricated value. Keeping that distinction in
 * the view model means the widget never has to guess which it is looking at.
 */
export interface PanelViewModel {
	readonly available: boolean;
}

export interface ContractViewModel extends PanelViewModel {
	readonly taskId: string | null;
	readonly goal: string | null;
	readonly successCriteria: readonly string[];
	readonly budgetLabel: string | null;
	readonly scopeLocked: boolean;
	readonly memoryNote: string | null;
}

export interface ScheduleViewModel extends PanelViewModel {
	readonly phases: readonly Phase[];
	readonly activeIndex: number;
	readonly overBudget: boolean;
}

export interface PlanViewModel extends PanelViewModel {
	readonly todos: readonly TodoItem[];
	readonly done: number;
	readonly total: number;
}

export interface AgentsViewModel extends PanelViewModel {
	readonly agents: readonly { readonly name: string; readonly detail: string; readonly state: string }[];
	readonly running: number;
}

export interface ActivityViewModel extends PanelViewModel {
	readonly items: readonly ActivityItem[];
	readonly running: number;
}

export interface GateViewModel extends PanelViewModel {
	readonly checks: readonly GateCheck[];
	readonly passed: number;
	readonly failed: number;
	readonly waiting: number;
}

export interface EvidenceViewModel extends PanelViewModel {
	readonly rows: readonly EvidenceRow[];
}

export interface StatusViewModel {
	readonly working: boolean;
	readonly turnLabel: string;
	readonly modelLabel: string;
}

function formatDuration(ms: number): string {
	const totalSeconds = Math.max(0, Math.floor(ms / 1000));
	const minutes = Math.floor(totalSeconds / 60);
	const seconds = totalSeconds % 60;
	return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

/**
 * Elapsed time is measured from the session start, never read from the
 * contract file: a hand-written elapsed figure is wrong the moment it is saved.
 */
function elapsedOf(state: HarnessState, now: number): number {
	return state.session.startedAt === null ? 0 : Math.max(0, now - state.session.startedAt);
}

export function selectContract(state: HarnessState, now: number = Date.now()): ContractViewModel {
	const contract = state.contract;
	if (contract === null) {
		return {
			available: false,
			taskId: null,
			goal: null,
			successCriteria: [],
			budgetLabel: null,
			scopeLocked: false,
			memoryNote: null,
		};
	}
	return {
		available: true,
		taskId: contract.taskId,
		goal: contract.goal,
		successCriteria: contract.successCriteria,
		budgetLabel:
			contract.budgetMs === 0
				? formatDuration(elapsedOf(state, now))
				: `${formatDuration(elapsedOf(state, now))} / ${formatDuration(contract.budgetMs)}`,
		scopeLocked: contract.scopeLocked,
		memoryNote: contract.memoryNote ?? null,
	};
}

export function selectSchedule(state: HarnessState, now: number = Date.now()): ScheduleViewModel {
	const phases = state.schedule;
	const activeIndex = phases.findIndex((phase) => phase.state === "active");
	const planned = phases.reduce((total, phase) => total + phase.plannedMs, 0);
	const elapsed = elapsedOf(state, now);
	return {
		available: phases.length > 0,
		phases,
		activeIndex,
		overBudget: planned > 0 && elapsed > planned,
	};
}

export function selectPlan(state: HarnessState): PlanViewModel {
	const todos = state.plan;
	return {
		available: todos.length > 0,
		todos,
		done: todos.filter((todo) => todo.state === "done").length,
		total: todos.length,
	};
}

export function selectAgents(state: HarnessState): AgentsViewModel {
	const agents = [...state.agents.values()].map((agent) => ({
		name: agent.name,
		detail: agent.file ?? agent.role ?? "",
		state: agent.state,
	}));
	return {
		available: agents.length > 0,
		agents,
		running: agents.filter((agent) => agent.state === "running").length,
	};
}

export function selectActivity(state: HarnessState, limit = 8): ActivityViewModel {
	const items = state.activity.slice(-limit);
	return {
		available: state.activity.length > 0,
		items,
		running: state.activity.filter((item) => item.state === "running").length,
	};
}

export function selectGate(state: HarnessState): GateViewModel {
	const checks = state.gate;
	return {
		available: checks.length > 0,
		checks,
		passed: checks.filter((check) => check.status === "pass").length,
		failed: checks.filter((check) => check.status === "fail").length,
		waiting: checks.filter((check) => check.status === "wait").length,
	};
}

/** The activity belonging to the turn that just ended. */
export function selectTurnActivity(state: HarnessState): readonly ActivityItem[] {
	return state.activity.slice(state.session.turnActivityFrom);
}

/** Tools whose work is editing a file. */
const EDIT_TOOLS = new Set(["edit", "write", "apply_patch"]);

/**
 * Evidence, derived from what actually happened.
 *
 * Every row cites an observed event: a file an edit tool actually wrote, a
 * command that actually ran and its exit status, a gate check that was actually
 * settled. Nothing here is authored by the agent, which is the point -- evidence
 * that the thing being judged wrote for itself is testimony, not evidence.
 *
 * `state.evidence` is merged in for rows recorded explicitly elsewhere, so this
 * stays additive rather than authoritative.
 */
export function selectEvidence(state: HarnessState): EvidenceViewModel {
	const rows: EvidenceRow[] = [];

	const edited = new Set<string>();
	for (const item of state.activity) {
		if (item.state !== "ok" || !EDIT_TOOLS.has(item.toolName.toLowerCase())) continue;
		const target = item.title.slice(item.toolName.length).trim();
		if (target.length > 0 && !edited.has(target)) {
			edited.add(target);
			rows.push({ kind: "CODE", claim: "edited", location: target });
		}
	}

	for (const check of state.gate) {
		if (check.status === "wait") continue;
		rows.push({
			kind: check.status === "pass" ? "TEST" : "RUN",
			claim: `${check.name} ${check.status === "pass" ? "passed" : "failed"}`,
			location: check.command ?? "—",
		});
	}

	rows.push(...state.evidence);
	return { available: rows.length > 0, rows };
}

export function selectStatus(state: HarnessState): StatusViewModel {
	const turn = state.session.turnIndex;
	return {
		working: state.session.agentRunning,
		turnLabel: turn < 0 ? "no turn yet" : `turn ${turn + 1}`,
		modelLabel: state.telemetry.model ?? "no model",
	};
}
