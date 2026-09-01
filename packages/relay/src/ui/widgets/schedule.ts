import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { ScheduleViewModel } from "../../state/selectors.js";
import { eyebrow } from "../primitives/eyebrow.js";
import type { ThemePaint } from "../theme/paint.js";

/** done / active / planned, in the mockup's rail glyphs. */
const RAIL = { done: "●", active: "◐", planned: "○" } as const;

const TIME_COLUMN = 7;
const RAIL_COLUMN = 2;
const DURATION_COLUMN = 7;

function clock(ms: number): string {
	const totalMinutes = Math.max(0, Math.round(ms / 60_000));
	return `${String(Math.floor(totalMinutes / 60)).padStart(2, "0")}:${String(totalMinutes % 60).padStart(2, "0")}`;
}

/**
 * The phase timeline.
 *
 * Colour follows the mockup's discipline: the rail carries state, the name
 * does not. Over-budget is the one place this widget uses the failure colour,
 * and it colours the overage figure alone rather than the whole row, so a
 * slipped schedule reads as a number that is wrong rather than a panel that is
 * alarming.
 */
export function renderSchedule(vm: ScheduleViewModel, paint: ThemePaint, width: number): string[] {
	const planned = vm.phases.reduce((total, phase) => total + phase.plannedMs, 0);
	const heading = planned === 0 ? "schedule" : `schedule — ${Math.round(planned / 60_000)} min`;
	const lines = eyebrow(heading, paint, width);

	if (!vm.available) {
		lines.push(paint.fg("muted", "  No schedule. Nothing has divided this run into phases."));
		return lines;
	}

	let elapsed = 0;
	for (const [index, phase] of vm.phases.entries()) {
		const rail = RAIL[phase.state];
		const railPainted =
			phase.state === "done"
				? paint.fg("success", rail)
				: phase.state === "active"
					? paint.fg("accent", rail)
					: paint.fg("dim", rail);

		const start = clock(elapsed).padEnd(TIME_COLUMN);
		elapsed += phase.plannedMs;

		const duration = `${Math.round(phase.plannedMs / 60_000)} min`.padStart(DURATION_COLUMN);
		const fixed = TIME_COLUMN + RAIL_COLUMN + DURATION_COLUMN + 2;
		const name = truncateToWidth(phase.name, Math.max(0, width - fixed));
		const namePainted = index === vm.activeIndex ? name : paint.fg("muted", name);

		const gap = Math.max(1, width - fixed - visibleWidth(name) + 1);
		lines.push(
			`${paint.fg("dim", start)}${railPainted} ${namePainted}${" ".repeat(gap)}${paint.fg("dim", duration)}`,
		);
	}

	if (vm.overBudget) {
		// The one failure-coloured thing in this widget, and only the figure.
		lines.push(`  ${paint.fg("error", "over budget")}${paint.fg("dim", " — the plan no longer fits the time")}`);
	}

	return lines;
}
