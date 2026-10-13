import { type Component, type Focusable, getKeybindings, truncateToWidth, visibleWidth } from "@relay/tui";
import type { AgentConnectionRlmChildAgentSnapshot } from "../../agent-connection/index.js";
import { isDirectAgentChild } from "../../agents-view/agents-view-state.js";
import { type AgentRosterStatus, classifyAgentStatus } from "../../daemon/agent-roster.js";
import { classifySessionRosterStatus, type SessionSummary } from "../../daemon/daemon-session-list.js";
import { theme } from "../theme/theme.js";
import { formatClockDuration } from "./format-duration.js";
import { renderHairlineBox } from "./hairline-box.js";
import { keyText } from "./keybinding-hints.js";

/**
 * One background agent, as the tray shows it.
 *
 * Both sources the counts come from — the in-process snapshots and the daemon's
 * roster — can produce this, and the rows are built from whichever source the
 * counts came from so the two can never disagree with each other.
 */
/** Past this the box would cost the transcript more rows than it is worth. */
const MAX_TRAY_ROWS = 3;

/** The dot's colour is the row's state; nothing repeats it in words. */
const ROW_STATUS_ROLE: Readonly<Record<AgentRosterStatus, "success" | "warning" | "dim">> = {
	running: "success",
	idle: "warning",
	inactive: "dim",
};

export interface SubagentRow {
	label: string;
	status: AgentRosterStatus;
	/** What it is doing, in a few words: an activity, or its own recap. */
	detail: string | undefined;
	durationMs: number | undefined;
}

export interface SubagentSummaryCounts {
	total: number;
	running: number;
	idle: number;
	inactive: number;
}

export function classifySubagentSnapshotStatus(
	child: AgentConnectionRlmChildAgentSnapshot,
	activeHeartbeatSessionIds: ReadonlySet<string>,
): AgentRosterStatus {
	// Activity implies a live session; the in-process connection never stamps activeSessionId.
	const resident = child.activeSessionId !== undefined || child.activity !== undefined;
	const busy = child.status === "running" || child.status === "queued" || child.activity !== undefined;
	return classifyAgentStatus({
		resident,
		queuedChild: !resident && busy,
		busy,
		hasActiveHeartbeat: child.activeSessionId !== undefined && activeHeartbeatSessionIds.has(child.activeSessionId),
	});
}

export function countDirectSubagentStatuses(
	children: Iterable<AgentConnectionRlmChildAgentSnapshot>,
	parentId: string | undefined,
	activeHeartbeatSessionIds: ReadonlySet<string>,
): SubagentSummaryCounts {
	const counts: SubagentSummaryCounts = { total: 0, running: 0, idle: 0, inactive: 0 };
	for (const child of children) {
		if (child.parentId !== parentId || child.status === "cancelled") continue;
		counts.total += 1;
		counts[classifySubagentSnapshotStatus(child, activeHeartbeatSessionIds)] += 1;
	}
	return counts;
}

export function countRosterSubagentStatuses(
	summaries: Iterable<SessionSummary>,
	parent: { activeSessionId?: string | undefined; sessionId?: string | undefined; sessionFile?: string | undefined },
	activeHeartbeatSessionIds: ReadonlySet<string>,
): SubagentSummaryCounts {
	const counts: SubagentSummaryCounts = { total: 0, running: 0, idle: 0, inactive: 0 };
	for (const child of summaries) {
		if (child.runtimeKind !== "subagent" || child.lifecycle !== "live") continue;
		if (!isDirectAgentChild(child, parent)) continue;
		counts.total += 1;
		const status =
			child.activeSessionId !== undefined && activeHeartbeatSessionIds.has(child.activeSessionId)
				? "running"
				: (child.rosterStatus ?? classifySessionRosterStatus(child));
		counts[status] += 1;
	}
	return counts;
}

/** One-line entry into the current session's scoped agents view. */
export class SubagentSummaryLine implements Component, Focusable {
	focused = false;
	private counts: SubagentSummaryCounts = { total: 0, running: 0, idle: 0, inactive: 0 };
	private rows: readonly SubagentRow[] = [];
	private openable = false;

