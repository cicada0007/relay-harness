import { readFileSync } from "node:fs";
import { join } from "node:path";
import { setKeybindings, type TUI } from "@relay/tui";
import stripAnsi from "strip-ansi";
import { beforeAll, describe, expect, test } from "vitest";
import { KeybindingsManager } from "../src/core/keybindings.js";
import { createBashToolDefinition } from "../src/core/tools/bash.js";
import { formatToolDuration } from "../src/modes/interactive/components/format-duration.js";
import { IPythonCellComponent } from "../src/modes/interactive/components/ipython-cell.js";
import { ToolExecutionComponent } from "../src/modes/interactive/components/tool-execution.js";
import { initTheme, theme } from "../src/modes/interactive/theme/theme.js";
import { getWorkingPulseFrame, workingIconFrame } from "../src/modes/interactive/theme/working-icon.js";

function createFakeTui(): TUI {
	return { requestRender: () => {} } as unknown as TUI;
}

function cell(code: string, details: Record<string, unknown> = {}, extra: Record<string, unknown> = {}): string {
	const component = new IPythonCellComponent({
		code,
		expanded: false,
		showExpandHint: false,
		isPartial: false,
		details,
		...extra,
	} as never);
	return component.render(96).join("\n");
}

/* Two renderers draw the transcript's tool rows: ipython's cell, which is what
   the shipped agent actually uses, and ToolExecutionComponent, which draws MCP
   and extension tools. They had drifted into two vocabularies for the same
   states — a queued cell was a diamond in one and a circle in the other, and
   the diamond was the shape the working pulse used to be made of. These keep
   one row grammar across both. */
describe("the transcript speaks one language about tool state", () => {
	beforeAll(() => {
		initTheme("relay");
		setKeybindings(new KeybindingsManager());
	});

	test("a queued call is the same hollow circle in both renderers", () => {
		const queuedCell = stripAnsi(cell("!npm run build")).trim().charAt(0);

		const tool = new ToolExecutionComponent(
			"bash",
			"queued-row",
			{ command: "npm run build" },
			{},
			createBashToolDefinition(process.cwd()),
			createFakeTui(),
			process.cwd(),
		);
		const queuedTool = stripAnsi(tool.render(96).join("\n")).trim().charAt(0);

		expect(queuedCell).toBe("○");
		expect(queuedTool).toBe("○");
	});

	test("a queued call never wears a frame of the working pulse", () => {
		const queued = stripAnsi(cell("!npm run build")).trim().charAt(0);

		expect([...workingIconFrame(0)]).not.toContain(queued);
		for (let frame = 0; frame < 10; frame++) {
			expect(workingIconFrame(frame)).not.toBe(queued);
		}
	});

	/* Asserted against the source, not the render. The mockup has one green, so
	   `working` (primary) and `bashMode` (success) now resolve to the same value —
	   which is exactly why the wrong role went unnoticed, and why no assertion
	   about the painted output could tell the two apart. */
	test("work in flight is painted with the role named for it", () => {
		const running = cell("!npm run build", {}, { isPartial: true, executionStarted: true });
		expect(running).toContain(theme.fg("working", workingIconFrame(getWorkingPulseFrame())));

		const source = readFileSync(
			join(import.meta.dirname, "..", "src", "modes", "interactive", "components", "ipython-cell.ts"),
			"utf8",
		).replace(/\/\*[\s\S]*?\*\//gu, " ");
		expect(source).not.toContain('theme.fg("bashMode", workingIconFrame');
	});

	/* `bashMode` resolves to `success`, so a command was painted in the exact
	   colour that means "this passed" — including a command that had not run. */
	test("a command is content, not an outcome, so it is not painted in the success colour", () => {
		// Canvas round 2 (C02), worded to the craft spec §6: a cell of one command is a tool row, "✓ Ran `<command>`".
		const row = cell("!node scripts/mutate.js --file limiter.ts", { durationMs: 2300, stdout: "ok" });

		expect(stripAnsi(row)).toContain("✓ Ran `node scripts/mutate.js --file limiter.ts`");
		expect(row).toContain(theme.fg("success", "✓"));
		expect(row).not.toContain(theme.fg("success", "!node scripts/mutate.js --file limiter.ts"));
	});

	test("a call that passes a minute is reported in minutes, not in hundreds of seconds", () => {
		expect(formatToolDuration(2300)).toBe("2.3s");
		expect(formatToolDuration(59_999)).toBe("60.0s");
		expect(formatToolDuration(60_000)).toBe("1m 00s");
		expect(formatToolDuration(128_000)).toBe("2m 08s");
		expect(formatToolDuration(432_000)).toBe("7m 12s");
		expect(formatToolDuration(undefined)).toBeUndefined();

		// A Python cell keeps its own row, with its time (a one-command cell is C02's tool row, which has none).
		const long = stripAnsi(cell("run_mutations()", { durationMs: 432_000, stdout: "done" }));
		expect(long).toContain("7m 12s");
		expect(long).not.toContain("432.0s");
	});

	/* The ↑/↓ line counts are gone from the collapsed cell (TUI craft spec §6): elsewhere ↑/↓ mean tokens, and the
	   row says what the cell did instead. One glyph per state: done is ✓ here as in the tool rows. */
	test("says what the cell did, with no line counts and ✓ for done", () => {
		expect(stripAnsi(cell("check_types()", { durationMs: 1200, stdout: "" }))).toBe(" ✓ Ran Python");
		expect(stripAnsi(cell("check_types()", { durationMs: 1200, stdout: "a\nb" }))).not.toMatch(/[↑↓]|lines?\b/u);
	});
});
