/**
 * C-a (wave 2): the chat surface hooks, the status line, the one-line header and banner, and the Home block, against
 * the canvas fixtures (C01, T03, T04, T23, M02, M03).
 */

import { type Component, visibleWidth } from "@relay/tui";
import stripAnsi from "strip-ansi";
import { beforeAll, describe, expect, test, vi } from "vitest";
import type { TaskBoard } from "../src/cli/task-verbs.js";
import { formatPlanMeter } from "../src/core/plan-usage/status.js";
import type { PlanReading } from "../src/core/plan-usage/types.js";
import type { TaskView } from "../src/core/tasks/view.js";
import {
	type ChatHeaderData,
	ChatHeaderLine,
	homeRelative,
	shortVersion,
	welcomeKind,
	whatsNewLines,
} from "../src/modes/interactive/components/chat-header.js";
import {
	ChatSurface,
	type ChatSurfaceHost,
	LIVE_REGION_MAX_ROWS,
	LiveRegionComponent,
} from "../src/modes/interactive/components/chat-surface.js";
import { type HomeBlock, homePart, RESORT_MS, rowActions } from "../src/modes/interactive/components/home-block.js";
import { StatusLineComponent, taskCounts } from "../src/modes/interactive/components/status-line.js";
import { initTheme } from "../src/modes/interactive/theme/theme.js";
import { issue214, issue224, issue229, issue230, pr231, uploadLimitsRacing } from "./fixtures/task-views.js";

const NOW = Date.UTC(2026, 9, 25, 9, 30);
const racing: TaskView = {
	...uploadLimitsRacing,
	id: "stream-exports",
	name: "stream-exports",
	title: "Stream exports",
};
const queued: TaskView = {
	...issue224,
	id: "219",
	name: "#219",
	title: "Dark mode flicker",
	state: "queued",
	arms: [],
	times: { createdAt: NOW - 60_000, updatedAt: NOW - 60_000 },
};
const BUSY: TaskView[] = [queued, racing, pr231, issue224, issue214, issue230];

function board(views: TaskView[] = BUSY): TaskBoard {
	return { repo: "scriptonia", views };
}

