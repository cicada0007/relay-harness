/**
 * C12 · what Relay learned after a merge, against the design's own rows (match the canvas, 30 Oct 2026). The card is
 * rendered with the canvas's numbers (codex 5/6 → 6/7, claude 5/8 → 5/9, the edit the person asked for, the lesson)
 * and compared with golden rows 24–41, at 145 columns: the canvas states 140×44 but draws these rows 145 wide, so the
 * card is rendered at the width its rows need. Rows 17–18 are the "While you were away" recap and 22–23 /merge's own
 * reply (other lanes), row 42 the status line, whose keys this card supplies.
 *
 * Then the path that reaches it without GitHub: a proven task with no pull request is merged on this machine
 * (`relay merge`, squashed into the base branch), its outcome lines are written, and the chat's learned part puts the
 * card in.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, test } from "vitest";
import { squashMergeLocally } from "../../../src/cli/task-ports.js";
import { runTaskVerb, type TaskVerbPorts } from "../../../src/cli/task-verbs.js";
import { appendRepoOutcomes, type RepoLesson, type RepoOutcome } from "../../../src/core/meta/lessons/index.js";
import type { TaskView } from "../../../src/core/tasks/view.js";
import { ChatSurface } from "../../../src/modes/interactive/components/chat-surface.js";
import {
	agentColour,
	LEARNED_KEYS,
	LearnedCard,
	type LearnedPorts,
	learnedPart,
	lessonsPorts,
} from "../../../src/modes/interactive/components/learned-card.js";
import { initTheme, theme } from "../../../src/modes/interactive/theme/theme.js";
import { pr231 } from "../../fixtures/task-views.js";
import { canvasHost, expectRole, goldenRange, goldenRows, plainRows } from "./canvas-kit.js";

const AT = new Date(Date.UTC(2026, 9, 25, 10, 20)).toISOString();

function line(task: string, agent: string, overrides: Partial<RepoOutcome> = {}): RepoOutcome {
	return {
		v: 1,
		at: AT,
		task,
		agent,
		harness: agent === "claude" ? "claude-code" : "codex",
		strategy: "direct",
		kind: "feature",
		difficulty: "hard",
		outcome: "proven",
		proven: true,
		picked: false,
		durationMs: 1000,
		language: "TypeScript",
		...overrides,
	};
}

/** Earlier features here: codex proven 5 of 6, claude 5 of 8, with the plan usage each run took. */
function history(): RepoOutcome[] {
	const lines: RepoOutcome[] = [];
	for (let n = 0; n < 6; n++) lines.push(line(`f${n}`, "codex", { proven: n < 5, usage5hPct: 7 }));
	for (let n = 0; n < 8; n++) lines.push(line(`f${n}`, "claude", { proven: n < 5, usage5hPct: n < 7 ? 8 : 5 }));
	return lines;
}

/** upload-limits, merged after the edit the person asked for: codex picked, claude stopped once codex was proven. */
const MERGED: RepoOutcome[] = [
	line("upload-limits", "codex", { outcome: "merged after edits", picked: true, pr: 231, usage5hPct: 13 }),
	line("upload-limits", "claude", { outcome: "stopped", proven: false, usage5hPct: 9 }),
];

const LESSON: RepoLesson = {
	id: "l-limits",
	text: "Put numeric limits in config/limits.ts, not inline.",
	state: "proposed",
	proposedAt: AT,
	source: {
		kind: "edit",
		taskId: "upload-limits",
		pr: 231,
		detail: "src/middleware/rateLimit.ts:16 · 60 → LIMITS.uploadWindowSec",
	},
};

/** The task at the merge: codex used 13% of its window (with the follow-up), claude 9%. */
const VIEW: TaskView = {
	...pr231,
	id: "upload-limits",
	name: "upload-limits",
	arms: pr231.arms.map((arm) => ({ ...arm, usage5hPct: arm.name === "codex" ? 13 : 9 })),
};

function ports(): LearnedPorts {
	return {
		repoDir: async () => "/repo",
		outcomes: () => [...history(), ...MERGED],
		proposed: () => [LESSON],
		learned: () => ({ outcomes: MERGED, proposed: [LESSON], asked: 1 }),
		accept: () => ({ ...LESSON, state: "active" }),
		drop: () => ({ ...LESSON, state: "dropped" }),
		routerNext: async () => ["codex", "claude"],
	};
}

