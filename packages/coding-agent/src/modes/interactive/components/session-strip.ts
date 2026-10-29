/**
 * The line that says what this session is and how far into it you are.
 *
 * The mockup draws it across the top, where it replaces the boot banner once
 * that scrolls away. It lives at the bottom here, in the dock, for a reason
 * worth stating: in fullscreen the transcript owns every row above the dock, so
 * a strip pinned to the top would either cover a line of output forever or
 * force the viewport's selection arithmetic to shift by a row. The dock is
 * already the place this harness pins things that must not scroll away, and it
 * already held an empty FooterComponent kept for exactly this — a slot whose
 * git-branch provider was wired up and never read.
 *
 * Everything on it is derived. Nothing here computes a fact of its own, and
 * nothing here is fetched: the cost arrives from the stats refresh a turn
 * already performs, so a per-frame render never reaches for the session.
 *
 * Segments drop by priority rather than by position when the terminal narrows,
 * because the useful order is not the reading order — how close the context is
 * to full matters at 40 columns, and the session's own name does not.
 *
 * Amended 30 Oct 2026 (D-104, the canvas's M03): the right side carries the plan meter, "claude 5h 34% · wk 52% │
 * codex 5h 18% · wk 30%", in the room the left side leaves, narrowed by M03's own order (`core/plan-usage/status.ts`). On a
 * Claude or ChatGPT plan the strip shows no dollars: the plan's own numbers are what the person pays in.
 */

import { truncateToWidth, visibleWidth } from "@relay/tui";
import type { ReadonlyFooterDataProvider } from "../../../core/footer-data-provider.js";
import { theme } from "../theme/theme.js";
import { formatClockDuration } from "./format-duration.js";

/** The carabiner, reduced to the five cells a status line can spare. */
const MARK_CELLS = [true, true, true, false, true] as const;

/** Cells in the context meter. Ten reads as a percentage without being counted. */
const METER_CELLS = 10;

const SEGMENT_GAP = "   ";

/** The mark goes first when the terminal narrows, and never stands alone. */
const MARK_PRIORITY = 6;

export interface SessionStripData {
	/** The session's name, when it has been given one. */
	sessionName: () => string | undefined;
	/** Milliseconds the current run has been going, or undefined when idle. */
	runningMs: () => number | undefined;
	/** Context window occupancy, already netted of in-flight output. */
	contextPercent: () => number | undefined;
	/** Dollars spent in this session, from the cached stats refresh. */
	costUsd: () => number | undefined;
	/** Set when the spend is an estimate rather than a bill: the Claude plan route, at API list price. */
	costEstimateLabel?: () => string | undefined;
	/**
	 * Added 30 Oct 2026 (D-104). The plan meter for the right side, at most `room` columns wide on a line `columns`
	 * wide, already coloured; "" or undefined when there is none.
	 */
	planMeter?: (columns: number, room: number) => string | undefined;
	/** Added 30 Oct 2026 (D-104). The chat runs on a Claude or ChatGPT plan: no dollars on the strip. */
	onPlan?: () => boolean;
}

/** Columns kept between the strip's left side and the plan meter. */
const METER_GAP = 2;

interface Segment {
	/** Lower sorts first when something has to go. */
	priority: number;
	text: string;
}

export class SessionStripComponent {
	constructor(
		private readonly footerData: ReadonlyFooterDataProvider,
		private readonly data: SessionStripData,
	) {}

	render(width: number): string[] {
		if (width < 12) return [];
		const segments = this.buildSegments();
		// D-104: room is kept on the right for the plan meter in its compact form ("claude 34%·52 │ codex 18%·30"), at
		// most half the line; the left side fills the rest by its own priorities, and the meter then takes what is left,
		// as wide as M03's order lets it be.
		const compact = this.data.planMeter?.(Math.min(width, 75), width) ?? "";
		const reserve = compact ? Math.min(visibleWidth(compact) + METER_GAP, Math.floor(width / 2)) : 0;
		const fitted = fitSegments(segments, width - reserve);
		const left = fitted.length > 0 ? truncateToWidth(fitted.join(SEGMENT_GAP), width - reserve, "…") : "";
		const leftWidth = visibleWidth(left);
		const room = width - leftWidth - (leftWidth > 0 ? METER_GAP : 0);
		const meter = room > 0 ? (this.data.planMeter?.(width, room) ?? "") : "";
		// The mark is identity, not information. A strip carrying nothing else has
		// not earned a row of a scrolling transcript, so it takes none.
		if (!meter && segments.every((segment) => segment.priority === MARK_PRIORITY)) return [];
		if (!meter) return left ? [left] : [];
		const pad = Math.max(leftWidth > 0 ? METER_GAP : 0, width - leftWidth - visibleWidth(meter));
		return [`${left}${" ".repeat(pad)}${meter}`];
	}

