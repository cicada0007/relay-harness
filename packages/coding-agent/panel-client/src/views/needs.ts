/**
 * A report's "Needs you" as a checklist (DASH-08), on the Overview and on the Report page. Ticking an item writes a
 * note beside its run, never to the report or the repository; unticking it writes another. A done item stays in the
 * list, struck through, with when it was done.
 */

import type { PanelNeedsItem, PanelNeedsMark } from "../../../src/panel/api-types.js";
import { api, reportPath } from "../api.js";
import { type Child, h, toast } from "../dom.js";
import { dateTime } from "../format.js";

export interface ChecklistOptions {
	/** The report the items are ticked through. */
	reportId: string;
	/** Why the items cannot be ticked, when they cannot. */
	readOnly?: string;
	/** Once a tick is written, with what the server answered. */
	onMarked(mark: PanelNeedsMark): void;
	/** What else each item offers, such as a link to its report. */
	actions?: (item: PanelNeedsItem) => Child;
}

export function needsChecklist(items: readonly PanelNeedsItem[], options: ChecklistOptions): HTMLUListElement {
	return h(
		"ul",
		{ class: "rows needs checklist" },
		items.map((item) => needsRow(item, options)),
	);
}

/** "3 open, 2 done": the count the Overview shows, which leaves out what is done. */
export function openCount(items: readonly PanelNeedsItem[]): string {
	const done = items.filter((item) => item.done).length;
	return `${items.length - done} open${done > 0 ? `, ${done} done` : ""}`;
}

function needsRow(item: PanelNeedsItem, options: ChecklistOptions): HTMLLIElement {
	const box = h("input", {
		type: "checkbox",
		checked: Boolean(item.done),
		disabled: Boolean(options.readOnly),
		title: options.readOnly ?? (item.done ? "Done. Untick it to show it as open again." : "Tick it once it is done."),
	});
	const text = h("span", { class: "item" });
	// The server renders each item as it renders the report: raw HTML as text, and only safe links kept.
	text.innerHTML = item.html;
	box.addEventListener("change", () => {
		const done = box.checked;
		box.disabled = true;
		api.post<PanelNeedsMark>(`${reportPath(options.reportId)}/needs-you/${encodeURIComponent(item.key)}/done`, {
			done,
		})
			.then((mark) => options.onMarked(mark))
			.catch((error: Error) => {
				box.checked = !done;
				toast(error.message, "error");
			})
			.finally(() => {
				box.disabled = false;
			});
	});
	return h(
		"li",
		{ class: item.done ? "done" : undefined },
		h("label", { class: "check" }, box, text),
		options.actions ? h("div", { class: "side-actions" }, options.actions(item)) : null,
		item.done
			? h(
					"p",
					{ class: "done-note" },
					`Done ${dateTime(item.done.at)}${item.done.text ? `: ${item.done.text}` : ""}`,
				)
			: null,
	);
}
