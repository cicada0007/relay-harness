/**
 * M05 · Light, dark, colour-blind, no colour: the board's rows in each mode, from the marks, words and folding Relay
 * draws them with (glyphs.ts, the TUI's output filter), and `/theme`, against the board's own rows (M05.golden.txt).
 *
 * The board rows themselves (which task, which detail) are the board's and the status line's, drawn by lane "home";
 * what is checked here is that the same row reads the same in every mode: the mark and the state word come from
 * `glyph` and `markedState`, colour off keeps bold and reverse, and --ascii folds every mark one cell for one.
 * Known difference: the diff layout ("41 −   perUser: 5,") is the diff views' (lane "running"/"results"); only the
 * changed-word marks [-old-] {+new+} are checked here.
 */

import { applyOutputStyle, stripColorSgr } from "@relay/tui";
import { afterEach, beforeAll, describe, expect, test } from "vitest";
import {
	applyThemeWord,
	runThemeCommand,
	type ThemePorts,
	themeState,
} from "../../../src/modes/interactive/components/theme-command.js";
import { resolveDisplayOptions } from "../../../src/modes/interactive/theme/display.js";
import {
	type GlyphState,
	glyph,
	markAddedWord,
	markedState,
	markRemovedWord,
	spinnerFrames,
	stateWord,
} from "../../../src/modes/interactive/theme/glyphs.js";
import {
	applyDisplayOptions,
	getDisplayOptions,
	initTheme,
	resetDisplayOptions,
	theme,
} from "../../../src/modes/interactive/theme/theme.js";
import { canvasHost, goldenRows } from "./canvas-kit.js";

const ROWS = goldenRows("M05");
/** The board's three panels on one row: dark, light, no colour. Each is 53 cells inside "│ " and " │". */
function panels(text: string): [string, string, string] {
	const row = ROWS.find((line) => line.includes(text));
	if (!row) throw new Error(`M05 has no row with ${text}`);
	const cells = [...row];
	const panel = (start: number) =>
		cells
			.slice(start, start + 53)
			.join("")
			.trimEnd();
	return [panel(2), panel(60), panel(118)];
}

/** The board's sample tasks (M02's), as its rows give them. */
const SAMPLE: ReadonlyArray<{ state: GlyphState; ref: string; word: string; detail?: string; separator?: string }> = [
	{ state: "needs-answer", ref: "#230 export tz", word: "needs your answer" },
	{ state: "stopped", ref: "#224 csv-unicode", word: "stopped", detail: "needs a package" },
	{ state: "proven", ref: "#231 upload-limits", word: "proven", detail: "14 passed" },
	{ state: "running", ref: "#232 retry-header", word: "Working", detail: "2m 10s", separator: " " },
	{ state: "queued", ref: "#233 docs-limits", word: "queued" },
];

/** One board row in a mode: the mark, the task, the state with its detail. */
function boardRow(row: (typeof SAMPLE)[number], ascii: boolean): string {
	return `${glyph(row.state, ascii)} ${row.ref.padEnd(19)} ${markedState(row.state, row.word, row.detail, {
		ascii,
		...(row.separator ? { separator: row.separator } : {}),
	})}`;
}

beforeAll(() => {
	initTheme("relay");
});
afterEach(() => {
	resetDisplayOptions();
	initTheme("relay");
});

