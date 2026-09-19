/**
 * A file a check kept, opened where its line is (DASH-12, DASHBOARD §4 "tool outputs by digest expandable inline",
 * §12.2 ArtifactViewer):
 * - a text in a terminal block, with its size, its lines and Copy;
 * - a JUnit file as its tests, failing ones first, with the XML under them;
 * - anything else (a trace, a screenshot, a video) as a download, never drawn in the page.
 *
 * A timeline line that names one (`artifactRefOf`: a gate's tests, a browser result) gets a button that reads it from
 * the server and opens it under the line, and closes it again: a native button, so Enter and Space work, and the
 * keyboard goes to what it opened. The server sends only JSON here; a text is text, and nothing is parsed as HTML.
 */

import type { PanelArtifactTest, PanelArtifactView, PanelEvent } from "../../src/panel/api-types.js";
import { ARTIFACT_TEXT_BYTES, artifactRefOf } from "../../src/panel/artifact-refs.js";
import { api } from "./api.js";
import { h, replace, toast } from "./dom.js";
import { bytes, duration, plural } from "./format.js";

/** A test's time: most take less than a second, which `duration` would call 0s. */
function took(ms: number): string {
	return ms < 1000 ? `${Math.max(0, Math.round(ms))} ms` : duration(ms);
}

/** A file a line names: what its button says, where its download is, and how to read it. */
export interface LineArtifact {
	label: string;
	download: string;
	load(): Promise<PanelArtifactView>;
}

/** A line's file as the timeline draws it: open when the line was drawn open, and told when that changes. */
export interface RowArtifact extends LineArtifact {
	/** What the line showed when it was last open, so a line drawn again opens as it was. */
	view?: PanelArtifactView;
	/** What it shows now, or undefined once closed; the line's height has changed. */
	shown(view: PanelArtifactView | undefined): void;
}

/** The file a line of run `runPath` (`queues/<o>/<n>/runs/<id>`) names, when it names one. */
export function lineArtifacts(runPath: string): (event: PanelEvent) => LineArtifact | undefined {
	return (event) => {
		const ref = artifactRefOf(event);
		if (!ref) return undefined;
		const at = `${runPath}/artifacts/${ref.digest}`;
		return {
			label: ref.label,
			download: `/api/${at}?download=1`,
			load: () => api.get<PanelArtifactView>(`${at}/view`),
		};
	};
}

let boxes = 0;

/** A line's button and the box it opens the file in, which the line puts under its words. */
export function artifactToggle(line: RowArtifact): { button: HTMLButtonElement; box: HTMLDivElement } {
	const id = `artifact-${++boxes}`;
	const box = h("div", { id, class: "artifact-box" });
	box.hidden = true;
	const hide = line.label.replace(/^Show\b/u, "Hide");
	const button: HTMLButtonElement = h(
		"button",
		{
			type: "button",
			class: "quiet small-button line-button",
			"aria-expanded": "false",
			"aria-controls": id,
			onclick: () => {
				if (button.getAttribute("aria-busy") === "true") return;
				if (button.getAttribute("aria-expanded") === "true") {
					close();
					line.shown(undefined);
					return;
				}
				button.setAttribute("aria-busy", "true");
				button.textContent = "Reading…";
				line
					.load()
					.then((view) => {
						// The keyboard goes to what it opened.
						open(view).focus({ preventScroll: true });
						line.shown(view);
					})
					.catch(() => close())
					.finally(() => button.setAttribute("aria-busy", "false"));
			},
		},
		line.label,
	);
	function open(view: PanelArtifactView): HTMLElement {
		const viewer = artifactViewer(view, line.download);
		replace(box, viewer);
		box.hidden = false;
		button.setAttribute("aria-expanded", "true");
		button.textContent = hide;
		return viewer;
	}
	function close(): void {
		replace(box);
		box.hidden = true;
		button.setAttribute("aria-expanded", "false");
		button.textContent = line.label;
	}
	if (line.view) open(line.view);
	return { button, box };
}

const KIND_NAMES: ReadonlyMap<string, string> = new Map([
	["junit", "JUnit test results"],
	["trace", "Playwright trace"],
	["screenshot", "Screenshot"],
	["video", "Video"],
	["console", "Console output"],
]);

const STATUS_WORDS: Record<PanelArtifactTest["status"], string> = {
	pass: "passed",
	fail: "failed",
	error: "error",
	skipped: "skipped",
};