beforeAll(() => {
	initTheme("relay");
});

describe("C12 · the learned card as drawn", () => {
	async function card(width = 145) {
		const { host } = canvasHost({ columns: width, rows: 44 });
		const made = new LearnedCard(host, ports(), "/repo", "upload-limits", "scriptonia", VIEW);
		host.appendToChat(made);
		await made.loadRouterNext();
		return { made, lines: made.render(width) };
	}

	test("rows 24–41 are the design's", async () => {
		const { lines } = await card();
		expect(plainRows(lines)).toEqual(goldenRange("C12", 24, 41));
	});

	test("each run is drawn in the theme token for its role", async () => {
		const { lines } = await card();
		const success = (text: string) => theme.fg("success", text);
		expect(lines[0]).toContain(success("╭─"));
		expect(lines[0]).toContain(theme.bold(success("Relay learned")));
		expectRole(lines[0], " · from upload-limits", "dim");
		expect(lines[1]!.startsWith(success("│"))).toBe(true);
		expectRole(lines[1], "Outcome     ", "white");
		expectRole(lines[1], "merged after 1 edit you asked for", "text");
		expectRole(
			lines[1],
			" (60 → LIMITS.uploadWindowSec) · 0 existing tests changed · used codex 13% · Claude 9%",
			"dim",
		);
		expectRole(lines[2], "recorded in .relay/outcomes.jsonl · one line per agent · stays on this machine", "dim");
		expectRole(lines[3], "─".repeat(141), "faint");
		expectRole(lines[4], "Router", "white");
		expectRole(lines[4], "· features · TypeScript · this repo", "dim");
		expectRole(lines[4], "Lesson proposed", "white");
		expectRole(lines[4], " · from your edit", "dim");
		expectRole(lines[6], '"Put numeric limits in config/limits.ts,', "white");
		// The agents in their own colours (C12: codex blue, claude amber), bars filled to the share proven.
		expect(lines[7]).toContain(theme.bold(theme.fg(agentColour("codex"), "codex    ")));
		expect(lines[7]).toContain(theme.fg(agentColour("codex"), "██████████"));
		expectRole(lines[7], "░", "faint");
		expectRole(lines[7], "6/7", "white");
		expectRole(lines[7], "~9% of 5h", "white");
		expect(lines[8]).toContain(theme.bold(theme.fg(agentColour("claude"), "claude   ")));
		expect(lines[8]).toContain(theme.fg(agentColour("claude"), "███████"));
		expectRole(lines[8], "✗ stopped", "dim");
		expectRole(lines[9], "Both agents would see this in AGENTS.md on every", "dim");
		expectRole(lines[10], "Next hard feature here: still codex + claude, on your plans.", "dim");
		expect(lines[12]).toContain(theme.fg("dim", "╭─"));
		expectRole(lines[13], "Keep this lesson?", "white");
		expect(lines[14]).toContain(success("❯ 1. Yes"));
		expectRole(lines[15], "2. Yes, but let me reword it", "text");
	});

	test("its keys are on the status line while it asks (row 42), and 1 keeps the lesson", async () => {
		const { host } = canvasHost({ columns: 145, rows: 44 });
		let now = Date.parse(AT);
		host.now = () => now;
		const accepted: string[] = [];
		const surface = new ChatSurface();
		const merged: RepoOutcome[] = [];
		surface.attach(host, [
			learnedPart({
				ports: () => ({
					...ports(),
					outcomes: () => [...history(), ...merged],
					proposed: () => (merged.length > 0 ? [LESSON] : []),
					accept: (_dir, id) => {
						accepted.push(id);
						return { ...LESSON, state: "active" };
					},
				}),
			}),
		]);
		await new Promise((resolve) => setTimeout(resolve, 0));
		merged.push(...MERGED);
		now += 5_000;
		surface.publishBoard({ repo: "scriptonia", views: [VIEW] });
		expect(goldenRows("C12")[41]).toContain(LEARNED_KEYS);
		const status = surface
			.statusSegments("keys")
			.map((segment) => segment.render({ columns: 145, board: undefined }));
		expect(plainRows(status.map((each) => each ?? ""))).toContain(LEARNED_KEYS);
		expect(surface.dispatchKey("1", { editorFocused: true, editorEmpty: true, streaming: false })).toBe(true);
		expect(accepted).toEqual(["l-limits"]);
	});

	test("at 80 columns the lesson goes under the router and nothing is wider than the line", async () => {
		const { lines } = await card(80);
		const rows = plainRows(lines);
		for (const row of rows) expect([...row].length).toBeLessThanOrEqual(80);
		expect(rows.findIndex((row) => row.includes("Lesson proposed"))).toBeGreaterThan(
			rows.findIndex((row) => row.includes("Next hard feature")),
		);
	});
});

