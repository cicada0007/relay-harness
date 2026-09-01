import { truncateToWidth } from "@earendil-works/pi-tui";
import type { GateViewModel } from "../../state/selectors.js";
import { eyebrow } from "../primitives/eyebrow.js";
import type { ThemePaint } from "../theme/paint.js";

const STATUS_WIDTH = 5;
const INDENT = "  ";

/**
 * The verification gate.
 *
 * WAIT is the honest resting state: a check whose command has not run yet has
 * not passed, and showing it as anything else would be a claim. Amber is used
 * here and nowhere else in the harness, which is the mockup's rule — pending is
 * the only thing it marks.
 */
export function renderGate(vm: GateViewModel, paint: ThemePaint, width: number): string[] {
	const heading =
		vm.checks.length === 0 ? "verification gate" : `verification gate — ${vm.passed}/${vm.checks.length}`;
	const lines = eyebrow(heading, paint, width);

	if (!vm.available) {
		lines.push(paint.fg("muted", `${INDENT}No gate. Nothing has declared what this run must pass.`));
		return lines;
	}

	for (const check of vm.checks) {
		const label = check.status.toUpperCase().padEnd(STATUS_WIDTH);
		const status =
			check.status === "pass"
				? paint.fg("success", label)
				: check.status === "fail"
					? paint.fg("error", label)
					: paint.fg("warning", label);

		const note = check.note ?? check.command ?? "";
		const room = Math.max(0, width - INDENT.length - STATUS_WIDTH - 1);
		const name = truncateToWidth(check.name, room);
		const spare = Math.max(0, room - name.length - 3);
		const tail = note.length === 0 || spare < 4 ? "" : paint.fg("dim", ` — ${truncateToWidth(note, spare)}`);
		lines.push(`${INDENT}${status}${paint.fg("muted", name)}${tail}`);
	}

	if (vm.failed > 0) {
		lines.push(`${INDENT}${paint.fg("error", `${vm.failed} check${vm.failed === 1 ? "" : "s"} failed`)}`);
	} else if (vm.waiting > 0) {
		lines.push(`${INDENT}${paint.fg("dim", `${vm.waiting} still to run`)}`);
	}

	return lines;
}
