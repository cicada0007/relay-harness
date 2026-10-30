/**
 * C-f (wave 2): the Esc overlays (T09 watch, T14/C09 diff review, T16 lessons, T17 why, T18/C11 palette, T19 keys,
 * T24 config) against the canvas fixtures, through the chat surface hooks, plus the follow-up path a comment or a steer
 * takes into a real queue on disk.
 */

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { QueueStore } from "@relay/supervisor";
import { type Component, setMotionMode, visibleWidth } from "@relay/tui";
import stripAnsi from "strip-ansi";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { followUpRoute, followUpText, sendFollowUp } from "../src/cli/task-follow-up.js";
import type { TaskLogLine } from "../src/cli/task-log.js";
import type { TaskBoard, TaskLessons } from "../src/cli/task-verbs.js";
import type { TaskView } from "../src/core/tasks/view.js";
import { ChatSurface, type ChatSurfaceHost } from "../src/modes/interactive/components/chat-surface.js";
import { CHAT_SURFACE_PARTS } from "../src/modes/interactive/components/chat-surface-parts.js";
import { CommandPalette, chooseRow, paletteRows } from "../src/modes/interactive/components/command-palette.js";
import {
	ConfigOverlay,
	nextValue,
	parseConfig,
	setConfigValue,
	shownValue,
	steppedValue,
} from "../src/modes/interactive/components/config-overlay.js";
import { DiffReviewOverlay, parsePatch } from "../src/modes/interactive/components/diff-review-overlay.js";
import { KeysOverlay, keySections, layoutSections } from "../src/modes/interactive/components/keys-overlay.js";
import { LessonsBlock } from "../src/modes/interactive/components/lessons-overlay.js";
import { chatOverlayPorts, type OverlayPorts } from "../src/modes/interactive/components/overlay-ports.js";
import { overlayRequest, overlaysPart, withOverlayVerbs } from "../src/modes/interactive/components/overlays-part.js";
import { WatchOverlay, watchFilters, watchLineOf } from "../src/modes/interactive/components/watch-overlay.js";
import { WhyOverlay } from "../src/modes/interactive/components/why-overlay.js";
import { initTheme } from "../src/modes/interactive/theme/theme.js";
import { issue214, pr231, uploadLimitsRacing } from "./fixtures/task-views.js";

const NOW = Date.UTC(2026, 9, 25, 9, 30);
const ESC = "\x1b";
const ENTER = "\r";

const racing: TaskView = { ...uploadLimitsRacing, id: "upload-limits", name: "upload-limits" };
/** The proven task, under an id of its own (the fixtures share one task id across its states). */
const proven: TaskView = { ...pr231, id: "t231" };
const BOARD: TaskBoard = { repo: "scriptonia", views: [racing, proven, issue214] };

const PATCH = [
	"diff --git a/src/middleware/rateLimit.ts b/src/middleware/rateLimit.ts",
	"index 1111111..2222222 100644",
	"--- a/src/middleware/rateLimit.ts",
	"+++ b/src/middleware/rateLimit.ts",
	"@@ -12,4 +12,6 @@ export function rateLimit(opts: Opts) {",
	" export function rateLimit(opts: Opts) {",
	"   return async (req, res, next) => {",
	"-    const id = req.user.id",
	"+    const id = req.session?.userId ?? req.ip",
	"+    const n  = await redis.incr(key)",
	"+    if (n === 1) await redis.expire(key, 60)",
	"@@ -39,2 +41,3 @@ router",
	" router.use(auth)",
	"+router.use(rateLimit(LIMITS))",
	"diff --git a/src/lib/ratelimit.ts b/src/lib/ratelimit.ts",
	"new file mode 100644",
	"--- /dev/null",
	"+++ b/src/lib/ratelimit.ts",
	"@@ -0,0 +1,2 @@",
	"+export function tooMany(res, key) {",
	"+}",
	"",
].join("\n");

