import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyOutputStyle, clearDefaultTerminalColors, getOutputStyle, setDefaultTerminalColors } from "@relay/tui";
import chalk from "chalk";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { renderDiff, renderRichDiff } from "../src/modes/interactive/components/diff.js";
import { resolveDisplayOptions } from "../src/modes/interactive/theme/display.js";
import { glyph, spinnerFrames, stateWord } from "../src/modes/interactive/theme/glyphs.js";
import {
	applyDisplayOptions,
	getAvailableThemes,
	initTheme,
	isTooLargeToHighlight,
	resetDisplayOptions,
	type Theme,
	theme,
} from "../src/modes/interactive/theme/theme.js";

type Rgb = { r: number; g: number; b: number };

const DARK_BG: Rgb = { r: 20, g: 20, b: 20 };
const LIGHT_BG: Rgb = { r: 255, g: 255, b: 255 };

/** WCAG 2 relative luminance and contrast ratio. */
function relativeLuminance({ r, g, b }: Rgb): number {
	const [R, G, B] = [r, g, b].map((v) => {
		const c = v / 255;
		return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
	});
	return 0.2126 * R! + 0.7152 * G! + 0.0722 * B!;
}

function contrast(a: Rgb, b: Rgb): number {
	const [hi, lo] = [relativeLuminance(a), relativeLuminance(b)].sort((x, y) => y - x);
	return (hi! + 0.05) / (lo! + 0.05);
}

function rgbFromSgr(sgr: string, kind: 38 | 48): Rgb {
	const match = new RegExp(`\\x1b\\[${kind};2;(\\d+);(\\d+);(\\d+)m`).exec(sgr);
	if (!match) throw new Error(`no truecolor ${kind} in ${JSON.stringify(sgr)}`);
	return { r: Number(match[1]), g: Number(match[2]), b: Number(match[3]) };
}

function fgRgb(t: Theme, color: Parameters<Theme["getFgAnsi"]>[0]): Rgb {
	return rgbFromSgr(t.getFgAnsi(color), 38);
}

/** Visible escapes, so a snapshot reads as text. */
function showEscapes(text: string): string {
	return text.replace(/\x1b/g, "␛");
}

const SAMPLE_DIFF = [" 40 export const limits = {", "-41   perUser: 5,", "+41   perUser: 10,", " 42 };"].join("\n");

/** The M05 sample screen: state rows, a diff, and the status line. */
function renderM05Sample(): string[] {
	const t = theme;
	const rows = [
		`${t.inverse(`${glyph("needs-answer")} #230 export tz`)}      ${stateWord("needs answer", { theme: t })}`,
		`${t.fg("error", glyph("stopped"))} #224 csv-unicode    ${t.fg("error", stateWord("stopped", { theme: t }))} · needs a package`,
		`${t.fg("success", glyph("proven"))} #231 upload-limits  ${t.fg("success", stateWord("proven", { theme: t }))} · 14 passed`,
		`${t.fg("accent", glyph("running"))} #232 retry-header   ${stateWord("working", { theme: t })} 2m 10s`,
		`${t.fg("muted", glyph("queued"))} #233 docs-limits    ${t.fg("muted", stateWord("queued", { theme: t }))}`,
		"",
		`src/lib/ratelimit.ts  +1 ${glyph("stopped") === "x" ? "-" : "−"}1`,
		...renderDiff(SAMPLE_DIFF).split("\n"),
		...renderRichDiff(SAMPLE_DIFF, 40),
		"",
		`1 needs you          ${t.fg("muted", "claude 34%·52 │ codex 18%·30")}`,
	];
	// What reaches the screen: ProcessTerminal.write applies the output style to every frame.
	return rows.map((row) => applyOutputStyle(row, getOutputStyle()));
}

const savedEnv = { ...process.env };

function useMode(mode: "dark" | "light" | "plain"): void {
	process.env.COLORTERM = "truecolor";
	process.env.TERM = "xterm-256color";
	resetDisplayOptions();
	if (mode === "plain") {
		clearDefaultTerminalColors();
		applyDisplayOptions({ color: false, ascii: true });
		initTheme("relay");
		return;
	}
	// The test runner's stdout is not a TTY; a real terminal session has chalk at full level.
	chalk.level = 3;
	setDefaultTerminalColors({
		foreground: mode === "light" ? { r: 0, g: 0, b: 0 } : { r: 230, g: 230, b: 230 },
		background: mode === "light" ? LIGHT_BG : DARK_BG,
	});
	initTheme(mode === "light" ? "light" : "relay");
}

beforeEach(() => {
	resetDisplayOptions();
});

afterEach(() => {
	for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
	Object.assign(process.env, savedEnv);
	clearDefaultTerminalColors();
	resetDisplayOptions();
	initTheme("dark");
});

