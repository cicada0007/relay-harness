/**
 * T16 · /lessons, against the design's own rows (match the canvas, 30 Oct 2026). The block is rendered at 137 columns
 * with the canvas's lessons, their sources said by `lessonSourceWords` from real lesson records, and compared with
 * golden rows 1–17 (the block in the chat), 38 (the question, in the prompt's place) and the status line's words on
 * row 40. Rows 37 and 39 are the prompt's rules and the rest of row 40 the status line (lane "home").
 */

import { beforeAll, describe, expect, test } from "vitest";
import type { TaskLessons } from "../../../src/cli/task-verbs.js";
import { lessonSourceWords, type RepoLesson } from "../../../src/core/meta/lessons/index.js";
import { ChatSurface } from "../../../src/modes/interactive/components/chat-surface.js";
import { countWords, LessonsBlock } from "../../../src/modes/interactive/components/lessons-overlay.js";
import type { OverlayPorts } from "../../../src/modes/interactive/components/overlay-ports.js";
import { initTheme, theme } from "../../../src/modes/interactive/theme/theme.js";
import { canvasHost, expectRole, goldenRange, goldenRows, plainRows } from "./canvas-kit.js";

const noon = (month: number, day: number) => new Date(Date.UTC(2026, month - 1, day, 12)).toISOString();

/** The canvas's five lessons as the lessons store keeps them. */
const RECORDS: RepoLesson[] = [
	{
		id: "l-limits",
		text: "Put numeric limits in config/limits.ts, not inline.",
		state: "proposed",
		proposedAt: noon(10, 25),
		source: {
			kind: "edit",
			taskId: "upload-limits",
			pr: 231,
			detail: "src/middleware/rateLimit.ts:16 · 60 → LIMITS.uploadWindowSec",
		},
	},
	{
		id: "l-redis",
		text: "Use the Redis client from lib/redis. Never create a client per request.",
		state: "proposed",
		proposedAt: noon(10, 25),
		source: { kind: "revert", pr: 226, detail: 'reverted 40 minutes after merge · "connection storm"' },
	},
	{
		id: "l-tests",
		text: "Tests live next to the route: tests/api/<route>.test.ts.",
		state: "active",
		proposedAt: noon(10, 11),
		acceptedAt: noon(10, 12),
		source: { kind: "edit", pr: 201 },
	},
	{
		id: "l-zod",
		text: "Prefer zod for request validation; don't hand-roll checks.",
		state: "active",
		proposedAt: noon(10, 2),
		acceptedAt: noon(10, 3),
		source: { kind: "steer" },
	},
	{
		id: "l-exports",
		text: "No default exports in src/.",
		state: "active",
		proposedAt: noon(10, 1),
		acceptedAt: noon(10, 1),
		source: { kind: "hand", file: "CLAUDE.md" },
	},
];

/** As `relay lessons`' port gives them while lessons for arms are on (`task-ports.ts`). */
function listed(): TaskLessons {
	const row = (lesson: RepoLesson) => ({
		id: `repo:${lesson.id}`,
		text: `"${lesson.text}"`,
		source: lessonSourceWords(lesson),
	});
	return {
		proposed: RECORDS.filter((lesson) => lesson.state === "proposed").map(row),
		active: RECORDS.filter((lesson) => lesson.state === "active").map(row),
		here: { repo: "scriptonia" },
	};
}