	onOpen?: () => void;
	onCancel?: () => void;
	onChatAction?: (data: string) => void;

	constructor(
		private readonly getLocationLabel: () => string | undefined = () => undefined,
		private readonly getContextLabel: () => string | undefined = () => undefined,
		private readonly getOverrideLabel: () => string | undefined = () => undefined,
		/** Said in amber after the location: "sign in after $20 of work" (D-71). */
		private readonly getNoticeLabel: () => string | undefined = () => undefined,
	) {}

	setSubagentCounts(counts: SubagentSummaryCounts): void {
		this.counts = counts;
	}

	/**
	 * The agents themselves, when there are few enough to be a glance.
	 *
	 * Bounded because this box sits in the dock, and every row it grows is a row
	 * the transcript loses for the life of the run. Past the bound the counts say
	 * it better anyway, and the full roster is one keypress away.
	 */
	setSubagentRows(rows: readonly SubagentRow[]): void {
		this.rows = rows.length > MAX_TRAY_ROWS ? [] : rows;
	}

	setOpenable(openable: boolean): void {
		this.openable = openable;
	}

	isSelectable(): boolean {
		return this.counts.total > 0 && this.openable;
	}

	handleInput(data: string): void {
		const keybindings = getKeybindings();
		if (keybindings.matches(data, "tui.select.confirm") || keybindings.matches(data, "app.agents.open")) {
			if (this.isSelectable()) this.onOpen?.();
			return;
		}
		if (
			keybindings.matches(data, "tui.select.up") ||
			keybindings.matches(data, "tui.select.cancel") ||
			keybindings.matches(data, "app.agents.back")
		) {
			this.onCancel?.();
			return;
		}
		this.onChatAction?.(data);
	}

	render(width: number): string[] {
		const lines = this.renderInfoLine(width);
		if (this.counts.total === 0) return lines;
		if (width < 2) return lines;
		const inner = width - 2;
		/* A raw ESC byte was embedded in this source file, so the bold here was
		   invisible to every grep for \x1b and survived two de-branding sweeps.
		   The tray is passive chrome: green is for work in flight. */
		const counts =
			theme.fg("success", `● ${this.counts.running} running`) +
			"   " +
			theme.fg("warning", `◐ ${this.counts.idle} idle`) +
			"   " +
			theme.fg("dim", `○ ${this.counts.inactive} inactive`);
		const openHint = this.openable
			? this.focused
				? `${keyText("tui.select.confirm")}/${keyText("app.agents.open")} open`
				: `${keyText("tui.editor.cursorDown", { primaryOnly: true })} select`
			: "";
		// The gap still subtracts the two columns renderHairlineBox adds around
		// the body, so the hint lands where it always did.
		const gap = Math.max(1, inner - 2 - visibleWidth(counts) - visibleWidth(openHint));
		const body = `${counts}${" ".repeat(gap)}${theme.fg("dim", openHint)}`;
		lines.push(
			...renderHairlineBox([body, ...this.renderRows(inner)], width, {
				title: theme.fg("muted", theme.bold("subagents")),
				selected: this.focused,
			}),
		);
		return lines;
	}

	private renderInfoLine(width: number): string[] {
		const overrideLabel = this.getOverrideLabel()?.trim();
		const locationLabel = this.getLocationLabel()?.trim();
		const contextLabel = this.getContextLabel()?.trim();
		const notice = overrideLabel ? undefined : this.getNoticeLabel()?.trim();
		const left = overrideLabel || locationLabel || "";
		if (!left && !contextLabel && !notice) return [];
		const safeWidth = Math.max(1, width);
		const right = contextLabel ?? "";
		const gap = left && right ? 2 : 0;
		const rightWidth = Math.min(visibleWidth(right), Math.max(0, safeWidth - gap));
		const leftWidth = Math.max(0, safeWidth - rightWidth - gap);
		// The notice rides on the location's line; it gives way to the location, and the location to the edge.
		const noticeText = notice ? `${left ? " · " : ""}${notice}` : "";
		const room = Math.max(0, leftWidth - visibleWidth(left));
		const shownNotice = noticeText && room > 6 ? truncateToWidth(noticeText, room, "…") : "";
		const renderedLeft = truncateToWidth(left, Math.max(0, leftWidth - visibleWidth(shownNotice)), "…");
		const renderedRight = truncateToWidth(right, rightWidth, "…");
		const padding = Math.max(
			0,
			safeWidth - visibleWidth(renderedLeft) - visibleWidth(shownNotice) - visibleWidth(renderedRight),
		);
		if (!shownNotice) return [theme.fg("muted", `${renderedLeft}${" ".repeat(padding)}${renderedRight}`)];
		return [
			`${theme.fg("muted", renderedLeft)}${theme.fg("warning", shownNotice)}${theme.fg("muted", `${" ".repeat(padding)}${renderedRight}`)}`,
		];
	}

