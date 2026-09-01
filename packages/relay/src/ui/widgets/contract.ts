import { truncateToWidth } from "@earendil-works/pi-tui";
import type { ContractViewModel } from "../../state/selectors.js";
import { card } from "../primitives/card.js";
import { eyebrow } from "../primitives/eyebrow.js";
import { hex } from "../primitives/hex.js";
import type { ThemePaint } from "../theme/paint.js";

/**
 * The contract card: what the run is for, and what would make it done.
 *
 * The mockup shows one bound contract. The absent case is not an error — no
 * contract has been bound yet, which is the normal state of a fresh session —
 * so it renders as a card that says what is missing and how it would arrive,
 * rather than as a blank frame or a warning.
 */
export function renderContract(vm: ContractViewModel, paint: ThemePaint, width: number): string[] {
	const lines = eyebrow("contract", paint, width);

	if (!vm.available) {
		return [
			...lines,
			...card({
				title: `${hex("idle", paint)} No contract bound`,
				body: [
					paint.fg("muted", "Nothing has declared what this run is for."),
					paint.fg("dim", "A contract names the goal, the success criteria and the budget."),
				],
				theme: paint,
				width,
			}),
		];
	}

	const body: string[] = [paint.fg("muted", vm.goal ?? "")];
	for (const criterion of vm.successCriteria) {
		body.push(paint.fg("dim", `· ${criterion}`));
	}
	if (vm.memoryNote !== null) {
		body.push("");
		body.push(paint.fg("dim", truncateToWidth(vm.memoryNote, Math.max(0, width - 4))));
	}

	const right = [vm.budgetLabel, vm.scopeLocked ? "scope locked" : "scope open"]
		.filter((part): part is string => part !== null)
		.join(" · ");

	return [
		...lines,
		...card({
			title: `${hex("live", paint)} Task ${vm.taskId ?? "—"}`,
			right,
			body,
			theme: paint,
			width,
		}),
	];
}