function ports(accepted: string[] = []): OverlayPorts {
	return {
		clock: () => "",
		board: () => undefined,
		refreshBoard: async () => undefined,
		logLines: async () => [],
		diff: async () => undefined,
		lessons: async () => listed(),
		acceptLesson: async (id) => {
			accepted.push(id);
			return "ok";
		},
		removeLesson: async () => "ok",
		canReword: true,
		send: async () => ({ route: "follow-up", said: "" }),
		configPath: () => "/repo/.relay/config.toml",
		readConfig: async () => undefined,
		writeConfig: async () => {},
	};
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeAll(() => {
	initTheme("relay");
});

describe("T16 · /lessons as drawn", () => {
	async function shown() {
		const { host } = canvasHost({ columns: 137, rows: 40 });
		const surface = new ChatSurface();
		surface.attach(host, []);
		const block = new LessonsBlock(host, ports(), surface).start();
		await flush();
		return { block, surface, lines: block.render(137) };
	}

	test("rows 1–17 are the design's; the question is row 38; the status line says row 40's counts", async () => {
		const { surface, lines } = await shown();
		const rows = plainRows(lines);
		const golden = goldenRange("T16", 1, 17);
		// Known canvas inconsistency, not a decision: row 15 draws "imported from CLAUDE.md" two columns right of rows
		// 13–14's "accepted …" column (75 against 73). One column is used for all three.
		golden[14] = golden[14]!.replace("    imported from", "  imported from");
		expect(rows.slice(0, 17)).toEqual(golden);
		expect(rows[18]).toBe(goldenRows("T16")[37]);
		const status = surface
			.statusSegments("left")
			.map((segment) => segment.render({ columns: 137, board: undefined }));
		expect(plainRows(status.map((each) => each ?? ""))).toContain(countWords(listed()));
		expect(goldenRows("T16")[39]).toContain(`0 need you · ${countWords(listed())}`);
	});

	test("each run is drawn in the theme token for its role", async () => {
		const { lines } = await shown();
		expectRole(lines[0], "› /lessons", "white");
		expectRole(lines[2], "Proposed", "white");
		expectRole(lines[2], "from what happened to Relay's pull requests · nothing applies until you accept", "dim");
		// Row 5: the chosen proposal sits on the selected tint, all of it.
		expect(lines[4]!.startsWith(theme.bg("selectedBg", "\u0000").split("\u0000")[0]!)).toBe(true);
		expectRole(
			lines[5],
			"from your edit to PR #231 · src/middleware/rateLimit.ts:16 · 60 → LIMITS.uploadWindowSec",
			"dim",
		);
		expectRole(lines[7], '  2  "Use the Redis client from lib/redis. Never create a client per request."', "text");
		expectRole(lines[10], "Active", "white");
		expectRole(lines[12], "accepted 12 Oct", "dim");
		expectRole(lines[14], "imported from CLAUDE.md", "dim");
		expectRole(
			lines[16],
			"Lessons are one sentence each. If one needs a paragraph, it belongs in the repo's docs.",
			"dim",
		);
		const question = lines[18];
		expectRole(question, "? Accept lesson 1?", "white");
		for (const [key, verb] of [
			["Y", "accept"],
			["n", "reject"],
			["e", "edit the wording"],
			["a", "accept both"],
			["x", "remove an active one"],
			["esc", "later"],
		]) {
			expectRole(question, key!, "white");
			expectRole(question, verb!, "dim");
		}
	});

	test("the keys do what the question says: Y accepts the chosen one, a accepts both, esc leaves them", async () => {
		const accepted: string[] = [];
		const { host } = canvasHost({ columns: 137, rows: 40 });
		const surface = new ChatSurface();
		surface.attach(host, []);
		const block = new LessonsBlock(host, ports(accepted), surface).start();
		await flush();
		const EMPTY = { editorFocused: true, editorEmpty: true, streaming: false };
		expect(surface.dispatchKey("Y", EMPTY)).toBe(true);
		await flush();
		expect(accepted).toEqual(["repo:l-limits"]);
		expect(surface.dispatchKey("a", EMPTY)).toBe(true);
		await flush();
		expect(accepted).toEqual(["repo:l-limits", "repo:l-limits", "repo:l-redis"]);
		// Typing in the prompt is the prompt's.
		expect(surface.dispatchKey("Y", { ...EMPTY, editorEmpty: false })).toBe(false);
		expect(surface.dispatchKey("\x1b", EMPTY)).toBe(true);
		expect(block.isOpen()).toBe(false);
		expect(surface.dispatchKey("Y", EMPTY)).toBe(false);
		expect(
			surface.statusSegments("left").map((segment) => segment.render({ columns: 137, board: undefined })),
		).toEqual([]);
	});
});