/** What a file shows: its facts and download, then its tests, its text, or only the download. */
export function artifactViewer(view: PanelArtifactView, download: string): HTMLElement {
	const kind = KIND_NAMES.get(view.kind) ?? "File";
	const facts = [
		kind,
		bytes(view.bytes),
		view.lines === undefined ? "" : plural(view.lines, "line"),
		view.attempt ? `attempt ${view.attempt}` : "",
		view.path ?? "",
	].filter(Boolean);
	const actions = [
		view.text !== undefined
			? h(
					"button",
					{
						type: "button",
						class: "quiet small-button",
						onclick: () => {
							navigator.clipboard
								.writeText(view.text ?? "")
								.then(() => toast(view.truncated ? "Copied the part shown." : "Copied."))
								.catch(() => toast("Copy did not work; select the text instead.", "error"));
						},
					},
					"Copy",
				)
			: null,
		h("a", { class: "button small-button", href: download, download: view.name }, "Download"),
	];
	return h(
		"div",
		{ class: "artifact stack", role: "region", "aria-label": `${kind}, ${view.name}`, tabindex: "-1" },
		h(
			"div",
			{ class: "row between" },
			h("span", { class: "meta" }, facts.join(" · "), view.command ? [" · ", h("code", {}, view.command)] : null),
			h("div", { class: "row" }, actions),
		),
		view.binary ? binaryNote(view, kind) : textParts(view),
	);
}

function binaryNote(view: PanelArtifactView, kind: string): HTMLElement {
	return h(
		"p",
		{ class: "faint small" },
		`${kind} of ${bytes(view.bytes)}. The panel does not open it in the page; Download saves it.`,
		view.kind === "trace" ? ` Open it with npx playwright show-trace ${view.name}.` : "",
	);
}

function textParts(view: PanelArtifactView): HTMLElement[] {
	const parts: HTMLElement[] = [];
	if (view.tests && view.totals) parts.push(...testList(view.tests, view.totals));
	const text = h(
		"div",
		{ class: "term log", tabindex: "0", "aria-label": view.tests ? "The XML" : "The file's text" },
		view.text ?? "",
	);
	const cut = view.truncated
		? h(
				"p",
				{ class: "faint small" },
				`The first ${bytes(ARTIFACT_TEXT_BYTES)} of ${bytes(view.bytes)}; Download has all of it.`,
			)
		: null;
	if (view.tests) {
		parts.push(h("details", {}, h("summary", {}, "The XML"), h("div", { class: "stack tight" }, text, cut)));
	} else {
		parts.push(text);
		if (cut) parts.push(cut);
	}
	return parts;
}

/** A JUnit file's tests: how many passed, failed and were skipped, then each, failing ones first. */
function testList(
	tests: readonly PanelArtifactTest[],
	totals: NonNullable<PanelArtifactView["totals"]>,
): HTMLElement[] {
	const passed = totals.tests - totals.failed - totals.skipped;
	const summary = h(
		"p",
		{ class: "small" },
		`${plural(totals.tests, "test")}: ${passed} passed, ${totals.failed} failed, ${totals.skipped} skipped`,
		tests.length < totals.tests ? `; the first ${tests.length.toLocaleString()} are listed` : "",
	);
	if (tests.length === 0) return [summary];
	const failing = (test: PanelArtifactTest) => test.status === "fail" || test.status === "error";
	const ordered = [...tests.filter(failing), ...tests.filter((test) => !failing(test))];
	return [
		summary,
		h(
			"div",
			{ class: "table-wrap" },
			h(
				"table",
				{ class: "tests" },
				h(
					"thead",
					{},
					h(
						"tr",
						{},
						["Result", "Test", "Took", "Message"].map((label) => h("th", { scope: "col" }, label)),
					),
				),
				h(
					"tbody",
					{},
					ordered.map((test) =>
						h(
							"tr",
							{},
							h(
								"td",
								{},
								failing(test) ? h("strong", {}, STATUS_WORDS[test.status]) : STATUS_WORDS[test.status],
							),
							h("td", {}, h("span", { class: "faint" }, `${test.suite} › `), test.name),
							h("td", { class: "mono" }, took(test.durationMs)),
							h("td", {}, test.message ?? ""),
						),
					),
				),
			),
		),
	];
}
