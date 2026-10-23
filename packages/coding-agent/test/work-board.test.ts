/**
 * D-87: the Board, Needs you and the Morning note in the terminal.
 *
 * - Plain words: every status the Board can say comes from the queue's records and events, rewritten; none says the
 *   Decider, an attempt number, a tier, parked or BLOCKED.md.
 * - Needs you: a task waiting on the person says why in the agent's own note's words (D-74), and a note sends it back.
 * - The Morning note: the newest run that finished while the person was away, once, with its pull requests, what each
 *   changed, whether its tests passed, and what it cost.
 * - Each screen is drawn at 80 and 120 columns in the guide's frame, against a real panel over a scratch queue.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CURSOR_MARKER, setKeybindings, visibleWidth } from "@relay/tui";
import stripAnsi from "strip-ansi";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { KeybindingsManager } from "../src/core/keybindings.js";
import { ABOUT_YOU_SOURCES, changeAboutYou, writeAboutYou } from "../src/core/self/about-you.js";
import { asideReason, needView, stepWords, taskWords, tryWords } from "../src/core/self/work-words.js";
import { initTheme } from "../src/modes/interactive/theme/theme.js";
import type { WorkRoute } from "../src/modes/interactive/work/kit.js";
import { panelApi, type WorkPorts } from "../src/modes/interactive/work/ports.js";
import { workScreens } from "../src/modes/interactive/work/screens/index.js";
import { WorkView } from "../src/modes/interactive/work/work-view.js";
import type { PanelEvent, PanelTask, SelfNeed } from "../src/panel/api-types.js";
import { openRepositoryQueue } from "../src/panel/repos.js";
import { startWindowPanel, type WindowPanel } from "./window-test-server.js";

const ENTER = "\r";
const DOWN = "\x1b[B";
const ESC = "\x1b";
const ROWS = 40;
const FORBIDDEN = /Decider|attempt \d|\btier\b|parked|BLOCKED\.md|t\d{4}/u;

let root: string;
let open: WindowPanel | undefined;
let view: WorkView | undefined;
const shots: string[] = [];
const previousAgentDir = process.env.RELAY_CODING_AGENT_DIR;

beforeAll(() => {
	initTheme("relay");
	setKeybindings(new KeybindingsManager());
});

beforeEach(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "relay-board-")));
	process.env.RELAY_CODING_AGENT_DIR = join(root, "agent");
});

afterEach(async () => {
	view?.dispose();
	view = undefined;
	await open?.panel.close();
	open = undefined;
	if (previousAgentDir === undefined) delete process.env.RELAY_CODING_AGENT_DIR;
	else process.env.RELAY_CODING_AGENT_DIR = previousAgentDir;
	rmSync(root, { recursive: true, force: true });
	const out = process.env.RELAY_WORK_SCREENS;
	if (out && shots.length > 0) writeFileSync(out, `${shots.join("\n\n")}\n`, { flag: "a" });
	shots.length = 0;
});

describe("the Board's words", () => {
	const base = {
		brief: "",
		priority: "normal",
		attempts: 1,
		maxAttempts: 2,
		branch: "relay/b",
		budgets: { turns: 80 },
	};
	const task = (fields: Partial<PanelTask>): PanelTask =>
		({
			id: "t0001",
			title: "Add notes count",
			status: "queued",
			source: { kind: "manual" },
			costUsd: 0,
			turns: 0,
			createdAt: 0,
			updatedAt: 0,
			...base,
			...fields,
		}) as PanelTask;

	it("say each state in plain words, from the queue's records and events", () => {
		const count = task({ id: "t0001", status: "verified", pullRequest: "https://github.com/maya/notes/pull/14" });
		const search = task({
			id: "t0002",
			title: "Add notes search",
			status: "running",
			progress: { turn: 9, costUsd: 0.09, at: 0 },
		});
		const sync = task({ id: "t0003", title: "Add notes sync", status: "queued", dependsOn: "t0002" });
		const later = task({ id: "t0004", status: "queued" });
		const all = [count, search, sync, later];
		const events: PanelEvent[] = [
			{ ts: "", type: "attempt.started", taskId: "t0002", attempt: 1 },
			{ ts: "", type: "route.assigned", taskId: "t0002", tier: "small" },
			{ ts: "", type: "check.tests", taskId: "t0002" },
		];
		expect(taskWords(count, all, events)).toEqual({ state: "ready", words: "pull request #14 ready" });
		expect(taskWords(search, all, events)).toEqual({ state: "working", words: "running the checks · turn 9" });
		expect(taskWords({ ...search, stopped: true }, all, events).state).toBe("stopped");
		expect(taskWords(sync, all, events).words).toBe("waiting for Add notes search");
		expect(taskWords(later, all, events, "t0004").words).toBe("next");
		expect(taskWords({ ...count, pullRequest: undefined }, all, events).words).toBe("branch ready");
		const blocked = task({
			status: "parked",
			lastOutcome: "blocked",
			parkedReason:
				"Waiting on you: It needs NOTES_TOKEN to download the service's schema. The request says the schema must not be written by hand. It stopped. (first try)",
		});
		expect(taskWords(blocked, all, events)).toEqual({
			state: "waits",
			words: "needs you",
			why: "It needs NOTES_TOKEN to download the service's schema. The request says the schema must not be written by hand.",
		});
		expect(
			taskWords(task({ status: "parked", parkedReason: "`npm run test` exited 1 (second try)" }), all, events),
		).toEqual({ state: "set-aside", words: "set aside", why: "`npm run test` exited 1." });
	});

	it("never say the Decider, an attempt number, a tier, parked or the note's file", () => {
		const types = [
			"attempt.started",
			"attempt.progress",
			"route.assigned",
			"consult.request",
			"consult.direction",
			"check.sandbox",
			"check.tests",
			"check.runner",
			"check.fallback",
			"check.artifact",
			"fix.tried",
			"review.final",
			"attempt.stuck",
			"attempt.viability",
			"attempt.handoff",
			"control.applied",
			"task.rebased",
			"task.retry",
			"attempt.finished",
			"attempt.session",
			"task.parked",
		];
		for (const type of types) {
			for (const attempt of [1, 2]) {
				const said = stepWords(
					[
						{
							ts: "",
							type,
							taskId: "t0001",
							attempt,
							tier: "small",
							action: "message",
							outcome: "gate_failed",
							changed: true,
						},
					],
					"t0001",
				);
				if (said) expect(said.words, type).not.toMatch(FORBIDDEN);
			}
		}
		expect(tryWords(1)).toBe("first try");
		expect(tryWords(2)).toBe("second try");
		expect(asideReason("Waiting on you: The Decider, consulted because it was stuck, says stop. (second try)")).toBe(
			"The Decider, consulted because it was stuck, says stop.",
		);
	});

	it("say what a Needs you item needs, and the one action first", () => {
		const need = (fields: Partial<SelfNeed>): SelfNeed => ({
			needs: "needs_input",
			action: "Unblock t0003 Add notes sync, then add it again. Waiting on you: it needs a token (first try)",
			key: "k1",
			reportId: "r1",
			source: "report.md",
			at: 0,
			task: { id: "t0003", title: "Add notes sync" },
			...fields,
		});
		const waits = needView(need({}), {
			id: "t0003",
			title: "Add notes sync",
			state: "waits",
			why: "It needs a token.",
		});
		expect(waits.heading).toBe("Add notes sync is waiting on you.");
		expect(waits.reason).toBe("It needs a token.");
		expect(waits.choices.map((choice) => choice.name)).toEqual([
			"Tell it something else",
			"Skip this task",
			"Mark it done",
		]);
		const ready = needView(
			need({
				needs: "open_pr",
				action:
					"Review and merge [maya/notes#14](https://github.com/maya/notes/pull/14) for t0001 Add notes count: its checks passed",
				task: { id: "t0001", title: "Add notes count" },
			}),
		);
		expect(ready.heading).toBe("Add notes count is ready for you.");
		expect(ready.choices[0]).toMatchObject({
			id: "open",
			name: "Open pull request #14",
			url: "https://github.com/maya/notes/pull/14",
		});
		const other = needView(
			need({
				needs: "failing_test",
				action: "2 tests failed in t0002 Add notes search: notes › finds (see Tests)",
				task: { id: "t0002", title: "Add notes search" },
			}),
		);
		expect(other.reason).toBe("2 tests failed in Add notes search: notes › finds (see Tests).");
		for (const each of [waits, ready, other]) expect(`${each.heading} ${each.reason}`).not.toMatch(FORBIDDEN);
	});
});

describe("the Board, Needs you and the Morning note in the terminal", () => {
	it("shows the run, sends a waiting task back with a note, and says what happened while the person was away, once", async () => {
		const { repo, home } = await scratchProject();
		open = await startWindowPanel(root, { home, cwd: repo });
		const shown = work(open, "home");

		// The run finished while the person was away: Home shows the Morning note first, once.
		await shown.until((text) => text.includes("While you were away"));
		expect(shown.text()).toContain("4 tasks");
		expect(shown.text()).toContain("$0.31");
		expect(shown.text()).toMatch(/#14 +Add notes count +ready to review +\+84 −3 +tests pass/u);
		expect(shown.text()).toMatch(/Add notes sync +needs you +one step to finish/u);
		expect(shown.text()).not.toMatch(FORBIDDEN);
		shown.frames("The Morning note");
		shown.press(ENTER);
		expect(shown.opened).toEqual(["https://github.com/maya/notes/pull/14"]);
		shown.press(ESC);
		await shown.until((text) => text.includes("NEEDS YOU") && text.includes("DONE"));

		// Home again is Home: the note was shown.
		shown.view.go("home");
		await shown.until((text) => text.includes("NEEDS YOU") && text.includes("DONE"));
		await settle();
		expect(shown.view.current()).toBe("home");

		// b: the Board, every task in plain words with its time and cost.
		shown.press("b");
		await shown.until((text) => text.includes("pull request #14 ready"));
		expect(shown.text()).toMatch(/Add notes count +pull request #14 ready +6 min +\$0\.07/u);
		expect(shown.text()).toMatch(/Add notes search +next/u);
		expect(shown.text()).toMatch(/Add notes sync +needs you/u);
		expect(shown.text()).toMatch(/Fix the flaky clock test +set aside/u);
		expect(shown.text()).toContain("The last run finished at");
		expect(shown.text()).not.toMatch(FORBIDDEN);
		shown.frames("The Board");

		// The task waiting on the person: Needs you, in the agent's own words.
		shown.select("Add notes sync");
		expect(shown.text()).toContain("It needs NOTES_TOKEN to download the service's schema.");
		shown.frames("The Board, a task waiting on you");
		shown.press(ENTER);
		await shown.until((text) => text.includes("Add notes sync is waiting on you."));
		expect(shown.text()).toContain("must not be written by hand");
		expect(shown.text()).toContain("Tell it something else");
		expect(shown.text()).not.toMatch(FORBIDDEN);
		shown.frames("Needs you");
		shown.press(ENTER);
		shown.press("The token is in 1Password under notes-sync; ask me for it.");
		shown.frames("Needs you, writing a note");
		shown.press(ENTER);
		await shown.until(() => shown.view.current() === "board");
		const { store } = await openRepositoryQueue(home, repo);
		const sync = (await store.read()).tasks.find((task) => task.title === "Add notes sync");
		expect(sync?.status).toBe("queued");
		expect(sync?.lastFailure).toContain("A person sent the task back: The token is in 1Password under notes-sync");

		// A task set aside goes back in line from the Board.
		await shown.until((text) => text.includes("Fix the flaky clock test"));
		await settle();
		shown.select("Fix the flaky clock test");
		expect(shown.text()).toMatch(/▸ ✗ +Fix the flaky clock test/u);
		shown.press(ENTER);
		await shown.until((text) => text.includes("It goes back in line"));
		expect((await store.read()).tasks.find((task) => task.title === "Fix the flaky clock test")?.status).toBe(
			"queued",
		);
	}, 60_000);
});

/** A project the first run set up, with a run that finished an hour ago: one task ready, one next, one waiting on the
 * person, one set aside. */
