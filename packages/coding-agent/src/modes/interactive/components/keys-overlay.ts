/**
 * T19 · KEYS (`?` on an empty prompt, `/keys`; match the canvas, 30 Oct 2026). The keys, grouped by when they apply,
 * drawn just above the prompt (a menu block in the live region), so Home's Running block, the prompt and the status line stay in view:
 *
 *     Keys  the same letter means the same thing on every screen
 *
 *     WRITING                     WHILE A TASK RUNS            ON A RESULT                  IN ANY LIST
 *     ↵    send                   ↵    steer · next tool call  o    open the PR             ↑↓   move
 *     ^J   new line · ⇧↵ too      ⇥    queue · after the turn  d    review the diff here    ↵    choose
 *     …
 *     QUESTIONS                   CTRL+C, ONE STEP PER PRESS                                ATTACHED TO AN AGENT
 *     Y    default · N if risky   ^C   cancel the running work · your draft stays           ^]   leader when attached · …
 *
 *     ? this list, built from your own ~/.relay/keys.json · edit that file to rebind   esc close
 *
 * Built from the person's own bindings (`~/.relay/keys.json`): a rebound key shows as rebound, a second key as
 * "· ⇧↵ too", and a row whose action has no key in this build is left out rather than promised. The letters on cards
 * (o, d, m, r, c, w, s) and in questions (Y, n, e) are the cards' own and never rebound. The canvas's "Y    the
 * default, always" is "Y    default · N if risky": the safe choice is the default, so a destructive question (T10's
 * "? Stop claude?", T22's "Allow these 3 …?") defaults to N (design spec K19, 1 Nov 2026). Four columns from 115 cells,
 * two from 56, one below; nothing wraps. Esc or ? closes.
 */

import { type Component, getKeybindings, type Keybinding, matchesKey, truncateToWidth, visibleWidth } from "@relay/tui";
import { getKeysAliasPath } from "../../../core/keybindings.js";
import { theme } from "../theme/theme.js";
import { keyChar } from "./overlay-frame.js";
import type { ChatViewContext } from "./overlay-ports.js";

/** One row: the key as shown, and what it does. */
export interface KeyRow {
	key: string;
	does: string;
}

export interface KeySection {
	title: string;
	rows: KeyRow[];
	/** How many of the band's columns it spans (T19's CTRL+C section spans two). */
	span?: number;
}

/** A key as T19 writes it: ↵, ^J, ⇧↵, ⌥↵, ⇥, esc, ↑↓. */
export function keyGlyph(key: string): string {
	const parts = key.toLowerCase().split("+");
	const base = parts.at(-1) ?? key;
	const named: Record<string, string> = {
		enter: "↵",
		return: "↵",
		tab: "⇥",
		escape: "esc",
		esc: "esc",
		up: "↑",
		down: "↓",
		left: "←",
		right: "→",
		space: "space",
		backspace: "⌫",
	};
	const shown = named[base] ?? (base.length === 1 ? base.toUpperCase() : base);
	const mods = parts.slice(0, -1);
	if (mods.length === 1 && mods[0] === "ctrl" && base.length === 1) return `^${shown}`;
	const prefix = mods.map(
		(mod) => ({ ctrl: "^", shift: "⇧", alt: "⌥", option: "⌥", meta: "⌘", cmd: "⌘" })[mod] ?? `${mod}+`,
	);
	return `${prefix.join("")}${shown}`;
}

/** The keys a binding has now, ctrl keys first; empty when it has none. */
function keysOf(binding: string): string[] {
	try {
		const keys = [...getKeybindings().getKeys(binding as Keybinding)];
		return keys.sort((a, b) => Number(b.startsWith("ctrl+")) - Number(a.startsWith("ctrl+"))).map(keyGlyph);
	} catch {
		return [];
	}
}

/** A row for a bound action, or nothing when it has no key here. `also` adds "· ⇧↵ too" for a second key. */
function bound(binding: string, does: string, also = false): KeyRow[] {
	const keys = keysOf(binding);
	if (keys.length === 0) return [];
	return [{ key: keys[0]!, does: also && keys[1] ? `${does} · ${keys[1]} too` : does }];
}

/** T19's sections, in its bands, with the person's own keys. */
export function keyBands(): KeySection[][] {
	const clear = keysOf("app.clear")[0];
	return [
		[
			{
				title: "WRITING",
				rows: [
					...bound("tui.input.submit", "send"),
					...bound("tui.input.newLine", "new line", true),
					...bound("app.editor.external", "prompt in $EDITOR"),
					...bound("app.history.search", "search your history"),
					{ key: "@", does: "file or folder" },
				],
			},
			{
				title: "WHILE A TASK RUNS",
				rows: [
					...bound("tui.input.submit", "steer · next tool call"),
					...bound("app.message.followUp", "queue · after the turn"),
					...bound("app.input.clear", "interrupt, keep draft"),
					{ key: "w", does: "watch the log" },
					{ key: "s", does: "stop an agent" },
					...bound("app.tools.expand", "full transcript"),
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
					{ key: "↵", does: "choose" },
					{ key: "/", does: "filter" },
					{ key: "esc", does: "back" },
				],
			},
		],
		[
			{
				title: "QUESTIONS",
				rows: [
					{ key: "Y", does: "default · N if risky" },
					{ key: "n", does: "no" },
					{ key: "e", does: "edit before answering" },
				],
			},
			{
				title: "CTRL+C, ONE STEP PER PRESS",
				span: 2,
				rows: clear
					? [
							{ key: clear, does: "cancel the running work · your draft stays" },
							{ key: clear, does: "clear the input · ↑ brings it back" },
							{ key: clear, does: `arm exit · ${clear} again within 1 s exits` },
						]
					: [],
			},
			{
				title: "ATTACHED TO AN AGENT",
				rows: [
					...bound("app.leader", "leader when attached · d detach, b board"),
					{ key: "", does: "every other key goes to claude or codex" },
					...bound("app.screen.clear", "clear the screen · scrollback is kept"),
				],
			},
		],
	];
}

