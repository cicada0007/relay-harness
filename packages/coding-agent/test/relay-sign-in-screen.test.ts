/**
 * The screen `/account login` opens, rendered without a terminal.
 *
 * The driver is tested on its own; this pins what a person actually reads at
 * each step of a device sign-in.
 */

import { beforeAll, describe, expect, it } from "vitest";
import { RelaySignInComponent } from "../src/modes/interactive/components/relay-sign-in.js";
import { initTheme } from "../src/modes/interactive/theme/theme.js";

const ESC = String.fromCharCode(27);
const STYLE_CODES = new RegExp(`${ESC}\\[[0-9;]*m`, "g");

function plain(lines: string[]): string {
	return lines.join("\n").replace(STYLE_CODES, "").split(ESC).join("");
}

describe("the /account login screen", () => {
	beforeAll(() => initTheme("dark"));

	it("offers GitHub sign-in and says what signing in reports", () => {
		const output = plain(new RelaySignInComponent({ phase: "idle" }, () => {}).render(160));

		expect(output).toContain("Sign in to Relay");
		expect(output).toContain("Sign in with GitHub");
		expect(output).toContain("counts and money, never your code");
	});

	it("shows where to go and the code to enter while it waits", () => {
		const output = plain(
			new RelaySignInComponent(
				{
					phase: "waiting",
					userCode: "RLAY-A1B2-C3D4",
					verificationUri: "https://relayevals.com/device",
					secondsRemaining: 125,
				},
				() => {},
			).render(160),
		);

		// The TUI craft spec §3.2 (25 Nov 2026): the page as a person types it, one code line, and the wait.
		expect(output).toContain("Your browser is open at relayevals.com/device.");
		expect(output).toContain("Approve the code   RLAY-A1B2-C3D4");
		expect(output).toContain("● Waiting for you…");
		expect(output).toContain("The code works for 3 more minutes.");
	});

	it("with no browser here, names the page for any device on the code's own line", () => {
		const output = plain(
			new RelaySignInComponent(
				{
					phase: "waiting",
					userCode: "RLAY-A1B2-C3D4",
					verificationUri: "https://relayevals.com/device",
					secondsRemaining: 840,
				},
				() => {},
				{ openBrowser: false },
			).render(160),
		);
		expect(output).toContain("Open relayevals.com/device on any device and approve the code   RLAY-A1B2-C3D4");
		expect(output).not.toContain("Your browser is open");
		expect(output).toContain("The code works for 14 more minutes.");
	});

	it("names the signed-in account and offers a way back from a revoked token", () => {
		const output = plain(
			new RelaySignInComponent(
				{ phase: "linked", account: "octocat", producerId: `producer:${"b".repeat(64)}` },
				() => {},
			).render(160),
		);

		// The first name only, never "@" and never the machine's id (the TUI craft spec §3.2, decision 28).
		expect(output).toContain("Signed in as octocat.");
		expect(output).not.toContain("@octocat");
		expect(output).not.toContain("producer:");
		expect(output).toContain("Sign in again");
		const named = plain(
			new RelaySignInComponent(
				{ phase: "linked", account: "octocat", name: "Maya Rao", producerId: "producer:abc" },
				() => {},
			).render(160),
		);
		expect(named).toContain("Signed in as Maya.");
	});

	it("says what went wrong and offers to try again", () => {
		const output = plain(
			new RelaySignInComponent(
				{ phase: "failed", message: "The code expired before it was approved." },
				() => {},
			).render(160),
		);

		expect(output).toContain("The code expired before it was approved.");
		expect(output).toContain("Try again");
	});

	it("offers a new code on one key once the code expired or was declined, and says what it asked for", () => {
		const actions: string[] = [];
		const screen = new RelaySignInComponent(
			{ phase: "failed", message: "The code expired before it was approved.", codeEnded: "expired" },
			(action) => actions.push(action),
		);
		const output = plain(screen.render(160));

		expect(output).toContain("The code expired before it was approved.");
		expect(output).toContain("link this machine to your Relay account");
		expect(output).toContain("Get a new code");
		expect(output).not.toContain("Try again");

		screen.handleInput("r");
		screen.handleInput("\r");
		expect(actions).toEqual(["sign-in", "sign-in"]);
	});

	it("ignores r on a failure that is not an ended code", () => {
		const actions: string[] = [];
		const screen = new RelaySignInComponent({ phase: "failed", message: "Could not reach it." }, (action) =>
			actions.push(action),
		);
		screen.handleInput("r");
		expect(actions).toEqual([]);
	});

	it("says the code is on the clipboard, and with no browser here offers no page to open", () => {
		const output = plain(
			new RelaySignInComponent(
				{
					phase: "waiting",
					userCode: "RLAY-A1B2-C3D4",
					verificationUri: "https://relayevals.com/device",
					secondsRemaining: 60,
					codeCopied: "system",
				},
				() => {},
				{ openBrowser: false },
			).render(160),
		);

		expect(output).toContain("Code copied to the clipboard.");
		expect(output).toContain("on any device");
		expect(output).not.toContain("Open the page again");
	});
});