async function scratchProject(): Promise<{ repo: string; home: string }> {
	const repo = join(root, "notes");
	mkdirSync(repo, { recursive: true });
	const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "pipe" });
	git("init", "-q", "-b", "main");
	git("config", "user.name", "Test");
	git("config", "user.email", "test@example.com");
	writeFileSync(join(repo, "README.md"), "# notes\n");
	git("add", "README.md");
	git("-c", "commit.gpgsign=false", "commit", "-q", "-m", "base");
	const home = join(root, "supervisor");
	const now = Date.now();
	const started = now - 3_600_000;
	const finished = started + 20 * 60_000;
	let record = changeAboutYou(
		{ version: 1 },
		{ goal: "improve", idea: "Add search to my notes app.", have: "folder", folder: repo, name: "My notes" },
		{ source: ABOUT_YOU_SOURCES.terminal, now: started - 60_000 },
	);
	record = { ...record, project: { path: realpathSync(repo), source: ABOUT_YOU_SOURCES.setup, at: started - 60_000 } };
	await writeAboutYou(join(root, "agent"), record);
	const { store, dir } = await openRepositoryQueue(home, repo);
	const count = (await store.addTask({ title: "Add notes count", brief: "Count notes." })).task;
	const search = (await store.addTask({ title: "Add notes search", brief: "Search notes." })).task;
	const sync = (await store.addTask({ title: "Add notes sync", brief: "Sync notes." })).task;
	const clock = (await store.addTask({ title: "Fix the flaky clock test", brief: "Fix it." })).task;
	await store.update(count.id, (task) => {
		task.status = "verified";
		task.startedAt = started;
		task.finishedAt = started + 6 * 60_000;
		task.pullRequest = { number: 14, url: "https://github.com/maya/notes/pull/14" };
		task.history = [
			{
				attempt: 1,
				startedAt: started,
				finishedAt: started + 6 * 60_000,
				outcome: "verified",
				costUsd: 0.07,
				diff: { files: 3, added: 84, deleted: 3 },
				gates: [{ command: "npm test", exitCode: 0, timedOut: false, durationMs: 900 }],
			},
		];
	});
	await store.update(sync.id, (task) => {
		task.status = "parked";
		task.parkedReason =
			"Waiting on you: It needs NOTES_TOKEN to download the service's schema. The request says the schema must not be written by hand, so it stopped instead of guessing. (first try)";
		task.lastFailure = task.parkedReason;
		task.history = [
			{
				attempt: 1,
				startedAt: started + 6 * 60_000,
				finishedAt: started + 10 * 60_000,
				outcome: "blocked",
				costUsd: 0.12,
			},
		];
	});
	await store.update(clock.id, (task) => {
		task.status = "parked";
		task.parkedReason = "The checks failed: `npm test` exited 1 when the clock moved past midnight (second try)";
		task.history = [
			{
				attempt: 1,
				startedAt: started + 10 * 60_000,
				finishedAt: started + 19 * 60_000,
				outcome: "gate_failed",
				costUsd: 0.12,
			},
		];
	});
	const runId = "20261023T080000Z-ab12";
	const ts = (at: number) => new Date(at).toISOString();
	const events = [
		{ ts: ts(started), run: runId, type: "run.started" },
		{ ts: ts(started + 1000), run: runId, type: "attempt.started", taskId: count.id, attempt: 1 },
		{ ts: ts(started + 6 * 60_000), run: runId, type: "task.verified", taskId: count.id },
		{ ts: ts(started + 6 * 60_000), run: runId, type: "attempt.started", taskId: sync.id, attempt: 1 },
		{ ts: ts(started + 10 * 60_000), run: runId, type: "task.parked", taskId: sync.id },
		{ ts: ts(started + 10 * 60_000), run: runId, type: "attempt.started", taskId: clock.id, attempt: 1 },
		{ ts: ts(started + 19 * 60_000), run: runId, type: "task.parked", taskId: clock.id },
		{ ts: ts(started + 19 * 60_000), run: runId, type: "attempt.started", taskId: search.id, attempt: 1 },
		{ ts: ts(finished), run: runId, type: "run.finished", costUsd: 0.31 },
	];
	mkdirSync(join(dir, "runs", runId), { recursive: true });
	writeFileSync(
		join(dir, "runs", runId, "events.jsonl"),
		`${events.map((each) => JSON.stringify(each)).join("\n")}\n`,
	);
	// The search task was started and stopped with its run: back in line.
	await store.update(search.id, (task) => {
		task.status = "queued";
	});
	return { repo: realpathSync(repo), home };
}

