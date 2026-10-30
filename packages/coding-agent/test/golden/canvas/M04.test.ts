/**
 * M04 · Interrupt, steer, queue, retry: the board's terminal lines that Relay draws, against the board's own rows
 * (golden M04.golden.txt). The board is an explanation page, so each snippet line is cut out of its panel and
 * compared with what the real component renders for the board's sample data.
 *
 * Known differences (none from decisions 9–12):
 * - /undo files: "3 files · 1 changed by Bash" shows "3 files": which tool changed a file is not recorded.
 * - The retry box's third line is drawn one cell wider than its box; Relay cuts it at the edge (T00 rule 7).
 * Steer vs queue (enter steer, tab queue, "claude: enter queues to the end of this turn") is the composer's, lane
 * "running" / "task-in"; not tested here.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { motionClock } from "@relay/tui";
import stripAnsi from "strip-ansi";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { ChatSurface } from "../../../src/modes/interactive/components/chat-surface.js";
import { controlPart } from "../../../src/modes/interactive/components/control-part.js";
import {
	boxed,
	ProviderRetryBlock,
	ProviderRetryHub,
	providerRetryLines,
	providerTrouble,
	secondsLeft,
} from "../../../src/modes/interactive/components/provider-retry.js";
import {
	changedSince,
	effectsSince,
	forgetTurnSnapshots,
	latestTurnSnapshot,
	rememberTurnSnapshot,
	restoreTurnSnapshot,
	takeTurnSnapshot,
} from "../../../src/modes/interactive/components/turn-snapshot.js";
import {
	effectWords,
	runUndoCommand,
	UndoChoice,
	type UndoFacts,
	undoRows,
} from "../../../src/modes/interactive/components/undo-command.js";
import { CtrlCLadder } from "../../../src/modes/interactive/control/ctrl-c-ladder.js";
import { exitLines, runningAgents } from "../../../src/modes/interactive/control/exit-words.js";
import { INTERRUPTED_WORDS, interruptedLine } from "../../../src/modes/interactive/control/interrupted.js";
import { initTheme, theme } from "../../../src/modes/interactive/theme/theme.js";
import { issue214, pr231, uploadLimitsRacing } from "../../fixtures/task-views.js";
import { canvasHost, expectRole, goldenRows, painted, plainRows } from "./canvas-kit.js";

const ROWS = goldenRows("M04");
/** The board's line holding `text`, from `text`'s column, `width` cells, trailing spaces gone. */
function cell(text: string, width: number, from = 0): string {
	const row = ROWS.find((line, index) => index >= from && line.includes(text));
	if (!row) throw new Error(`M04 has no row with ${text}`);
	const at = row.indexOf(text);
	return [...row]
		.slice([...row.slice(0, at)].length, [...row.slice(0, at)].length + width)
		.join("")
		.trimEnd();
}
/** The board's row with `text`, from `start` (a column in cells), `width` cells. */
function panel(text: string, start: number, width: number): string {
	const row = ROWS.find((line) => line.includes(text));
	if (!row) throw new Error(`M04 has no row with ${text}`);
	return [...row]
		.slice(start, start + width)
		.join("")
		.trimEnd();
}

const NOW = Date.UTC(2026, 9, 25, 9, 30);
const dim = (text: string) => theme.fg("muted", text);

beforeAll(() => {
	initTheme("relay");
});

