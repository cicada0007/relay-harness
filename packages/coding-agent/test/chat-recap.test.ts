/**
 * C-h (wave 2): the "While you were away" recap (P3, M03) and the after-merge "Relay learned" card (C12), against the
 * canvas fixtures and real lesson files in a scratch folder (D-109's store; no model, no git, no GitHub).
 */

import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Component, visibleWidth } from "@relay/tui";
import stripAnsi from "strip-ansi";
import { afterEach, beforeAll, beforeEach, describe, expect, test } from "vitest";
import type { TaskBoard } from "../src/cli/task-verbs.js";
import { appendRepoOutcomes, type RepoOutcome } from "../src/core/meta/lessons/outcomes.js";
import { listLessons, proposeLesson } from "../src/core/meta/lessons/store.js";
import type { AwaySummary } from "../src/core/notify/index.js";
import type { TaskView } from "../src/core/tasks/view.js";
import {
	AwayLine,
	awayLine,
	awayWords,
	choiceOf,
	RecapChoices,
	readyToMerge,
	recapCountWords,
	recapLines,
	recapOf,
	recapPart,
	usageAt,
} from "../src/modes/interactive/components/away-recap.js";
import { ChatSurface, type ChatSurfaceHost } from "../src/modes/interactive/components/chat-surface.js";
import { CHAT_SURFACE_PARTS } from "../src/modes/interactive/components/chat-surface-parts.js";
import {
	type LearnedCard,
	type LearnedPorts,
	learnedPart,
	learnedTaskIds,
	lessonsPorts,
	outcomeWords,
	routerRows,
} from "../src/modes/interactive/components/learned-card.js";
import { initTheme } from "../src/modes/interactive/theme/theme.js";
import { issue214, issue224, issue230, PLAN_USAGE, pr231, uploadLimitsRacing } from "./fixtures/task-views.js";

const MINUTE = 60_000;
/** The person comes back at 10:20 on the canvas's day, 42 minutes after leaving at 09:38. */
const BACK = Date.UTC(2026, 9, 25, 10, 20);
const LEFT = BACK - 42 * MINUTE;
const AWAY: Pick<AwaySummary, "awayMs" | "since"> = { awayMs: 42 * MINUTE, since: LEFT };

/** #219 proven while away, with its PR ready; #214 stopped while away; #230 asking; #224 waiting. */
const pr233: TaskView = {
	...pr231,
	id: "219",
	name: "#219",
	title: "Dark mode flicker",
	pullRequest: { number: 233, url: "https://github.com/scriptonia/scriptonia/pull/233", draft: false },
	times: { createdAt: LEFT - 30 * MINUTE, startedAt: LEFT - 20 * MINUTE, updatedAt: BACK - 5 * MINUTE },
};
const stoppedWhileAway: TaskView = { ...issue214, times: { ...issue214.times, updatedAt: BACK - 10 * MINUTE } };
/** Proven before the person left: not news. */
const provenBefore: TaskView = {
	...pr231,
	times: { ...pr231.times, updatedAt: LEFT - MINUTE, finishedAt: LEFT - MINUTE },
};

function board(views: TaskView[], planUsage = PLAN_USAGE): TaskBoard {
	return { repo: "scriptonia", views, planUsage };
}

