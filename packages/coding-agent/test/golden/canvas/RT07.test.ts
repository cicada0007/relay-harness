/**
 * RT07 · `relay team` (admin), against the canvas at 139 columns, with the design's sample: scriptonia's eight people,
 * its pool, policy floor, approvers and Slack, and the admin's menu. What fills the sheet at runtime is the plan answer,
 * the team policy and the roster relayevals.com answers (`team-roster.ts`); `test/plan-verbs.test.ts` holds that.
 */

import { describe, it } from "vitest";
import { run } from "../../../src/cli/plan-screens/paint.js";
import { type TeamSheet, teamScreen } from "../../../src/cli/plan-screens/team-sheet.js";
import { expectCanvas } from "./plan-screens-helpers.js";

const H = 60;

const RT07_SHEET: TeamSheet = {
	header: "relay 0.7 · org scriptonia · Team · you are @maya, admin · claude ✓ Claude Max · codex ✓ ChatGPT Pro",
	title: { name: "scriptonia", about: ["Team", "October"] },
	rows: [
		{
			label: "Seats",
			value: [run("white", "8 active of 10"), run("text", " · billed for active seats only · $20/seat yearly")],
		},
		{
			label: "Cloud pool",
			value: [
				run("white", "160h this month"),
				run("text", " · 92h used · resets Nov 1"),
				run("text", "   "),
				run("white", "████████████"),
				run("dim", "░░░░░░░░"),
				run("text", " 58%"),
				run("text", "   "),
				run("dim", "20h per active seat, pooled"),
			],
		},
	],
	people: [
		{ who: "@maya", proven: 24, used: 14 * H, cap: 30 * H, usage: "claude wk 40% · codex wk 22%" },
		{
			who: "@arjun",
			proven: 41,
			used: 32 * H,
			cap: 40 * H,
			usage: "claude wk 66% · codex wk 38%",
			alert: "▲ alert sent to you and #relay · 10:14",
		},
		{ who: "@priya", proven: 33, used: 18 * H, cap: 30 * H, usage: "claude wk 58%" },
		{ who: "@devon", proven: 19, used: 11 * H, cap: 20 * H, usage: "codex wk 47%" },
		{ who: "@lena", proven: 15, used: 9 * H, cap: 20 * H, usage: "claude wk 35% · codex wk 12%" },
		{ who: "@tomas", proven: 9, used: 5 * H, cap: 20 * H, usage: "claude wk 21%" },
		{ who: "@kai", proven: 6, used: 3 * H, cap: 20 * H, usage: "codex wk 18%" },
		{ who: "@sam", proven: 2, used: 0, cap: 20 * H, usage: "claude wk 4%", note: "joined Oct 22" },
	],
	after: [
		{
			label: "Policy floor",
			value: [
				run("text", "never: push to main · add packages · read .env · internet"),
				run("text", "   "),
				run("dim", "members can't loosen these"),
			],
		},
		{
			label: "Approvers",
			value: [
				run("text", "payments/** needs @maya"),
				run("text", "   "),
				run("dim", "Relay routes the PR to you before it can merge"),
			],
		},
		{
			label: "Slack",
			value: [
				run("text", "#relay"),
				run("text", "   "),
				run("dim", "proven, stopped, questions, requests to you, 80% cloud alerts"),
			],
		},
	],
	choices: [
		{
			label: "Change cloud caps",
			detail: "@arjun is at 80% of his · raise it, or leave it and he moves work to his laptop",
		},
		{ label: "Edit policy", detail: "applies to every member from their next task" },
		{ label: "Invite someone", detail: "2 seats open · billed only once they're active" },
	],
	footer: [],
	where: ["scriptonia", "main"],
	usage: ["claude 5h 12% · wk 40%", "codex 5h 4% · wk 22%", "cloud 16h · pool 68h"],
};

describe("RT07 · relay team (admin), as drawn", () => {
	it("renders the canvas's rows and colours at 139 columns", () => {
		// Row 9 is the shell's prompt.
		expectCanvas("RT07", teamScreen(RT07_SHEET, 139), 10, [
			{
				row: 37,
				decision: "drawn 11 columns past the window's edge · decision 13, the T-pages status line",
				pastTheEdge: 139,
				tForm: true,
			},
		]);
	});
});
