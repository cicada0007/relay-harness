/**
 * A finished piece of work, collapsed to the line that says what it was.
 *
 * The mockup folds earlier stretches of a long task into one row each and keeps
 * the live one open, so the history stays scannable instead of scrolling past
 * in full. This is that, at the granularity this harness actually has: one
 * model response together with the tools it called. A long autonomous run is a
 * single agent run made of dozens of those, which is why folding per agent run
 * — the obvious reading of "fold completed turns" — would have folded nothing
 * in the case the mockup exists to show.
 *
 * Two rules keep it from hiding what you wanted:
 *
 * A turn folds only if it called tools. The agent loop ends when the model
 * stops asking for them, so the last turn of every run is the answer — folding
 * a turn with no tool calls would collapse the reply to a summary of itself.
 *
 * The turn in flight is never folded. Folding happens when a turn ends, so what
 * is happening now is always open, and what already happened is one row.
 */

import { type Component, Container, truncateToWidth, visibleWidth } from "@relay/tui";
import { theme } from "../theme/theme.js";
import { formatClockDuration } from "./format-duration.js";
import { detailsHint } from "./keybinding-hints.js";
import {
	cleanNarration,
	type DescribeOptions,
	describeToolCall,
	displayPath,
	type FileChangeLike,
	isTellingSummary,
	stripStrayTags,
	summarizeActions,
	type ToolCallLike,
} from "./tool-action.js";

/** Enough label to be worth reading; below this the row says only its counts. */
const MIN_LABEL_WIDTH = 12;

/** A turn's time is said only from this long (TUI craft spec §1.6: elapsed time only after 5 s). */
const SHOW_DURATION_FROM_MS = 5_000;

export interface TurnFoldStats {
	/** What the turn was, in one clause — the assistant's own first sentence. */
	label: string;
	/** Tool calls the turn made. Never zero: a turn without them does not fold. */
	toolCount: number;
	/** Distinct files the turn changed, omitted from the row when none did. */
	fileCount: number;
	/** Wall clock across the turn, when both ends are known. */
	durationMs: number | undefined;
	/**
	 * Whether this row says the expand key ("Option+U shows details"). The chat says it once a session, on the first
	 * folded row only (TUI craft spec §6); unset reads as not said.
	 */
	showHint?: boolean;
}

export class TurnFoldComponent extends Container {
	private folded: boolean;

	constructor(
		private stats: TurnFoldStats,
		folded: boolean,
	) {
		super();
		this.folded = folded;
	}

	setFolded(folded: boolean): void {
		this.folded = folded;
	}

	isFolded(): boolean {
		return this.folded;
	}

	/** Late-arriving facts — a recap, a file count settled after the fact. */
	updateStats(stats: Partial<TurnFoldStats>): void {
		this.stats = { ...this.stats, ...stats };
	}

	/* Deliberately no setExpanded/setAgentMessagesExpanded/setEditDiffsExpanded.
	   applyChatExpansion applies a *different* flag to agent messages than to
	   tools, so a fold that forwarded one value to all its children would hand
	   agent messages the tools' flag. The walker descends into folds instead —
	   see flattenExpandableChildren — which keeps that rule in the one place
	   that knows it. */

	override render(width: number): string[] {
		// Unfolded, a fold is its children and nothing else: no border, no header,
		// no indent. The pin for that compares it against the same components
		// rendered flat, because anything else added here would be a layout shift
		// every time somebody expands a turn.
		if (!this.folded) return super.render(width);
		return [renderTurnFoldRow(this.stats, width)];
	}
}

/**
 * The folded row.
 *
 * Truncates rather than wraps, so a fold is always exactly one line — the whole
 * point is a fixed cost per finished turn. The label gives up its width first
 * because the counts and the duration are the part you scan for.
 */