interface Work {
	view: WorkView;
	opened: string[];
	text(width?: number): string;
	press(...keys: string[]): void;
	/** Moves down until the selected row has these words. */
	select(words: string): void;
	until(ready: (text: string) => boolean, timeoutMs?: number): Promise<void>;
	frames(name: string): void;
}

function work(panel: WindowPanel, start: WorkRoute): Work {
	const opened: string[] = [];
	const ports: WorkPorts = {
		api: panelApi(panel.panel),
		connect: async () => ({ connected: false }),
		openUrl: (url) => opened.push(url),
		toChat: () => {},
		exit: () => {},
		requestRender: () => {},
		rows: () => ROWS,
	};
	const shown = new WorkView(ports, workScreens, start);
	view = shown;
	const text = (width = 80) => shown.render(width).map(plainLine).join("\n");
	return {
		view: shown,
		opened,
		text,
		press: (...keys) => {
			for (const key of keys) shown.handleInput(key);
		},
		select(words) {
			for (let step = 0; step < 12; step++) {
				const selected = text()
					.split("\n")
					.find((line) => line.startsWith(" ▸"));
				if (selected?.includes(words)) return;
				shown.handleInput(DOWN);
			}
			throw new Error(`No row with ${words}:\n${text()}`);
		},
		async until(ready, timeoutMs = 10_000) {
			const started = Date.now();
			while (!ready(text())) {
				if (Date.now() - started > timeoutMs) throw new Error(`The screen never got there. It shows:\n${text()}`);
				await new Promise((resolve) => setTimeout(resolve, 20));
			}
		},
		frames(name) {
			for (const width of [80, 120]) {
				const lines = shown.render(width);
				expect(lines).toHaveLength(ROWS);
				for (const line of lines) expect(visibleWidth(line), plainLine(line)).toBeLessThanOrEqual(width);
				const plain = lines.map(plainLine);
				expect(plain[0]).toMatch(/^◉ relay/u);
				expect(plain.at(-1)?.trimEnd()).toMatch(/\? keys$/u);
				const out = plain.map((line) => line.trimEnd());
				const bottom = out.slice(-2);
				const body = out.slice(0, -3);
				while (body.length > 0 && body.at(-1) === "") body.pop();
				shots.push(`── ${name}, ${width} columns ──\n${[...body, "", ...bottom].join("\n")}`);
			}
		},
	};
}

function plainLine(line: string): string {
	return stripAnsi(line.replaceAll(CURSOR_MARKER, ""));
}

function settle(): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, 150));
}
