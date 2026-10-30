/**
 * RT01 · `relay plans` (Free), against the canvas at its own size (139 columns): the sheet filled with the design's
 * sample (Free, 9 of 15 cloud minutes, the canvas's comparison rows) renders the design's rows and colours exactly.
 * What fills the rows at runtime is the plans as relayevals.com defines them; `test/plan-verbs.test.ts` holds that.
 */

import { describe, expect, it } from "vitest";
import { type Line, run, themePaint } from "../../../src/cli/plan-screens/paint.js";
import { type PlansSheet, plansScreen } from "../../../src/cli/plan-screens/plans-sheet.js";
import { initTheme, theme } from "../../../src/modes/interactive/theme/theme.js";
import { expectCanvas } from "./plan-screens-helpers.js";

const t = (text: string): Line => [run("text", text)];
const yes = (rest: string): Line => [run("green", "✓"), ...(rest ? [run("text", ` ${rest}`)] : [])];
const no: Line = [run("dim", "—")];

/** The design's own sample: Free, this month, the canvas's comparison. */
const RT01_SHEET: PlansSheet = {
	plan: "Free",
	about: ["this month so far", "resets Nov 1"],
	notes: [],
	rows: [
		{ label: "tasks at once", value: t("1 at a time") },
		{ label: "agents per task", value: t("2") },
		{
			label: "cloud",
			value: [
				run("dim", "████████"),
				run("faint", "░░░░░░"),
				run("text", " 9 of 15 min used"),
				run("text", "   "),
				run("dim", "6 min left · after that, tasks run on this laptop"),
			],
		},
	],
	plans: [
		{ label: "Free", you: true },
		{ label: "Pro", you: false },
		{ label: "Team", you: false },
		{ label: "Enterprise", you: false },
	],
	table: [
		{ label: "tasks at once", cells: [t("1"), t("up to 6"), t("up to 6 per seat"), t("custom")] },
		{ label: "agents per task", cells: [t("2"), t("up to 4"), t("up to 4"), t("custom")] },
		{ label: "cloud time", cells: [t("15 min/mo"), t("10 h/mo"), t("20 h/seat/mo, pooled"), t("your own runners")] },
		{ label: "phone pings", cells: [no, yes("answer from phone"), yes("+ team inbox"), yes("")] },
		{
			label: "GitHub app + CI proof",
			cells: [no, yes("L2 · @relay on issues"), yes("+ L3 approvals"), yes("+ custom proof gates")],
		},
		{ label: "team rules", cells: [no, no, yes("enforced · Slack"), yes("+ SSO/SCIM · audit")] },
		{
			label: "price (yearly · monthly)",
			cells: [
				[run("white", "$0")],
				[run("white", "$12 · $15")],
				[run("white", "$20 · $25"), run("text", " per seat")],
				t("custom"),
			],
		},
	],
	everyPlan: ["sandboxes", "Relay runs the proof", "0 tests changed check", "honest stops", "never buys usage"],
	choices: [
		{ label: "Upgrade", detail: "same as relay upgrade · checkout opens in your browser" },
		{ label: "Stay on Free" },
	],
	footer: [],
	where: ["scriptonia", "main"],
	usage: ["claude 5h 34% · wk 52%", "codex 5h 18% · wk 30%", "cloud 6m"],
};

describe("RT01 · relay plans (Free), as drawn", () => {
	it("renders the canvas's rows and colours at 139 columns", () => {
		// Row 14 is the shell's own prompt; relay prints from the blank row under it to the status line.
		expectCanvas("RT01", plansScreen(RT01_SHEET, 139), 15, [
			{
				row: 37,
				decision: "drawn 10 columns past the window's edge · decision 13, the T-pages status line",
				pastTheEdge: 139,
				tForm: true,
			},
		]);
	});

	it("draws each role in its theme token", () => {
		initTheme("relay");
		const paint = themePaint(theme);
		expect(paint("green", "✓")).toBe(theme.fg("success", "✓"));
		expect(paint("dim", "—")).toBe(theme.fg("muted", "—"));
		expect(paint("faint", "░")).toBe(theme.fg("borderMuted", "░"));
		expect(paint("amber", "▲")).toBe(theme.fg("warning", "▲"));
		expect(paint("red", "✗")).toBe(theme.fg("error", "✗"));
		expect(paint("white", "Free")).toBe(theme.bold("Free"));
		expect(paint("text", "1 at a time")).toBe("1 at a time");
	});
});