const LOG: TaskLogLine[] = [
	{ at: NOW - 60_000, taskId: "upload-limits", who: "claude", text: "Read src/api/upload.ts" },
	{ at: NOW - 50_000, taskId: "upload-limits", who: "codex", text: "plan 2/7 · adding the limiter to lib" },
	{ at: NOW - 40_000, taskId: "upload-limits", text: "reproduce R1–R4 fail on main · the task is real", exit: 0 },
	{ at: NOW - 30_000, taskId: "upload-limits", who: "claude", text: "Bash pnpm typecheck", exit: 0 },
];

const CONFIG = [
	"# Relay's rules for scriptonia.",
	"",
	"[rules]",
	'allowed = ["edit code and tests", "run the proof commands"]',
	"",
	"[budget]",
	"task_five_hour_pct = 25",
	"weekly_reserve_pct = 20",
	"buy_extra_usage = false",
	"",
	"[notify]",
	"bell = true",
	"",
	"[look]",
	'theme = "auto"',
	'motion = "full"',
	"",
].join("\n");

interface Shown {
	component: Component & { handleInput?(data: string): void };
	hidden: boolean;
}

function fakePorts(overrides: Partial<OverlayPorts> = {}) {
	const sent: Array<{ view: string; text: string; where?: unknown }> = [];
	const accepted: string[] = [];
	const removed: string[] = [];
	let lessons: TaskLessons = {
		proposed: [
			{
				id: "p1",
				text: '"Put numeric limits in config/limits.ts, not inline."',
				source: "from your edit to PR #231",
			},
		],
		active: [{ id: "prompt:a1", text: "Tests live next to the route." }],
	};
	let config: string | undefined = CONFIG;
	const ports: OverlayPorts = {
		clock: (at) => new Date(at).toISOString().slice(11, 16),
		board: () => BOARD,
		refreshBoard: async () => BOARD,
		logLines: async () => LOG,
		diff: async (view) => ({
			branch: view.branch,
			base: "main",
			files: [
				{ path: "src/middleware/rateLimit.ts", added: 4, removed: 1 },
				{ path: "src/lib/ratelimit.ts", added: 2, removed: 0 },
			],
			patch: PATCH,
		}),
		lessons: async () => lessons,
		acceptLesson: async (id) => {
			accepted.push(id);
			lessons = { proposed: lessons.proposed.filter((each) => each.id !== id), active: lessons.active };
			return `Accepted ${id}.`;
		},
		removeLesson: async (id) => {
			removed.push(id);
			lessons = {
				proposed: lessons.proposed.filter((each) => each.id !== id),
				active: lessons.active.filter((each) => each.id !== id),
			};
			return `Removed ${id}.`;
		},
		canReword: false,
		send: async (view, text, where) => {
			sent.push({ view: view.id, text, ...(where ? { where } : {}) });
			return { route: "follow-up", said: `Queued for ${view.name}.` };
		},
		configPath: () => "/repo/.relay/config.toml",
		readConfig: async () => config,
		writeConfig: async (text) => {
			config = text;
		},
		...overrides,
	};
	return { ports, sent, accepted, removed, config: () => config };
}

