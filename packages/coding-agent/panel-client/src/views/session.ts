/**
 * One of the person's own interactive sessions, read-only (DASH-09): its messages, tool calls and their results in the
 * order they were written. It reads a page of the file at a time and adds the next page below when asked, so a session
 * of hundreds of megabytes opens as fast as a short one. Nothing here edits, continues or sends the session anywhere,
 * and a model's thinking is never shown.
 */

import type { PanelSessionItem, PanelSessionPage } from "../../../src/panel/api-types.js";
import { api } from "../api.js";
import { type Child, h, replace } from "../dom.js";
import { bytes, clock, DASH, dateTime, firstLine, plural } from "../format.js";
import { pageHead } from "../ui.js";
import type { View } from "./types.js";

export function sessionView(id: string): View {
	const root = h("div", { class: "content" });
	const log = h("ol", { class: "session-log" });
	const foot = h("div", { class: "row" });
	let header: PanelSessionPage["header"];
	let name: string | undefined;
	let next = 0;
	let more = false;
	let size = 0;
	let shown = 0;
	let asking = false;
	let failure: string | undefined;
	const path = `sessions/${encodeURIComponent(id)}`;

	/** Reads the page from `next` on and adds what it holds below what is shown. */
	async function read(): Promise<void> {
		const page = await api.get<PanelSessionPage>(next > 0 ? `${path}?after=${next}` : path);
		header ??= page.header;
		next = page.next;
		more = page.more;
		size = page.bytes;
		for (const item of page.items) {
			if (item.name) name = item.name;
			log.appendChild(itemElement(item));
		}
		shown += page.items.length;
	}

	function readMore(): void {
		if (asking) return;
		asking = true;
		read()
			.then(() => {
				failure = undefined;
			})
			.catch((error: Error) => {
				failure = error.message;
			})
			.finally(() => {
				asking = false;
				render();
			});
	}

	function renderFoot(): void {
		replace(
			foot,
			failure ? h("p", { class: "notice" }, failure) : null,
			more
				? h("button", { type: "button", onclick: readMore }, "Show the next page")
				: [
						h("span", { class: "faint small" }, `The end of the session as saved (${bytes(size)}).`),
						h("button", { type: "button", class: "quiet", onclick: readMore }, "Look for newer records"),
					],
		);
	}

	function render(): void {
		replace(
			root,
			pageHead(
				"Session · read-only",
				name ?? `Session ${id.slice(-12)}`,
				[
					header?.cwd ? h("span", { class: "mono" }, header.cwd) : null,
					header?.createdAt ? ` · started ${dateTime(header.createdAt)}` : null,
					` · ${shown} ${shown === 1 ? "entry" : "entries"} shown. `,
					"Read from this machine's saved session. Nothing here changes it or sends it anywhere.",
				],
				h("a", { class: "button quiet", href: "#/runs?view=interactive" }, "All sessions"),
			),
			shown === 0 && !more ? h("div", { class: "empty" }, h("p", {}, "This session has no messages yet.")) : log,
			foot,
		);
		renderFoot();
	}

	return {
		element: root,
		get title() {
			return name ?? `Session ${id.slice(-12)}`;
		},
		async load() {
			await read();
			render();
		},
		// A saved session is not followed live; "Look for newer records" reads what was added since.
		onChange() {},
		dispose() {},
	};
}

function itemElement(item: PanelSessionItem): HTMLElement {
	const when = item.at ? h("time", { class: "faint" }, clock(item.at)) : null;
	const cut = item.cut ? h("p", { class: "faint small" }, "Cut to fit the page.") : null;
	switch (item.kind) {
		case "user":
			return entry("user", ["You", when], said(item.text), images(item.images), cut);
		case "assistant":
			return entry(
				item.error ? "assistant error" : "assistant",
				[item.error ? "The model failed" : "Agent", item.model ? ` · ${item.model}` : "", when],
				said(item.text),
				cut,
			);
		case "tool-call":
			return entry(
				"tool",
				["Tool call", when],
				h(
					"details",
					{},
					h("summary", { class: "mono small" }, `${item.tool ?? "tool"} ${oneLine(item.input, 100)}`),
					h("pre", { class: "term" }, item.input ?? ""),
					cut,
				),
			);
		case "tool-result":
			return entry(
				item.error ? "tool error" : "tool",
				[item.error ? "Tool failed" : "Tool result", when],
				h(
					"details",
					{},
					h(
						"summary",
						{ class: "mono small" },
						`${item.tool ?? "tool"}: ${firstLine(item.text, 100) || "no output"}`,
					),
					h("pre", { class: "term" }, item.text ?? ""),
					images(item.images),
					cut,
				),
			);
		case "shell":
			return entry(
				item.error ? "tool error" : "tool",
				["Shell", when],
				h(
					"details",
					{},
					h(
						"summary",
						{ class: "mono small" },
						`$ ${firstLine(item.input, 100)}${item.exitCode === undefined ? "" : `  (exit ${item.exitCode})`}`,
					),
					h("pre", { class: "term" }, item.text || DASH),
					cut,
				),
			);
		case "large":
			return entry(
				"note",
				["Not shown", when],
				h(
					"p",
					{ class: "muted" },
					`A record of ${bytes(item.bytes)}${item.tool ? ` (${item.tool} output)` : ""}, too big to show here.`,
				),
			);
		default:
			return entry("note", ["Note", when], said(item.text), cut);
	}
}

function entry(kind: string, who: Child[], ...body: Child[]): HTMLElement {
	return h("li", { class: `item ${kind}` }, h("div", { class: "who" }, who), h("div", { class: "said" }, body));
}

/** A tool call's arguments on one line, for its summary: the JSON is written over several. */
function oneLine(text: string | undefined, max: number): string {
	return firstLine((text ?? "").replace(/\s+/gu, " ").trim(), max);
}

function said(text: string | undefined): HTMLElement {
	return h("div", { class: "text" }, text ?? "");
}

function images(count: number | undefined): Child {
	return count ? h("p", { class: "faint small" }, `${plural(count, "image")} not shown.`) : null;
}