describe("M05 the same screen three ways; meaning never depends on colour", () => {
	test("dark and light read the same; --ascii puts the state in [brackets] and folds the marks", () => {
		for (const row of SAMPLE) {
			const [dark, light, plain] = panels(row.ref);
			expect(boardRow(row, false)).toBe(dark);
			expect(boardRow(row, false)).toBe(light);
			expect(boardRow(row, true)).toBe(plain);
		}
	});

	test("the status line and a file's counts fold one cell for one under --ascii", () => {
		const [dark, , plain] = panels("1 needs you");
		expect(applyOutputStyle(dark, { color: true, ascii: true })).toBe(plain);
		const [file, , filePlain] = panels("src/lib/ratelimit.ts");
		expect(applyOutputStyle(file, { color: true, ascii: true })).toBe(filePlain);
	});

	test("the spinner is | / - \\ and changed words are [-old-] {+new+}", () => {
		const spec = ROWS.find((line) => line.includes("--ascii      |"))!;
		expect(spec).toContain(spinnerFrames(true).join(" "));
		expect(spec.replace(/^.*--ascii\s+/u, "").replace(/\s*│$/u, "")).toBe("| / - \\");
		const words = ROWS.find((line) => line.includes("[-old-] {+new+}"))!;
		expect(words.trim().replace(/^│\s*/u, "").replace(/\s*│$/u, "")).toBe(
			`${markRemovedWord("old")} ${markAddedWord("new")}`,
		);
	});

	test("NO_COLOR, --no-color and TERM=dumb take colour off; bold and reverse stay", () => {
		for (const env of [{ NO_COLOR: "1" }, { TERM: "dumb" }]) {
			expect(resolveDisplayOptions({ env, argv: [], stdoutIsTTY: true, stderrIsTTY: true }).color).toBe(false);
		}
		expect(resolveDisplayOptions({ env: {}, argv: ["--no-color"], stdoutIsTTY: true }).color).toBe(false);
		// Needs-your-answer is drawn in reverse; without colour the reverse is still there.
		const answer = "\x1b[7;33m?\x1b[39;27m";
		const off = stripColorSgr(answer);
		expect(off).toBe("\x1b[7m?\x1b[27m");
		expect(stripColorSgr("\x1b[1;32mproven\x1b[39;22m")).toBe("\x1b[1mproven\x1b[22m");
	});

	test("high contrast: state words in bold", () => {
		initTheme("high-contrast");
		expect(theme.highContrast).toBe(true);
		expect(stateWord("proven", { ascii: false, theme })).toBe(theme.bold("proven"));
		expect(markedState("stopped", "stopped", "needs a package", { ascii: true, theme })).toBe(
			`${theme.bold("[stopped]")} needs a package`,
		);
	});
});

describe("M05 /theme", () => {
	function fakePorts() {
		const saved: { theme?: string; diff?: string; cleared: number } = { cleared: 0 };
		const ports: ThemePorts = {
			saveTheme: (name) => {
				if (name === undefined) {
					saved.cleared++;
					delete saved.theme;
				} else saved.theme = name;
			},
			saveDiffColors: (value) => {
				saved.diff = value;
			},
			savedTheme: () => saved.theme,
		};
		return { ports, saved };
	}

	test("says what is in force in the board's words: theme = auto, diff colours = default | colour-blind safe", () => {
		expect(themeState(undefined)).toBe("theme = auto · diff colours = default");
		applyDisplayOptions({ diffPalette: "colour-blind" });
		expect(themeState("high-contrast")).toBe("theme = high-contrast · diff colours = colour-blind safe");
	});

	test("auto, light, dark and high-contrast switch the palette now and are saved", () => {
		const { ports, saved } = fakePorts();
		expect(applyThemeWord("high-contrast", ports)).toBe("theme = high-contrast · diff colours = default");
		expect(theme.highContrast).toBe(true);
		expect(saved.theme).toBe("high-contrast");
		expect(applyThemeWord("light", ports)).toBe("theme = light · diff colours = default");
		expect(theme.name).toBe("light");
		expect(applyThemeWord("dark", ports)).toBe("theme = dark · diff colours = default");
		expect(saved.theme).toBe("relay");
		expect(applyThemeWord("auto", ports)).toBe("theme = auto · diff colours = default");
		expect(saved.cleared).toBe(1);
	});

	test("colour-blind safe diffs (blue added, orange removed) and back to default", () => {
		const { ports, saved } = fakePorts();
		expect(applyThemeWord("colour-blind safe", ports)).toBe("theme = auto · diff colours = colour-blind safe");
		expect(getDisplayOptions().diffPalette).toBe("colour-blind");
		expect(saved.diff).toBe("colour-blind");
		expect(applyThemeWord("color-blind", ports)).toContain("colour-blind safe");
		expect(applyThemeWord("default", ports)).toBe("theme = auto · diff colours = default");
		expect(getDisplayOptions().diffPalette).toBe("default");
	});

	test("the command says the state, applies a word, and names the choices for anything else", () => {
		const { ports } = fakePorts();
		const { host, calls } = canvasHost();
		const context = { host, ports: {} as never };
		expect(runThemeCommand(context, "", ports)).toBe(true);
		expect(calls.status.at(-1)).toBe("theme = auto · diff colours = default");
		expect(runThemeCommand(context, "colour-blind", ports)).toBe(true);
		expect(calls.status.at(-1)).toBe("theme = auto · diff colours = colour-blind safe");
		expect(runThemeCommand(context, "solarized", ports)).toBe(true);
		expect(calls.status.at(-1)).toBe("/theme auto · light · dark · high-contrast · colour-blind · default");
	});
});