const KEY_WIDTH = 5;
const pad = (text: string, width: number) => text + " ".repeat(Math.max(0, width - visibleWidth(text)));

/** The column each of four columns starts at, for `width` (T19: 0, 28, 57, 86 at 137). */
function columnStarts(width: number, columns: number): number[] {
	if (columns === 4 && width >= 115) return [0, 28, 57, 86];
	const each = Math.floor(width / columns);
	return Array.from({ length: columns }, (_, index) => index * each);
}

/** Lays the bands out: four columns from 115 cells, two from 56, one below. Nothing wraps. */
export function layoutBands(bands: readonly KeySection[][], width: number): string[] {
	const columns = width >= 115 ? 4 : width >= 56 ? 2 : 1;
	const starts = columnStarts(width, columns);
	const lines: string[] = [];
	const bandsHere: KeySection[][] =
		columns === 4
			? bands.map((band) => [...band])
			: bands.flat().reduce<KeySection[][]>((out, section, index) => {
					if (index % columns === 0) out.push([]);
					out.at(-1)!.push({ ...section, span: 1 });
					return out;
				}, []);
	bandsHere.forEach((band, bandIndex) => {
		if (bandIndex > 0) lines.push("");
		const placed: Array<{ section: KeySection; start: number; end: number }> = [];
		let column = 0;
		for (const section of band) {
			const span = Math.min(section.span ?? 1, columns - column);
			const start = starts[column] ?? 0;
			const end = column + span < columns ? (starts[column + span] ?? width) : width;
			placed.push({ section, start, end });
			column += span;
		}
		const height = Math.max(...band.map((section) => section.rows.length)) + 1;
		for (let row = 0; row < height; row++) {
			let line = "";
			for (const { section, start, end } of placed) {
				const cellWidth = end - start;
				let cell = "";
				if (row === 0) cell = theme.fg("muted", truncateToWidth(section.title, cellWidth - 1, "…"));
				else {
					const entry = section.rows[row - 1];
					if (entry) {
						const does = truncateToWidth(entry.does, Math.max(1, cellWidth - KEY_WIDTH - 1), "…");
						cell = `${theme.bold(theme.fg("text", pad(entry.key, KEY_WIDTH)))}${theme.fg("text", does)}`;
					}
				}
				if (!cell) continue;
				line = pad(line, start) + cell;
			}
			lines.push(line);
		}
	});
	return lines;
}

/** T19's rows, title to the last hint. */
export function keysLines(width: number): string[] {
	return [
		`${theme.bold(theme.fg("text", "Keys"))}  ${theme.fg("muted", "the same letter means the same thing on every screen")}`,
		"",
		...layoutBands(keyBands(), width),
		"",
		truncateToWidth(
			`${theme.fg("muted", `? this list, built from your own ${shortHome(getKeysAliasPath())} · edit that file to rebind   esc close`)}`,
			width,
			"…",
		),
	];
}

class KeysRows implements Component {
	constructor(private readonly rows: () => number) {}
	render(width: number): string[] {
		const lines = keysLines(width);
		const room = Math.max(4, this.rows() - 6);
		return lines.length > room ? lines.slice(0, room - 1).concat(lines.at(-1)!) : lines;
	}
	invalidate(): void {}
}

/** Opens it in the chat (`?` on an empty prompt, `/keys`): above the prompt, Esc or ? closes it. */
export function openKeys(context: ChatViewContext): { close(): void } {
	const { host, surface } = context;
	const disposers: Array<() => void> = [];
	let closed = false;
	const close = () => {
		if (closed) return;
		closed = true;
		for (const dispose of disposers.splice(0).reverse()) dispose();
		host.requestRender();
	};
	const component = new KeysRows(() => host.rows());
	if (surface) {
		disposers.push(surface.addLiveBlock({ id: "keys", order: 1000, menu: true, component }));
		disposers.push(
			surface.addKeyHandler({
				id: "keys",
				handle(data) {
					if (closed) return false;
					if (matchesKey(data, "escape") || keyChar(data) === "?") {
						close();
						return true;
					}
					// Anything else closes the list and goes on to the prompt, so typing is never lost.
					close();
					return false;
				},
			}),
		);
	} else {
		const handle = host.showOverlay(
			Object.assign(component, {
				handleInput(data: string) {
					if (matchesKey(data, "escape") || keyChar(data) === "?") {
						close();
						host.focusEditor();
					}
				},
			}),
			{ width: "100%", anchor: "bottom-left" },
		);
		disposers.push(() => handle.hide());
	}
	host.requestRender();
	return { close };
}

function shortHome(path: string): string {
	const home = process.env.HOME;
	return home && path.startsWith(home) ? `~${path.slice(home.length)}` : path;
}
