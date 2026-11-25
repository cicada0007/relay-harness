/**
 * C03 · A task, understood (140×44; the canvas draws its rows 145 wide, so they are rendered at 145). Rows 9–37: the
 * person's message, the card and the numbered question. Rows 38–40 (the prompt box) and 42 (the status line) are the
 * prompt's and the status line's, held to the canvas by their own tests; row 7 is C02's answer line (C02.test.ts).
 */

import { beforeAll, describe, expect, test } from "vitest";
import { cardView, requestRow } from "../../../src/modes/interactive/components/task-card-views.js";
import { initTheme } from "../../../src/modes/interactive/theme/theme.js";
import {
	drawnWidth,
	golden,
	goldenRows,
	plainRows,
	type RowException,
	roleDiffs,
	rowDiffs,
	withExceptions,
} from "./task-in/golden.js";
import { uploadLimits } from "./task-in/samples.js";

beforeAll(() => {
	initTheme("relay");
});

describe("C03 · A task, understood", () => {
	const g = golden("C03");
	const width = drawnWidth(g, 9, 37);
	const render = () => {
		const draft = uploadLimits();
		return [requestRow(draft.request, width), "", ...cardView(draft, width, 0)];
	};

	// D-116 (17 Nov 2026): one attempt first; the two agents race only with meta.race.
	const exceptions: RowException[] = [
		{
			row: 29,
			instead: `│             one agent first, the other only if it fails Relay's checks · no extra usage, no weaker model without asking${" ".repeat(23)}│`,
			decision: "D-116",
		},
		// Decision 28 (TUI craft spec §6, §2.3, 25 Nov 2026): the pause rule and the weekly reserve in §6's words, the plan
		// shares in the short form, and no internal words (proof, sandbox, parks a question, proven).
		{
			row: 23,
			instead:
				"│ checks      Relay runs pnpm test · lint · typecheck on the final commit · not the agent · in a clean copy                                     │",
			decision: "decision 28",
		},
		{
			row: 24,
			instead:
				"│ where       one copy of main per agent · own port and env · no internet, no ~ or .env · tests pass on main                                    │",
			decision: "decision 28",
		},
		{
			row: 25,
			instead:
				"│ scope       edit code and tests · never: add packages, push to main · anything else → it asks you                                             │",
			decision: "decision 28",
		},
		{
			row: 26,
			instead:
				"│ route        codex  gpt-6.1-sol    ~10% of 5h   5 of 6 passed on features here · your ChatGPT plan                                            │",
			decision: "decision 28",
		},
		{
			row: 28,
			instead:
				"│ budget      A task pauses at 25% of a 5-hour window · keeps 20% of each week for you                                                          │",
			decision: "decision 28",
		},
		{
			row: 33,
			instead:
				"│ ❯ 1. Yes, start both                         ~9 min · Claude ~15% · ChatGPT ~10% of 5h                                                        │",
			decision: "decision 28",
		},
	];

	test("rows 9–37 are the canvas's, word for word", () => {
		expect(rowDiffs(plainRows(render()), withExceptions(goldenRows(g, 9, 37), 9, exceptions), 9)).toEqual([]);
	});

	test("every coloured run has its role's colour", () => {
		expect(roleDiffs(g, 9, 37, render(), exceptions)).toEqual([]);
	});

	test("with meta.race on, the canvas's words in the craft spec's: the first agent to pass stops the other", () => {
		const raced = [
			requestRow(uploadLimits().request, width),
			"",
			...cardView({ ...uploadLimits(), race: true }, width, 0),
		];
		const racedRows = exceptions.filter((each) => each.decision === "decision 28");
		racedRows.push({
			row: 29,
			instead: `│             the first agent to pass stops the other · no extra usage, no weaker model without asking${" ".repeat(42)}│`,
			decision: "decision 28",
		});
		expect(rowDiffs(plainRows(raced), withExceptions(goldenRows(g, 9, 37), 9, racedRows), 9)).toEqual([]);
	});
});