export function renderTurnFoldRow(stats: TurnFoldStats, width: number): string {
	const safeWidth = Math.max(1, width);
	const separator = theme.fg("dim", " · ");
	const marker = theme.fg("dim", "▸");

	/* Facts are dropped, never truncated. Cutting the row to fit produced "6
	   call" and "2 file" — a wrong count, which is worse than a missing one. The
	   hint goes first because it is said once and then never again, and the
	   file count goes last because it is why the row is worth reading. One call
	   is not counted (the label already says what it did), and a turn under
	   five seconds has no time on it (spec §1.6). */
	const facts: string[] = [];
	if (stats.toolCount > 1) facts.push(`${stats.toolCount} calls`);
	if (stats.durationMs !== undefined && stats.durationMs >= SHOW_DURATION_FROM_MS)
		facts.push(formatClockDuration(stats.durationMs));
	// "Edited textutil.py +5 −1" already names its one file: a "1 file" after it says the same fact twice.
	const labelNamesTheFile = stats.fileCount === 1 && /^Edited /u.test(stats.label);
	if (stats.fileCount > 0 && !labelNamesTheFile)
		facts.push(`${stats.fileCount} ${stats.fileCount === 1 ? "file" : "files"}`);
	if (stats.showHint === true) facts.push(detailsHint("app.turns.expand", false));

	const kept = [...facts];
	const tailWidth = (): number =>
		kept.length === 0 ? 0 : kept.reduce((total, fact) => total + visibleWidth(fact), 0) + kept.length * 3;
	// ` ▸ ` plus the label's floor is what the row cannot give up.
	// Down to none of them if that is what it takes: at twenty-four columns the
	// row becomes the marker and the label, which is still true.
	while (kept.length > 0 && 3 + MIN_LABEL_WIDTH + tailWidth() > safeWidth) kept.pop();

	const labelWidth = Math.max(MIN_LABEL_WIDTH, safeWidth - 3 - tailWidth());
	const label = theme.fg("muted", truncateToWidth(stats.label, labelWidth, "…"));
	const tail = kept.map((fact) => `${separator}${theme.fg("dim", fact)}`).join("");
	return truncateToWidth(` ${marker} ${label}${tail}`, safeWidth, "");
}

/**
 * One clause describing a turn, in the person's terms (TUI craft spec §6 "Tool rows").
 *
 * What the calls did comes first, worded from their arguments: "Read textutil.py", "Ran the tests", "Edited
 * textutil.py +5 −1". When the calls say nothing more than "Ran Python", the assistant's own first sentence is the
 * label, its stray tags (`<think>`, `</think`) and a trailing colon taken off. Never the tool's name.
 *
 * `calls` may be bare tool names (no arguments), which word as well as a name alone can.
 */
export function summarizeTurnLabel(
	text: string,
	calls: readonly (string | ToolCallLike)[],
	changes: readonly FileChangeLike[] = [],
	options: DescribeOptions = {},
): string {
	const actions = calls.flatMap((call) => describeToolCall(typeof call === "string" ? { name: call } : call, options));
	const changed = changes.map((change) => ({ ...change, path: displayPath(change.path, options) }));
	if (isTellingSummary(actions, changed)) return summarizeActions(actions, changed);
	const firstLine = stripStrayTags(text)
		.split("\n")
		.map((line) => line.trim())
		.find((line) => line.replace(/[*_`#>\s]+/gu, "").length > 0);
	if (firstLine) {
		const sentence = /^(.*?[.!?])(\s|$)/u.exec(firstLine)?.[1] ?? firstLine;
		const plain = cleanNarration(sentence.replace(/[*_`#>]+/gu, ""));
		if (plain.length > 0) return plain;
	}
	return actions.length > 0 ? summarizeActions(actions, changed) : "Worked";
}

/**
 * The chat container's children, with folds opened out.
 *
 * Everything that walks the transcript to set a flag or find the latest tool
 * needs to see through a fold, because a fold is a wrapper the user did not put
 * there. Callers that want the folds themselves ask the container directly.
 */
export function flattenExpandableChildren(children: readonly Component[]): Component[] {
	const flat: Component[] = [];
	for (const child of children) {
		if (child instanceof TurnFoldComponent) flat.push(...child.children);
		else flat.push(child);
	}
	return flat;
}
