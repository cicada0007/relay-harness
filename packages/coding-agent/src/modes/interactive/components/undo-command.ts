/**
 * M04 · `/undo`, THREE SCOPES (match the canvas, 30 Oct 2026). Put in the chat as a choice:
 *
 *     ❯ 1 turn     retract your last message
 *                  and relay's reply to it
 *       2 files    restore to snap_9f2c
 *                  3 files
 *       3 effects  can't be undone, so listed:
 *                  pushed relay/231
 *     ↑↓ or 1–3 choose · enter confirm · esc back
 *
 * - **turn** retracts the last message and the reply to it, with /rewind's own machinery (`/rewind last`): the chat
 *   goes back to before that message, and the message comes back into the prompt.
 * - **files** restores the worktree to the snapshot taken when that message was sent (`turn-snapshot.ts`), Bash edits
 *   included, and removes files the turn created. With no snapshot (nothing sent yet, or not a git repository) it says
 *   so and changes nothing.
 * - **effects** are listed, never reverted.
 *
 * `/undo turn`, `/undo files` and `/undo effects` do the one scope without asking.
 */

import { type Component, type Focusable, matchesKey, truncateToWidth } from "@relay/tui";
import type { TaskView } from "../../../core/tasks/view.js";
import { theme } from "../theme/theme.js";
import type { ChatSurfaceHost } from "./chat-surface.js";
import { keyChar } from "./overlay-frame.js";
import type { ChatViewContext } from "./overlay-ports.js";
import {
	changedSince,
	effectsSince,
	latestTurnSnapshot,
	restoreTurnSnapshot,
	type TurnSnapshot,
} from "./turn-snapshot.js";

export type UndoScope = "turn" | "files" | "effects";
const SCOPES: readonly UndoScope[] = ["turn", "files", "effects"];

/** What each scope would do now, as its rows say it. */
export interface UndoFacts {
	/** Whose reply the turn retracts: "relay" for the chat's own agent (decision 5). */
	agent: string;
	snapshot?: TurnSnapshot;
	/** Files the turn changed or created, when there is a snapshot. */
	files?: number;
	effects: string[];
}

/** "pushed relay/231 · PR #231": a pushed branch, with the pull request a task on the board has for it. */
export function effectWords(effect: string, views: readonly TaskView[] = []): string {
	const branch = /^pushed (.+)$/u.exec(effect)?.[1];
	const pr = branch ? views.find((view) => view.branch === branch)?.pullRequest : undefined;
	return pr ? `${effect} · PR #${pr.number}` : effect;
}

/** Reads what /undo can say about the last turn at `cwd`. */
export function undoFacts(cwd: string, agent = "relay", views: readonly TaskView[] = []): UndoFacts {
	const snapshot = latestTurnSnapshot(cwd);
	if (!snapshot) return { agent, effects: [] };
	try {
		const { changed, created } = changedSince(snapshot);
		const effects = effectsSince(snapshot).map((effect) => effectWords(effect, views));
		return { agent, snapshot, files: changed.length + created.length, effects };
	} catch {
		return { agent, snapshot, effects: [] };
	}
}

/** The three scopes' rows, with `selected` marked ❯; each scope's first line, then its dim lines under it. */
export function undoRows(facts: UndoFacts, selected: number): string[] {
	const head = (index: number, label: string, does: string, quiet = false) => {
		const lead = `${index === selected ? "❯" : " "} ${index + 1} ${label}`;
		const pad = " ".repeat(Math.max(1, 13 - lead.length));
		return `${index === selected ? theme.fg("success", lead) : theme.fg("text", lead)}${pad}${theme.fg(quiet ? "muted" : "text", does)}`;
	};
	const under = (text: string) => `${" ".repeat(13)}${theme.fg("muted", text)}`;
	const files = facts.snapshot
		? [
				head(1, "files", `restore to ${facts.snapshot.label}`),
				...(facts.files === undefined ? [] : [under(`${facts.files} ${facts.files === 1 ? "file" : "files"}`)]),
			]
		: [head(1, "files", "no snapshot of this turn", true)];
	return [
		head(0, "turn", "retract your last message"),
		under(`and ${facts.agent}'s reply to it`),
		...files,
		head(2, "effects", "can't be undone, so listed:", true),
		...(facts.effects.length > 0 ? facts.effects.map(under) : [under("none")]),
	];
}

/** Does one scope. Returns the words to show for it. */
export function runUndoScope(host: ChatSurfaceHost, scope: UndoScope, facts: UndoFacts): string {
	switch (scope) {
		case "turn":
			// /rewind's own machinery: back to before the last message, which comes back into the prompt.
			host.setEditorText("/rewind last");
			host.typeIntoEditor("\r");
			return "retract your last message";
		case "files": {
			if (!facts.snapshot) return "no snapshot of this turn";
			const restored = restoreTurnSnapshot(facts.snapshot);
			return `restore to ${facts.snapshot.label} · ${restored} ${restored === 1 ? "file" : "files"}`;
		}
		case "effects":
			return facts.effects.length > 0 ? facts.effects.join(" · ") : "none";
	}
}

/** The choice, put in the chat. Keys: ↑↓ or 1–3 choose, enter confirms, esc goes back to the prompt. */
export class UndoChoice implements Component, Focusable {
	focused = false;
	private selected = 0;
	private outcome: string | undefined;
	private done = false;

	constructor(
		private readonly host: ChatSurfaceHost,
		private readonly facts: UndoFacts,
	) {}

	get isDone(): boolean {
		return this.done;
	}

	handleInput(data: string): void {
		if (this.done) return;
		const key = keyChar(data);
		if (matchesKey(data, "up")) this.selected = Math.max(0, this.selected - 1);
		else if (matchesKey(data, "down")) this.selected = Math.min(SCOPES.length - 1, this.selected + 1);
		else if (key && /^[1-3]$/u.test(key)) this.selected = Number(key) - 1;
		else if (matchesKey(data, "escape")) {
			this.finish(undefined);
			return;
		} else if (matchesKey(data, "enter")) {
			const scope = SCOPES[this.selected]!;
			this.finish(undefined);
			this.outcome = runUndoScope(this.host, scope, this.facts);
		}
		this.host.requestRender();
	}

	private finish(outcome: string | undefined): void {
		this.done = true;
		this.outcome = outcome;
		this.host.focusEditor();
		this.host.requestRender();
	}

	render(width: number): string[] {
		const rows = this.done
			? [
					`${theme.fg("success", "❯")} ${theme.fg("text", `${this.selected + 1} ${SCOPES[this.selected]}`)}${
						this.outcome ? `  ${theme.fg("muted", this.outcome)}` : ""
					}`,
				]
			: [...undoRows(this.facts, this.selected), theme.fg("muted", "↑↓ or 1–3 choose · enter confirm · esc back")];
		return ["", ...rows.map((row) => truncateToWidth(row, width, "…"))];
	}

	invalidate(): void {}
}

/** `/undo [turn|files|effects]`. True when the line was /undo's. */
export function runUndoCommand(context: ChatViewContext, args: string): boolean {
	const word = args.trim().toLowerCase();
	const facts = undoFacts(context.host.cwd(), "relay", context.host.board()?.views);
	if (word === "") {
		const choice = new UndoChoice(context.host, facts);
		context.host.appendToChat(choice);
		context.host.focus(choice);
		return true;
	}
	if (!(SCOPES as readonly string[]).includes(word)) {
		context.host.showStatus("/undo turn · files · effects");
		return true;
	}
	context.host.showStatus(runUndoScope(context.host, word as UndoScope, facts));
	return true;
}
