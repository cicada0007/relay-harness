/** O04 against the canvas: first run's own rows with the design's sample data at 139 wide, row for row and by colour. */

import chalk from "chalk";
import { beforeAll, describe, expect, it } from "vitest";
import { deviceCodeRows, waitingRows } from "../../../src/modes/interactive/onboarding-canvas.js";
import { setRelayWelcome } from "../../../src/modes/interactive/relay-welcome.js";
import { initTheme } from "../../../src/modes/interactive/theme/theme.js";
import { goldenBlock } from "./canvas-golden.js";
import { expectScreen, noSkip } from "./first-run-golden.js";
import { o04 } from "./first-run-screens.js";

beforeAll(() => {
	chalk.level = 3;
	initTheme("relay");
});

describe("O04", () => {
	it("draws the design's rows and colours", () => {
		expectScreen("O04", o04(), {
			// Decision 9: signing in is required: no s key, and no "Use without an account" row.
			exceptions: [
				// 12 Nov 2026 ("make it tasteful") and 25 Nov 2026 (the TUI craft spec): the welcome's last line, in plain
				// words, and no "You can walk away".
				{ row: 0, instead: null, decision: 27 },
				{ row: 1, instead: "  checks the work with your tests, and opens a PR.", decision: 28 },
				{ row: 2, instead: null, decision: 28 },
				// 25 Nov 2026 (the TUI craft spec §3.2): one code line, no box, no "one click".
				{ row: 11, instead: "  Your browser is open at relayevals.com/activate.", decision: 28 },
				{ row: 12, instead: "  Approve the code   KQ7M-4D2P", decision: 28 },
				{ row: 13, instead: null, decision: 28 },
				{ row: 14, instead: null, decision: 28 },
				{ row: 15, instead: null, decision: 28 },
				{ row: 16, instead: null, decision: 28 },
				{ row: 17, instead: null, decision: 28 },
				{ row: 19, instead: null, decision: 9 },
				{ row: 20, instead: null, decision: 9 },
				// "● Waiting for you…" with its keys said once, and how long the code works on a quiet line under it.
				{
					row: 21,
					instead: "  ● Waiting for you…   c copy link · enter open again · esc cancel",
					decision: 28,
				},
				{ row: 22, instead: "  The code works for 14 more minutes, on this computer or any other.", decision: 28 },
				{ row: 30, instead: noSkip(goldenBlock("O04")[30]), decision: 9 },
			],
		});
	});
});

describe("O04 whether or not Relay's models have answered (25 Nov 2026)", () => {
	it("is the same screen: the welcome never swaps under the reader", () => {
		setRelayWelcome(true);
		try {
			expectScreen("O04", o04(), {
				exceptions: [
					// 12 Nov 2026 ("make it tasteful") and 25 Nov 2026 (the TUI craft spec): the welcome's last line, in plain
					// words, and no "You can walk away".
					{ row: 0, instead: null, decision: 27 },
					{ row: 1, instead: "  checks the work with your tests, and opens a PR.", decision: 28 },
					{ row: 2, instead: null, decision: 28 },
					// 25 Nov 2026 (the TUI craft spec §3.2): one code line, no box, no "one click".
					{ row: 11, instead: "  Your browser is open at relayevals.com/activate.", decision: 28 },
					{ row: 12, instead: "  Approve the code   KQ7M-4D2P", decision: 28 },
					{ row: 13, instead: null, decision: 28 },
					{ row: 14, instead: null, decision: 28 },
					{ row: 15, instead: null, decision: 28 },
					{ row: 16, instead: null, decision: 28 },
					{ row: 17, instead: null, decision: 28 },
					{ row: 19, instead: null, decision: 9 },
					{ row: 20, instead: null, decision: 9 },
					// "● Waiting for you…" with its keys said once, and how long the code works on a quiet line under it.
					{
						row: 21,
						instead: "  ● Waiting for you…   c copy link · enter open again · esc cancel",
						decision: 28,
					},
					{
						row: 22,
						instead: "  The code works for 14 more minutes, on this computer or any other.",
						decision: 28,
					},
					{ row: 30, instead: noSkip(goldenBlock("O04")[30]), decision: 9 },
				],
			});
		} finally {
			setRelayWelcome(false);
		}
	});
});

describe("O04's keys do what the hint says", () => {
	it("enter signs in, enter again opens the page, c copies the link, esc cancels; no s key (decision 9)", async () => {
		const { FirstRunSignInBody } = await import("../../../src/modes/interactive/components/onboarding-sign-in.js");
		const actions: string[] = [];
		const copied: string[] = [];
		const body = new FirstRunSignInBody({
			header: { invalidate() {}, render: () => [] },
			onAction: (action, provider) => actions.push(provider ? `${action}:${provider}` : action),
			openBrowser: true,
			copy: async (text) => copied.push(text),
		});
		body.handleInput("s");
		expect(actions).toEqual([]);
		// Enter takes the way the cursor is on: GitHub, the first (12 Nov 2026).
		body.handleInput("\r");
		expect(actions).toEqual(["sign-in:github"]);
		body.setState({
			phase: "waiting",
			userCode: "KQ7M-4D2P",
			verificationUri: "https://relayevals.com/activate",
			verificationUriComplete: "https://relayevals.com/activate?code=KQ7M-4D2P",
			secondsRemaining: 840,
		});
		body.handleInput("\r");
		body.handleInput("c");
		body.handleInput("\x1b");
		expect(actions).toEqual(["sign-in:github", "open-browser", "cancel"]);
		expect(copied).toEqual(["https://relayevals.com/activate?code=KQ7M-4D2P"]);
		body.setState({ phase: "failed", message: "Could not reach relayevals.com." });
		body.handleInput("G");
		body.handleInput("\r");
		expect(actions.slice(-2)).toEqual(["sign-in:google", "sign-in:google"]);
	});

	it("with no browser here, names the page for any device on the code's own line (25 Nov 2026)", () => {
		const plain = (rows: string[]) => rows.map((row) => row.replace(/\x1b\[[0-9;]*m/gu, ""));
		expect(plain(deviceCodeRows({ page: "relayevals.com/device", code: "RLAY-YVPQ-EVC9", opened: false }))).toEqual([
			"  Open relayevals.com/device on any device and approve the code   RLAY-YVPQ-EVC9",
		]);
		// No "enter open again" where no browser can open here, and the code's time left on a quiet line.
		expect(plain(waitingRows(false, 14 * 60))).toEqual([
			"  ● Waiting for you…   c copy link · esc cancel",
			"  The code works for 14 more minutes.",
		]);
	});
});
