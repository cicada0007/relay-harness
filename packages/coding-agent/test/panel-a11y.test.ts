/**
 * DASH-05: DASHBOARD §14 Accessibility, "keyboard navigation for every action; contrast in both themes", held by tests.
 *
 * CONTRAST. Every text and background pair the panel's stylesheet draws, computed from its own tokens in the light
 * theme and the dark one, against WCAG 2.2 AA: 4.5:1 for text (1.4.3), 3:1 for focus rings and the graphics that carry
 * information (1.4.11). Any colour a rule gives text must be one of the tokens checked here, so a new one cannot slip
 * past. Control borders (`--rule`, `--rule-strong`) are not held to 3:1: a button is known by its label, a field by its
 * label and placeholder, and moving them to 3:1 would restyle every control; that is a design decision, left open.
 *
 * KEYBOARD. The run page, the committed bundle in the headless harness (`panel-headless.ts`) against a real panel
 * server: every action on it is a native control or takes focus, the ones Tab does not reach are the tabs, which the
 * arrow keys move between, and each one does its work from the keyboard, Enter or Space as a browser sends them.
 * DASH-11 holds an attempt's Session view to the same: its chips, Show earlier, Go to turn, Start of the attempt, Latest
 * and each line's Show more, and its new style draws no colour but the tokens checked here. DASH-12 adds a check's
 * file opened under its line (Show and Hide, Copy, Download, the XML) and the subagent tree's links.
 */

import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PANEL_CSS } from "../src/panel/page.js";
import { ARTIFACT_QUEUE, ARTIFACT_RUNS, writeArtifactScene } from "./panel-artifact-fixtures.js";
import { type RunFixture, RunWriter, writeQueue, writeReport, writeRunLog } from "./panel-fixtures.js";
import {
	dispatch,
	focusable,
	type OpenPanel,
	openPanel,
	press,
	type StubElement,
	type StubInput,
	type StubSelect,
	tabbable,
	typeInto,
} from "./panel-headless.js";
import { SESSION_QUEUE, writeSessionScene } from "./panel-session-fixtures.js";
import { startPanel, type TestPanel } from "./panel-test-server.js";

// CONTRAST

type Theme = Record<string, string>;