describe("M04 the ctrl+c ladder, as the board draws each rung", () => {
	test("rung 1: the interrupted reply says so, quiet, not in red", () => {
		const line = interruptedLine({ dim, text: (text) => theme.fg("text", text) });
		expect(stripAnsi(line)).toBe(cell("● Interrupted · resumable", 25));
		expect(INTERRUPTED_WORDS).toBe("Interrupted · resumable");
		expectRole(line, "●", "dim");
		expectRole(line, "Interrupted", "text");
		expectRole(line, "· resumable", "dim");
	});

	test("rungs 2 and 3: the words under the prompt", () => {
		expect(cell("input cleared", 32)).toBe("input cleared · ↑ brings it back");
		expect(cell("ctrl+c again to exit", 20)).toBe("ctrl+c again to exit");
	});

	test("rung 4: Relay closes, the agents keep running, and the shell is told how to come back", () => {
		const lines = exitLines(runningAgents([uploadLimitsRacing, pr231, issue214]), {
			dim,
			bright: (text) => painted("white", text),
		});
		expect(plainRows(lines)).toEqual([cell("relay closed", 31), `  ${cell("relay to return", 28)}`]);
		expectRole(lines[0], "· 2 agents running", "dim");
		expectRole(lines[1], "relay", "white");
		expectRole(lines[1], "to return to the board", "dim");
		expect(exitLines(0, { dim, bright: dim })).toEqual([]);
	});

	test("one rung per press; esc and ctrl+c within a second of an interrupt are absorbed", () => {
		let now = 0;
		const ladder = new CtrlCLadder({ now: () => now });
		expect(ladder.press("ctrl+c", { working: true, hasText: true })).toBe("interrupt");
		now = 500;
		expect(ladder.press("escape", { working: false, hasText: true })).toBe("absorb");
		now = 1200;
		expect(ladder.press("ctrl+c", { working: false, hasText: true })).toBe("clear");
		expect(ladder.press("ctrl+c", { working: false, hasText: false })).toBe("arm");
		now = 1500;
		expect(ladder.press("ctrl+c", { working: false, hasText: false })).toBe("exit");
	});
});

describe("M04 provider retry: a live countdown, no spinner", () => {
	const retry = {
		who: "claude",
		task: "#224 csv-unicode",
		logRef: "224",
		provider: "anthropic",
		errorMessage: '529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}',
		attempt: 5,
		maxAttempts: 10,
		retryAt: NOW + 27_000,
	};

	test("the box is the board's, line for line", () => {
		const lines = boxed(providerRetryLines(retry, NOW), 100);
		expect(plainRows([lines[1]!, lines[2]!, lines[4]!])).toEqual([
			panel("Waiting for provider", 2, 100),
			panel("Anthropic overloaded", 2, 100),
			panel("r retry now", 2, 100),
		]);
		// Known difference: the board draws its third line past its box's right edge. Relay
		// cuts at the edge (T00 rule 7: nothing wraps); one cell wider, the whole line is there.
		expect(stripAnsi(lines[3]!)).toBe(`│ ${cell("the provider's side", 95)}… │`);
		expect(stripAnsi(boxed(providerRetryLines(retry, NOW), 103)[3]!)).toBe(`│ ${cell("the provider's side", 99)} │`);
		expect(stripAnsi(lines[0]!)).toBe(`╭${"─".repeat(98)}╮`);
		expect(stripAnsi(lines[5]!)).toBe(`╰${"─".repeat(98)}╯`);
	});

	test("each run in its role", () => {
		const [who, trouble, side, keys] = providerRetryLines(retry, NOW);
		expectRole(who, "claude · #224 csv-unicode ·", "dim");
		expectRole(who, "Waiting for provider", "text");
		expectRole(trouble, "Anthropic overloaded (529)", "white");
		expectRole(trouble, "retrying in 27s", "amber");
		expectRole(trouble, "· attempt  5/10 · nothing lost", "text");
		expectRole(
			side,
			"the provider's side, not yours · your draft and queue are saved · every attempt is in relay log 224",
			"dim",
		);
		expectRole(keys, "r", "dim");
		expectRole(keys, "retry now", "text");
		expectRole(keys, "esc", "dim");
		expectRole(keys, "stop retrying", "text");
	});

	test("seconds and the attempt sit in two-cell slots; the countdown never goes below zero", () => {
		const late = stripAnsi(providerRetryLines({ ...retry, attempt: 10, retryAt: NOW + 8_000 }, NOW)[1]!);
		expect(late).toContain("retrying in  8s · attempt 10/10");
		expect(secondsLeft(retry, NOW + 26_100)).toBe(1);
		expect(secondsLeft(retry, NOW + 40_000)).toBe(0);
	});

	test("the provider and its trouble come from the error", () => {
		expect(providerTrouble("anthropic", "529 overloaded")).toBe("Anthropic overloaded (529)");
		expect(providerTrouble("openai", "429 Too Many Requests: rate limit")).toBe("OpenAI rate limited (429)");
		expect(providerTrouble(undefined, "503 Service Unavailable")).toBe("The provider unavailable (503)");
	});

	test("without a way to skip the wait, the box offers only esc", () => {
		const keys = stripAnsi(providerRetryLines(retry, NOW, { canRetryNow: false })[3]!);
		expect(keys).toBe("esc stop retrying");
	});

	test("the block shows while a retry waits, ticks at 1 Hz on the shared clock, and r retries now", () => {
		const hub = new ProviderRetryHub();
		const { host } = canvasHost({ now: NOW });
		const renders = vi.fn();
		const surface = new ChatSurface();
		surface.attach({ ...host, requestRender: renders }, [controlPart({ hub, snapshot: () => {} })]);
		const block = surface.liveBlocks().find((each) => each.id === "provider-retry")!.component;
		expect(block.render(100)).toEqual([]);
		const retryNow = vi.fn();
		hub.retryNow = retryNow;
		hub.start(retry);
		expect(stripAnsi(block.render(100)[2]!)).toContain("retrying in 27s");
		renders.mockClear();
		for (let index = 0; index < 10; index++) motionClock.advance();
		expect(renders).toHaveBeenCalledTimes(1);
		expect(surface.dispatchKey("r", { editorFocused: true, editorEmpty: true, streaming: false })).toBe(true);
		expect(retryNow).toHaveBeenCalledTimes(1);
		hub.end();
		expect(block.render(100)).toEqual([]);
		expect(surface.dispatchKey("r", { editorFocused: true, editorEmpty: true, streaming: false })).toBe(false);
		surface.dispose();
		expect(
			new ProviderRetryBlock(
				hub,
				() => NOW,
				() => {},
			).render(100),
		).toEqual([]);
	});
});

