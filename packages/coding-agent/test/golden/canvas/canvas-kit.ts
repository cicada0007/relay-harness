/**
 * What every canvas golden test shares (match the canvas, 30 Oct 2026): the design's rows for a screen, a chat host
 * that records what is put in the chat and shown over it, and the check that a run of text is drawn in the theme
 * token for its design role.
 *
 * `<id>.golden.txt` is the design's own rows (redesign/match/screens/<id>/golden.txt, trailing spaces removed), at
 * the design's size. A test renders the screen's component with the design's sample data and compares a range of
 * those rows; rows other lanes draw (the header, the prompt, the status line) are named in the test, not compared.
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Component } from "@relay/tui";
import stripAnsi from "strip-ansi";
import { expect } from "vitest";
import type { TaskBoard } from "../../../src/cli/task-verbs.js";
import type { ChatSurfaceHost } from "../../../src/modes/interactive/components/chat-surface.js";
import { type ThemeColor, theme } from "../../../src/modes/interactive/theme/theme.js";

const HERE = dirname(fileURLToPath(import.meta.url));

/** The design's rows for one screen, numbered from 1 as golden.txt's lines are. */
export function goldenRows(id: string): string[] {
	return readFileSync(join(HERE, `${id}.golden.txt`), "utf8")
		.replace(/\n$/u, "")
		.split("\n");
}

/** Rows `from`..`to` (1-based, inclusive) of a screen's golden. */
export function goldenRange(id: string, from: number, to: number): string[] {
	return goldenRows(id).slice(from - 1, to);
}

/** Rendered lines as the design compares them: no colour, no trailing spaces. */
export function plainRows(lines: readonly string[]): string[] {
	return lines.map((line) => stripAnsi(line).replace(/\s+$/u, ""));
}

/**
 * The design's colour roles (match-rules.md) and the theme tokens that draw them. `.a` amber, `.b` blue/working,
 * `.g` green/proven, `.r` red/stopped, `.d` dim, `.f` faint, `.w` bold, text plain.
 */
export const ROLE_TOKEN = {
	text: "text",
	dim: "muted",
	faint: "dim",
	green: "success",
	red: "error",
	amber: "warning",
	blue: "working",
	accent: "accent",
	rule: "borderMuted",
} as const satisfies Record<string, ThemeColor>;

export type Role = keyof typeof ROLE_TOKEN | "white";

/** The exact text a run of `role` is drawn as: the theme's own colour for it, bold for white. */
export function painted(role: Role, text: string): string {
	if (role === "white") return theme.bold(theme.fg("text", text));
	return theme.fg(ROLE_TOKEN[role], text);
}

/** Asserts `line` draws `text` in the theme token for `role` (bold included for white). */
export function expectRole(line: string | undefined, text: string, role: Role): void {
	expect(line ?? "", `"${text}" in ${role}`).toContain(painted(role, text));
}

/** A chat host that records everything: what was put in the chat, what was shown over it, the prompt's text. */
export function canvasHost(options: { columns?: number; rows?: number; board?: TaskBoard; now?: number } = {}) {
	const appended: Component[] = [];
	const shown: Array<{
		component: Component & { handleInput?(data: string): void };
		hidden: boolean;
		options?: unknown;
	}> = [];
	const calls = {
		editor: "",
		focused: "editor" as unknown,
		verbs: [] as string[],
		opened: [] as string[],
		typed: [] as string[],
		status: [] as string[],
	};
	const host: ChatSurfaceHost = {
		requestRender: () => {},
		columns: () => options.columns ?? 137,
		rows: () => options.rows ?? 40,
		cwd: () => "/repo",
		now: () => options.now ?? Date.UTC(2026, 9, 25, 9, 30),
		board: () => options.board,
		refreshBoard: async () => options.board,
		appendToChat: (component) => {
			appended.push(component);
		},
		isLatestInChat: (component) => appended.at(-1) === component,
		focus: (component) => {
			calls.focused = component;
		},
		focusEditor: () => {
			calls.focused = "editor";
		},
		editorText: () => calls.editor,
		setEditorText: (text) => {
			calls.editor = text;
		},
		typeIntoEditor: (data) => calls.typed.push(data),
		openUrl: (url) => calls.opened.push(url),
		runTaskVerb: async (verb, args) => {
			calls.verbs.push(`${verb} ${args ?? ""}`.trim());
		},
		showOverlay: (component, overlayOptions) => {
			const entry = { component, hidden: false, options: overlayOptions };
			shown.push(entry);
			calls.focused = component;
			return {
				hide: () => {
					entry.hidden = true;
				},
				setHidden: (hidden: boolean) => {
					entry.hidden = hidden;
				},
				isHidden: () => entry.hidden,
				focus: () => {},
				unfocus: () => {},
				isFocused: () => true,
			};
		},
		showStatus: (text) => calls.status.push(text),
		isStreaming: () => false,
	};
	/** Sends keys to whatever has the keyboard: the open overlay, else the latest focused component. */
	const press = (...keys: string[]) => {
		for (const key of keys) {
			const target = calls.focused as { handleInput?(data: string): void } | undefined;
			if (target && typeof target === "object" && target.handleInput) target.handleInput(key);
		}
	};
	const open = () => shown.filter((entry) => !entry.hidden);
	return { host, calls, appended, shown, open, press };
}
