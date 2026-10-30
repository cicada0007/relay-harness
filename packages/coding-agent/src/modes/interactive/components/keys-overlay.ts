/**
 * T19 · KEYS (`?` on an empty prompt, `/keys`; wave 2 of the redesign, C-f, 30 Oct 2026). An Esc overlay with the keys,
 * grouped by when they apply, built from the person's own bindings (`~/.relay/keys.json`, read with
 * `~/.relay/agent/keybindings.json` as its alias), so a rebound key shows as rebound:
 *
 *     Keys  the same letter means the same thing on every screen
 *     WRITING                  WHILE A TASK RUNS          ON A RESULT              IN ANY LIST
 *     ↵    send                ↵    steer · end of turn   o    open the PR         ↑↓   move
 *     …
 *     QUESTIONS                CTRL+C, ONE STEP PER PRESS                          ATTACHED TO AN AGENT
 *     Y    the default         ^C   cancel the running work · your draft stays     ^]   leader when attached
 *     ALL BINDINGS             every action, with the keys it has now
 *
 * Four columns from 120 cells, two from 64, one below; nothing wraps. Rows whose key is a letter on a card (o, d, m,
 * w, s) are the cards' own and never rebound; the rest come from the bindings. ↑↓ scrolls when it is taller than the
 * terminal. Esc closes.
 */

import { getKeybindings, type Keybinding, matchesKey, truncateToWidth, visibleWidth } from "@relay/tui";
import { getKeysAliasPath } from "../../../core/keybindings.js";
import { theme } from "../theme/theme.js";
import { formatKeyText } from "./keybinding-hints.js";
import { bodyRows, EscOverlay, fitLine, frame, hints, keyChar, overlayHeight } from "./overlay-frame.js";
import type { ChatViewContext } from "./overlay-ports.js";

/** One row: the key as shown, and what it does. */
export interface KeyRow {
	key: string;
	does: string;
}

export interface KeySection {
	title: string;
	rows: KeyRow[];
}

/** The key a binding has now, as the hints write it ("ctrl+g", "alt+enter"); "unbound" when it has none. */
function bound(binding: string, fallback?: string): string {
	try {
		const keys = getKeybindings().getKeys(binding as Keybinding);
		if (keys.length > 0) return keys.map((key) => formatKeyText(key)).join("/");
	} catch {
		// A binding this build does not define shows its fallback.
	}
	return fallback ?? "unbound";
}

/** T19's sections, with the person's own keys where a binding sets them. */
export function keySections(): KeySection[] {
	return [
		{
			title: "WRITING",
			rows: [
				{ key: bound("tui.input.submit", "enter"), does: "send" },
				{ key: bound("tui.input.newLine", "shift+enter"), does: "new line" },
				{ key: bound("app.editor.external", "ctrl+g"), does: "prompt in $EDITOR" },
				{ key: "@", does: "file or folder" },
				{ key: "/", does: "commands" },
			],
		},
		{
			title: "WHILE A TASK RUNS",
			rows: [
				{ key: bound("tui.input.submit", "enter"), does: "steer · end of turn" },
				{ key: bound("app.message.followUp", "alt+enter"), does: "queue · after the turn" },
				{ key: bound("app.input.clear", "escape"), does: "interrupt, keep draft" },
				{ key: "w", does: "watch the log" },
				{ key: "s", does: "stop an agent" },
				{ key: bound("app.tools.expand", "ctrl+o"), does: "full transcript" },
			],
		},
		{
			title: "ON A RESULT",
			rows: [
				{ key: "o", does: "open the PR" },
				{ key: "d", does: "review the diff here" },
				{ key: "m", does: "merge when CI passes" },
				{ key: "r", does: "retry" },
				{ key: "c", does: "comment, as follow-up" },
			],
		},
		{
			title: "IN ANY LIST",
			rows: [
				{ key: "↑↓", does: "move" },
				{ key: "enter", does: "choose" },
				{ key: "/", does: "filter" },
				{ key: "esc", does: "back" },
			],
		},
		{
			title: "QUESTIONS",
			rows: [
				{ key: "Y", does: "the default, always" },
				{ key: "n", does: "no" },
				{ key: "e", does: "edit before answering" },
			],
		},
		{
			title: "CTRL+C, ONE STEP PER PRESS",
			rows: [
				{ key: bound("app.clear", "ctrl+c"), does: "cancel the running work · your draft stays" },
				{ key: bound("app.clear", "ctrl+c"), does: "clear the input · ↑ brings it back" },
				{ key: bound("app.clear", "ctrl+c"), does: "arm exit · again within 1 s exits" },
			],
		},
		{
			title: "ATTACHED TO AN AGENT",
			rows: [
				{ key: bound("app.leader", "ctrl+]"), does: "leader · d detach, b board" },
				{ key: "", does: "every other key goes to the agent" },
			],
		},
	];
}

