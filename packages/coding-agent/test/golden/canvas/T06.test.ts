/**
 * T06 · Understood, and the one question (137×40). Rows 0–22: the request, "Understood in 6s · …" and the fields;
 * row 37: the one question in the input slot. Rows 36, 38 (the input's rules) and 39 (the status line) are the
 * prompt's and the status line's.
 */

import type { Component } from "@relay/tui";
import { beforeAll, describe, expect, test } from "vitest";
import { TaskCard } from "../../../src/modes/interactive/components/task-card.js";
import { fieldsQuestion, fieldsView } from "../../../src/modes/interactive/components/task-card-views.js";
import { initTheme } from "../../../src/modes/interactive/theme/theme.js";
import { canvasHost } from "./canvas-kit.js";
import {
	golden,
	goldenRows,
	plainRows,
	type RowException,
	roleDiffs,
	rowDiffs,
	withExceptions,
} from "./task-in/golden.js";
import { uploadLimitsT06 } from "./task-in/samples.js";

// 20 Nov 2026: n means no (nothing starts, nothing is sent); sending the words to the chat is c, said on the card.
const question37: RowException[] = [
	{
		row: 37,
		instead:
			"? Start 2 agents with these requirements?   Y yes   n no   c send as chat   e edit requirements   r change route   q queue it",
		decision: "n cancels",
	},
];

beforeAll(() => {
	initTheme("relay");
});

describe("T06 · Understood, and the one question", () => {
	const g = golden("T06");
	const width = g.size.cols;
	const fields = () => fieldsView(uploadLimitsT06(), width, { question: false });
	const question = () => [fieldsQuestion(uploadLimitsT06(), width)];

	// D-116 (17 Nov 2026): one attempt first; the two agents race only with meta.race.
	const exceptions: RowException[] = [
		{
			row: 20,
			instead: "                a task pauses at 25% of a 5-hour window · the second only if the first fails",
			decision: "D-116",
		},
		// Decision 28 (TUI craft spec §6, §2.3, 25 Nov 2026): the plan share and the pause rule in §6's words, and no
		// internal words (snapshot, parked, proven).
		{
			row: 2,
			instead:
				"Understood in 6s · Read src/api/upload.ts, src/lib/redis.ts +3 · Claude under 1% of 5h · ctrl+o full transcript",
			decision: "decision 28",
		},
		{
			row: 17,
			instead: "  Setup         ready · tests pass on main · cached",
			decision: "decision 28",
		},
		{
			row: 18,
			instead:
				"  Route         codex          gpt-6.1-sol    ~10% of 5h   ChatGPT Pro · 5 of 6 passed on features here",
			decision: "decision 28",
		},
		{
			row: 22,
			instead: "                anything else becomes a question for you; it won't stop and wait mid-run",
			decision: "decision 28",
		},
	];

	test("rows 0–22 and the question (row 37) are the canvas's, word for word", () => {
		expect(rowDiffs(plainRows(fields()), withExceptions(goldenRows(g, 0, 22), 0, exceptions), 0)).toEqual([]);
		expect(rowDiffs(plainRows(question()), withExceptions(goldenRows(g, 37, 37), 37, question37), 37)).toEqual([]);
	});

	test("every coloured run has its role's colour", () => {
		expect(roleDiffs(g, 0, 22, fields(), exceptions)).toEqual([]);
		expect(roleDiffs(g, 37, 37, question(), question37)).toEqual([]);
	});

	test("ctrl+o's full transcript names every file read", () => {
		const full = plainRows(fieldsView(uploadLimitsT06(), 200, { question: false, fullRead: true }))[2];
		expect(full).toContain(
			"Read src/api/upload.ts, src/lib/redis.ts, src/lib/share.ts, src/middleware.ts, package.json",
		);
	});
});

describe("T06, T07 · the question and the editing keys stand in the prompt's place (rows 36–38)", () => {
	const g = golden("T06");
	const g7 = golden("T07");

	async function opened() {
		const { host } = canvasHost({ columns: g.size.cols, rows: g.size.rows });
		let inPrompt: (Component & { handleInput?(data: string): void }) | undefined;
		const chat = {
			...host,
			replacePrompt: (component: Component | undefined) => {
				inPrompt = component;
			},
			promptReplacement: () => inPrompt,
		};
		const card = new TaskCard(chat, uploadLimitsT06().request, {
			understand: async () => uploadLimitsT06(),
			start: { add: async () => ({ taskId: "t1", name: "upload-limits" }), run: async () => "started" },
			sendToChat: () => {},
		});
		await card.open();
		const lines = card.render(g.size.cols);
		await Promise.resolve();
		return { card, lines, prompt: () => inPrompt };
	}

	test("the question is in the prompt's place between two rules, and not in the card", async () => {
		const { card, prompt } = await opened();
		expect(prompt()).toBeDefined();
		const rows = plainRows(prompt()!.render(g.size.cols));
		expect(rows[1]).toBe(question37[0]?.instead);
		expect(rows[0]).toMatch(/^─+$/u);
		expect(plainRows(card.render(g.size.cols)).join("\n")).not.toContain("? Start 2 agents");
	});

	test("its keys are the card's: e edits, and the keys of T07 take the place; esc gives the prompt back", async () => {
		const { card, prompt } = await opened();
		prompt()!.handleInput!("e");
		expect(card.state()).toBe("editing");
		expect(plainRows(prompt()!.render(g7.size.cols))[1]).toBe(goldenRows(g7, 37, 37)[0]);
		prompt()!.handleInput!("\x1b");
		expect(card.state()).toBe("gate");
		prompt()!.handleInput!("\x1b");
		expect(prompt()).toBeUndefined();
	});
});
