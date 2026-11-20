/**
 * O03's top rows: Enter on "Set up now?" and the installer redraws its own block as the design's O03 shows it before
 * relay's first run starts under it: the summary flush left under the command (the blank row under the command goes
 * too), and the question with its answer on one line, then one blank row. The welcome below is relay's own (O03.test.ts).
 */

import { describe, expect, it } from "vitest";
import { block, designRows, goldenBlock, roleMismatches } from "./canvas-golden.js";
import { finishedInstall, installerScreen, runInstaller, shellRows } from "./installer.js";
import { ansiBlock } from "./terminal.js";

describe("O03 · the installer's half: answered, then handed to relay", () => {
	const run = runInstaller(finishedInstall(139, "relay_block_draw asked\nrelay_block_draw now\nprintf '\\n'"));
	const screen = installerScreen(shellRows("Last login: Tue Oct 27 09:12:44 on ttys004"), run.out, 139);
	const installerRows = 8;

	it("has the design's rows exactly, down to the blank row relay starts under", () => {
		expect(run.err).toBe("");
		const design = goldenBlock("O03");
		expect(block(screen)).toEqual(design.slice(0, installerRows));
		expect(design[installerRows]).toBe("");
	});

	it("colours each run in the design's role (the shell's own two rows aside)", () => {
		const design = designRows("O03").filter((row) => row.row < installerRows);
		expect(roleMismatches(design, ansiBlock(screen), { skipRows: [0, 1] })).toEqual([]);
	});

	it("Later says so on the same line", () => {
		const later = runInstaller(finishedInstall(139, "relay_block_draw asked\nrelay_block_draw later"));
		expect(block(installerScreen("", later.out, 139)).at(-1)).toBe(
			"Set up now? About 2 min: sign in, Relay's models or claude/codex, pick a repo.  ✓ 2. Later — run relay any time",
		);
	});
});