/** Every app action with the keys it has now, for the last section: the whole of the bindings file, readable. */
export function allBindings(): KeyRow[] {
	const manager = getKeybindings();
	const resolved = manager.getResolvedBindings() as Record<string, unknown>;
	return Object.keys(resolved)
		.filter((id) => id.startsWith("app."))
		.sort()
		.map((id) => {
			let does = id;
			try {
				does = manager.getDefinition(id as Keybinding).description ?? id;
			} catch {
				// Keep the id.
			}
			return { key: bound(id), does };
		});
}

/** Lays sections out in `columns` columns, each `width` wide, row by row; nothing wraps. */
export function layoutSections(sections: readonly KeySection[], columns: number, width: number): string[] {
	const colWidth = Math.max(16, Math.floor(width / columns));
	// Each section's key column is as wide as its widest key, up to two fifths of the column; a longer key is cut.
	const keyWidthOf = (section: KeySection) =>
		Math.min(
			Math.max(...section.rows.map((row) => visibleWidth(row.key))) + 1,
			Math.max(6, Math.floor(colWidth * 0.4)),
		);
	const lines: string[] = [];
	for (let start = 0; start < sections.length; start += columns) {
		const band = sections.slice(start, start + columns);
		const height = Math.max(...band.map((section) => section.rows.length)) + 1;
		for (let row = 0; row < height; row++) {
			let line = "";
			for (const section of band) {
				const cell =
					row === 0
						? theme.fg("muted", section.title)
						: section.rows[row - 1]
							? `${theme.fg("text", padCells(truncateToWidth(section.rows[row - 1]!.key, keyWidthOf(section) - 1, "…"), keyWidthOf(section) - 1))} ${theme.fg("dim", section.rows[row - 1]!.does)}`
							: "";
				// One cell of air between columns, so a cut cell never runs into the next.
				line += `${fitLine(cell, colWidth - 1)} `;
			}
			lines.push(line.trimEnd());
		}
		lines.push("");
	}
	return lines;
}

function padCells(text: string, width: number): string {
	return text + " ".repeat(Math.max(0, width - visibleWidth(text)));
}

export class KeysOverlay extends EscOverlay {
	private top = 0;

	private lines(width: number): string[] {
		const columns = width >= 120 ? 4 : width >= 64 ? 2 : 1;
		const all = allBindings();
		return [
			...layoutSections(keySections(), columns, width),
			`${theme.fg("muted", "ALL BINDINGS")}  ${theme.fg("dim", "every action, with the keys it has now")}`,
			...all.map((row) => `${theme.fg("text", padCells(row.key, 18))} ${theme.fg("dim", row.does)}`),
		];
	}

	protected handleKey(data: string): boolean {
		const width = this.host.columns();
		const total = this.lines(width).length;
		const rows = bodyRows(overlayHeight(this.host, total + 4));
		const max = Math.max(0, total - rows);
		if (matchesKey(data, "up") || keyChar(data) === "k") {
			this.top = Math.max(0, this.top - 1);
			return true;
		}
		if (matchesKey(data, "down") || keyChar(data) === "j") {
			this.top = Math.min(max, this.top + 1);
			return true;
		}
		if (matchesKey(data, "pageDown")) {
			this.top = Math.min(max, this.top + rows);
			return true;
		}
		if (matchesKey(data, "pageUp")) {
			this.top = Math.max(0, this.top - rows);
			return true;
		}
		// "?" again closes it, as it opened it.
		if (keyChar(data) === "?") {
			this.close();
			return true;
		}
		return keyChar(data) !== undefined;
	}

	render(width: number): string[] {
		const lines = this.lines(width);
		const height = overlayHeight(this.host, lines.length + 4);
		const rows = bodyRows(height);
		this.top = Math.min(this.top, Math.max(0, lines.length - rows));
		return frame({
			width,
			title: `${theme.bold("Keys")}  ${theme.fg("dim", "the same letter means the same thing on every screen")}`,
			body: lines.slice(this.top, this.top + rows),
			keys: `${hints([
				["↑↓", "scroll"],
				["esc", "close"],
			])}   ${theme.fg("dim", `built from your own ${shortHome(getKeysAliasPath())} · edit it to rebind`)}`,
		}).slice(0, height);
	}
}

function shortHome(path: string): string {
	const home = process.env.HOME;
	return home && path.startsWith(home) ? `~${path.slice(home.length)}` : path;
}

/** Opens it in the chat (`?` on an empty prompt, `/keys`). */
export function openKeys(context: ChatViewContext): void {
	new KeysOverlay(context.host).open(false);
}
