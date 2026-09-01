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

const UNSOURCED = "no source yet";

function truthy(value: string | null): string {
	return value ?? UNSOURCED;
}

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

	const body: string[] = [
		`session    started=${state.session.started} agent=${status.working ? "running" : "idle"} ${status.turnLabel}`,
		`           turns=${state.session.turnsCompleted} reason=${state.session.startReason ?? "—"}${
			state.session.endedReason === null ? "" : ` ended=${state.session.endedReason}`
		}`,
		`telemetry  model=${status.modelLabel} tokens=${state.telemetry.tokens} cost=$${state.telemetry.costUsd.toFixed(3)} ctx=${
			state.telemetry.contextPct === null ? "—" : `${Math.round(state.telemetry.contextPct)}%`
		}`,
		`refine     ${state.session.lastRefinement ?? "—"}`,
		"",
		`activity   ${state.activity.length} item(s), ${activity.running} running`,
	];

	for (const item of activity.items) {
		const mark = item.state === "running" ? "·" : item.state === "ok" ? "✓" : "✗";
		body.push(`             ${mark} ${item.title}`);
	}
	if (activity.items.length === 0) body.push("             (none)");

	body.push(
		"",
		`contract   ${truthy(contract.goal)}`,
		`schedule   ${state.schedule.length === 0 ? UNSOURCED : `${state.schedule.length} phase(s)`}`,
		`plan       ${plan.total === 0 ? UNSOURCED : `${plan.done}/${plan.total} done`}`,
		`agents     ${agents.agents.length === 0 ? UNSOURCED : `${agents.running} running`}`,
		`gate       ${gate.checks.length === 0 ? UNSOURCED : `${gate.passed} pass ${gate.waiting} wait ${gate.failed} fail`}`,
		`evidence   ${state.evidence.length === 0 ? UNSOURCED : `${state.evidence.length} row(s)`}`,
		`approval   ${state.approval === null ? UNSOURCED : state.approval.title}`,
		`reco       ${state.recommendation === null ? UNSOURCED : state.recommendation.message}`,
		`sandbox    ${state.sandbox === null ? UNSOURCED : `${state.sandbox.id} ${state.sandbox.state}`}`,
	);

	return card({ title: "relay debug", right: "--relay-debug", body, theme, width });
}
