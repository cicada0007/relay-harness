/**
 * O03's top rows: the installer redraws its own block as the design's O03 shows it before relay's first run starts under
 * it: the summary flush left under the command (the blank row under the command goes too), then one line, then one
 * blank row. The welcome below is relay's own (O03.test.ts).
 *
 * Since 23 Nov 2026 there is no "Set up now?" (O02): in a terminal relay starts right away and sets itself up after one
 * sign-in, so the design's question row is one line saying so.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { block, designRows, goldenBlock, roleMismatches } from "./canvas-golden.js";
import { finishedInstall, installerScreen, runInstaller, shellRows } from "./installer.js";
import { ansiBlock } from "./terminal.js";

const STARTING = "→ Starting relay · approve the sign-in in your browser; it sets up the rest";

describe("O03 · the installer's half: done, then handed to relay", () => {
	const run = runInstaller(finishedInstall(139, "relay_block_draw done\nrelay_block_draw now\nprintf '\\n'"));
	const screen = installerScreen(shellRows("Last login: Tue Oct 27 09:12:44 on ttys004"), run.out, 139);
	const installerRows = 8;
	const questionRow = installerRows - 1;

	it("has the design's rows, the question row aside, down to the blank row relay starts under", () => {
		expect(run.err).toBe("");
		const design = goldenBlock("O03");
		const rows = block(screen);
		expect(rows.slice(0, questionRow)).toEqual(design.slice(0, questionRow));
		expect(rows[questionRow]).toBe(STARTING);
		expect(design[installerRows]).toBe("");
	});

	it("colours each run in the design's role (the shell's own two rows and the question row aside)", () => {
		const design = designRows("O03").filter((row) => row.row < questionRow);
		expect(roleMismatches(design, ansiBlock(screen), { skipRows: [0, 1] })).toEqual([]);
	});

	it("RELAY_INSTALL_SETUP=later says how to start it, on the same line", () => {
		const later = runInstaller(finishedInstall(139, "relay_block_draw done\nrelay_block_draw later"));
		expect(block(installerScreen("", later.out, 139)).at(-1)).toBe(
			"→ Run relay to start · approve the sign-in in your browser; it sets up the rest",
		);
	});

	it("asks nothing: in a terminal relay starts whatever keys are waiting, and the title never says it needs you", () => {
		const dir = mkdtempSync(join(tmpdir(), "rgk-"));
		try {
			for (const keys of ["", "2", "s", "\x1b"]) {
				const device = join(dir, `keys-${keys.length}-${keys.charCodeAt(0) || 0}`);
				writeFileSync(device, keys);
				const asked = runInstaller(
					finishedInstall(145, `relay_ask_setup\nprintf 'ANSWER %s\\n' "$relay_setup_answer"`).replace(
						"relay_ui_init\n",
						"relay_ui_init\nrelay_read_terminal_size() { :; }\n",
					),
					{ RELAY_INSTALLER_TTY: device },
				);
				expect(asked.out, JSON.stringify(keys)).toContain("ANSWER now");
				const rows = block(installerScreen("", asked.out, 145));
				expect(rows).toContain(STARTING);
				expect(rows.join("\n")).not.toContain("Set up now?");
				expect(asked.out).not.toContain("1 needs you");
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