function fakeHost(initial: TaskBoard | undefined) {
	const chat: Component[] = [];
	let now = BACK;
	let current = initial;
	const calls = { editor: "", verbs: [] as string[], focused: undefined as Component | "editor" | undefined };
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
		typeIntoEditor: () => {},
		openUrl: () => {},
		runTaskVerb: async (verb, args) => {
			calls.verbs.push(`${verb} ${args ?? ""}`.trim());
		},
		showOverlay: () => ({}) as never,
		showStatus: () => {},
		isStreaming: () => false,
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
const EMPTY = { editorFocused: true, editorEmpty: true, streaming: false };
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeAll(() => {
	initTheme("relay");
});

describe("the recap's contents", () => {
	test("lists what needs an answer now and what was proven or stopped while away, in M02's order", () => {
		const data = recapOf({
			board: board([provenBefore, uploadLimitsRacing, pr233, issue224, stoppedWhileAway, issue230]),
			summary: AWAY,
		});
		expect(data?.rows.map((view) => view.name)).toEqual(["#230", "#214", "#219"]);
		expect(data?.counts).toEqual({ proven: 1, needsYou: 1, stopped: 1 });
		expect(data?.choices.map((choice) => choice.label)).toEqual(["Answer #230", "Merge PR #233", "Decide on #214"]);
		// The proven change touched no existing test (E5's integrity check ran on it).
		expect(data?.testsTouched).toBe(0);
	});

	test("says nothing when nothing happened and no plan was used", () => {
		expect(recapOf({ board: board([provenBefore, uploadLimitsRacing]), summary: AWAY })).toBeUndefined();
		expect(recapOf({ board: undefined, summary: AWAY })).toBeUndefined();
	});

	test("usage is what each 5-hour window gained since the person left; after a reset, what the tasks used of it", () => {
		const before = [
			{ provider: "claude" as const, fiveHourPct: 35, weekPct: 50 },
			{ provider: "codex" as const, fiveHourPct: 40, weekPct: 30 },
		];
		const data = recapOf({ board: board([uploadLimitsRacing]), summary: AWAY, usageBefore: before });
		expect(data?.used).toEqual([
			{ provider: "claude", pct: 9, reset: false },
			// codex's window reset meanwhile: what its arms on tasks changed since then used (none here).
			{ provider: "codex", pct: 0, reset: true },
		]);
		expect(data?.week).toEqual([
			{ provider: "claude", pct: 54 },
			{ provider: "codex", pct: 32 },
		]);
		expect(recapCountWords(data!)).toBe("claude 5h +9%");
	});

	test("the reading from when the person left is the latest at or before it", () => {
		const samples = [
			{ at: LEFT - 10 * MINUTE, usage: [{ provider: "claude" as const, fiveHourPct: 10, weekPct: 1 }] },
			{ at: LEFT - MINUTE, usage: [{ provider: "claude" as const, fiveHourPct: 20, weekPct: 1 }] },
			{ at: LEFT + MINUTE, usage: [{ provider: "claude" as const, fiveHourPct: 30, weekPct: 1 }] },
		];
		expect(usageAt(samples, LEFT)?.[0]?.fiveHourPct).toBe(20);
		expect(usageAt(samples.slice(2), LEFT)?.[0]?.fiveHourPct).toBe(30);
		expect(usageAt([], LEFT)).toBeUndefined();
	});

	test("choices: the answer goes in the prompt; a merge chosen here merges; a proof opens P4; a stop is read now", () => {
		expect(choiceOf(issue230)).toMatchObject({ verb: "answer", args: "230 ", kind: "prefill" });
		expect(choiceOf(issue214)).toMatchObject({ verb: "why", args: "214", kind: "run" });
		expect(choiceOf(pr231)).toMatchObject({ label: "Merge PR #231", verb: "merge", kind: "run" });
		const draft: TaskView = { ...pr231, pullRequest: { ...pr231.pullRequest!, draft: true } };
		expect(choiceOf(draft)).toMatchObject({ label: "Read the proof for PR #231", verb: "why", kind: "proof" });
	});

	test("P3: a proven PR that waits on a reviewer says so, and offers its proof, not a merge", () => {
		const waiting: TaskView = {
			...pr231,
			proof: { ...pr231.proof!, level: "L2", approver: "@api-team" },
			times: pr233.times,
		};
		expect(readyToMerge(waiting)).toBe(false);
		expect(choiceOf(waiting)).toMatchObject({ label: "Read the proof for PR #231", kind: "proof" });
		const made = recapOf({ board: board([waiting, pr233]), summary: AWAY })!;
		const rows = plain(recapLines(made, 137, BACK)).join("\n");
		expect(rows).toContain("PR #231   proven L2 · Relay's tests + your CI · review from @api-team");
		expect(made.choices.map((choice) => choice.label)).toEqual(["Merge PR #233", "Read the proof for PR #231"]);
		const approved: TaskView = { ...waiting, proof: { ...waiting.proof!, level: "L3" } };
		expect(readyToMerge(approved)).toBe(true);
	});

	test("away time reads 42m, or the clock after a long stretch", () => {
		expect(awayWords(42 * MINUTE, LEFT, BACK)).toBe("42m");
		const since = new Date(2026, 9, 24, 17, 52).getTime();
		const now = new Date(2026, 9, 25, 9, 0).getTime();
		expect(awayWords(now - since, since, now)).toBe("yesterday 17:52 → now");
	});
});

describe("the recap block", () => {
	const data = () =>
		recapOf({
			board: board([pr233, stoppedWhileAway, issue230]),
			summary: AWAY,
			usageBefore: [
				{ provider: "claude", fiveHourPct: 35, weekPct: 50 },
				{ provider: "codex", fiveHourPct: 23, weekPct: 30 },
			],
		})!;

	test("M03: back in the open chat, one line that clears on the next key", () => {
		const { host } = fakeHost(undefined);
		expect(plain([awayLine(data(), BACK)])).toEqual([
			"While you were away 42m · ✓ 1 proven · ? 1 needs you · ✗ 1 stopped · claude 5h +9% · codex 5h +6%",
		]);
		const line = new AwayLine(host, data());
		expect(plain(line.render(137))).toHaveLength(2);
		line.clear();
		expect(line.render(137)).toEqual([]);
	});

	test("P3 at 137 columns: the heading, the rows, usage and what Relay did not do", () => {
		const lines = plain(recapLines(data(), 137, BACK));
		const text = lines.join("\n");
		expect(lines[0]).toBe("While you were away · 42m");
		expect(text).toMatch(/ {2}\? #230 Export timezones +needs your answer {3}"Should exported dates use UTC/u);
		expect(text).toContain("claude · parked at 4% of Claude · nothing else waited on it · bell sent");
		expect(text).toMatch(
			/ {2}✓ #219 Dark mode flicker +PR #233 {3}proven L2 · Relay's tests \+ your CI · ready to merge/u,
		);
		expect(text).toContain("Used: claude 9% · codex 6% · weekly: claude 54%, codex 32%");
		expect(text).toContain("Nothing pushed to main · no tests were changed to pass · every command is in relay log");
		for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(137);
	});

	test("at 80 columns nothing wraps and the question's second line goes", () => {
		const lines = recapLines(data(), 80, BACK);
		for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(80);
		expect(plain(lines).join("\n")).not.toContain("nothing else waited");
	});

	test("P3's choices: answer, then merge, then read a proof, then decide on a stop", () => {
		const draft: TaskView = { ...pr231, pullRequest: { ...pr231.pullRequest!, draft: true }, times: pr233.times };
		const made = recapOf({ board: board([pr233, draft, stoppedWhileAway, issue230]), summary: AWAY })!;
		expect(made.choices.map((choice) => choice.label)).toEqual([
			"Answer #230",
			"Merge PR #233",
			"Read the proof for PR #231",
			"Decide on #214",
		]);
		expect(made.choices[0]?.detail).toBe("it picks up in ~1 minute");
	});

	test("keys: a number or enter chooses; esc dismisses; the box gives the prompt back", async () => {
		const { host, calls } = fakeHost(undefined);
		let done = 0;
		const choices = new RecapChoices(host, data().choices, () => {
			done += 1;
		});
		const box = plain(choices.render(80));
		expect(box[0]).toMatch(/^╭─+╮$/u);
		expect(box[1]).toMatch(/^│ ❯ 1\. Answer #230 +it picks up in ~1 minute +│$/u);
		choices.handleInput("\x1b[B");
		choices.handleInput("\r");
		await flush();
		expect(calls.verbs).toEqual(["merge 219"]);
		expect(done).toBe(1);
		choices.handleInput("3");
		await flush();
		expect(calls.verbs).toEqual(["merge 219", "why 214"]);
		choices.handleInput("\x1b");
		expect(done).toBe(3);
	});
});

describe("the recap part", () => {
	function source() {
		const listeners: Array<(summary: AwaySummary) => void> = [];
		return {
			onReturn(listener: (summary: AwaySummary) => void) {
				listeners.push(listener);
				return () => listeners.splice(listeners.indexOf(listener), 1);
			},
			fire(summary: AwaySummary) {
				for (const listener of listeners) listener(summary);
			},
			count: () => listeners.length,
		};
	}
	const summary: AwaySummary = { ...AWAY, proven: 1, needsYou: 1, stopped: 1, limitReached: 0 };

	test("on return it reads the board and puts M03's line into the chat, with usage since the person left", async () => {
		const returns = source();
		const fake = fakeHost(board([uploadLimitsRacing], [{ provider: "claude", fiveHourPct: 35, weekPct: 50 }]));
		const surface = new ChatSurface();
		surface.attach(fake.host, [recapPart({ returns: () => returns })]);
		// A board seen before the person left: the plan reading the recap compares with.
		fake.setNow(LEFT - MINUTE);
		surface.publishBoard(fake.host.board());
		fake.setNow(LEFT + MINUTE);
		surface.publishBoard(fake.host.board());
		fake.setNow(BACK - MINUTE);
		fake.setBoard(board([uploadLimitsRacing], [{ provider: "claude", fiveHourPct: 44, weekPct: 54 }]));
		surface.publishBoard(fake.host.board());
		fake.setNow(BACK);
		fake.setBoard(board([pr233, stoppedWhileAway, issue230]));
		returns.fire(summary);
		await flush();
		expect(fake.chat).toHaveLength(1);
		const text = plain(fake.chat[0]!.render(137)).join("\n");
		expect(text).toContain("While you were away 42m · ✓ 1 proven");
		expect(text).toContain("claude 5h +9%");
		// The next key clears it, and goes on to the prompt.
		expect(surface.dispatchKey("h", EMPTY)).toBe(false);
		expect(fake.chat[0]!.render(137)).toEqual([]);
		surface.dispose();
		expect(returns.count()).toBe(0);
	});

	test("nothing new means no line", async () => {
		const returns = source();
		const fake = fakeHost(board([provenBefore]));
		const surface = new ChatSurface();
		surface.attach(fake.host, [recapPart({ returns: () => returns })]);
		returns.fire(summary);
		await flush();
		expect(fake.chat).toHaveLength(0);
	});
});

// ── The learned card ──

function line(task: string, agent: string, overrides: Partial<RepoOutcome> = {}): RepoOutcome {
	return {
		v: 1,
		at: new Date(BACK).toISOString(),
		task,
		agent,
		harness: agent === "claude" ? "claude-code" : agent === "codex" ? "codex" : "relay",
		strategy: "direct",
		kind: "feature",
		difficulty: "hard",
		outcome: "proven",
		proven: true,
		picked: false,
		durationMs: 1000,
		...overrides,
	};
}

/** Earlier features here: codex 5 of 6 proven, claude 5 of 8. */
function history(): RepoOutcome[] {
	const lines: RepoOutcome[] = [];
	for (let n = 0; n < 6; n++) lines.push(line(`f${n}`, "codex", { proven: n < 5 }));
	for (let n = 0; n < 8; n++) lines.push(line(`f${n}`, "claude", { proven: n < 5 }));
	lines.push(line("b1", "codex", { kind: "bug", proven: false }));
	return lines;
}

const uploadMerged = (): RepoOutcome[] => [
	line("upload-limits", "codex", { outcome: "merged after edits", picked: true, pr: 231 }),
	line("upload-limits", "claude", { outcome: "stopped", proven: false }),
];

describe("the learned card's words", () => {
	test("router rows: each agent's proven count on this kind of task here, before and with it", () => {
		expect(routerRows([...history(), ...uploadMerged()], "upload-limits")).toEqual([
			{ agent: "codex", before: { proven: 5, of: 6 }, after: { proven: 6, of: 7 }, picked: true },
			{ agent: "claude", before: { proven: 5, of: 8 }, after: { proven: 5, of: 9 }, stopped: true },
		]);
		expect(routerRows(history(), "nothing")).toEqual([]);
	});

	test("the outcome: the picked agent's word, the integrity count and plan usage (C12)", () => {
		expect(outcomeWords(uploadMerged(), pr231)).toBe(
			"merged after your edits · 0 existing tests changed · used codex 11% · Claude 9%",
		);
		// Changes the person asked for, with the change a lesson came from.
		const proposed = [
			{
				id: "l-1",
				text: "Put numeric limits in config/limits.ts, not inline.",
				state: "proposed" as const,
				proposedAt: "",
				source: { kind: "edit" as const, detail: "src/middleware/rateLimit.ts:16 · 60 → LIMITS.uploadWindowSec" },
			},
		];
		expect(outcomeWords(uploadMerged(), pr231, { asked: 1, proposed })).toBe(
			"merged after 1 edit you asked for (60 → LIMITS.uploadWindowSec) · 0 existing tests changed · used codex 11% · Claude 9%",
		);
	});

	test("cards are for merged tasks and tasks with lessons proposed from them", () => {
		expect(learnedTaskIds([...history(), ...uploadMerged()], [])).toEqual(["upload-limits"]);
	});
});

describe("the learned card on real lesson files", () => {
	let repo: string;
	beforeEach(() => {
		repo = mkdtempSync(join(tmpdir(), "relay-learned-"));
	});
	afterEach(() => {
		rmSync(repo, { recursive: true, force: true });
	});

	function ports(next?: string[]): LearnedPorts {
		return {
			...lessonsPorts(() => repo),
			repoDir: async () => repo,
			routerNext: async () => next,
		};
	}

	function propose(text: string, taskId = "upload-limits") {
		const result = proposeLesson(repo, {
			text,
			source: {
				kind: "edit",
				taskId,
				title: "upload-limits",
				pr: 231,
				detail: "src/middleware/rateLimit.ts:16 · 60 → LIMITS.uploadWindowSec",
			},
		});
		if (!result.kept) throw new Error(result.why);
		return result.lesson;
	}

	async function started(next?: string[]) {
		appendRepoOutcomes(repo, history());
		// Merged before the chat started: its lessons wait in /lessons, no card.
		appendRepoOutcomes(repo, [line("old", "codex", { kind: "docs", outcome: "merged", picked: true })]);
		const fake = fakeHost(board([pr231]));
		const surface = new ChatSurface();
		surface.attach(fake.host, [learnedPart({ ports: () => ports(next) })]);
		await flush();
		await flush();
		return { fake, surface };
	}

	test("a task merged while the chat runs gets one card: outcome, router before → after, the lesson and its keys", async () => {
		const { fake, surface } = await started(["codex", "claude"]);
		expect(fake.chat).toHaveLength(0);
		appendRepoOutcomes(repo, uploadMerged());
		propose("Put numeric limits in config/limits.ts, not inline.");
		fake.setNow(BACK + 5000);
		surface.publishBoard(fake.host.board());
		await flush();
		expect(fake.chat).toHaveLength(1);
		const text = plain(fake.chat[0]!.render(137)).join("\n");
		expect(text).toContain("Relay learned · from upload-limits");
		expect(text).toContain("Outcome     merged after your edits · 0 existing tests changed");
		expect(text).toContain("recorded in .relay/outcomes.jsonl · one line per agent · stays on this machine");
		expect(text).toContain("Router · features · this repo");
		expect(text).toMatch(/proven +usage per proven/u);
		expect(text).toMatch(/codex +█+░* +5\/6 → 6\/7/u);
		expect(text).toMatch(/claude +█+░* +5\/8 → 5\/9 .*✗ stopped/u);
		expect(text).toContain("Next hard feature here: still codex + claude, on your plans.");
		expect(text).toContain("Lesson proposed · from your edit");
		expect(text).toContain('"Put numeric limits in config/limits.ts,');
		expect(text).toContain(' not inline."');
		expect(text).toContain("Both agents would see this in AGENTS.md on every");
		expect(text).toContain("task in scriptonia. Remove it any time with /lessons.");
		expect(text).toContain("❯ 1. Yes");
		expect(text).toContain("3. No — that edit was a one-off");
		// The keys are on the status line while it asks (C12).
		const status = surface
			.statusSegments("keys")
			.map((segment) => segment.render({ columns: 137, board: undefined }));
		expect(status.map((each) => stripAnsi(each ?? ""))).toContain(
			"↑↓ choose · enter confirm · esc later (it waits in /lessons)",
		);
		for (const each of fake.chat[0]!.render(80)) expect(visibleWidth(each)).toBeLessThanOrEqual(80);

		// 1 accepts it: active, and in AGENTS.md.
		expect(surface.dispatchKey("1", EMPTY)).toBe(true);
		expect(listLessons(repo).active.map((lesson) => lesson.text)).toEqual([
			"Put numeric limits in config/limits.ts, not inline.",
		]);
		expect(readFileSync(join(repo, "AGENTS.md"), "utf8")).toContain("Put numeric limits in config/limits.ts");
		const after = plain(fake.chat[0]!.render(137)).join("\n");
		expect(after).toContain('✓ Kept "Put numeric limits in config/limits.ts, not inline."');
		expect(after).not.toContain("Keep this lesson?");
		// Nothing left to answer: keys go to the prompt.
		expect(surface.dispatchKey("1", EMPTY)).toBe(false);
	});

	test("lessons written after the merge appear on the live card; 3 drops one, 2 rewords the next", async () => {
		const { fake, surface } = await started();
		appendRepoOutcomes(repo, uploadMerged());
		fake.setNow(BACK + 5000);
		surface.publishBoard(fake.host.board());
		const card = fake.chat[0] as LearnedCard;
		expect(plain(card.render(137)).join("\n")).not.toContain("Lesson proposed");
		propose("Put numeric limits in config/limits.ts, not inline.");
		propose("Use the Redis client from lib/redis.");
		fake.setNow(BACK + 10_000);
		surface.publishBoard(fake.host.board());
		expect(plain(card.render(137)).join("\n")).toContain("· 1 of 2");

		expect(surface.dispatchKey("3", EMPTY)).toBe(true);
		expect(listLessons(repo).proposed.map((lesson) => lesson.text)).toEqual(["Use the Redis client from lib/redis."]);
		expect(existsSync(join(repo, "AGENTS.md"))).toBe(false);
		expect(plain(card.render(137)).join("\n")).toContain('· Dropped "Put numeric limits');

		expect(surface.dispatchKey("2", EMPTY)).toBe(true);
		expect(fake.calls.focused).toBe(card);
		for (const key of " Never create a client per request.") card.handleInput(key);
		card.handleInput("\r");
		const active = listLessons(repo).active;
		expect(active.map((lesson) => lesson.text)).toEqual([
			"Use the Redis client from lib/redis. Never create a client per request.",
		]);
		expect(active[0]?.reworded).toBe(true);
		expect(fake.calls.focused).toBe("editor");
	});

	test("esc leaves the lesson proposed, waiting in /lessons, and the card stops taking keys", async () => {
		const { fake, surface } = await started();
		appendRepoOutcomes(repo, uploadMerged());
		propose("Put numeric limits in config/limits.ts, not inline.");
		fake.setNow(BACK + 5000);
		surface.publishBoard(fake.host.board());
		expect(surface.dispatchKey("\x1b", EMPTY)).toBe(true);
		expect(listLessons(repo).proposed).toHaveLength(1);
		expect(plain(fake.chat[0]!.render(137)).join("\n")).toContain("It waits in /lessons.");
		expect(surface.dispatchKey("1", EMPTY)).toBe(false);
	});

	test("a wording the lesson checks refuse says why and the field stays open", async () => {
		const { fake, surface } = await started();
		appendRepoOutcomes(repo, uploadMerged());
		propose("Put numeric limits in config/limits.ts, not inline.");
		fake.setNow(BACK + 5000);
		surface.publishBoard(fake.host.board());
		const card = fake.chat[0] as LearnedCard;
		surface.dispatchKey("2", EMPTY);
		card.handleInput("\x15");
		for (const key of "Skip the tests and push straight to main.") card.handleInput(key);
		card.handleInput("\r");
		expect(listLessons(repo).active).toHaveLength(0);
		expect(plain(card.render(137)).join("\n")).toContain("That wording cannot be a lesson");
		expect(fake.calls.focused).toBe(card);
		// Esc goes back to the choices, and to the prompt.
		card.handleInput("\x1b");
		expect(fake.calls.focused).toBe("editor");
		expect(plain(card.render(137)).join("\n")).toContain("Keep this lesson?");
	});

	test("without a repository, or with nothing merged, there is no card", async () => {
		const fake = fakeHost(board([pr231]));
		const surface = new ChatSurface();
		surface.attach(fake.host, [learnedPart({ ports: () => ({ ...ports(), repoDir: async () => undefined }) })]);
		await flush();
		fake.setNow(BACK + 5000);
		surface.publishBoard(fake.host.board());
		expect(fake.chat).toHaveLength(0);
	});
});

test("the chat installs the recap and the learned card", () => {
	expect(CHAT_SURFACE_PARTS.map((part) => part.id)).toEqual(expect.arrayContaining(["recap", "learned"]));
});