describe("display options: colour per stream (M05)", () => {
	const tty = { stdoutIsTTY: true, stderrIsTTY: true, argv: [] as string[] };

	it("is on for a TTY and off for a stream that is not one, each stream on its own", () => {
		const options = resolveDisplayOptions({ ...tty, stderrIsTTY: false, env: { TERM: "xterm-256color" } });
		expect(options.color).toBe(true);
		expect(options.colorStderr).toBe(false);
	});

	it("is off with NO_COLOR set and not empty, but not with NO_COLOR empty", () => {
		expect(resolveDisplayOptions({ ...tty, env: { NO_COLOR: "1" } }).color).toBe(false);
		expect(resolveDisplayOptions({ ...tty, env: { NO_COLOR: "1" } }).colorStderr).toBe(false);
		expect(resolveDisplayOptions({ ...tty, env: { NO_COLOR: "" } }).color).toBe(true);
	});

	it("is off with --no-color and with TERM=dumb", () => {
		expect(resolveDisplayOptions({ ...tty, env: {}, argv: ["--no-color"] }).color).toBe(false);
		expect(resolveDisplayOptions({ ...tty, env: { TERM: "dumb" } }).color).toBe(false);
	});

	it("lets FORCE_COLOR through a pipe, but never past NO_COLOR", () => {
		expect(resolveDisplayOptions({ ...tty, stdoutIsTTY: false, env: { FORCE_COLOR: "1" } }).color).toBe(true);
		expect(resolveDisplayOptions({ ...tty, env: { FORCE_COLOR: "1", NO_COLOR: "1" } }).color).toBe(false);
	});

	it("reads --ascii, RELAY_ASCII and the diff palette (env over setting)", () => {
		expect(resolveDisplayOptions({ ...tty, env: {}, argv: ["--ascii"] }).ascii).toBe(true);
		expect(resolveDisplayOptions({ ...tty, env: { RELAY_ASCII: "1" } }).ascii).toBe(true);
		expect(resolveDisplayOptions({ ...tty, env: {} }, "colour-blind").diffPalette).toBe("colour-blind");
		expect(resolveDisplayOptions({ ...tty, env: { RELAY_DIFF_COLORS: "default" } }, "colour-blind").diffPalette).toBe(
			"default",
		);
		expect(resolveDisplayOptions({ ...tty, env: { RELAY_DIFF_COLORS: "color-blind" } }).diffPalette).toBe(
			"colour-blind",
		);
	});
});