describe("M04 /undo, three scopes", () => {
	const facts: UndoFacts = {
		agent: "codex",
		snapshot: {
			commit: "9f2c000",
			label: "snap_9f2c",
			root: "/repo",
			untracked: [],
			remotes: {},
			takenAt: NOW,
		},
		files: 3,
		effects: [effectWords("pushed relay/231", [{ ...pr231, branch: "relay/231" }])],
	};

	test("the choice is the board's, row for row", () => {
		const rows = plainRows(undoRows(facts, 0));
		const at = [...ROWS.find((line) => line.includes("❯ 1 turn"))!].indexOf("❯");
		const board = (text: string) => panel(text, at, 44);
		expect(rows).toEqual([
			board("❯ 1 turn"),
			board("and codex's reply to it"),
			board("2 files"),
			// Known difference: which tool changed a file is not recorded, so "· 1 changed by Bash" is not shown.
			board("3 files · 1 changed by Bash").replace(" · 1 changed by Bash", ""),
			board("3 effects"),
			board("pushed relay/231"),
		]);
	});

	test("each run in its role", () => {
		const rows = undoRows(facts, 0);
		expectRole(rows[0], "❯ 1 turn", "green");
		expectRole(rows[0], "retract your last message", "text");
		expectRole(rows[1], "and codex's reply to it", "dim");
		expectRole(rows[2], "  2 files", "text");
		expectRole(rows[2], "restore to snap_9f2c", "text");
		expectRole(rows[4], "  3 effects", "text");
		expectRole(rows[4], "can't be undone, so listed:", "dim");
		expectRole(rows[5], "pushed relay/231 · PR #231", "dim");
	});

	test("with no snapshot it says so, and effects say none", () => {
		const rows = plainRows(undoRows({ agent: "relay", effects: [] }, 1));
		expect(rows[2]).toBe("❯ 2 files    no snapshot of this turn");
		expect(rows.at(-1)).toBe("             none");
	});

	test("turn goes through /rewind last; esc goes back to the prompt", () => {
		const { host, calls } = canvasHost();
		const choice = new UndoChoice(host, facts);
		choice.handleInput("\r");
		expect(calls.editor).toBe("/rewind last");
		expect(calls.typed).toEqual(["\r"]);
		expect(plainRows(choice.render(80))).toEqual(["", "❯ 1 turn  retract your last message"]);
		const other = new UndoChoice(host, facts);
		other.handleInput("\x1b");
		expect(other.isDone).toBe(true);
		expect(calls.focused).toBe("editor");
	});

	test("/undo opens the choice in the chat; /undo effects lists without asking", () => {
		const { host, appended, calls } = canvasHost();
		expect(runUndoCommand({ host, ports: {} as never }, "")).toBe(true);
		expect(appended.at(-1)).toBeInstanceOf(UndoChoice);
		expect(calls.focused).toBe(appended.at(-1));
		expect(runUndoCommand({ host, ports: {} as never }, "effects")).toBe(true);
		expect(calls.status.at(-1)).toBe("none");
		expect(runUndoCommand({ host, ports: {} as never }, "everything")).toBe(true);
		expect(calls.status.at(-1)).toBe("/undo turn · files · effects");
	});
});