/** The `--name: #rrggbb` tokens a block of the stylesheet sets. */
function tokensIn(css: string, selector: string): Theme {
	const start = css.indexOf(`${selector} {`);
	if (start < 0) throw new Error(`The stylesheet has no ${selector} block.`);
	const block = css.slice(start, css.indexOf("}", start));
	return Object.fromEntries(
		[...block.matchAll(/--([a-z-]+):\s*(#[0-9a-f]{6})\b/giu)].map((match) => [match[1], match[2]?.toLowerCase()]),
	);
}

function luminance(hex: string): number {
	const [red, green, blue] = [1, 3, 5].map((at) => {
		const channel = Number.parseInt(hex.slice(at, at + 2), 16) / 255;
		return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
	});
	return 0.2126 * (red ?? 0) + 0.7152 * (green ?? 0) + 0.0722 * (blue ?? 0);
}

/** WCAG's contrast ratio of two colours. */
function contrast(one: string, two: string): number {
	const [light, dark] = [luminance(one), luminance(two)].sort((left, right) => right - left);
	return ((light ?? 0) + 0.05) / ((dark ?? 0) + 0.05);
}

const SURFACES = ["paper", "paper-raised", "paper-sunk"];

/** Text on the surface it is drawn on, and where. 4.5:1. */
const TEXT: Array<[string, string, string]> = [
	...["ink", "ink-soft", "ink-faint"].flatMap((ink) =>
		SURFACES.map((surface): [string, string, string] => [ink, surface, "text, notes, times, placeholders"]),
	),
	["paper", "ink", "primary buttons, pressed chips and tabs, the toast, a done step"],
	["term-ink", "term-bg", "terminal blocks"],
	["term-dim", "term-bg", "a terminal block's dim text"],
	["pass", "term-bg", "a gate that passed"],
	["block", "term-bg", "a gate that failed"],
	["unresolved", "term-bg", "an unresolved finding"],
];

/** What a person must see to use the page, beside what it sits on. 3:1. */
const GRAPHICS: Array<[string, string, string]> = [
	...SURFACES.map((surface): [string, string, string] => ["focus", surface, "the focus ring"]),
	["term-ink", "term-bg", "the focus ring inside a terminal block"],
	["ink-soft", "rule", "a budget meter's fill on its track"],
	["ink", "rule", "a full budget meter, the setup progress bar"],
	["ink-faint", "paper-raised", "sparkline bars, an experiment's interval"],
	["ink", "paper-raised", "today's sparkline bar, an interval's point"],
	["ink-faint", "paper", "the live dot while reconnecting"],
];

const light = tokensIn(PANEL_CSS, ":root");
const darkByScheme = tokensIn(PANEL_CSS, ':root:not([data-theme="light"])');
const darkByChoice = tokensIn(PANEL_CSS, ':root[data-theme="dark"]');
const THEMES: Array<[string, Theme]> = [
	["light", light],
	["dark", { ...light, ...darkByChoice }],
];

describe("the panel's contrast in both themes (WCAG 2.2 AA)", () => {
	it("gives the dark theme the same tokens whether the system or the page asks for it", () => {
		expect(Object.keys(darkByChoice).length).toBeGreaterThan(5);
		expect(darkByScheme).toEqual(darkByChoice);
	});

	for (const [theme, tokens] of THEMES) {
		it(`holds text to 4.5:1 in the ${theme} theme`, () => {
			const short = TEXT.flatMap(([ink, surface, where]) => {
				const ratio = contrast(tokens[ink] ?? "", tokens[surface] ?? "");
				return ratio >= 4.5 ? [] : [`--${ink} on --${surface} (${where}): ${ratio.toFixed(2)}:1`];
			});
			expect(short).toEqual([]);
		});

		it(`holds focus rings and meaningful graphics to 3:1 in the ${theme} theme`, () => {
			const short = GRAPHICS.flatMap(([ink, surface, where]) => {
				const ratio = contrast(tokens[ink] ?? "", tokens[surface] ?? "");
				return ratio >= 3 ? [] : [`--${ink} on --${surface} (${where}): ${ratio.toFixed(2)}:1`];
			});
			expect(short).toEqual([]);
		});
	}

	it("colours text only with the tokens checked above", () => {
		const checked = new Set(TEXT.map(([ink]) => ink));
		const used = new Set([...PANEL_CSS.matchAll(/(?<![\w-])color:\s*var\(--([a-z-]+)\)/gu)].map((match) => match[1]));
		expect([...used].filter((token) => token && !checked.has(token))).toEqual([]);
		// And no literal colour on text: every one is a token, so both themes are checked.
		expect(PANEL_CSS.match(/(?<![\w-])color:\s*#/gu)).toBeNull();
	});

	it("gives the Session view's lines no colour of their own: its text, chips and outputs use the tokens above", () => {
		// DASH-11: a line's Open session link, and Show more's text in a terminal block (`.term.log`, term-ink on
		// term-bg, checked above).
		const rule = /\.event \.line-link \{[^}]*\}/u.exec(PANEL_CSS)?.[0] ?? "";
		expect(rule).toContain("font:");
		expect(rule).not.toMatch(/color|background|border/u);
	});

	it("gives a check's file and the subagent tree no colour of their own but the tokens above (DASH-12)", () => {
		const rules = [...PANEL_CSS.matchAll(/^[^{}\n]*(?:\.artifact|\.subagent|\.line-button)[^{}\n]*\{[^}]*\}/gmu)].map(
			(match) => match[0],
		);
		expect(rules.length).toBeGreaterThanOrEqual(5);
		const checked = new Set<string>();
		for (const [ink, surface] of TEXT) {
			checked.add(ink);
			checked.add(surface);
		}
		for (const rule of rules) {
			for (const [, token] of rule.matchAll(/(?:color|background):\s*var\(--([a-z-]+)\)/gu)) {
				expect(checked.has(token ?? ""), `${rule}: --${token}`).toBe(true);
			}
			expect(rule, rule).not.toMatch(/#[0-9a-f]{3,6}\b|rgb|hsl/iu);
		}
		// Its text is --ink-faint on --paper or --paper-raised, which the table above holds to 4.5:1.
		expect(rules.join("\n")).toContain(
			".artifact { border: 1px solid var(--rule); border-radius: var(--radius); background: var(--paper);",
		);
	});

	it("shows focus: a 2px ring on everything, a light one in terminal blocks, and nothing that hides it", () => {
		expect(PANEL_CSS).toContain(":focus-visible { outline: 2px solid var(--focus);");
		expect(PANEL_CSS).toContain(".term :focus-visible { outline-color: var(--term-ink); }");
		expect(PANEL_CSS).not.toMatch(/outline:\s*(none|0)\b/u);
		expect(PANEL_CSS).not.toMatch(/outline-color:\s*transparent/u);
	});
});

// KEYBOARD

/**
 * A run with a long first task and many short ones after it: its newest page is more lines than the pane shows, so
 * earlier pages load only when asked, and only the first task reached turn 500, so jumping there loads pages.
 */
function keyboardRun(): RunFixture {
	const writer = new RunWriter("20260918T080000Z-keys", Date.UTC(2026, 8, 18, 8), 2_000)
		.task("t0001", "Port the importer", { turns: 800 })
		.started()
		.routed("t0001", 5_000)
		.attempt({ taskId: "t0001", attempt: 1, turns: 700, turnMicros: 5_000, outcome: "verified", next: "verified" });
	for (let task = 2; task <= 31; task++) {
		const id = `t${String(task).padStart(4, "0")}`;
		writer.task(id, `Task ${task}`, { turns: 40 }).routed(id, 5_000);
		writer.attempt({ taskId: id, attempt: 1, turns: 10, turnMicros: 5_000, outcome: "verified", next: "verified" });
	}
	return writer.reviewed(20_000).finished("drained").fixture("keyboard", "local/keys-0001");
}

/** What a person can act on: controls, links, summaries, and anything given a tab index. */
function isAction(element: StubElement): boolean {
	if (["BUTTON", "SELECT", "INPUT", "TEXTAREA", "SUMMARY"].includes(element.tagName)) return true;
	if (element.tagName === "A" && element.hasAttribute("href")) return true;
	if (element.getAttribute("role") === "tab") return true;
	const index = element.getAttribute("tabindex");
	return index !== null && Number(index) >= 0;
}

/** Whether an element is shown: neither it nor anything it is in, up to the view, is hidden. */
function shown(element: StubElement, view: StubElement): boolean {
	for (let node: StubElement | null = element; node && node !== view; node = node.parentNode as StubElement | null) {
		if (node.hidden || node.hasAttribute("hidden")) return false;
	}
	return true;
}

function nameOf(element: StubElement): string {
	return (element.textContent.trim() || element.getAttribute("aria-label") || element.title || "").trim();
}

describe("the run page by keyboard", () => {
	let root: string;
	let home: string;
	let server: TestPanel;
	let page: OpenPanel;
	const run = keyboardRun();
	const [owner, name] = run.queueKey.split("/");
	const hash = `#/queues/${owner}/${name}/runs/${run.runId}`;

	const find = (match: (element: StubElement) => boolean) => page.view.findAll(match);
	const one = (match: (element: StubElement) => boolean, what: string) => {
		const found = find(match)[0];
		if (!found) throw new Error(`The run page has no ${what}. It shows: ${page.view.textContent.slice(0, 400)}`);
		return found;
	};
	const button = (text: string | RegExp) =>
		one(
			(element) =>
				element.tagName === "BUTTON" &&
				(typeof text === "string" ? element.textContent.trim() === text : text.test(element.textContent)),
			`button ${text}`,
		);
	const tab = (label: string) =>
		one((element) => element.getAttribute("role") === "tab" && element.textContent.startsWith(label), `tab ${label}`);
	const lines = () => find((element) => element.tagName === "LI" && element.className.split(" ").includes("event"));
	const asked = (part: string) => page.requests.filter((request) => request.includes(part));

	beforeAll(async () => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "relay-panel-keys-")));
		home = join(root, "agent", "supervisor");
		await writeQueue(home, root, run);
		writeRunLog(join(home, run.queueKey), run.runId, run.events);
		writeReport(join(home, run.queueKey), run.runId);
		server = await startPanel(root, home);
		page = await openPanel({
			port: server.port,
			cookie: server.cookie,
			hash,
			ready: (view) => view.findAll((element) => element.className === "timeline").length === 1,
		});
		await page.idle();
	}, 60_000);

	afterAll(async () => {
		page?.close();
		await server?.panel.close();
		rmSync(root, { recursive: true, force: true });
	});

	it("makes every action a native control or one that takes focus, with a name, reachable by Tab or arrows", () => {
		// A control that is off cannot be acted on, so it is no action here; it still says why (DASH-10's run controls,
		// which are off on a run that has ended).
		const off = find((element) => isAction(element) && shown(element, page.view) && element.disabled === true);
		for (const control of off) expect(control.title, `${control.tagName} "${nameOf(control)}"`).not.toBe("");
		const actions = find((element) => isAction(element) && shown(element, page.view) && element.disabled !== true);
		// The tabs, the task, the search, the jump, the chips, the earlier events, the id, the details, the pane.
		expect(actions.length).toBeGreaterThan(20);
		for (const action of actions) {
			const what = `${action.tagName} "${nameOf(action).slice(0, 40)}"`;
			expect(focusable(action), what).toBe(true);
			expect(nameOf(action), what).not.toBe("");
			// Tab reaches all but the tabs not selected; the arrow keys reach those (below).
			expect(tabbable(action) || action.getAttribute("role") === "tab", what).toBe(true);
			expect(action.style.cssText, what).not.toMatch(/outline/u);
		}
		// Nothing but a native control answers a click: a click on anything else would have no key.
		const clicked = find((element) => element.listensTo("click"));
		expect(clicked.length).toBeGreaterThan(0);
		expect(clicked.filter((element) => !["BUTTON", "A", "SUMMARY"].includes(element.tagName))).toEqual([]);
		// The timeline's pane takes focus, so its arrows, Page Up and Home scroll it.
		const pane = one((element) => element.className === "timeline-pane", "timeline pane");
		expect(pane.getAttribute("tabindex")).toBe("0");
		expect(pane.getAttribute("role")).toBe("region");
	});

	it("moves between the tabs with the arrow keys, and opens one with Enter or Space", async () => {
		const timeline = tab("Timeline");
		const tasks = tab("Tasks");
		const changes = tab("Changes");
		const report = tab("Report");
		expect([timeline.tabIndex, tasks.tabIndex, changes.tabIndex, report.tabIndex]).toEqual([0, -1, -1, -1]);
		press(timeline, "ArrowRight");
		expect(tasks.getAttribute("aria-selected")).toBe("true");
		expect(page.document.activeElement).toBe(tasks);
		await page.idle();
		expect(asked(`runs/${run.runId}/tasks`).length).toBeGreaterThan(0);
		expect(page.view.textContent).toContain("Port the importer");
		// DASH-09's Changes tab sits between Tasks and Report, and reads the run's branches when it opens.
		press(tasks, "ArrowRight");
		expect(changes.getAttribute("aria-selected")).toBe("true");
		expect(page.document.activeElement).toBe(changes);
		await page.idle();
		expect(asked(`runs/${run.runId}/commits`).length).toBeGreaterThan(0);
		press(changes, "ArrowRight");
		expect(report.getAttribute("aria-selected")).toBe("true");
		const reportBox = one((element) => element.className === "report card", "report");
		expect(reportBox.html).toContain(run.runId);
		press(report, "ArrowRight");
		expect(timeline.getAttribute("aria-selected")).toBe("true");
		press(timeline, "ArrowLeft");
		expect(report.getAttribute("aria-selected")).toBe("true");
		press(tasks, "Enter");
		expect(tasks.getAttribute("aria-selected")).toBe("true");
		press(timeline, " ");
		expect(timeline.getAttribute("aria-selected")).toBe("true");
		await page.idle();
	});

	it("copies the run's id with Enter", async () => {
		press(button("Copy id"), "Enter");
		await page.idle();
		expect(page.clipboard).toEqual([run.runId]);
	});

	it("loads earlier events with Enter or Space on the button above the first line", async () => {
		const more = button(/earlier event/u);
		const before = asked("/events?before=").length;
		const note = () => one((element) => element.className === "timeline-head", "head line").textContent;
		const left = () => Number(/([\d,]+) not loaded yet/u.exec(note())?.[1]?.replaceAll(",", ""));
		const waiting = left();
		expect(waiting).toBeGreaterThan(0);
		press(more, "Enter");
		await page.idle();
		expect(asked("/events?before=").length).toBe(before + 1);
		expect(left()).toBe(waiting - 200);
		press(more, " ");
		await page.idle();
		expect(asked("/events?before=").length).toBe(before + 2);
		// The button keeps its focus through the page it loaded.
		expect(page.document.activeElement).toBe(more);
	});

	it("filters by type with the chips, by Enter and by Space", async () => {
		const chip = one((element) => element.getAttribute("data-type") === "attempt.finished", "attempt.finished chip");
		const all = one((element) => element.getAttribute("data-type") === "", "All chip");
		expect(chip.textContent).toBe("attempt finished · 31");
		press(chip, "Enter");
		await page.idle();
		expect(chip.getAttribute("aria-pressed")).toBe("true");
		expect(all.getAttribute("aria-pressed")).toBe("false");
		expect(asked("type=attempt.finished").length).toBeGreaterThan(0);
		expect(lines().length).toBeGreaterThan(0);
		for (const line of lines()) expect(line.textContent).toMatch(/Attempt 1 ended: verified/u);
		// The same chip stays the same button, so the keyboard is still on it.
		expect(page.document.activeElement).toBe(chip);
		press(all, " ");
		await page.idle();
		expect(chip.getAttribute("aria-pressed")).toBe("false");
		expect(lines().some((line) => /Run finished/u.test(line.textContent))).toBe(true);
	});

	it("jumps to a turn typed and sent with Enter, loading the pages between", async () => {
		const field = one(
			(element) => element.getAttribute("aria-label") === "Turn to jump to",
			"turn field",
		) as StubInput;
		const index = run.events.findIndex((event) => event.taskId === "t0001" && event.turn === 500);
		const pagesBefore = asked("/events?before=").length;
		typeInto(field, "500");
		press(field, "Enter");
		await page.idle();
		// Only t0001 reached turn 500, near the start of the log: the page asked where it is, then paged down to it.
		expect(asked("turn=500").length).toBe(1);
		expect(asked("/events?before=").length - pagesBefore).toBeGreaterThan(1);
		const target = one((element) => element.className.split(" ").includes("target"), "line jumped to");
		expect(page.document.activeElement).toBe(target);
		expect(target.textContent).toMatch(/t0001Turns \d+–700 /u);
		expect(Number(target.getAttribute("data-first"))).toBeLessThanOrEqual(index);
		// A turn no attempt reached is said, not jumped to.
		typeInto(field, "9999");
		press(field, "Enter");
		await page.idle();
		expect(page.document.body.textContent).toContain("No attempt reached turn 9999.");
		press(button("Latest"), "Enter");
		await page.idle();
		expect(lines().at(-1)?.textContent).toContain("Run finished");
	});

	it("searches as you type, and narrows to one task from its menu", async () => {
		const search = one((element) => element.getAttribute("type") === "search", "search") as StubInput;
		typeInto(search, "t0017");
		await new Promise((resolve) => setTimeout(resolve, 300));
		await page.idle();
		expect(asked("q=t0017").length).toBeGreaterThan(0);
		expect(lines().length).toBeGreaterThan(0);
		for (const line of lines()) expect(line.textContent).toContain("t0017");
		typeInto(search, "");
		await new Promise((resolve) => setTimeout(resolve, 300));
		await page.idle();
		const select = one((element) => element.tagName === "SELECT", "task menu") as StubSelect;
		expect(select.getAttribute("aria-label")).toBe("Show one task");
		select.value = "t0003";
		dispatch(select, "change");
		await page.idle();
		expect(asked("task=t0003").length).toBeGreaterThan(0);
		// Its lines, and the run's own, which name no task.
		const named = lines().flatMap((line) => line.findAll((element) => element.className === "task"));
		expect(named.length).toBeGreaterThan(0);
		expect(new Set(named.map((element) => element.textContent))).toEqual(new Set(["t0003"]));
	});
});