describe("C12 without GitHub: a local merge of a proven task", () => {
	let repo: string;
	afterEach(() => {
		if (repo) rmSync(repo, { recursive: true, force: true });
	});

	function git(...args: string[]) {
		return execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
	}

	function makeRepo() {
		repo = mkdtempSync(join(tmpdir(), "relay-c12-"));
		git("init", "-q", "-b", "main");
		git("config", "user.email", "t@example.com");
		git("config", "user.name", "t");
		writeFileSync(join(repo, "limits.ts"), "export const WINDOW = 60;\n");
		git("add", ".");
		git("commit", "-q", "-m", "start");
		git("switch", "-q", "-c", "relay/upload-limits");
		writeFileSync(join(repo, "limits.ts"), "export const LIMITS = { uploadWindowSec: 60 };\n");
		git("commit", "-q", "-am", "limits");
		git("switch", "-q", "main");
	}

	test("relay merge squashes the task's branch into main here, records the outcome, and the card follows", async () => {
		makeRepo();
		appendRepoOutcomes(repo, history());
		const view: TaskView = { ...VIEW, branch: "relay/upload-limits", state: "proven" };
		delete (view as { pullRequest?: unknown }).pullRequest;
		// The chat is open before the merge, with its learned part reading this repository.
		const { host, appended } = canvasHost({ columns: 145, rows: 44 });
		let now = Date.parse(AT);
		host.now = () => now;
		const surface = new ChatSurface();
		surface.attach(host, [
			learnedPart({ ports: () => ({ ...lessonsPorts(() => repo), repoDir: async () => repo }) }),
		]);
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(appended).toHaveLength(0);

		const printed: string[] = [];
		let sha = "";
		const verbPorts = {
			print: (text: string) => printed.push(text),
			now: () => now,
			clock: () => "",
			board: async () => ({ repo: "scriptonia", views: [view] }),
			mergeLocal: async (task: TaskView) => {
				sha = await squashMergeLocally(repo, "main", task.branch, `${task.title} (${task.name})`);
				return { base: "main", sha };
			},
			// What the real `afterMerge` writes once the merge is in (it reads the router's lines): the task's lines.
			afterMerge: async () => {
				appendRepoOutcomes(repo, MERGED);
				return ["Recorded in .relay/outcomes.jsonl · one line per agent · stays on this machine"];
			},
		} as unknown as TaskVerbPorts;
		expect(await runTaskVerb("merge", ["upload-limits"], verbPorts)).toBe(0);
		expect(printed[0]).toBe(`Merged relay/upload-limits into main on this machine (squash) · ${sha.slice(0, 7)}`);
		expect(git("show", "HEAD:limits.ts")).toContain("LIMITS");
		expect(git("rev-parse", "--abbrev-ref", "HEAD")).toBe("main");

		// The next board: the card goes into the chat.
		now += 5_000;
		surface.publishBoard({ repo: "scriptonia", views: [view] });
		expect(appended).toHaveLength(1);
		const text = plainRows(appended[0]!.render(145)).join("\n");
		expect(text).toContain("Relay learned · from upload-limits");
		expect(text).toContain("5/6 → 6/7");
	});

	test("it refuses, changing nothing, off the base branch or with uncommitted changes", async () => {
		makeRepo();
		git("switch", "-q", "relay/upload-limits");
		await expect(squashMergeLocally(repo, "main", "relay/upload-limits", "m")).rejects.toThrow(/git switch main/u);
		git("switch", "-q", "main");
		writeFileSync(join(repo, "limits.ts"), "dirty\n");
		await expect(squashMergeLocally(repo, "main", "relay/upload-limits", "m")).rejects.toThrow(/not committed/u);
		expect(git("log", "--oneline").split("\n")).toHaveLength(1);
	});
});