	/**
	 * `● label   what it is doing        1m 04s`
	 *
	 * The dot carries the state, so the words "running" and "idle" are not
	 * repeated per row — the counts line above already names them once. Elapsed
	 * is right-aligned and gives way first, then the detail: a row whose label
	 * has been cut says nothing at all about which agent it is.
	 */
	private renderRows(inner: number): string[] {
		if (this.rows.length === 0 || inner < 12) return [];
		const rows: string[] = [];
		for (const row of this.rows) {
			const dot = theme.fg(ROW_STATUS_ROLE[row.status], "●");
			const elapsed = row.durationMs === undefined ? "" : formatClockDuration(row.durationMs);
			const label = truncateToWidth(row.label, Math.max(8, Math.floor(inner * 0.3)), "…");
			const used = 2 + visibleWidth(label) + (elapsed ? visibleWidth(elapsed) + 2 : 0);
			const detailRoom = inner - used - 3;
			const detail = row.detail !== undefined && detailRoom >= 8 ? truncateToWidth(row.detail, detailRoom, "…") : "";
			const left = `${dot} ${theme.fg("text", label)}${detail ? `  ${theme.fg("muted", detail)}` : ""}`;
			const pad = Math.max(1, inner - 2 - visibleWidth(left) - visibleWidth(elapsed));
			rows.push(`${left}${" ".repeat(pad)}${theme.fg("dim", elapsed)}`);
		}
		return rows;
	}

	invalidate(): void {
		// Render output is derived from counts, rows and focus state.
	}
}

/** Rows from the in-process snapshots, the source used without a daemon roster. */
export function subagentRowsFromSnapshots(
	children: Iterable<AgentConnectionRlmChildAgentSnapshot>,
	parentId: string | undefined,
	activeHeartbeatSessionIds: ReadonlySet<string>,
): SubagentRow[] {
	const rows: SubagentRow[] = [];
	for (const child of children) {
		if (child.parentId !== parentId || child.status === "cancelled") continue;
		rows.push({
			label: child.sessionName ?? child.label,
			status: classifySubagentSnapshotStatus(child, activeHeartbeatSessionIds),
			// The activity is what it is doing right now; the recap is what it last
			// did. Prefer the present tense when there is one.
			detail: child.activity
				? child.activity.toolName
					? `${child.activity.kind} ${child.activity.toolName}`
					: child.activity.kind
				: child.recap,
			durationMs: child.durationMs,
		});
	}
	return rows;
}

/** Rows from the daemon roster, which knows about sessions this process does not own. */
export function subagentRowsFromRoster(
	summaries: readonly SessionSummary[],
	self: { activeSessionId?: string; sessionId?: string; sessionFile?: string },
	activeHeartbeatSessionIds: ReadonlySet<string>,
): SubagentRow[] {
	const rows: SubagentRow[] = [];
	for (const summary of summaries) {
		if (!isDirectAgentChild(summary, self)) continue;
		rows.push({
			label: summary.sessionName ?? summary.sessionId,
			status:
				summary.activeSessionId !== undefined && activeHeartbeatSessionIds.has(summary.activeSessionId)
					? "running"
					: (summary.rosterStatus ?? classifySessionRosterStatus(summary)),
			detail: summary.summary,
			durationMs: undefined,
		});
	}
	return rows;
}