function fakeHost(overrides: Partial<ChatSurfaceHost> = {}) {
	const chat: Component[] = [];
	let now = NOW;
	let current: TaskBoard | undefined = board();
	const calls = {
		editor: "",
		focused: undefined as Component | "editor" | undefined,
		verbs: [] as string[],
		opened: [] as string[],
		typed: [] as string[],
	};
	const host: ChatSurfaceHost = {
		requestRender: () => {},
		columns: () => 137,
		rows: () => 40,
		cwd: () => "/Users/sathwik/code/scriptonia",
		now: () => now,
		board: () => current,
		refreshBoard: async () => current,
		appendToChat: (component) => chat.push(component),
		isLatestInChat: (component) => chat[chat.length - 1] === component,
		focus: (component) => {
			calls.focused = component;
			(component as { focused?: boolean }).focused = true;
		},
		focusEditor: () => {
			if (calls.focused && calls.focused !== "editor") (calls.focused as { focused?: boolean }).focused = false;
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
		showOverlay: () => ({}) as never,
		showStatus: () => {},
		isStreaming: () => false,
		...overrides,
	};
	return {
		host,
		chat,
		calls,
		setNow: (at: number) => {
			now = at;
		},
		setBoard: (next: TaskBoard | undefined) => {
			current = next;
		},
	};
}

const plain = (lines: string[]) => lines.map((line) => stripAnsi(line));

beforeAll(() => {
	initTheme("relay");
});

describe("the chat surface hooks", () => {
	test("installs parts in order, and a part that throws leaves the rest", () => {
		const surface = new ChatSurface();
		const order: string[] = [];
		const { host } = fakeHost();
		surface.attach(host, [
			{ id: "a", install: () => void order.push("a") },
			{
				id: "broken",
				install: () => {
					throw new Error("no");
				},
			},
			{ id: "b", install: () => void order.push("b") },
		]);
		expect(order).toEqual(["a", "b"]);
	});

	test("asks key handlers newest first, and the first that takes a key keeps it", () => {
		const surface = new ChatSurface();
		const seen: string[] = [];
		surface.addKeyHandler({
			id: "old",
			handle: (data) => {
				seen.push(`old:${data}`);
				return true;
			},
		});
		const stop = surface.addKeyHandler({
			id: "new",
			handle: (data) => {
				seen.push(`new:${data}`);
				return data === "x";
			},
		});
		const context = { editorFocused: true, editorEmpty: true, streaming: false };
		expect(surface.dispatchKey("x", context)).toBe(true);
		expect(surface.dispatchKey("y", context)).toBe(true);
		expect(seen).toEqual(["new:x", "new:y", "old:y"]);
		stop();
		surface.dispatchKey("z", context);
		expect(seen.at(-1)).toBe("old:z");
	});

	test("tells board listeners the latest now and each new one, and disposes everything", () => {
		const surface = new ChatSurface();
		const { host } = fakeHost();
		const cleaned = vi.fn();
		surface.attach(host, [{ id: "p", install: () => cleaned }]);
		const boards: Array<TaskBoard | undefined> = [];
		surface.onBoard((next) => boards.push(next));
		surface.publishBoard(board([issue230]));
		expect(boards.map((each) => each?.views.length)).toEqual([BUSY.length, 1]);
		surface.addStatusSegment({ id: "s", side: "left", order: 1, render: () => "x" });
		surface.dispose();
		expect(cleaned).toHaveBeenCalledOnce();
		expect(surface.statusSegments("left")).toEqual([]);
	});

	test("draws live blocks in order and never past twelve rows (M07)", () => {
		const surface = new ChatSurface();
		const block = (rows: number, text: string): Component => ({
			render: () => Array.from({ length: rows }, () => text),
			invalidate: () => {},
		});
		surface.addLiveBlock({ id: "late", order: 20, component: block(2, "late") });
		surface.addLiveBlock({ id: "early", order: 10, component: block(11, "early") });
		const lines = new LiveRegionComponent(surface).render(40);
		expect(lines).toHaveLength(LIVE_REGION_MAX_ROWS);
		expect(lines[0]).toBe("early");
		expect(lines[11]).toBe("late");
	});
});

describe("the status line (M03)", () => {
	const readings: PlanReading[] = [
		{ provider: "claude", fiveHourPct: 34, weekPct: 52, resetsAt: NOW + 3_600_000, at: NOW },
		{ provider: "codex", fiveHourPct: 18, weekPct: 30, resetsAt: NOW + 3_600_000, at: NOW },
	];
	function line(width: number, views: TaskView[] | null = BUSY, surface = new ChatSurface()) {
		const status = new StatusLineComponent(surface, {
			cwd: () => "/Users/sathwik/code/scriptonia",
			branch: () => "main",
			board: () => (views ? board(views) : undefined),
			planMeter: (columns, room) => formatPlanMeter(readings, { columns, room, now: NOW }),
		});
		return status.render(width).map((each) => stripAnsi(each));
	}

	test("left, where you are and what waits for you; right, the plan share in the short form (§1.7, §6)", () => {
		const [wide] = line(137);
		expect(wide).toMatch(
			/^scriptonia · main · {2}2 {2}need you · 1 ready for review +Claude 34% of 5h · ChatGPT 18% of 5h$/u,
		);
		expect(visibleWidth(wide ?? "")).toBe(137);
		// 80 columns: the left side stays whole; the plans that do not fit go.
		expect(line(80)[0]).toBe("scriptonia · main ·  2  need you · 1 ready for review");
	});

	test("a done task is ready for review, never one that needs you; a question needs you", () => {
		expect(line(137, [pr231])[0]).toMatch(/^scriptonia · main · 1 ready for review +Claude/u);
		expect(line(137, [pr231])[0]).not.toContain("need");
		expect(line(137, [issue230])[0]).toMatch(/^scriptonia · main · {2}1 {2}needs you +Claude/u);
		expect(line(137, [issue230])[0]).not.toContain("review");
	});

	test("says nothing it does not need to: no running, queued, waiting, idle or key hint", () => {
		expect(line(137)[0]).not.toMatch(/running|queued|waiting|idle|\? keys/u);
		expect(line(137, [])[0]).toMatch(/^scriptonia · main {2,}Claude 34% of 5h · ChatGPT 18% of 5h$/u);
		expect(line(137, null)[0]).toMatch(/^scriptonia · main {2,}Claude 34% of 5h · ChatGPT 18% of 5h$/u);
	});

	test("too narrow for the plans: the left side stays whole", () => {
		expect(line(50, [issue230])[0]).toBe("scriptonia · main ·  1  needs you");
	});

	test("registered segments: left ones join the left, right ones join with ' · ' and go first when room runs out", () => {
		const surface = new ChatSurface();
		surface.addStatusSegment({ id: "mode", side: "left", order: 40, render: () => "auto" });
		surface.addStatusSegment({ id: "money", side: "right", order: 10, render: () => "$9.55 credits" });
		expect(line(137, [issue230], surface)[0]).toMatch(/needs you · auto .*ChatGPT 18% of 5h · \$9\.55 credits$/u);
		const narrow = line(90, [issue230], surface)[0] ?? "";
		expect(narrow).toMatch(/needs you · auto .*ChatGPT 18% of 5h$/u);
		expect(narrow).not.toContain("$9.55");
	});

	test("a card's keys sit on the left, and go last first before the plans would", () => {
		const surface = new ChatSurface();
		surface.addStatusSegment({
			id: "card",
			side: "keys",
			order: 0,
			render: () => "↑↓ choose · enter answer · esc later",
		});
		expect(line(137, [], surface)[0]).toMatch(
			/^scriptonia · main · ↑↓ choose · enter answer · esc later +Claude 34% of 5h · ChatGPT 18% of 5h$/u,
		);
		expect(line(80, [], surface)[0]).toMatch(
			/^scriptonia · main · ↑↓ choose +Claude 34% of 5h · ChatGPT 18% of 5h$/u,
		);
	});

	test("the task in focus stands in for the counts, and what waits for you follows it", () => {
		const surface = new ChatSurface();
		surface.addStatusSegment({ id: "focus", side: "left", order: 0, focus: true, render: () => "#214 stopped" });
		expect(line(137, BUSY, surface)[0]).toMatch(
			/^scriptonia · main · #214 stopped · {2}2 {2}need you · 1 ready for review +Claude/u,
		);
	});

	test("counts by state", () => {
		// The canvas counts proven tasks among those that need you (T04, T23); they are also counted on their own.
		expect(taskCounts(BUSY)).toEqual({ needYou: 3, working: 1, waiting: 1, queued: 1, proven: 1, verifying: 0 });
	});
});

describe("the top of the chat (C01, T03, T23)", () => {
	const data = (agents = true): ChatHeaderData => ({
		version: "0.7.0",
		cwd: () => "/Users/sathwik/code/scriptonia",
		branch: () => "main",
		agents: () =>
			agents
				? [
						{ name: "claude", ready: true, plan: "Claude Max" },
						{ name: "codex", ready: true, plan: "ChatGPT Pro" },
					]
				: [],
	});
	const home = { home: "/Users/sathwik" };

	test("one line at 137 columns, plans dropped at 80 (T23)", () => {
		const wide = plain(
			new ChatHeaderLine({ ...data(), cwd: () => homeRelative("/Users/sathwik/code/scriptonia", home.home) }).render(
				137,
			),
		);
		expect(wide).toEqual(["", "relay 0.7 · claude ✓ Claude Max · codex ✓ ChatGPT Pro · ~/code/scriptonia · main"]);
		const narrow = plain(
			new ChatHeaderLine({ ...data(), cwd: () => "~/code/scriptonia-with-a-long-name" }).render(80),
		);
		expect(narrow[1]).toBe("relay 0.7 · claude ✓ · codex ✓ · ~/code/scriptonia-with-a-long-name · main");
		const tight = plain(
			new ChatHeaderLine({ ...data(), cwd: () => "~/code/scriptonia-with-a-long-name" }).render(50),
		);
		expect(visibleWidth(tight[1] ?? "")).toBeLessThanOrEqual(50);
		expect(tight[1]).toContain("…");
	});

	test("starts without agents, and offers the last chat under it", () => {
		const lines = plain(
			new ChatHeaderLine({ ...data(false), cwd: () => "~/x", hint: () => "↑ continue" }).render(80),
		);
		expect(lines).toEqual(["", "relay 0.7 · ~/x · main", "↑ continue"]);
	});

	test("the banner only on the first run and after an update", () => {
		expect(welcomeKind(undefined, "0.7.0")).toBe("first-run");
		expect(welcomeKind("0.6.122", "0.7.0")).toBe("updated");
		expect(welcomeKind("0.7.0", "0.7.0")).toBeUndefined();
		expect(shortVersion("0.6.122")).toBe("0.6");
	});

	test("What's new: three first sentences", () => {
		const news = whatsNewLines(
			"## [0.7.0]\n\n- Added `relay why`: it explains a route. More words.\n- Changed **this**.\n- Fixed a.\n- Fixed b.",
		);
		expect(news).toEqual(["Added relay why", "Changed this", "Fixed a"]);
	});
});

describe("the Home block (C01, T03, T04, T23)", () => {
	function home(width = 137, setup = fakeHost()) {
		const surface = new ChatSurface();
		surface.attach(setup.host, [homePart()]);
		const block = setup.chat[0] as HomeBlock;
		return { ...setup, surface, block, lines: () => plain(block.render(width)) };
	}

	test("sections in M02's order, with each row's keys (T04)", () => {
		const { lines } = home();
		const text = lines();
		const sections = text
			.filter((each) => /^[A-Z]/u.test(each) && !each.startsWith("This week"))
			.map((each) => each.trim());
		expect(sections).toEqual(["Needs you", "Running", "Waiting", "Queued"]);
		const rows = text.filter((each) => /^ {2}[?✗✓◷○⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏●]/u.test(each));
		expect(rows.map((each) => each.slice(4, 14).trim())).toEqual([
			"#230",
			"#214",
			"PR #231",
			"stream-exp",
			"#224",
			"#219",
		]);
		// Decision 28 (TUI craft spec §6): one glyph and word per state; a done row says what was checked.
		expect(rows[0]).toMatch(/needs you · claude asks "Should exported dates.* {2,}↵ answer$/u);
		expect(rows[1]).toMatch(/stopped · Relay's sandbox has no WebKit.* {2,}↵ see why$/u);
		expect(rows[2]).toMatch(/done · tests pass · your CI passed · ready for your review .* {2,}o open {3}d diff$/u);
		// Named by its own title, a task says it once (T04): "stream-exports", no title column. Its detail starts where
		// the other rows' details do (the title column fits the board's titles, decision 19).
		expect(rows[3]).toMatch(/^ {2}. stream-exports {2,}working/u);
		expect(rows[3].indexOf("working")).toBe(rows[2].indexOf("done"));
		expect(rows[3]).toMatch(/working .* · 2 agents · Claude 5% · ChatGPT 4% of 5h .*w watch {3}s stop$/u);
		expect(text.some((each) => /^ {6}codex {4}. Working {2}4\/6 · running the API tests/u.test(each))).toBe(true);
		for (const each of text) expect(visibleWidth(each)).toBeLessThanOrEqual(137);
	});

	test("at 80×24: no agents' rows or key hints, titles cut, the rest folded (T23)", () => {
		const setup = fakeHost({ rows: () => 24, columns: () => 80 });
		setup.setBoard(board([...BUSY, { ...issue229, id: "a" }, { ...issue229, id: "b" }]));
		const { lines } = home(80, setup);
		const text = lines();
		for (const each of text) expect(visibleWidth(each)).toBeLessThanOrEqual(80);
		expect(text.join("\n")).not.toContain("↵");
		expect(text.join("\n")).not.toMatch(/^ {6}codex/mu);
		expect(text.at(-1)).toBe("… 2 more · /status shows all");
	});

	test("nothing going on (T03)", () => {
		const setup = fakeHost();
		setup.setBoard(board([]));
		// The TUI craft spec §3.4 (25 Nov 2026): the empty chat asks, under the greeting above it.
		expect(home(137, setup).lines()).toEqual(["", "What should we work on?"]);
	});

	test("outside a repository it shows nothing", () => {
		const setup = fakeHost();
		setup.setBoard(undefined);
		expect(home(137, setup).lines()).toEqual([]);
	});

	test("↓ on an empty prompt moves in; the selection stays on its task when rows re-sort (M02)", () => {
		const { surface, block, calls, lines, setNow } = home();
		const context = { editorFocused: true, editorEmpty: true, streaming: false };
		expect(surface.dispatchKey("\x1b[B", { ...context, editorEmpty: false })).toBe(false);
		expect(surface.dispatchKey("\x1b[B", context)).toBe(true);
		expect(calls.focused).toBe(block);
		block.handleInput("\x1b[B");
		block.handleInput("\x1b[B");
		expect(block.selected()?.id).toBe(pr231.id);
		expect(lines().find((each) => each.startsWith("› "))).toContain("PR #231");
		// #230 is answered and goes; #214 is retried and runs: PR #231 stays selected wherever it lands.
		setNow(NOW + RESORT_MS);
		block.setBoard(board([queued, racing, pr231, issue224, { ...issue214, state: "running" }]));
		expect(block.selected()?.id).toBe(pr231.id);
		expect(block.views().map((view) => view.name)[0]).toBe(pr231.name);
	});

	test("rows do not move more than once a second, counts aside", () => {
		const { block, setNow } = home();
		setNow(NOW + 100);
		block.setBoard(board([{ ...queued, state: "stopped" }, ...BUSY.slice(1)]));
		expect(block.views().at(-1)?.id).toBe("219");
		setNow(NOW + RESORT_MS + 100);
		block.setBoard(board([{ ...queued, state: "stopped" }, ...BUSY.slice(1)]));
		expect(block.views().at(-1)?.id).not.toBe("219");
	});

	test("keys: ↵ on a question puts /answer in the prompt; why runs; o opens the pull request", async () => {
		const { surface, block, calls } = home();
		const context = { editorFocused: true, editorEmpty: true, streaming: false };
		surface.dispatchKey("\x1b[B", context);
		block.handleInput("\r");
		expect(calls.editor).toBe("/answer 230 ");
		expect(calls.focused).toBe("editor");
		surface.dispatchKey("\x1b[B", context);
		block.handleInput("y");
		await Promise.resolve();
		expect(calls.verbs).toEqual(["why 230"]);
		surface.dispatchKey("\x1b[B", context);
		block.handleInput("\x1b[B");
		block.handleInput("\x1b[B");
		block.handleInput("o");
		expect(calls.opened).toEqual([pr231.pullRequest?.url]);
		surface.dispatchKey("\x1b[B", context);
		block.handleInput("\x1b");
		expect(calls.focused).toBe("editor");
		surface.dispatchKey("\x1b[B", context);
		block.handleInput("h");
		expect(calls.typed).toEqual(["h"]);
	});

	test("every state offers a verb the chat already has", () => {
		for (const view of [...BUSY, issue229]) {
			const actions = rowActions(view);
			expect(actions[0]?.key).toBe("enter");
			for (const action of actions) {
				if (action.kind !== "open") {
					expect(["answer", "why", "retry", "diff", "merge", "watch", "stop"]).toContain(action.taskVerb);
				}
			}
		}
	});

	test("once anything is said after it, it keeps its rows and stops moving", () => {
		const { block, chat, lines } = home();
		const before = lines();
		chat.push({ render: () => ["you: hi"], invalidate: () => {} });
		const after = lines();
		expect(block.isFrozen()).toBe(true);
		expect(after).toHaveLength(before.length);
		expect(after.join("\n")).not.toMatch(/↵|w watch/u);
		expect(after.join("\n")).toContain("●");
		block.setBoard(board([]));
		expect(lines()).toEqual(after);
		expect(block.canTakeFocus()).toBe(false);
	});

	test("1–3 on an empty prompt put a suggestion in the prompt while nothing is going on (T03)", async () => {
		const setup = fakeHost();
		setup.setBoard(board([]));
		const surface = new ChatSurface();
		const suggestion = {
			source: "TODO",
			where: "api/export.ts:88",
			title: "stream large exports",
			prompt: "Resolve it",
		};
		surface.attach(setup.host, [homePart({ suggestions: async () => [suggestion] })]);
		const block = setup.chat[0] as HomeBlock;
		await Promise.resolve();
		await Promise.resolve();
		expect(plain(block.render(137))).toContain("From this repo");
		const context = { editorFocused: true, editorEmpty: true, streaming: false };
		expect(surface.dispatchKey("2", context)).toBe(false);
		expect(surface.dispatchKey("1", context)).toBe(true);
		expect(setup.calls.editor).toBe("Resolve it");
	});
});
