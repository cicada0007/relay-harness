/** The pieces every window screen is made of, in the site's classes (D-82). */

import type { SelfSourced, WindowState } from "../../../src/panel/api-types.js";
import { api } from "../api.js";
import { type Child, h } from "../dom.js";

export function eyebrow(text: string, attributes: Record<string, string> = {}): HTMLElement {
	return h("p", { class: "rw-eyebrow", ...attributes }, text);
}

export function heading(text: Child, size: "" | "md" | "xl" = "", id?: string): HTMLElement {
	return h("h1", { class: `rw-h1${size ? ` rw-h1-${size}` : ""}`, ...(id ? { id } : {}) }, text);
}

export function lead(text: Child): HTMLElement {
	return h("p", { class: "rw-lead" }, text);
}

export function caption(...text: Child[]): HTMLElement {
	return h("p", { class: "rw-caption" }, text);
}

/** "✓ You're in, maya." */
export function done(...parts: Child[]): HTMLElement {
	return h("p", { class: "rw-done-line" }, parts);
}

export function tick(): HTMLElement {
	return h("span", { class: "rw-tick", "aria-hidden": "true" }, "✓");
}

export interface RowSpec {
	name: string;
	detail: string;
	go: string;
	onClick: () => void;
	autofocus?: boolean;
	disabled?: boolean;
	/** The row's own words for a screen reader, when the go word alone would not say enough. */
	label?: string;
	compact?: boolean;
	/** A wider name column, for names of a few words. */
	wide?: boolean;
}

/** One choice of a list: the name, what it means, and where it goes; a button, so Enter, Space and a click all work. */
export function row(spec: RowSpec): HTMLButtonElement {
	return h(
		"button",
		{
			type: "button",
			class: `rw-row${spec.compact ? " rw-row-compact" : ""}${spec.wide ? " rw-row-wide" : ""}`,
			"data-choice": "",
			"data-autofocus": spec.autofocus ? "" : undefined,
			"aria-label": spec.label ?? `${spec.name}: ${spec.detail}`,
			disabled: spec.disabled,
			onclick: spec.onClick,
		},
		h("span", { class: "rw-row-name" }, spec.name),
		h("span", { class: "rw-row-detail" }, spec.detail),
		h("span", { class: "rw-row-go", "aria-hidden": "true" }, spec.go),
	);
}

export function list(label: string, rows: HTMLElement[]): HTMLElement {
	return h("div", { class: "rw-list", role: "group", "aria-label": label }, rows);
}

export function button(
	label: string,
	onClick: () => void,
	kind: "primary" | "ghost" = "ghost",
	attributes: Record<string, string | boolean | undefined> = {},
): HTMLButtonElement {
	return h("button", { type: "button", class: `rw-btn rw-btn-${kind}`, onclick: onClick, ...attributes }, label);
}

export function actions(...children: Child[]): HTMLElement {
	return h("div", { class: "rw-actions" }, children);
}

export function column(children: Child[], wide = false): HTMLElement {
	return h("div", { class: `rw-col${wide ? " rw-wide" : ""}` }, children);
}

/** A line that says what went wrong, read out as it appears. */
export function problem(message: string): HTMLElement {
	return h("p", { class: "rw-error", role: "alert" }, message);
}

/** Where a line came from and when, in a few words: "you, in the first run · 10:41 today". */
export function sourced(item: SelfSourced): string {
	return `${item.source} · ${when(item.at)}`;
}

export function when(at: number): string {
	const date = new Date(at);
	const now = new Date();
	const time = date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
	if (date.toDateString() === now.toDateString()) return `${time} today`;
	return `${date.toLocaleDateString([], { day: "numeric", month: "short" })}, ${time}`;
}

/** What is on disk now: the window reads it again on each screen, so nothing it says is remembered from before. */
export function readState(): Promise<WindowState> {
	return api.get<WindowState>("window");
}

/** Opens a page in a new tab from a click, before the address is known, so the browser does not block it. */
export function openTab(): { go(url: string): void; close(): void; blocked: boolean } {
	const tab = window.open("about:blank", "_blank");
	if (tab) tab.opener = null;
	return {
		blocked: !tab,
		go(url) {
			if (tab && !tab.closed) tab.location.href = url;
		},
		close() {
			tab?.close();
		},
	};
}

/** A link that opens in a new tab, for when a tab could not be opened by itself. */
export function outLink(url: string, text: string): HTMLAnchorElement {
	return h("a", { class: "rw-link", href: url, target: "_blank", rel: "noopener noreferrer" }, text);
}
