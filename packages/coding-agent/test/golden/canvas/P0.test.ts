/**
 * P0 · Set up once (`relay init`), against the canvas: the design's own sample data at 139×38, row for row and
 * colour by role, and the keys its foot names.
 *
 * Known exceptions, each with the founder's decision:
 * - decision 11 (bell only, until phone exists): "→ bell + desktop + phone" is "→ bell + desktop".
 * - decision 13 (the T pages' status line everywhere): the foot row reads "scriptonia main · enter save · esc cancel".
 * - the canvas draws the foot row 7 columns wider than its 139-column window (notes.txt: "some drawn rows are 7
 *   columns wider than the stated width"): in 139 columns its gap is 7 narrower; its words and order are checked.
 */

import chalk from "chalk";
import { beforeAll, describe, expect, it } from "vitest";
import { type InitScreenData, initScreenKey, notifyWays, renderInitScreen } from "../../../src/cli/init-screen.js";
import { initTheme } from "../../../src/modes/interactive/theme/theme.js";
import { block, designRows, goldenBlock, plain, roleMismatches } from "./canvas-golden.js";

const P0_DATA: InitScreenData = {
	repoName: "scriptonia",
	branch: "main",
	agents: [
		{ name: "claude", installed: true, signedIn: true, plan: "Claude Max" },
		{ name: "codex", installed: true, signedIn: true, plan: "ChatGPT Pro" },
	],
	proof: { commands: ["pnpm test", "pnpm lint", "pnpm typecheck"], source: "package.json" },
	rules: { agentsMd: true, claudeMd: "missing" },
	notify: { bell: true, desktop: true },
	motion: "full",
	usage: [
		{ provider: "claude", fiveHourPct: 34, weekPct: 52 },
		{ provider: "codex", fiveHourPct: 18, weekPct: 30 },
	],
};

beforeAll(() => {
	chalk.level = 3;
	initTheme("relay");
});

/** Decision 11: the phone part of "Tell me" appears once phone push is built. */
const DECISION_11 = (row: string) => row.replace("→ bell + desktop + phone", "→ bell + desktop");
/** Decision 28 (TUI craft spec §6): the plan's rule and the weekly reserve in their one wording. */
const DECISION_28 = (row: string) =>
	row
		.replace("a task may use up to 25% of a 5-hour window, then it pauses", "a task pauses at 25% of a 5-hour window")
		.replace("keep 20% of each weekly limit for your own work", "Relay keeps 20% of each week for you")
		.replace(/\s+$/u, "");
/** Decision 13: the status line in the T pages' form, "scriptonia main · …" (the repository bright). */
const DECISION_13 = (row: string) => row.replace("scriptonia · main · ", "scriptonia main · ");
const collapse = (row: string) => row.replace(/ {2,}/g, "  ");

describe("P0 · set up once (canvas)", () => {
	const screen = () => ["~/code/scriptonia $ relay init", ...renderInitScreen(P0_DATA, 0, 139)];

	it("draws the design's rows exactly at 139×38", () => {
		const actual = block(screen());
		const design = goldenBlock("P0").map(DECISION_11).map(DECISION_28);
		expect(actual.slice(0, -1)).toEqual(design.slice(0, -1));
		// The foot row: the canvas draws it 7 columns past its window; same words, same order, right part at the edge.
		expect(collapse(actual.at(-1) ?? "")).toBe(collapse(DECISION_13(design.at(-1) ?? "")));
		expect(actual.at(-1)?.length).toBe(139);
	});

	it("colours every run in its role", () => {
		const rendered = screen();
		const first = rendered.findIndex((row) => plain(row).trim() !== "");
		// Row 0 is the shell's prompt; the foot row's right part sits 7 columns left of where the canvas overflows it.
		const rows = designRows("P0");
		expect(roleMismatches(rows, rendered.slice(first), { skipRows: [0, rows.at(-1)?.row ?? -1] })).toEqual([]);
	});

	it("says bell and desktop, never a phone that isn't built (decision 11)", () => {
		expect(notifyWays({ bell: true, desktop: true })).toBe("→ bell + desktop");
		expect(notifyWays({ bell: true, desktop: false })).toBe("→ bell");
	});

	it("keeps the Rules row honest about CLAUDE.md", () => {
		const own = renderInitScreen({ ...P0_DATA, rules: { agentsMd: true, claudeMd: "own" } }, 0, 139).map(plain);
		expect(own.find((row) => row.includes("AGENTS.md"))).toBe("  Rules     AGENTS.md   one file for both agents");
		const none = renderInitScreen({ ...P0_DATA, rules: { agentsMd: false } }, 0, 139).map(plain);
		expect(none.some((row) => row.includes("Rules"))).toBe(false);
	});

	it("fits 80 columns", () => {
		for (const row of renderInitScreen(P0_DATA, 0, 80)) expect(plain(row).length).toBeLessThanOrEqual(80);
		// Wrapped under the label column, never cut with an ellipsis.
		for (const row of renderInitScreen(P0_DATA, 0, 80)) expect(plain(row)).not.toContain("…");
	});
});

describe("P0 keys", () => {
	it("enter saves, 2 changes something, esc cancels, ↑↓ move", () => {
		expect(initScreenKey(0, "\r").choice).toBe("save");
		expect(initScreenKey(0, "2")).toEqual({ selected: 1, choice: "change" });
		expect(initScreenKey(0, "\u001b").choice).toBe("cancel");
		expect(initScreenKey(0, "\u001b[B")).toEqual({ selected: 1 });
		expect(initScreenKey(1, "\r").choice).toBe("change");
	});
});
