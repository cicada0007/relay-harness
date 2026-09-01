import { truncateToWidth } from "@earendil-works/pi-tui";
import type { PlanViewModel } from "../../state/selectors.js";
import { eyebrow } from "../primitives/eyebrow.js";
import { hex } from "../primitives/hex.js";
import type { ThemePaint } from "../theme/paint.js";

/** The mockup's checkbox glyphs: done, in progress, not started. */
const BOX = { done: "☒", active: "▣", pending: "☐" } as const;

const INDENT = "  ";

/**
 * The plan: what the run intends to do, and how much of it is finished.
 *
 * Only the active items are rendered at full strength. Done items are dimmed
 * rather than removed, because the value of a plan on screen is seeing the
 * shape of the whole thing, not just the remainder.
 */
export function renderPlan(vm: PlanViewModel, paint: ThemePaint, width: number): string[] {
	const heading = vm.total === 0 ? "plan" : `plan — ${vm.done}/${vm.total}`;
	const lines = eyebrow(heading, paint, width);

	if (!vm.available) {
		lines.push(paint.fg("muted", `${INDENT}No plan. Nothing has broken this run into steps.`));
		return lines;
	}

	for (const todo of vm.todos) {
		const box = BOX[todo.state];
		const assignee = todo.assignee === undefined ? "" : ` · ${todo.assignee}`;
		const room = Math.max(0, width - INDENT.length - 2 - assignee.length);
		const text = truncateToWidth(todo.text, room);

		const painted =
			todo.state === "done"
				? paint.fg("dim", `${box} ${text}`)
				: todo.state === "active"
					? `${paint.fg("accent", box)} ${text}`
					: paint.fg("muted", `${box} ${text}`);

		// Painting an empty assignee emits a colour pair around nothing, which is
		// invisible but still bytes on a line the panel may later truncate.
		lines.push(assignee.length === 0 ? `${INDENT}${painted}` : `${INDENT}${painted}${paint.fg("dim", assignee)}`);
	}

	if (vm.done === vm.total && vm.total > 0) {
		lines.push(`${INDENT}${hex("live", paint)} ${paint.fg("success", "every step done")}`);
	}

	return lines;
}
