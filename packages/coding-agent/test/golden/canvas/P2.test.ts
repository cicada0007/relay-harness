/**
 * P2 · Walk away (139×38). The first ^D while agents work puts this card in the chat (rows 18–32); the chat stays open.
 * Rows 12–16 (the started line, the person's message, "Queued all three") and 34–37 (composer, status line) are other
 * lanes'. Row 23's "your rule: don't move it to codex" and the projections (rows 18, 27–28) need a rule store and a
 * plan projection this lane does not have; the card draws them when given, as here.
 */

import { setMotionMode } from "@relay/tui";
import { beforeAll, describe, expect, test } from "vitest";
import type { TaskBoard } from "../../../src/cli/task-verbs.js";
import type { TaskView } from "../../../src/core/tasks/view.js";
import { WalkAwayCard } from "../../../src/modes/interactive/components/walk-away.js";
import { doneByWords, walkAwayProjection } from "../../../src/modes/interactive/components/walk-away-projection.js";
import { d28 } from "./decision-28.js";
import { CLAUDE, CODEX, ID, log, RACE_START_LINES, START, view } from "./running-fixtures.js";
import { expectGoldenRows, useRelayTheme } from "./running-golden.js";

beforeAll(() => {
	process.env.TZ = "UTC";
	useRelayTheme();
	setMotionMode("full");
});

const NOW = START + (6 * 60 + 4) * 1000;
const at = (h: number, m: number) => Date.UTC(2026, 9, 25, h, m);

function board(): TaskBoard {
	return {
		repo: "scriptonia",
		views: [
			view([
				{ ...CLAUDE, tokens: 18_400, usage5hPct: 4 },
				{ ...CODEX, tokens: 12_100, usage5hPct: 3 },
			]),
			view([], {
				id: "224",
				name: "#224",
				title: "CSV unicode",
				state: "waiting",
				waitingFor: "claude",
				resumesAt: at(21, 0),
				times: { createdAt: at(8, 0), updatedAt: at(8, 0) },
			}),
			view([], {
				id: "219",
				name: "#219",
				title: "dark mode flicker",
				state: "queued",
				times: { createdAt: at(8, 1), updatedAt: at(8, 1) },
			}),
			view([], {
				id: "230",
				name: "#230",
				title: "export timezones",
				state: "queued",
				times: { createdAt: at(8, 2), updatedAt: at(8, 2) },
			}),
		],
		logs: {
			[ID]: log([
				...RACE_START_LINES,
				{ actor: "claude", at: NOW - 5000, kind: "tool", verb: "Edit", target: "src/middleware/rateLimit.ts" },
				{ actor: "codex", at: NOW - 9000, kind: "tool", verb: "Bash", target: "pnpm test tests/api" },
			]),
		},
	};
}

describe("P2 · walk away", () => {
	test("the card is the design's rows 18–32, with decision 11's ping words", () => {
		const card = new WalkAwayCard({
			host: { board, now: () => NOW },
			projection: () => ({
				doneBy: "done by ~21:30, with one wait for a limit",
				plans: [
					{ provider: "claude", words: "5h 34% → ~78% by 21:00 · weekly stays above the 20% you kept" },
					{ provider: "codex", words: "5h 18% → ~30%" },
				],
			}),
		});
		const rows = card.render(139);
		expectGoldenRows("P2", rows, {
			at: 18,
			exceptions: [
				{
					row: 31,
					decision: 11,
					why: "bell only until phone push exists: the ping is 'here', not 'here and on your phone'",
				},
				// Decision 28 (TUI craft spec §1.6, §6): no token counts unless asked; the plan's name and share in §6's form.
				d28(21, "§1.6", "                ⠿ claude  Editing src/middleware/rateLimit.ts · Claude 4% of 5h"),
				d28(22, "§1.6", "                ⠿ codex   Running tests · ChatGPT 3% of 5h"),
				d28(32, "§6", "    relay · upload-limits done (claude) · PR ready for review"),
			],
			skipRows: [23],
		});
		expect(rows[5]).toContain("for your Claude limit to reset at 21:00");
		expect(rows[13]).toContain("One ping, here, only when a task is done");
	});

	test("the projections come from the board: plans at their reset, and when the board is done", () => {
		const at = (hours: number, minutes: number) => new Date(2026, 9, 25, hours, minutes).getTime();
		const now = at(18, 0);
		const finished = (id: string, minutes: number): TaskView =>
			({
				id,
				name: id,
				title: id,
				state: "proven",
				arms: [],
				requirements: [],
				times: {
					createdAt: at(9, 0),
					startedAt: at(10, 0),
					finishedAt: at(10, minutes),
					updatedAt: at(10, minutes),
				},
			}) as unknown as TaskView;
		const running = {
			...finished("upload-limits", 0),
			state: "running",
			times: { createdAt: at(17, 50), startedAt: at(17, 50), updatedAt: now },
			arms: [
				{ name: "claude", model: "opus-5.5", sandbox: "b", plan: { provider: "claude" }, usage5hPct: 2 },
				{ name: "codex", model: "gpt-6.1-sol", sandbox: "a", plan: { provider: "codex" }, usage5hPct: 1 },
			],
		} as unknown as TaskView;
		const waiting = {
			...finished("t224", 0),
			state: "waiting",
			waitingFor: "claude",
			resumesAt: at(21, 0),
			times: { createdAt: at(17, 0), updatedAt: now },
		} as unknown as TaskView;
		const queued = {
			...finished("t219", 0),
			state: "queued",
			times: { createdAt: at(17, 55), updatedAt: now },
		} as unknown as TaskView;
		const views = [finished("a", 20), finished("b", 30), finished("c", 40), running, waiting, queued];
		const projection = walkAwayProjection(
			{
				repo: "scriptonia",
				views,
				planUsage: [
					{ provider: "claude", fiveHourPct: 34, weekPct: 40, resetsAt: at(21, 0) },
					{ provider: "codex", fiveHourPct: 18, weekPct: 30, resetsAt: at(20, 0) },
				],
			},
			now,
		);
		// Typical task 30m: upload-limits has 20m left, #219 after it, #224 from claude's reset at 21:00.
		expect(projection?.doneBy).toBe("done by ~21:30, with one wait for a limit");
		// claude: 2% in 10 minutes, 180 minutes to its reset; codex: 1% in 10, 120 to its reset.
		expect(projection?.plans).toEqual([
			{ provider: "claude", words: "5h 34% → ~70% by 21:00 · weekly stays above the 20% you kept" },
			{ provider: "codex", words: "5h 18% → ~30%" },
		]);
		// The week could rise as far as the window (40% + 36%): still under the 80% Relay lets it reach. At 52% it would not.
		// Too few finished tasks here: no guess at when it is done.
		expect(doneByWords([running, queued], now)).toBeUndefined();
	});
});
