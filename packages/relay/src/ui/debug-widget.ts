import type { HarnessState } from "../state/harness-state.js";
import {
	selectActivity,
	selectAgents,
	selectContract,
	selectGate,
	selectPlan,
	selectStatus,
} from "../state/selectors.js";
import { card } from "./primitives/card.js";
import type { ThemePaint } from "./theme/paint.js";

const UNSOURCED = "no source:";

/**
 * The `--relay-debug` dump.
 *
 * Deliberately reports which parts of the store are EMPTY as well as which are
 * populated, and says "no source yet" rather than leaving a blank. Half of
 * HarnessState has no event that can fill it in this release; a dump that
 * showed only the populated half would make the store look complete and hide
 * exactly the gap the milestone asked to surface.
 */
export function renderDebug(state: HarnessState, theme: ThemePaint, width: number): string[] {
	const status = selectStatus(state);
	const contract = selectContract(state);
	const plan = selectPlan(state);
	const agents = selectAgents(state);
	const activity = selectActivity(state, 6);
	const gate = selectGate(state);

	const unsourced: string[] = [];
	const sourced: string[] = [];
	const note = (label: string, value: string | null): void => {
		(value === null ? unsourced : sourced).push(value === null ? label : `${label}=${value}`);
	};

	note("contract", contract.goal);
	note("schedule", state.schedule.length === 0 ? null : `${state.schedule.length}`);
	note("plan", plan.total === 0 ? null : `${plan.done}/${plan.total}`);
	note("agents", agents.agents.length === 0 ? null : `${agents.running} running`);
	note("gate", gate.checks.length === 0 ? null : `${gate.passed}P ${gate.waiting}W ${gate.failed}F`);
	note("evidence", state.evidence.length === 0 ? null : `${state.evidence.length}`);
	note("approval", state.approval?.title ?? null);
	note("reco", state.recommendation?.message ?? null);
	note("sandbox", state.sandbox === null ? null : `${state.sandbox.id} ${state.sandbox.state}`);

	// The widget region truncates long content, so the dump is kept short enough
	// to be read in full. Fields with no source are named on one line rather than
	// given a line each -- the fact worth seeing is WHICH are unsourced, and the
	// list is stable.
	const body: string[] = [
		`session   started=${state.session.started} agent=${status.working ? "running" : "idle"} ${status.turnLabel} turns=${state.session.turnsCompleted} reason=${state.session.startReason ?? "-"}`,
		`telemetry ${status.modelLabel} tokens=${state.telemetry.tokens} $${state.telemetry.costUsd.toFixed(3)} ctx=${
			state.telemetry.contextPct === null ? "-" : `${Math.round(state.telemetry.contextPct)}%`
		}${state.session.lastRefinement === null ? "" : ` refine="${state.session.lastRefinement}"`}`,
		`activity  ${state.activity.length} item(s), ${activity.running} running`,
	];

	for (const item of activity.items) {
		const mark = item.state === "running" ? "\u00b7" : item.state === "ok" ? "\u2713" : "\u2717";
		body.push(`            ${mark} ${item.title}`);
	}
	if (activity.items.length === 0) body.push("            (none)");

	if (sourced.length > 0) body.push(`populated ${sourced.join("  ")}`);
	body.push(`${UNSOURCED} ${unsourced.join("  ")}`);

	return card({ title: "relay debug", right: "--relay-debug", body, theme, width });
}
