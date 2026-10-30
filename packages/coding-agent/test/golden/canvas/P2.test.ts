/**
 * P2 · Walk away (139×38). The first ^D while agents work puts this card in the chat (rows 18–32); the chat stays open.
 * Rows 12–16 (the started line, the person's message, "Queued all three") and 34–37 (composer, status line) are other
 * lanes'. Row 23's "your rule: don't move it to codex" and the projections (rows 18, 27–28) need a rule store and a
 * plan projection this lane does not have; the card draws them when given, as here.
 */

import { setMotionMode } from "@relay/tui";
import { beforeAll, describe, expect, test } from "vitest";
import type { TaskBoard } from "../../../src/cli/task-verbs.js";
import { WalkAwayCard } from "../../../src/modes/interactive/components/walk-away.js";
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
			],
			skipRows: [23],
		});
		expect(rows[5]).toContain("for your Claude limit to reset at 21:00");
		expect(rows[13]).toContain("One ping, here, only when a task is proven");
	});
});