describe("M04 the pre-turn snapshot /undo files restores", () => {
	let repo: string;
	const git = (...args: string[]) =>
		execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();

	beforeAll(() => {
		repo = mkdtempSync(join(tmpdir(), "m04-undo-"));
		git("init", "-q", "-b", "main");
		git("config", "user.email", "t@example.com");
		git("config", "user.name", "t");
		writeFileSync(join(repo, "limits.ts"), "export const perUser = 5;\n");
		writeFileSync(join(repo, "keep.ts"), "keep\n");
		git("add", ".");
		git("commit", "-q", "-m", "base");
		writeFileSync(join(repo, "keep.ts"), "keep, edited before the turn\n");
	});
	afterAll(() => {
		rmSync(repo, { recursive: true, force: true });
		forgetTurnSnapshots();
	});

	test("files the turn changed or created go back; the person's earlier edit stays; a push is listed", () => {
		const snapshot = takeTurnSnapshot(repo)!;
		expect(snapshot.label).toMatch(/^snap_[0-9a-f]{4}$/u);
		rememberTurnSnapshot(repo, snapshot);
		expect(latestTurnSnapshot(repo)).toBe(snapshot);
		// The turn: a Bash edit, a new file, and a push.
		writeFileSync(join(repo, "limits.ts"), "export const perUser = 10;\n");
		writeFileSync(join(repo, "ratelimit.ts"), "new\n");
		git("update-ref", "refs/remotes/origin/relay/231", git("rev-parse", "HEAD"));
		expect(changedSince(snapshot)).toEqual({ changed: ["limits.ts"], created: ["ratelimit.ts"] });
		expect(effectsSince(snapshot)).toEqual(["pushed relay/231"]);
		expect(restoreTurnSnapshot(snapshot)).toBe(2);
		expect(readFileSync(join(repo, "limits.ts"), "utf8")).toBe("export const perUser = 5;\n");
		expect(readFileSync(join(repo, "keep.ts"), "utf8")).toBe("keep, edited before the turn\n");
		expect(changedSince(snapshot)).toEqual({ changed: [], created: [] });
		// Effects are listed, never reverted.
		expect(git("rev-parse", "refs/remotes/origin/relay/231")).toBe(git("rev-parse", "HEAD"));
	});

	test("outside a git repository there is no snapshot", () => {
		const plain = mkdtempSync(join(tmpdir(), "m04-plain-"));
		expect(takeTurnSnapshot(plain)).toBeUndefined();
		rmSync(plain, { recursive: true, force: true });
	});

	test("the chat takes one as a message is sent, never for a slash command", () => {
		const taken: string[] = [];
		const { host, calls } = canvasHost();
		const surface = new ChatSurface();
		surface.attach(host, [controlPart({ hub: new ProviderRetryHub(), snapshot: (cwd) => taken.push(cwd) })]);
		calls.editor = "/undo";
		surface.dispatchKey("\r", { editorFocused: true, editorEmpty: false, streaming: false });
		calls.editor = "add rate limiting";
		surface.dispatchKey("\r", { editorFocused: true, editorEmpty: false, streaming: false });
		expect(taken).toEqual(["/repo"]);
		surface.dispose();
	});
});