describe("the Session view by keyboard (DASH-11)", () => {
	const RUNS = { old: "20260919T090000Z-0001", linked: "20260919T091000Z-0002", live: "20260919T094000Z-0003" };
	let root: string;
	let server: TestPanel;
	let page: OpenPanel;

	const find = (match: (element: StubElement) => boolean) => page.view.findAll(match);
	const one = (match: (element: StubElement) => boolean, what: string) => {
		const found = find(match)[0];
		if (!found) throw new Error(`The Session view has no ${what}. It shows: ${page.view.textContent.slice(0, 400)}`);
		return found;
	};
	const button = (text: string | RegExp) =>
		one(
			(element) =>
				element.tagName === "BUTTON" &&
				(typeof text === "string" ? element.textContent.trim() === text : text.test(element.textContent)),
			`button ${text}`,
		);
	const lines = () => find((element) => element.tagName === "LI" && element.className.split(" ").includes("event"));
	const asked = (part: string) => page.requests.filter((request) => request.includes(part));

	beforeAll(async () => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "relay-panel-session-keys-")));
		const scene = await writeSessionScene(root, RUNS);
		server = await startPanel(root, scene.home);
		page = await openPanel({
			port: server.port,
			cookie: server.cookie,
			hash: `#/queues/${SESSION_QUEUE}/runs/${RUNS.linked}/sessions/t0001/2?file=0`,
			ready: (view) => view.findAll((element) => element.className === "timeline").length === 1,
		});
		await page.idle();
	}, 60_000);

	afterAll(async () => {
		page?.close();
		await server?.panel.close();
		rmSync(root, { recursive: true, force: true });
	});

	it("makes every action a native control or one that takes focus, with a name, reachable by Tab", () => {
		const actions = find((element) => isAction(element) && shown(element, page.view) && element.disabled !== true);
		// The search, the turn, its jump, the attempt's start, Latest, the chips, the earlier lines, the details, the
		// links back and between the attempt's sessions, the pane.
		expect(actions.length).toBeGreaterThan(15);
		for (const action of actions) {
			const what = `${action.tagName} "${nameOf(action).slice(0, 40)}"`;
			expect(focusable(action), what).toBe(true);
			expect(nameOf(action), what).not.toBe("");
			expect(tabbable(action), what).toBe(true);
			expect(action.style.cssText, what).not.toMatch(/outline/u);
		}
		const clicked = find((element) => element.listensTo("click"));
		expect(clicked.filter((element) => !["BUTTON", "A", "SUMMARY"].includes(element.tagName))).toEqual([]);
		const pane = one((element) => element.className === "timeline-pane", "timeline pane");
		expect(pane.getAttribute("tabindex")).toBe("0");
		// The attempt went on with the first attempt's session, then a fresh one: both are links.
		const files = find((element) => element.tagName === "A" && /^(First|Fresh start 1)$/u.test(element.textContent));
		expect(files.map((link) => link.getAttribute("aria-current"))).toEqual(["page", null]);
	});

	it("reads the rest of a line cut to fit with Enter on Show more, and puts the keyboard on what it read", async () => {
		const more = button(/^Show more/u);
		expect(more.textContent).toBe("Show more (4.9 KB in all)");
		press(more, "Enter");
		await page.idle();
		expect(asked("/record?file=0&at=").length).toBe(1);
		const box = page.document.activeElement as StubElement;
		expect(box.className).toBe("term log");
		expect(box.textContent.endsWith("END-OF-OUTPUT")).toBe(true);
		expect(find((element) => element.tagName === "BUTTON" && element.textContent.startsWith("Show more"))).toEqual(
			[],
		);
	});

	it("loads earlier lines with Enter or Space on the button above the first line", async () => {
		const more = button(/earlier event/u);
		const before = asked("/events?file=0&before=").length;
		press(more, "Enter");
		await page.idle();
		press(more, " ");
		await page.idle();
		expect(asked("/events?file=0&before=").length).toBe(before + 2);
		expect(page.document.activeElement).toBe(more);
	});

	it("filters by kind with the chips, by Enter and by Space", async () => {
		const chip = one((element) => element.getAttribute("data-type") === "session.model", "Model call chip");
		const all = one((element) => element.getAttribute("data-type") === "", "All chip");
		expect(chip.textContent).toBe("Model call · 450");
		expect(
			find((element) => element.className.split(" ").includes("chip")).map((element) => element.textContent),
		).toEqual([
			"All · 1,357",
			"Context built · 5",
			"Model call · 450",
			"Action · 450",
			"Observation · 450",
			"Commit · 1",
			"Check · 1",
		]);
		press(chip, "Enter");
		await page.idle();
		expect(chip.getAttribute("aria-pressed")).toBe("true");
		expect(asked("type=session.model").length).toBeGreaterThan(0);
		expect(lines().length).toBeGreaterThan(0);
		for (const line of lines()) expect(line.textContent).toMatch(/Turn \d+ · worker-1 · 10k tokens/u);
		expect(page.document.activeElement).toBe(chip);
		press(all, " ");
		await page.idle();
		expect(chip.getAttribute("aria-pressed")).toBe("false");
		expect(lines().some((line) => /bash returned/u.test(line.textContent))).toBe(true);
	});

	it("jumps to a turn of this attempt typed and sent with Enter, and to where the attempt started", async () => {
		const field = one(
			(element) => element.getAttribute("aria-label") === "Turn to jump to",
			"turn field",
		) as StubInput;
		typeInto(field, "5");
		press(field, "Enter");
		await page.idle();
		expect(asked("turn=5").length).toBe(1);
		const target = () => one((element) => element.className.split(" ").includes("target"), "line jumped to");
		expect(page.document.activeElement).toBe(target());
		expect(target().textContent).toContain("Turn 5 · worker-1");
		typeInto(field, "999");
		press(field, "Enter");
		await page.idle();
		expect(page.document.body.textContent).toContain("Attempt 2 made no turn 999 in this session.");
		press(button("Start of attempt 2"), "Enter");
		await page.idle();
		expect(target().textContent).toContain("Attempt 2 started on relay/a");
		press(button("Latest"), "Enter");
		await page.idle();
		expect(lines().at(-1)?.textContent).toContain("LONG-OUTPUT");
	});
});