function fakeHost(columns = 137, rows = 40) {
	const shown: Shown[] = [];
	const calls = {
		editor: "",
		focused: "editor" as unknown,
		verbs: [] as string[],
		opened: [] as string[],
		typed: [] as string[],
	};
	const host: ChatSurfaceHost = {
		requestRender: () => {},
		columns: () => columns,
		rows: () => rows,
		cwd: () => "/repo",
		now: () => NOW,
		board: () => BOARD,
		refreshBoard: async () => BOARD,
		appendToChat: () => {},
		isLatestInChat: () => false,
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
		showOverlay: (component) => {
			const entry: Shown = { component, hidden: false };
			shown.push(entry);
			calls.focused = component;
			return {
				hide: () => {
					entry.hidden = true;
				},
				setHidden: () => {},
				isHidden: () => entry.hidden,
				focus: () => {},
				unfocus: () => {},
				isFocused: () => true,
			};
		},
		showStatus: () => {},
		isStreaming: () => false,
	};
	const open = () => shown.filter((entry) => !entry.hidden);
	const top = () => open().at(-1)?.component;
	const press = (...keys: string[]) => {
		for (const key of keys) top()?.handleInput?.(key);
	};
	return { host, calls, shown, open, top, press };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const plain = (lines: string[]) => lines.map((line) => stripAnsi(line));

beforeAll(() => {
	initTheme("relay");
});

describe("the overlays part", () => {
	test("is registered with the chat's parts", () => {
		expect(CHAT_SURFACE_PARTS.map((part) => part.id)).toContain("overlays");
	});

	test("reads a typed command only when it has something to show", () => {
		expect(overlayRequest("/watch", BOARD)).toEqual({ command: "watch", taskId: "upload-limits" });
		expect(overlayRequest("/diff 231", BOARD)).toEqual({ command: "diff", taskId: proven.id });
		expect(overlayRequest("/diff", BOARD)?.taskId).toBe(proven.id);
		expect(overlayRequest("/why 214", BOARD)).toEqual({ command: "why", taskId: "214" });
		expect(overlayRequest("/lessons", BOARD)).toEqual({ command: "lessons" });
		expect(overlayRequest("/hotkeys", BOARD)).toEqual({ command: "keys" });
		expect(overlayRequest("/config", undefined)).toEqual({ command: "config" });
		// These are the chat's own command's: it prints what `relay <verb>` would.
		expect(overlayRequest("/why 231 --json", BOARD)).toBeUndefined();
		expect(overlayRequest("/why nope", BOARD)).toBeUndefined();
		expect(overlayRequest("/lessons accept 1", BOARD)).toBeUndefined();
		expect(overlayRequest("/status", BOARD)).toBeUndefined();
		expect(overlayRequest("hello", BOARD)).toBeUndefined();
	});

	test("/ and ? on an empty prompt, and enter on a typed command, open overlays; nothing else is taken", () => {
		const { host, calls, open } = fakeHost();
		const surface = new ChatSurface();
		surface.attach(host, [overlaysPart({ ports: () => fakePorts().ports })]);
		const empty = { editorFocused: true, editorEmpty: true, streaming: false };
		const typed = { editorFocused: true, editorEmpty: false, streaming: false };
		expect(surface.dispatchKey("/", empty)).toBe(true);
		expect(open().at(-1)?.component).toBeInstanceOf(CommandPalette);
		expect(surface.dispatchKey("?", empty)).toBe(true);
		expect(open().at(-1)?.component).toBeInstanceOf(KeysOverlay);
		// Typed text: "/" and "?" stay the prompt's.
		expect(surface.dispatchKey("/", typed)).toBe(false);
		expect(surface.dispatchKey("?", typed)).toBe(false);
		calls.editor = "/watch upload-limits";
		expect(surface.dispatchKey(ENTER, typed)).toBe(true);
		expect(calls.editor).toBe("");
		expect(open().at(-1)?.component).toBeInstanceOf(WatchOverlay);
		calls.editor = "/status";
		expect(surface.dispatchKey(ENTER, typed)).toBe(false);
		// While an overlay has the keyboard, the part takes nothing.
		expect(surface.dispatchKey("/", { editorFocused: false, editorEmpty: false, streaming: false })).toBe(false);
		for (const entry of open()) entry.component.handleInput?.(ESC);
		surface.dispose();
	});
});

describe("other parts open the overlays (the wave-2 stack's wiring)", () => {
	test("watch, diff and why from another part open their overlay; any other verb runs as before", async () => {
		const { host, calls, open } = fakeHost();
		const wrapped = withOverlayVerbs(host, () => fakePorts().ports);
		// C-c's w on the arm blocks.
		await wrapped.runTaskVerb("watch", "upload-limits");
		expect(open().at(-1)?.component).toBeInstanceOf(WatchOverlay);
		// The cards' "Review the diff here" and their why.
		await wrapped.runTaskVerb("diff", "231");
		expect(open().at(-1)?.component).toBeInstanceOf(DiffReviewOverlay);
		await wrapped.runTaskVerb("why", "214");
		expect(open().at(-1)?.component).toBeInstanceOf(WhyOverlay);
		expect(calls.verbs).toEqual([]);
		// Anything else, or a task the board does not have, is the chat's own verb.
		await wrapped.runTaskVerb("stop", "upload-limits");
		await wrapped.runTaskVerb("watch", "nope");
		expect(calls.verbs).toEqual(["stop upload-limits", "watch nope"]);
		// The rest of the host is the host's.
		expect(wrapped.columns()).toBe(137);
		expect(wrapped.cwd()).toBe("/repo");
		for (const entry of open()) entry.component.handleInput?.(ESC);
	});

	test("rewording a lesson is offered while lessons for arms (D-109) are on", () => {
		const { host } = fakeHost();
		const ports = chatOverlayPorts(host);
		const saved = process.env.RELAY_META_LESSONS;
		try {
			process.env.RELAY_META_LESSONS = "1";
			expect(ports.canReword).toBe(true);
			process.env.RELAY_META_LESSONS = "0";
			expect(ports.canReword).toBe(false);
		} finally {
			if (saved === undefined) delete process.env.RELAY_META_LESSONS;
			else process.env.RELAY_META_LESSONS = saved;
		}
	});
});

describe("every overlay closes with Esc and gives the prompt back", () => {
	const makers: Array<[string, (host: ChatSurfaceHost, ports: OverlayPorts) => { open(tall: boolean): unknown }]> = [
		["watch", (host, ports) => new WatchOverlay({ host, ports, taskId: "upload-limits", refreshMs: 0 })],
		["diff", (host, ports) => new DiffReviewOverlay({ host, ports, taskId: proven.id })],
		["why", (host, ports) => new WhyOverlay(host, ports, proven.id)],
		["palette", (host) => new CommandPalette({ host, run: () => {} })],
		["keys", (host) => new KeysOverlay(host)],
		["config", (host, ports) => new ConfigOverlay(host, ports)],
	];
	for (const [name, make] of makers) {
		test(name, async () => {
			const { host, calls, open, press } = fakeHost();
			make(host, fakePorts().ports).open(true);
			await flush();
			expect(open()).toHaveLength(1);
			press(ESC);
			expect(open()).toHaveLength(0);
			expect(calls.focused).toBe("editor");
		});
	}
});

describe("nothing wraps: every line fits 80×24 and 137×40", () => {
	for (const [columns, rows] of [
		[80, 24],
		[137, 40],
	] as const) {
		test(`${columns}×${rows}`, async () => {
			const { host } = fakeHost(columns, rows);
			const { ports } = fakePorts();
			const overlays: Array<{ render(width: number): string[]; open(tall: boolean): unknown }> = [
				new WatchOverlay({ host, ports, taskId: "upload-limits", refreshMs: 0 }),
				new DiffReviewOverlay({ host, ports, taskId: proven.id }),
				new WhyOverlay(host, ports, proven.id),
				new CommandPalette({ host, run: () => {} }),
				new KeysOverlay(host),
				new ConfigOverlay(host, ports),
			];
			for (const overlay of overlays) overlay.open(true);
			await flush();
			for (const overlay of overlays) {
				const lines = overlay.render(columns);
				expect(lines.length).toBeLessThanOrEqual(rows);
				for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(columns);
			}
		});
	}
});

describe("T09 watch", () => {
	test("numbers the log, filters by agent, and follows the end", async () => {
		const { host, press } = fakeHost();
		const overlay = new WatchOverlay({ host, ports: fakePorts().ports, taskId: "upload-limits", refreshMs: 0 });
		overlay.open(true);
		await flush();
		let text = plain(overlay.render(137)).join("\n");
		expect(text).toContain("0001");
		expect(text).toContain("claude  Read src/api/upload.ts");
		expect(text).toMatch(/1 codex\s+2 claude\s+3 relay\s+0 all/u);
		// Green only on Relay's own command; an agent's own run is not proof.
		expect(text).toContain("exit 0 · its own run, not proof");
		expect(watchFilters(racing, LOG)).toEqual(["codex", "claude", "relay"]);
		press("2");
		text = plain(overlay.render(137)).join("\n");
		expect(text).not.toContain("plan 2/7");
		expect(text).toContain("Bash pnpm typecheck");
		press("0");
		expect(plain(overlay.render(137)).join("\n")).toContain("plan 2/7");
		expect(plain(overlay.render(137)).find((line) => line.startsWith("›"))).toContain("0004");
	});

	test("reads E1's per-task log, agents' own runs and edits included", () => {
		const base = { seq: 1, at: NOW, taskId: "t" };
		expect(watchLineOf({ ...base, actor: "claude", kind: "edit", path: "src/a.ts", added: 22, removed: 1 })).toEqual({
			at: NOW,
			taskId: "t",
			who: "claude",
			text: "Edit  src/a.ts +22 −1",
		});
		expect(
			watchLineOf({ ...base, actor: "claude", kind: "run", command: "pnpm typecheck", exitCode: 0, claim: true }),
		).toMatchObject({ who: "claude", text: "Bash  pnpm typecheck", exit: 0 });
		expect(
			watchLineOf({ ...base, actor: "relay", kind: "run", command: "pnpm test", exitCode: 0, clean: true }),
		).toEqual({ at: NOW, taskId: "t", text: "Check  pnpm test · on a clean copy", exit: 0 });
		expect(watchLineOf({ ...base, actor: "codex", kind: "said", claim: "done" }).text).toContain("not verified yet");
		expect(
			watchLineOf({ ...base, actor: "relay", about: "codex", kind: "verdict", verdict: "proven", level: "L1" }).text,
		).toBe("codex · proven ✓ L1");
		// E7's closed line (a question that closed unanswered) has its line too.
		expect(watchLineOf({ ...base, actor: "relay", kind: "closed", reason: "codex was proven first" }).text).toBe(
			"question closed · codex was proven first",
		);
	});

	test("the composer steers through the follow-up path, and Esc keeps an unsent draft", async () => {
		const { host, press } = fakeHost();
		const fake = fakePorts();
		const overlay = new WatchOverlay({ host, ports: fake.ports, taskId: "upload-limits", refreshMs: 0 });
		overlay.open(true);
		await flush();
		press(..."use lib/redis");
		expect(plain(overlay.render(137)).join("\n")).toContain("› to upload-limits  use lib/redis");
		// Digits go into a draft once it has text.
		press("2");
		press(ENTER);
		await flush();
		expect(fake.sent).toEqual([{ view: "upload-limits", text: "use lib/redis2" }]);
		expect(plain(overlay.render(137)).join("\n")).toContain("Queued for upload-limits.");
		press(..."half typed", ESC);
		const again = new WatchOverlay({ host, ports: fake.ports, taskId: "upload-limits", refreshMs: 0 });
		again.open(true);
		await flush();
		expect(plain(again.render(137)).join("\n")).toContain("half typed");
		again.close();
	});

	test("under reduced motion the running glyph is a still ●", async () => {
		const { host } = fakeHost();
		setMotionMode("reduced");
		try {
			const overlay = new WatchOverlay({ host, ports: fakePorts().ports, taskId: "upload-limits", refreshMs: 0 });
			overlay.open(true);
			await flush();
			expect(plain(overlay.render(137))[0]).toContain("● Working");
		} finally {
			setMotionMode("full");
		}
	});
});

describe("T14 / C09 diff review", () => {
	test("parses a unified diff into files, hunks and numbered lines", () => {
		const files = parsePatch(PATCH);
		expect(files.map((file) => [file.path, file.status, file.added, file.removed, file.hunks])).toEqual([
			["src/middleware/rateLimit.ts", "modified", 4, 1, 2],
			["src/lib/ratelimit.ts", "new", 2, 0, 1],
		]);
		const added = files[0]!.rows.find((row) => row.kind === "add");
		expect(added).toMatchObject({ new: 14, hunk: 0 });
		expect(files[0]!.rows.find((row) => row.kind === "del")).toMatchObject({ old: 14 });
	});

	test("j/k, ]/[ and n/p move; c sends a comment as a follow-up on its line", async () => {
		const { host, press, calls } = fakeHost();
		const fake = fakePorts();
		const overlay = new DiffReviewOverlay({ host, ports: fake.ports, taskId: proven.id });
		overlay.open(true);
		await flush();
		let text = plain(overlay.render(137)).join("\n");
		expect(text).toContain("PR #231");
		expect(text).toContain("hunk 1 of 2 · file 1 of 2");
		expect(text).toContain("not verified");
		press("]");
		expect(plain(overlay.render(137)).join("\n")).toContain("hunk 2 of 2");
		press("[");
		expect(plain(overlay.render(137)).join("\n")).toContain("hunk 1 of 2");
		press("j", "j", "j", "j");
		press("c", ..."move 60 into config/limits.ts");
		text = plain(overlay.render(137)).join("\n");
		expect(text).toContain("you on 15");
		expect(text).toContain("re-proven before PR #231 updates");
		press(ENTER);
		await flush();
		expect(fake.sent).toEqual([
			{
				view: proven.id,
				text: "move 60 into config/limits.ts",
				where: {
					file: "src/middleware/rateLimit.ts",
					line: 15,
					text: "    const n  = await redis.incr(key)",
				},
			},
		]);
		text = plain(overlay.render(137)).join("\n");
		expect(text).toContain("you on 15  move 60 into config/limits.ts");
		expect(text).toContain(`Queued for ${pr231.name}.`);
		press("n");
		expect(plain(overlay.render(137)).join("\n")).toContain("file 2 of 2");
		press("o");
		expect(calls.opened).toEqual([pr231.pullRequest!.url]);
		press("m");
		expect(calls.verbs).toEqual(["merge t231"]);
	});

	test("the side column folds away under 110 columns", async () => {
		const { host } = fakeHost(80, 24);
		const overlay = new DiffReviewOverlay({ host, ports: fakePorts().ports, taskId: proven.id });
		overlay.open(true);
		await flush();
		expect(plain(overlay.render(80)).join("\n")).not.toContain("review note");
		expect(plain(overlay.render(137)).join("\n")).toContain("review note");
	});
});

describe("T16 lessons", () => {
	/** The lessons block goes into the chat and asks while it is the last thing there. */
	function chatHost(columns = 137) {
		const made = fakeHost(columns);
		let last: Component | undefined;
		made.host.appendToChat = (component) => {
			last = component;
		};
		made.host.isLatestInChat = (component) => component === last;
		return made;
	}

	test("Y accepts, x removes an active one, e says when rewording is not here yet, esc leaves it", async () => {
		const { host, calls } = chatHost();
		const fake = fakePorts();
		const block = new LessonsBlock(host, fake.ports).start();
		const press = (...keys: string[]) => {
			for (const key of keys) block.handleInput(key);
		};
		await flush();
		let text = plain(block.render(137)).join("\n");
		expect(text).toContain("? Accept lesson 1?");
		expect(text).toContain("Put numeric limits");
		press("e");
		expect(plain(block.render(137)).join("\n")).toContain("Rewording comes with lessons for arms");
		press("Y");
		await flush();
		await flush();
		expect(fake.accepted).toEqual(["p1"]);
		text = plain(block.render(137)).join("\n");
		expect(text).toContain("Accepted p1.");
		expect(text).toContain("Lesson 1 is active.");
		press("x");
		await flush();
		await flush();
		expect(fake.removed).toEqual(["prompt:a1"]);
		press(ESC);
		expect(calls.focused).toBe("editor");
		expect(plain(block.render(137)).join("\n")).not.toContain("?");
	});

	test("rewords where the port can", async () => {
		const { host } = chatHost();
		const accepted: Array<[string, string | undefined]> = [];
		const fake = fakePorts({
			canReword: true,
			acceptLesson: async (id, text) => {
				accepted.push([id, text]);
				return "ok";
			},
		});
		const block = new LessonsBlock(host, fake.ports).start();
		await flush();
		for (const key of ["e", "\x15", ..."Limits live in config/limits.ts.", ENTER]) block.handleInput(key);
		await flush();
		expect(accepted).toEqual([["p1", "Limits live in config/limits.ts."]]);
	});

	test("nothing wraps at 80 or 137 columns", async () => {
		for (const columns of [80, 137]) {
			const { host } = chatHost(columns);
			const block = new LessonsBlock(host, fakePorts().ports).start();
			await flush();
			for (const line of block.render(columns)) expect(visibleWidth(line)).toBeLessThanOrEqual(columns);
		}
	});
});

describe("T17 why", () => {
	test("shows relay why's own lines, with Relay's ✓", async () => {
		const { host } = fakeHost();
		const overlay = new WhyOverlay(host, fakePorts().ports, proven.id);
		overlay.open(false);
		const text = plain(overlay.render(137)).join("\n");
		expect(text).toContain("Why these agents");
		expect(text).toContain("Why this pick  proven › complete › smallest › least usage");
		expect(text).toContain("settled here");
	});
});

describe("T18 / C11 palette", () => {
	test("groups every built-in, with shell equivalents on the task", () => {
		const rows = paletteRows(BOARD);
		const names = rows.map((row) => row.name);
		for (const name of ["new", "resume", "rewind", "compact", "help", "quit", "config", "keys", "watch"]) {
			expect(names).toContain(name);
		}
		const why = rows.find((row) => row.name === "why")!;
		expect(why.group.startsWith("ON THIS TASK · ")).toBe(true);
		expect(why.shell).toMatch(/^relay why \S+$/u);
		expect(chooseRow(why)).toMatchObject({ kind: "run" });
		expect(chooseRow(rows.find((row) => row.name === "answer")!).kind).toBe("edit");
		expect(chooseRow(rows.find((row) => row.name === "new")!)).toMatchObject({ kind: "run", text: "/new" });
	});

	test("filters as you type, runs on enter, and hands unknown words to the prompt", () => {
		const { host, press, calls, open } = fakeHost();
		const ran: string[] = [];
		new CommandPalette({ host, run: (text) => ran.push(text) }).open(false);
		press(..."lesso");
		press(ENTER);
		expect(ran).toEqual(["/lessons"]);
		new CommandPalette({ host, run: (text) => ran.push(text) }).open(false);
		press(..."zzqx");
		expect(open()).toHaveLength(0);
		expect(calls.editor).toMatch(/^\/z/u);
		new CommandPalette({ host, run: () => {} }).open(false);
		press(..."wat", ESC);
		expect(calls.editor).toBe("/wat");
	});
});

describe("T19 keys", () => {
	test("is built from the bindings and lays out in columns that fit", () => {
		const sections = keySections();
		expect(sections.map((section) => section.title)).toEqual([
			"WRITING",
			"WHILE A TASK RUNS",
			"ON A RESULT",
			"IN ANY LIST",
			"QUESTIONS",
			"CTRL+C, ONE STEP PER PRESS",
			"ATTACHED TO AN AGENT",
		]);
		for (const width of [60, 80, 137]) {
			for (const line of layoutSections(sections, width >= 120 ? 4 : width >= 64 ? 2 : 1, width)) {
				expect(visibleWidth(line)).toBeLessThanOrEqual(width);
			}
		}
	});
});

describe("T24 config", () => {
	test("reads, cycles and steps values, and writes only that line", () => {
		const rows = parseConfig(CONFIG);
		expect(rows.map((row) => `${row.section}.${row.key}`)).toEqual([
			"rules.allowed",
			"budget.task_five_hour_pct",
			"budget.weekly_reserve_pct",
			"budget.buy_extra_usage",
			"notify.bell",
			"look.theme",
			"look.motion",
		]);
		const motion = rows.find((row) => row.key === "motion")!;
		expect(nextValue(motion)).toBe('"reduced"');
		expect(nextValue(rows.find((row) => row.key === "bell")!)).toBe("false");
		expect(nextValue(rows[0]!)).toBeUndefined();
		expect(steppedValue(rows[1]!, 1)).toBe("30");
		expect(steppedValue(rows[1]!, -1)).toBe("20");
		expect(shownValue(rows[0]!.raw)).toBe("edit code and tests · run the proof commands");
		const changed = setConfigValue(CONFIG, rows[1]!, "30");
		expect(changed.split("\n").filter((line, index) => line !== CONFIG.split("\n")[index])).toEqual([
			"task_five_hour_pct = 30",
		]);
	});

	test("space toggles and saves as you go", async () => {
		const { host, press } = fakeHost();
		const fake = fakePorts();
		const overlay = new ConfigOverlay(host, fake.ports);
		overlay.open(false);
		await flush();
		press("\x1b[B", "\x1b[B", "\x1b[B", "\x1b[B", " ");
		await flush();
		expect(fake.config()).toContain("bell = false");
		expect(plain(overlay.render(137)).join("\n")).toContain("bell is off · saved");
	});

	test("with no file it says how one is made", async () => {
		const { host } = fakeHost();
		const overlay = new ConfigOverlay(host, fakePorts({ readConfig: async () => undefined }).ports);
		overlay.open(false);
		await flush();
		expect(plain(overlay.render(137)).join("\n")).toContain("no .relay/config.toml yet");
	});
});

describe("follow-ups go through the existing verbs", () => {
	const dirs: string[] = [];
	afterAll(() => {
		for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
	});
	async function queue() {
		const dir = mkdtempSync(join(tmpdir(), "rq-"));
		dirs.push(dir);
		const store = await QueueStore.init(dir, {
			repo: { owner: "local", name: "scriptonia", path: dir },
			baseBranch: "main",
		});
		const { task } = await store.addTask({ title: "Rate-limit uploads", brief: "Rate-limit uploads" });
		return { dir, store, id: task.id };
	}

	test("routes by state", () => {
		expect(followUpRoute(racing)).toBe("steer");
		expect(followUpRoute(pr231)).toBe("follow-up");
		expect(followUpRoute(issue214)).toBe("retry");
		expect(followUpRoute({ ...pr231, pullRequest: undefined })).toHaveProperty("refused");
		expect(followUpRoute({ ...racing, state: "queued" })).toHaveProperty("refused");
		expect(followUpText("move 60", { file: "a.ts", line: 16, text: "x = 60" })).toBe(
			"On a.ts line 16: move 60\n\n    16  x = 60",
		);
	});

	test("a running task gets a control message, only while a run is live", async () => {
		const { dir, store, id } = await queue();
		const view = { ...racing, id };
		await expect(
			sendFollowUp({ dir, store }, view, "hi", undefined, { live: async () => undefined }),
		).rejects.toThrow(/not being worked by a live run/u);
		const sent = await sendFollowUp({ dir, store }, view, "use lib/redis", undefined, { live: async () => true });
		expect(sent.route).toBe("steer");
		const control = readFileSync(join(dir, "control.jsonl"), "utf8");
		expect(JSON.parse(control.trim())).toMatchObject({ action: "message", taskId: id, text: "use lib/redis" });
	});

	test("a stopped task runs again with the words as its note", async () => {
		const { dir, store, id } = await queue();
		await store.mutate((file) => {
			file.tasks[0]!.status = "parked";
		});
		const sent = await sendFollowUp({ dir, store }, { ...issue214, id }, "add webkit first");
		expect(sent.route).toBe("retry");
		const task = (await store.read()).tasks[0]!;
		expect(task.status).toBe("queued");
		expect(task.lastFailure).toContain("add webkit first");
	});

	test("a proven task's comment is a follow-up on its pull request's branch", async () => {
		const { dir, store } = await queue();
		const sent = await sendFollowUp({ dir, store }, pr231, "move 60 into config", {
			file: "src/middleware/rateLimit.ts",
			line: 16,
		});
		expect(sent.route).toBe("follow-up");
		expect(sent.said).toContain("re-runs the proof before PR #231 updates");
		const added = (await store.read()).tasks.at(-1)!;
		expect(added.followsUp).toEqual({
			pullRequest: { number: 231, url: pr231.pullRequest!.url },
			branch: pr231.branch,
		});
		expect(added.brief).toContain("On src/middleware/rateLimit.ts line 16: move 60 into config");
	});
});
