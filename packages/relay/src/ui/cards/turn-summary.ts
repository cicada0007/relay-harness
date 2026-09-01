import { truncateToWidth } from "@earendil-works/pi-tui";
import type { ActivityItem } from "../../state/harness-state.js";
import { card } from "../primitives/card.js";
import { hex } from "../primitives/hex.js";
import type { ThemePaint } from "../theme/paint.js";

/** Tools whose work is reading, grouped into one line rather than listed. */
const READ_TOOLS = new Set(["read", "glob", "grep", "find", "ls"]);

const MARK = { ok: "✓", error: "✗", running: "·" } as const;

export interface TurnSummary {
	readonly turnIndex: number;
	readonly items: readonly ActivityItem[];
}

function isRead(item: ActivityItem): boolean {
	return READ_TOOLS.has(item.toolName.toLowerCase());
}

/**
 * The outcome of one turn, as a card.
 *
 * The plan's step 4 wanted these cards to REPLACE the default per-tool output,
 * so a turn that reads seven files and runs tests reads as four cards instead
 * of forty lines. That is not possible on 0.8.1: a Component handed across the
 * extension boundary is never painted, which rules out registerMessageRenderer
 * exactly as it rules out setFooter. What is possible is to ADD an outcome,
 * which is the thing the plan says is missing -- "tool-execution renders
 * mechanics, nothing renders outcome".
 *
 * So this is deliberately small. It says what the turn did and how it ended,
 * groups reads into a count instead of a list, and shows the tail of output
 * only for the tools that failed, because a passing command's output is the
 * part you do not need to read.
 */
export function renderTurnSummary(summary: TurnSummary, paint: ThemePaint, width: number): string[] {
	const { items } = summary;
	if (items.length === 0) return [];

	const reads = items.filter(isRead);
	const rest = items.filter((item) => !isRead(item));
	const failed = items.filter((item) => item.state === "error");

	const body: string[] = [];

	if (reads.length > 0) {
		const names = reads
			.map((item) => item.title.slice(item.toolName.length).trim())
			.filter((name) => name.length > 0);
		const shown = names.slice(0, 2).join(", ");
		const more = names.length > 2 ? ` and ${names.length - 2} more` : "";
		body.push(
			`${paint.fg("dim", MARK.ok)} ${paint.fg("muted", `read ${reads.length} file${reads.length === 1 ? "" : "s"}`)}${
				shown.length === 0 ? "" : paint.fg("dim", ` — ${shown}${more}`)
			}`,
		);
	}

	for (const item of rest) {
		const mark =
			item.state === "error"
				? paint.fg("error", MARK.error)
				: item.state === "ok"
					? paint.fg("success", MARK.ok)
					: paint.fg("dim", MARK.running);
		body.push(`${mark} ${paint.fg("muted", item.title)}`);

		// Output is shown for failures only. A passing command's output is the
		// part you do not need to read, and printing it back is how a summary
		// becomes the firehose it was meant to replace.
		if (item.state === "error" && item.outcome !== undefined) {
			for (const line of item.outcome.split("\n")) {
				body.push(paint.fg("dim", `    ${truncateToWidth(line, Math.max(0, width - 8))}`));
			}
		}
	}

	const verdict =
		failed.length === 0
			? `${hex("live", paint)} ${paint.fg("success", "clean")}`
			: `${hex("err", paint)} ${paint.fg("error", `${failed.length} failed`)}`;

	return card({
		title: `turn ${summary.turnIndex + 1}`,
		right: `${items.length} tool${items.length === 1 ? "" : "s"}`,
		body: [...body, "", verdict],
		theme: paint,
		width,
	});
}
