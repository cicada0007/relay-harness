/**
 * O02 · Installed: verified, set up now? The summary with "· no sudo" and that this terminal finds relay too, then the
 * green box with the two choices, the keys under it and, on the right, where the answer is read from. The design draws
 * its rows 145 columns wide (6 more than the 139 its title states), so the screen is played 145 wide: the right-hand
 * hint sits at the terminal's right edge.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { block, designRows, goldenBlock, roleMismatches } from "./canvas-golden.js";
import { finishedInstall, installerScreen, runInstaller, shellRows } from "./installer.js";
import { ansiBlock } from "./terminal.js";

describe("O02 · Set up now?", () => {
	const run = runInstaller(finishedInstall(145, "relay_block_draw asked"));
	const screen = installerScreen(shellRows("Last login: Tue Oct 27 09:41:12 on ttys002"), run.out, 145);

	it("has the design's rows exactly", () => {
		expect(run.err).toBe("");
		expect(block(screen)).toEqual(goldenBlock("O02"));
	});

	it("colours each run in the design's role (the shell's own two rows aside)", () => {
		expect(roleMismatches(designRows("O02"), ansiBlock(screen), { skipRows: [0, 1] })).toEqual([]);
	});

	it("tells a terminal that cannot find relay yet how to (K25)", () => {
		const fresh = runInstaller(
			finishedInstall(145, "relay_block_draw asked").replace(
				"relay_on_current_path() { return 0; }",
				"relay_on_current_path() { return 1; }",
			),
		);
		const rows = block(installerScreen("", fresh.out, 145));
		expect(rows).toContain("    new terminals will find relay; in this one, run exec $SHELL first");
	});

	it("does what its keys say: enter and 1 set up now; 2, s and esc leave it for later", () => {
		const dir = mkdtempSync(join(tmpdir(), "rgk-"));
		try {
			for (const [keys, answer] of [
				["\n", "now"],
				["1", "now"],
				["2", "later"],
				["s", "later"],
				["\x1b", "later"],
			] as const) {
				const device = join(dir, `keys-${answer}-${keys.length}`);
				writeFileSync(device, keys);
				const asked = runInstaller(
					finishedInstall(145, `relay_ask_setup\nprintf 'ANSWER %s\\n' "$relay_setup_answer"`).replace(
						"relay_ui_init\n",
						"relay_ui_init\nrelay_read_terminal_size() { :; }\n",
					),
					{ RELAY_INSTALLER_TTY: device },
				);
				expect(asked.out, JSON.stringify(keys)).toContain(`ANSWER ${answer}`);
				// The title says "1 needs you" while it waits, and drops it once answered.
				const waits = asked.out.indexOf("\x1b]2;1 needs you\x07");
				expect(waits).toBeGreaterThan(-1);
				expect(asked.out.indexOf("\x1b]2;\x07", waits)).toBeGreaterThan(waits);
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("↓ moves the ❯ to Later (enter then leaves it for later)", () => {
		const down = runInstaller(finishedInstall(145, "relay_as_sel=2\nrelay_block_draw asked"));
		const rows = block(installerScreen("", down.out, 145));
		expect(rows).toContain(
			"│   1. Set up now                    continues right here · step 1 of 4 · about 2 min            │",
		);
		expect(rows).toContain(
			"│ ❯ 2. Later — run relay any time   nothing else changes; relay starts setup when you run it     │",
		);
	});

	it("narrower than the box: the same rows without it, the keys alone", () => {
		const narrow = runInstaller(finishedInstall(80, "relay_block_draw asked"));
		const rows = block(installerScreen("", narrow.out, 80));
		expect(rows).toContain("? Set up now? About 2 min: sign in, Relay's models or claude/codex, pick a repo.");
		expect(rows).toContain("❯ 1. Set up now");
		expect(rows).toContain("  2. Later — run relay any time");
		expect(rows.at(-1)).toBe("enter continue · esc back · s skip · ctrl+c quit (nothing half-done is kept)");
	});
});