	invalidate(): void {
		// Every value is read during render; there is nothing cached here.
	}

	private buildSegments(): Segment[] {
		const segments: Segment[] = [];

		segments.push({ priority: MARK_PRIORITY, text: `${renderMark()} ${theme.bold(theme.fg("text", "RELAY"))}` });

		const where = this.renderWhere();
		if (where) segments.push({ priority: 5, text: where });

		const runningMs = this.data.runningMs();
		if (runningMs !== undefined) {
			segments.push({
				priority: 2,
				text: `${theme.fg("dim", "running")} ${theme.fg("working", formatClockDuration(runningMs))}`,
			});
		}

		const percent = this.data.contextPercent();
		if (percent !== undefined) {
			segments.push({
				priority: 1,
				text: `${theme.fg("dim", "context")} ${renderMeter(percent)} ${theme.fg("muted", `${Math.round(percent)}%`)}`,
			});
		}

		const cost = this.data.onPlan?.() ? undefined : this.data.costUsd();
		if (cost !== undefined && cost > 0) {
			const estimate = this.data.costEstimateLabel?.();
			segments.push({
				priority: 3,
				text: `${theme.fg("dim", "cost")} ${theme.fg("muted", formatCost(cost))}${estimate ? ` ${theme.fg("dim", `(${estimate})`)}` : ""}`,
			});
		}

		return segments;
	}

	/** `session <name> on <branch>`, with either half omitted when it is unknown. */
	private renderWhere(): string | undefined {
		const name = this.data.sessionName();
		const branch = this.footerData.getGitBranch();
		const parts: string[] = [];
		if (name) parts.push(`${theme.fg("dim", "session")} ${theme.fg("text", name)}`);
		if (branch) {
			// "detached" is the provider's word for a detached HEAD, not a branch name.
			const label = branch === "detached" ? theme.fg("warning", branch) : theme.fg("text", branch);
			parts.push(`${theme.fg("dim", parts.length > 0 ? "on" : "branch")} ${label}`);
		}
		return parts.length > 0 ? parts.join(" ") : undefined;
	}
}

function renderMark(): string {
	return MARK_CELLS.map((filled) => (filled ? theme.fg("text", "▪") : theme.fg("dim", "·"))).join("");
}

function renderMeter(percent: number): string {
	const clamped = Math.max(0, Math.min(100, percent));
	const filled = Math.round((clamped / 100) * METER_CELLS);
	// Full enough to be worth noticing reads as a warning, not as more of the same.
	const role = clamped >= 90 ? "warning" : "muted";
	return theme.fg(role, "▮".repeat(filled)) + theme.fg("dim", "▯".repeat(METER_CELLS - filled));
}

/** Cents below ten dollars, whole dollars above: precision where it is still news. */
function formatCost(cost: number): string {
	return cost < 10 ? `$${cost.toFixed(2)}` : `$${Math.round(cost)}`;
}

/**
 * Fill the line by importance, then put what survived back in reading order.
 *
 * Written as "drop the least important until it fits" first, which threw away
 * more than it had to: at 88 columns — an ordinary terminal — removing the mark
 * left the line one column too long, so the session and branch went too, and
 * the strip finished 34 columns short of full with its identity gone. Adding by
 * importance instead keeps considering the cheaper segments after an expensive
 * one has been refused.
 */
function fitSegments(segments: readonly Segment[], width: number): string[] {
	const byImportance = [...segments].sort((left, right) => left.priority - right.priority);
	const kept = new Set<Segment>();
	let used = 0;
	for (const segment of byImportance) {
		const gap = kept.size > 0 ? SEGMENT_GAP.length : 0;
		const cost = gap + visibleWidth(segment.text);
		if (used + cost > width) continue;
		kept.add(segment);
		used += cost;
	}
	return segments.filter((segment) => kept.has(segment)).map((segment) => segment.text);
}
