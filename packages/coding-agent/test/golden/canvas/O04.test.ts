/** O04 against the canvas: first run's own rows with the design's sample data at 139 wide, row for row and by colour. */

import chalk from "chalk";
import { beforeAll, describe, expect, it } from "vitest";
import { deviceCodeRows } from "../../../src/modes/interactive/onboarding-canvas.js";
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
				// 12 Nov 2026 ("make it tasteful"): the welcome's last lines, as first run now words them.
				{ row: 0, instead: null, decision: 27 },
				{ row: 1, instead: "  proves the result with your tests, and opens a PR.", decision: 27 },
				{ row: 2, instead: "  You can walk away.", decision: 27 },
				// 12 Nov 2026: the ways in are GitHub, Google and Agent ID, as the sign-in list names them.
				{
					row: 14,
					instead: "  │ on the page   GitHub · Google · Agent ID · SSO for teams          │",
					decision: 27,
				},
				{ row: 16, instead: "  c copy link · enter open again", decision: 9 },
				{ row: 19, instead: null, decision: 9 },
				{ row: 20, instead: null, decision: 9 },
				{ row: 21, instead: null, decision: 9 },
				{ row: 30, instead: noSkip(goldenBlock("O04")[30]), decision: 9 },
			],
		});
	});
});

describe("O04 with Relay's models known to be on (D-119)", () => {
	it("says Relay works on its own models with nothing to set up", () => {
		setRelayWelcome(true);
		try {
			expectScreen("O04", o04(), {
				exceptions: [
					{ row: 0, instead: null, decision: 27 },
					{ row: 1, instead: "  proves the result with your tests, and opens a PR.", decision: 27 },
					{
						row: 2,
						instead: "  Nothing to set up. It uses Claude Code or Codex too, if you have them.",
						decision: "D-119",
					},
					{
						row: 14,
						instead: "  │ on the page   GitHub · Google · Agent ID · SSO for teams          │",
						decision: 27,
					},
					{ row: 16, instead: "  c copy link · enter open again", decision: 9 },
					{ row: 19, instead: null, decision: 9 },
					{ row: 20, instead: null, decision: 9 },
					{ row: 21, instead: null, decision: 9 },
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

	it("with no browser here, says any browser on any device works and the terminal goes on by itself (24 Nov 2026)", () => {
		const rows = deviceCodeRows({ page: "relayevals.com/device", code: "RLAY-YVPQ-EVC9", opened: false }).map((row) =>
			row.replace(/\x1b\[[0-9;]*m/gu, ""),
		);
		expect(rows[0]).toBe("  Open relayevals.com/device in any browser, on this computer or your phone");
		expect(rows.at(-1)).toBe("  sign in on that page, type the code and approve; this terminal goes on by itself");
	});
});
