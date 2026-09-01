import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { EvidenceViewModel } from "../../state/selectors.js";
import { eyebrow } from "../primitives/eyebrow.js";
import type { ThemePaint } from "../theme/paint.js";

const TAG_WIDTH = 6;
const INDENT = "  ";

/**
 * The evidence table.
 *
 * Every row is something that happened: a file an edit tool wrote, a check a
 * command settled. The point of the panel is that it can be checked — each row
 * names a location you can go and look at, so a claim and its proof arrive
 * together rather than the claim arriving alone.
 */
export function renderEvidence(vm: EvidenceViewModel, paint: ThemePaint, width: number): string[] {
	const lines = eyebrow(vm.rows.length === 0 ? "evidence" : `evidence — ${vm.rows.length}`, paint, width);

	if (!vm.available) {
		lines.push(paint.fg("muted", `${INDENT}Nothing observed yet. Evidence appears as work happens.`));
		return lines;
	}

	for (const row of vm.rows) {
		const tag = paint.fg("dim", row.kind.padEnd(TAG_WIDTH));
		const room = Math.max(0, width - INDENT.length - TAG_WIDTH);
		const claim = truncateToWidth(row.claim, Math.max(0, room - 3));
		const spare = Math.max(0, room - visibleWidth(claim) - 1);
		const location =
			spare < 4 ? "" : paint.fg("dim", ` ${truncateToWidth(row.location, spare - 1).padStart(spare - 1)}`);
		lines.push(`${INDENT}${tag}${paint.fg("muted", claim)}${location}`);
	}

	return lines;
}