describe("the M05 sample in three modes", () => {
	it("dark: the terminal's background, tints blended from it", () => {
		useMode("dark");
		const lines = renderM05Sample();
		expect(lines.map(showEscapes)).toMatchSnapshot();
	});

	it("light: OSC 11 reports a light background", () => {
		useMode("light");
		const lines = renderM05Sample();
		expect(lines.map(showEscapes)).toMatchSnapshot();
	});

	it("NO_COLOR + --ascii: words and glyphs only, reverse survives", () => {
		useMode("plain");
		const lines = renderM05Sample();
		expect(lines.map(showEscapes)).toMatchSnapshot();
		const joined = lines.join("\n");
		// No colour SGR at all: no 30–37/90–97/40–47/100–107, no 38/48 forms.
		expect(joined).not.toMatch(/\x1b\[(?:[0-9;]*;)?(?:3[0-9]|4[0-9]|9[0-7]|10[0-7])(?:;[0-9;]*)?m/);
		// Reverse (needs you) and bold survive.
		expect(joined).toContain("\x1b[7m");
		// ASCII only.
		expect(joined.replace(/\x1b\[[0-9;]*m/g, "")).toMatch(/^[\x20-\x7e\n]*$/);
		expect(joined).toContain("[-5-]");
		expect(joined).toContain("{+10+}");
		expect(joined).toContain("v #231 upload-limits  [proven]");
	});
});

describe("contrast: every diff, syntax and state pair at 4.5:1 or better", () => {
	const SYNTAX = [
		"syntaxComment",
		"syntaxKeyword",
		"syntaxFunction",
		"syntaxVariable",
		"syntaxString",
		"syntaxNumber",
		"syntaxType",
		"syntaxOperator",
		"syntaxPunctuation",
		"mdCodeBlock",
	] as const;

	function tint(side: "added" | "removed"): Rgb {
		const ansi = theme.diffTintAnsi(side);
		if (!ansi) throw new Error("no tint");
		return rgbFromSgr(ansi, 48);
	}

	it("light: diff lines on their tints, syntax on tints and the code panel, states on the background", () => {
		useMode("light");
		const panel = rgbFromSgr(theme.getBgAnsi("toolPanelBg"), 48);
		const failures: string[] = [];
		const check = (label: string, fg: Rgb, bg: Rgb) => {
			const ratio = contrast(fg, bg);
			if (ratio < 4.5) failures.push(`${label} ${ratio.toFixed(2)}`);
		};
		check("diff added on its tint", fgRgb(theme, "toolDiffAdded"), tint("added"));
		check("diff removed on its tint", fgRgb(theme, "toolDiffRemoved"), tint("removed"));
		check("diff context on the panel", fgRgb(theme, "toolDiffContext"), panel);
		for (const name of SYNTAX) {
			check(`${name} on added tint`, fgRgb(theme, name), tint("added"));
			check(`${name} on removed tint`, fgRgb(theme, name), tint("removed"));
			check(`${name} on panel`, fgRgb(theme, name), panel);
		}
		for (const name of ["success", "error", "warning"] as const) {
			check(`${name} on background`, fgRgb(theme, name), LIGHT_BG);
		}
		expect(failures).toEqual([]);
	});

	it("dark: diff lines on their tints", () => {
		useMode("dark");
		expect(contrast(fgRgb(theme, "toolDiffAdded"), tint("added"))).toBeGreaterThanOrEqual(4.5);
		expect(contrast(fgRgb(theme, "toolDiffRemoved"), tint("removed"))).toBeGreaterThanOrEqual(4.5);
	});

	it("colour-blind palette, light and dark: blue added and orange removed on their tints", () => {
		for (const mode of ["light", "dark"] as const) {
			useMode(mode);
			applyDisplayOptions({ diffPalette: "colour-blind" });
			const added = rgbFromSgr(theme.diffLine("added", "x"), 38);
			const removed = rgbFromSgr(theme.diffLine("removed", "x"), 38);
			expect(added.b).toBeGreaterThan(added.r); // blue
			expect(removed.r).toBeGreaterThan(removed.b); // orange
			expect(tint("added").b).toBeGreaterThan(tint("added").r);
			expect(contrast(added, tint("added"))).toBeGreaterThanOrEqual(4.5);
			expect(contrast(removed, tint("removed"))).toBeGreaterThanOrEqual(4.5);
		}
	});
});

describe("diff tints follow the probed background", () => {
	it("blends about 15% of the palette into the OSC 11 background", () => {
		useMode("dark");
		const added = rgbFromSgr(theme.diffTintAnsi("added") ?? "", 48);
		expect(added.g).toBeGreaterThan(added.r);
		expect(Math.abs(added.r - DARK_BG.r)).toBeLessThan(40);
	});

	it("draws no tint without an OSC 11 reply, or in 256 colours, or without colour", () => {
		useMode("dark");
		clearDefaultTerminalColors();
		expect(theme.diffTintAnsi("added")).toBeUndefined();
		useMode("plain");
		expect(theme.diffTintAnsi("added")).toBeUndefined();
	});
});

describe("high contrast", () => {
	it("is a built-in theme with full foreground, no dim text and bold state words", () => {
		expect(getAvailableThemes()).toContain("high-contrast");
		useMode("dark");
		initTheme("high-contrast");
		expect(theme.highContrast).toBe(true);
		expect(theme.getFgAnsi("muted")).toBe("\x1b[39m");
		expect(theme.getFgAnsi("dim")).toBe("\x1b[39m");
		expect(stateWord("proven", { theme })).toBe(theme.bold("proven"));
	});
});

describe("~/.relay/themes", () => {
	let dir: string;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "relay-themes-"));
		mkdirSync(dir, { recursive: true });
		process.env.RELAY_THEMES_DIR = dir;
	});

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	it("loads a short theme over relay, and its diff.* keys win over syntax colours on diff lines", () => {
		writeFileSync(
			join(dir, "mine.json"),
			JSON.stringify({ name: "mine", colors: { "diff.added": "#3366ff", "diff.removedWord": "#ff9900" } }),
		);
		expect(getAvailableThemes()).toContain("mine");
		useMode("dark");
		initTheme("mine");
		expect(theme.name).toBe("mine");
		expect(theme.diffLine("added", "x")).toContain("\x1b[38;2;51;102;255m");
		expect(theme.diffWord("removed", "5")).toContain("\x1b[38;2;255;153;0m");
		const rows = renderRichDiff("+1 const x = 1;", 40, { language: "typescript" });
		expect(rows[0]).toContain("\x1b[38;2;51;102;255mconst x = 1;");
	});

	it("extends another built-in when it says so", () => {
		writeFileSync(join(dir, "pale.json"), JSON.stringify({ name: "pale", extends: "light", colors: {} }));
		useMode("light");
		initTheme("pale");
		expect(theme.name).toBe("pale");
		expect(theme.getFgAnsi("success")).toBe("\x1b[38;2;61;107;61m");
	});
});

describe("--ascii marks", () => {
	it("gives each state its ASCII glyph and [bracketed] word", () => {
		expect(glyph("proven", false)).toBe("✓");
		expect(glyph("proven", true)).toBe("v");
		expect(glyph("stopped", true)).toBe("x");
		expect(glyph("queued", true)).toBe("o");
		expect(spinnerFrames(true)).toEqual(["|", "/", "-", "\\"]);
		expect(stateWord("proven", { ascii: true })).toBe("[proven]");
	});
});

describe("syntax highlighting size limit", () => {
	it("stops past about 512 KB or 10k lines", () => {
		expect(isTooLargeToHighlight("x\n".repeat(9_000))).toBe(false);
		expect(isTooLargeToHighlight("x\n".repeat(10_001))).toBe(true);
		expect(isTooLargeToHighlight("x".repeat(512 * 1024 + 1))).toBe(true);
	});
});
