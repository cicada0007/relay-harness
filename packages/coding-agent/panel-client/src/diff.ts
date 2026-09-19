/**
 * A patch as a page shows it (DASH-09): monospace on the terminal surface, each file's header set apart, and added and
 * removed lines in the theme's pass and block colours. Text only: nothing in a patch is read as HTML.
 */

import { h } from "./dom.js";

/** The lines of a file's header, between `diff --git` and its first hunk. */
const HEADER =
	/^(?:index |--- |\+\+\+ |new file mode|deleted file mode|old mode|new mode|similarity index|dissimilarity index|rename from|rename to|copy from|copy to|Binary files )/u;

export function diffBlock(patch: string): HTMLElement {
	const lines: HTMLElement[] = [];
	// A removed line that reads "-- x" is "--- x" in a patch, so header lines are only looked for before a file's hunks.
	let inHeader = false;
	for (const line of patch.endsWith("\n") ? patch.slice(0, -1).split("\n") : patch.split("\n")) {
		let kind = "";
		if (line.startsWith("diff --git ") || line.startsWith("diff --cc ") || line.startsWith("diff --combined ")) {
			kind = "file";
			inHeader = true;
		} else if (line.startsWith("@@")) {
			kind = "hunk";
			inHeader = false;
		} else if (inHeader && HEADER.test(line)) {
			kind = "meta";
		} else if (line.startsWith("+")) {
			kind = "add";
		} else if (line.startsWith("-")) {
			kind = "del";
		}
		lines.push(h("span", kind ? { class: kind } : {}, `${line}\n`));
	}
	return h("pre", { class: "term diff" }, lines);
}
