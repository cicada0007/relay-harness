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

		expect(output).toContain("https://relayevals.com/device");
		expect(output).toContain("RLAY-A1B2-C3D4");
		expect(output).toContain("2:05 left");
	});

	it("names the signed-in account and offers a way back from a revoked token", () => {
		const output = plain(
			new RelaySignInComponent(
				{ phase: "linked", account: "octocat", producerId: `producer:${"b".repeat(64)}` },
				() => {},
			).render(160),
		);

		expect(output).toContain("Signed in as @octocat");
		expect(output).toContain("Sign in again");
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
});