describe("a check's file and the subagent tree by keyboard (DASH-12)", () => {
	let root: string;
	let server: TestPanel;
	let page: OpenPanel;

	const find = (match: (element: StubElement) => boolean) => page.view.findAll(match);
	const button = (text: string) => {
		const found = find((element) => element.tagName === "BUTTON" && element.textContent === text)[0];
		if (!found) throw new Error(`The Session view has no ${text}. It shows: ${page.view.textContent.slice(0, 400)}`);
		return found;
	};

	beforeAll(async () => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "relay-panel-artifact-keys-")));
		const scene = await writeArtifactScene(root);
		server = await startPanel(root, scene.home);
		page = await openPanel({
			port: server.port,
			cookie: server.cookie,
			hash: `#/queues/${ARTIFACT_QUEUE}/runs/${ARTIFACT_RUNS.run}/sessions/t0001/1`,
			ready: (view) => view.findAll((element) => element.className === "timeline").length === 1,
		});
		await page.idle();
	}, 60_000);

	afterAll(async () => {
		page?.close();
		await server?.panel.close();
		rmSync(root, { recursive: true, force: true });
	});

	it("opens a check's file with Enter, closes it with Space, and keeps the keyboard on the button and then the file", async () => {
		const show = button("Show the test results");
		expect(show.getAttribute("aria-expanded")).toBe("false");
		const box = find((element) => element.id === show.getAttribute("aria-controls"))[0];
		expect(box?.hidden).toBe(true);
		press(show, "Enter");
		await page.idle();
		expect(show.getAttribute("aria-expanded")).toBe("true");
		expect(box?.hidden).toBe(false);
		// The keyboard goes to what opened: a region named by what it is, which Tab passes over.
		const viewer = page.document.activeElement as StubElement;
		expect(viewer.getAttribute("role")).toBe("region");
		expect(viewer.getAttribute("aria-label")).toMatch(/^JUnit test results, junit-[0-9a-f]{12}\.xml$/u);
		expect(focusable(viewer)).toBe(true);
		expect(tabbable(viewer)).toBe(false);
		press(show, " ");
		await page.idle();
		expect(show.getAttribute("aria-expanded")).toBe("false");
		expect(page.document.activeElement).toBe(show);
		press(show, " ");
		await page.idle();
		expect(show.getAttribute("aria-expanded")).toBe("true");
	});

	it("makes every action on the view, the tree and an open file a native control with a name, reachable by Tab", () => {
		expect(button("Hide the test results").getAttribute("aria-expanded")).toBe("true");
		const actions = find((element) => isAction(element) && shown(element, page.view) && element.disabled !== true);
		const names = actions.map((action) => nameOf(action));
		// The tree's links, the file's Copy, Download, its XML and text, and the lines' buttons.
		for (const name of [
			"This attempt's session",
			"api-reviewer",
			"fixture-checker",
			"doc-writer",
			"Copy",
			"Download",
		]) {
			expect(names, name).toContain(name);
		}
		expect(names.filter((name) => name === "Hide the test results")).toHaveLength(1);
		expect(names).toContain("Show the screenshot");
		for (const action of actions) {
			const what = `${action.tagName} "${nameOf(action).slice(0, 40)}"`;
			expect(focusable(action), what).toBe(true);
			expect(nameOf(action), what).not.toBe("");
			expect(tabbable(action), what).toBe(true);
			expect(action.style.cssText, what).not.toMatch(/outline/u);
		}
		const clicked = find((element) => element.listensTo("click"));
		expect(clicked.filter((element) => !["BUTTON", "A", "SUMMARY"].includes(element.tagName))).toEqual([]);
		// A subagent whose session the panel refuses is words, not a link.
		const refused = find((element) => element.tagName === "SPAN" && element.textContent === "sub-dddddddd");
		expect(refused).toHaveLength(1);
		// The XML opens from its summary.
		const summary = find((element) => element.tagName === "SUMMARY" && element.textContent === "The XML")[0];
		expect(summary && focusable(summary)).toBe(true);
	});

	it("copies the file's text with Enter on Copy", async () => {
		press(button("Copy"), "Enter");
		await page.idle();
		expect(page.clipboard.at(-1)).toContain("<testsuites>");
	});
});
