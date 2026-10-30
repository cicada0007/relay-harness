/**
 * RT03 · `relay upgrade` → Pro is on, against the canvas at 139 columns, with the design's sample (the picker's
 * details, the checkout code, 48 seconds, and the canvas's limits diff). The picker's labels are Relay's real prices.
 *
 * Rows 31–37 are not `relay upgrade`'s: "#219 starts now" and its running rows need a second task to run beside the
 * first in one repository, which no plan allows today (every queue works one task at a time; see the PR), and the
 * composer and status line under them are the chat's (lane "home").
 */

import { describe, it } from "vitest";
import type { Line } from "../../../src/cli/plan-screens/paint.js";
import {
	checkoutLines,
	pickerLines,
	planOnScreen,
	upgradePicker,
	waitingLine,
} from "../../../src/cli/plan-screens/upgrade-sheet.js";
import { expectCanvas } from "./plan-screens-helpers.js";

describe("RT03 · relay upgrade → Pro is on, as drawn", () => {
	it("renders the picker, checkout, the wait and the diff at 139 columns", () => {
		const { choices } = upgradePicker();
		// The design's own detail words; the labels and prices are Relay's.
		const drawn = choices.map((choice, index) =>
			index === 0
				? { ...choice, detail: "6 tasks at once · 4 agents · 10 h cloud · phone · GitHub app" }
				: index === 2
					? { ...choice, detail: "shared rules · pooled cloud · Slack" }
					: choice,
		);
		const lines: Line[] = [
			[],
			...pickerLines(drawn, 0, 139, { chosen: 0 }),
			[],
			...checkoutLines("relay.dev/checkout/[code]", 139),
			waitingLine("⠼", 48),
			[],
			...planOnScreen(
				{ plan: "Pro", about: ["$144 billed yearly", "manage it in relay plans"] },
				[
					{ label: "tasks at once", value: "1 → 6" },
					{ label: "agents per task", value: "2 → 4" },
					{ label: "cloud this month", value: "10 h", note: "10h 0m left · resets Nov 1" },
					{ label: "phone pings", value: "on", note: "relay phone to pair" },
					{
						label: "GitHub app",
						value: "ready",
						note: "relay github to install · proof as a PR check · @relay on issues",
					},
				],
				139,
			),
		];
		// Row 10 is the shell's prompt.
		expectCanvas("RT03", lines, 11);
	});
});
