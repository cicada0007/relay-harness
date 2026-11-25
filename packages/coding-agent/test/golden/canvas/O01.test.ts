/**
 * O01 · Install — the loading page, at its last frame: the checklist collapsed to the summary under the command, the
 * script's link and "nothing was sent during install" (decision 28's wording). The installer's own functions with the design's sample
 * data (relay 0.6.122 in 4.2s, sha256 9f2c…e1a0, signed, ~/.zshrc), played on a 139-column terminal under the shell's
 * two rows. The live checklist's rules (≤ 12 rows, arrows only while working, reduced motion, plain lines) are in
 * scripts/check-installer-inline.mjs.
 */

import { describe, expect, it } from "vitest";
import { block, designRows, goldenBlock, roleMismatches } from "./canvas-golden.js";
import { finishedInstall, installerScreen, runInstaller, shellRows } from "./installer.js";
import { ansiBlock } from "./terminal.js";

describe("O01 · the install's last frame", () => {
	const run = runInstaller(finishedInstall(139, ""));
	const screen = installerScreen(shellRows("Last login: Tue Oct 27 09:41:12 on ttys002"), run.out, 139);

	// Decision 28 (tui-craft-spec §3.1, §5.4): the summary says "is installed and signed.", the time moves to the path row,
	// the uninstall hint is gone, and the last row says what is literally true: nothing was sent during install.
	const DECISION_28_ROWS: Record<number, string> = {
		4: "  ✓ Relay 0.6.122 is installed and signed.",
		5: "    ~/.relay/bin/relay · sha256 9f2c…e1a0 · 4.2s",
		6: "    PATH added to ~/.zshrc (1 line)",
		8: "  read what this script does: relayevals.com/install.sh · nothing was sent during install",
	};

	it("has the design's rows exactly, but for decision 28's", () => {
		expect(run.err).toBe("");
		const expected = goldenBlock("O01").map((row, index) => DECISION_28_ROWS[index] ?? row);
		expect(block(screen)).toEqual(expected);
	});

	it("colours each run in the design's role (the shell's own two rows and decision 28's aside)", () => {
		const skipRows = [0, 1, ...Object.keys(DECISION_28_ROWS).map(Number)];
		expect(roleMismatches(designRows("O01"), ansiBlock(screen), { skipRows })).toEqual([]);
	});

	it("titles the window with a static count while it works, and drops it once done (Foundations §5)", () => {
		const working = run.out.indexOf("\x1b]2;1 working\x07");
		const cleared = run.out.indexOf("\x1b]2;\x07");
		expect(working).toBeGreaterThanOrEqual(0);
		expect(cleared).toBeGreaterThan(working);
		expect(run.out.indexOf("installed")).toBeGreaterThan(cleared);
		expect(run.out.match(/\x1b\]2;/gu)?.length).toBe(2);
	});

	it("says nothing about a signature that was not verified", () => {
		const unsigned = runInstaller(finishedInstall(139, "").replace("relay_signature_ok=1", "relay_signature_ok=0"));
		const rows = block(installerScreen("", unsigned.out, 139));
		expect(rows).toContain("  ✓ Relay 0.6.122 is installed.");
		expect(rows).toContain("    ~/.relay/bin/relay · sha256 9f2c…e1a0 · 4.2s");
		expect(rows.join("\n")).not.toContain("signed");
	});
});
