import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	bestAnsiColor,
	blendColor,
	type EditorTheme,
	type FileListTheme,
	getDefaultTerminalColors,
	getTerminalBackgroundKind,
	isLightColor,
	type MarkdownTheme,
	onDefaultTerminalColorsChange,
	type Rgb,
	rgbTo256,
	rgbToHex,
	setOutputStyle,
} from "@relay/tui";
import chalk, { chalkStderr } from "chalk";
import { type Static, type TProperties, Type } from "typebox";
import type { Validator } from "typebox/compile";
import { getCustomThemesDir, getThemesDir } from "../../../config.js";
import type { SourceInfo } from "../../../core/source-info.js";
import { closeWatcher, watchWithErrorHandler } from "../../../utils/fs-watch.js";
import type { DiffPalette, DisplayOptions } from "./display.js";

// ============================================================================
// Types & Schema
// ============================================================================

const ColorValueSchema = Type.Union([
	Type.String(), // hex "#ff0000", var ref "primary", or empty ""
	Type.Integer({ minimum: 0, maximum: 255 }), // 256-color index
]);

type ColorValue = Static<typeof ColorValueSchema>;

const ThemeJsonSchema = Type.Object({
	$schema: Type.Optional(Type.String()),
	name: Type.String(),
	vars: Type.Optional(Type.Record(Type.String(), ColorValueSchema)),
	colors: Type.Object({
		// Core UI (10 colors)
		accent: ColorValueSchema,
		border: ColorValueSchema,
		borderAccent: ColorValueSchema,
		borderMuted: ColorValueSchema,
		success: ColorValueSchema,
		error: ColorValueSchema,
		warning: ColorValueSchema,
		muted: ColorValueSchema,
		dim: ColorValueSchema,
		text: ColorValueSchema,
		thinkingText: ColorValueSchema,
		/* Added after the theme format shipped, so OPTIONAL: every one of these is
		   required-by-schema for the built-ins but absent from any theme a user
		   wrote before today, and a required slot would refuse to load their file.
		   FALLBACK_ROLES below fills them. */
		working: Type.Optional(ColorValueSchema),
		tag: Type.Optional(ColorValueSchema),
		timestamp: Type.Optional(ColorValueSchema),
		toolStderr: Type.Optional(ColorValueSchema),
		successDim: Type.Optional(ColorValueSchema),
		prompt: Type.Optional(ColorValueSchema),
		/* Added 30 Oct 2026 (the canvas match, C04/C05): the blue of an agent's own colour (codex), as the canvas draws it. */
		info: Type.Optional(ColorValueSchema),
		// Backgrounds & Content Text (12 colors)
		selectedBg: ColorValueSchema,
		userMessageBg: ColorValueSchema,
		userMessageText: ColorValueSchema,
		customMessageBg: ColorValueSchema,
		customMessageText: ColorValueSchema,
		customMessageLabel: ColorValueSchema,
		toolPendingBg: ColorValueSchema,
		toolSuccessBg: ColorValueSchema,
		toolErrorBg: ColorValueSchema,
		toolDiffAddedBg: ColorValueSchema,
		toolDiffRemovedBg: ColorValueSchema,
		toolPanelBg: ColorValueSchema,
		toolTitle: ColorValueSchema,
		toolOutput: ColorValueSchema,
		// Markdown (10 colors)
		mdHeading: ColorValueSchema,
		mdLink: ColorValueSchema,
		mdLinkUrl: ColorValueSchema,
		mdCode: ColorValueSchema,
		mdCodeBlock: ColorValueSchema,
		mdCodeBlockBorder: ColorValueSchema,
		mdQuote: ColorValueSchema,
		mdQuoteBorder: ColorValueSchema,
		mdHr: ColorValueSchema,
		mdListBullet: ColorValueSchema,
		// Tool Diffs (3 colors)
		toolDiffAdded: ColorValueSchema,
		toolDiffRemoved: ColorValueSchema,
		toolDiffText: ColorValueSchema,
		toolDiffContext: ColorValueSchema,
		// Syntax Highlighting (9 colors)
		syntaxComment: ColorValueSchema,
		syntaxKeyword: ColorValueSchema,
		syntaxFunction: ColorValueSchema,
		syntaxVariable: ColorValueSchema,
		syntaxString: ColorValueSchema,
		syntaxNumber: ColorValueSchema,
		syntaxType: ColorValueSchema,
		syntaxOperator: ColorValueSchema,
		syntaxPunctuation: ColorValueSchema,
		// Thinking Level Borders (6 colors)
		thinkingOff: ColorValueSchema,
		thinkingMinimal: ColorValueSchema,
		thinkingLow: ColorValueSchema,
		thinkingMedium: ColorValueSchema,
		thinkingHigh: ColorValueSchema,
		thinkingXhigh: ColorValueSchema,
		// Bash Mode (1 color)
		bashMode: ColorValueSchema,
	}),
	export: Type.Optional(
		Type.Object({
			pageBg: Type.Optional(ColorValueSchema),
			cardBg: Type.Optional(ColorValueSchema),
			infoBg: Type.Optional(ColorValueSchema),
		}),
	),
});

type ThemeJson = Static<typeof ThemeJsonSchema>;

// typebox/compile costs ~300ms to import, so the theme validator loads lazily.
// Built-in themes never validate; custom themes get a minimal structural check
// until the validator is ready (preloaded from initTheme), after which full
// schema validation applies (e.g. on watcher reloads and setTheme).
let validateThemeJson: Validator<TProperties, typeof ThemeJsonSchema> | undefined;
let themeValidatorPromise: Promise<void> | undefined;

export function preloadThemeValidator(): Promise<void> {
	themeValidatorPromise ??= import("typebox/compile").then(({ Compile }) => {
		validateThemeJson = Compile(ThemeJsonSchema);
	});
	return themeValidatorPromise;
}

export type ThemeColor =
	| "accent"
	| "border"
	| "borderAccent"
	| "borderMuted"
	| "success"
	| "error"
	| "warning"
	| "muted"
	| "dim"
	| "text"
	| "thinkingText"
	| "working"
	| "tag"
	| "timestamp"
	| "toolStderr"
	| "successDim"
	| "prompt"
	| "info"
	| "userMessageText"
	| "customMessageText"
	| "customMessageLabel"
	| "toolTitle"
	| "toolOutput"
	| "mdHeading"
	| "mdLink"
	| "mdLinkUrl"
	| "mdCode"
	| "mdCodeBlock"
	| "mdCodeBlockBorder"
	| "mdQuote"
	| "mdQuoteBorder"
	| "mdHr"
	| "mdListBullet"
	| "toolDiffAdded"
	| "toolDiffRemoved"
	| "toolDiffText"
	| "toolDiffContext"
	| "syntaxComment"
	| "syntaxKeyword"
	| "syntaxFunction"
	| "syntaxVariable"
	| "syntaxString"
	| "syntaxNumber"
	| "syntaxType"
	| "syntaxOperator"
	| "syntaxPunctuation"
	| "thinkingOff"
	| "thinkingMinimal"
	| "thinkingLow"
	| "thinkingMedium"
	| "thinkingHigh"
	| "thinkingXhigh"
	| "bashMode";

export type ThemeBg =
	| "selectedBg"
	| "userMessageBg"
	| "customMessageBg"
	| "toolPendingBg"
	| "toolSuccessBg"
	| "toolErrorBg"
	| "toolDiffAddedBg"
	| "toolDiffRemovedBg"
	| "toolPanelBg";

/** "none" is colour off (NO_COLOR, --no-color): text attributes only, no SGR colour at all. */
type ColorMode = "truecolor" | "256color" | "none";

const ADAPTIVE_LIGHT_BG_ACCENT: Rgb = { r: 0, g: 95, b: 135 };
const SURFACE_MIN_LUMINANCE_DELTA = 12;
const SURFACE_CONTRAST_ALPHA = 0.08;
// Selection rows must stand out clearly, much more than passive surfaces.
const SELECTION_MIN_LUMINANCE_DELTA = 28;
const SELECTION_MAX_BLEND_ALPHA = 0.5;
const SELECTION_BLEND_STEP = 0.05;
const BLACK: Rgb = { r: 0, g: 0, b: 0 };
const WHITE: Rgb = { r: 255, g: 255, b: 255 };
const CUBE_VALUES = [0, 95, 135, 175, 215, 255] as const;

// ============================================================================
// Color Utilities
// ============================================================================

function detectColorMode(): ColorMode {
	const colorterm = process.env.COLORTERM;
	if (colorterm === "truecolor" || colorterm === "24bit") {
		return "truecolor";
	}
	// Windows Terminal supports truecolor
	if (process.env.WT_SESSION) {
		return "truecolor";
	}
	const term = process.env.TERM || "";
	// Fall back to 256color for truly limited terminals
	if (term === "dumb" || term === "" || term === "linux") {
		return "256color";
	}
	// Terminal.app also doesn't support truecolor
	if (process.env.TERM_PROGRAM === "Apple_Terminal") {
		return "256color";
	}
	// tmux reports TERM=screen* but forwards 24-bit color, so treat it as
	// truecolor-capable; only genuine GNU screen (no $TMUX) falls back.
	const inTmux = process.env.TMUX !== undefined || term.startsWith("tmux");
	if (!inTmux && (term === "screen" || term.startsWith("screen-") || term.startsWith("screen."))) {
		return "256color";
	}
	// Assume truecolor for everything else - virtually all modern terminals support it
	return "truecolor";
}

function hexToRgb(hex: string): { r: number; g: number; b: number } {
	const cleaned = hex.replace("#", "");
	if (cleaned.length !== 6) {
		throw new Error(`Invalid hex color: ${hex}`);
	}
	const r = parseInt(cleaned.substring(0, 2), 16);
	const g = parseInt(cleaned.substring(2, 4), 16);
	const b = parseInt(cleaned.substring(4, 6), 16);
	if (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b)) {
		throw new Error(`Invalid hex color: ${hex}`);
	}
	return { r, g, b };
}

function ansi256ToRgb(index: number): Rgb | undefined {
	if (index < 0 || index > 255) {
		return undefined;
	}
	if (index < 16) {
		const basicColors: Rgb[] = [
			{ r: 0, g: 0, b: 0 },
			{ r: 128, g: 0, b: 0 },
			{ r: 0, g: 128, b: 0 },
			{ r: 128, g: 128, b: 0 },
			{ r: 0, g: 0, b: 128 },
			{ r: 128, g: 0, b: 128 },
			{ r: 0, g: 128, b: 128 },
			{ r: 192, g: 192, b: 192 },
			{ r: 128, g: 128, b: 128 },
			{ r: 255, g: 0, b: 0 },
			{ r: 0, g: 255, b: 0 },
			{ r: 255, g: 255, b: 0 },
			{ r: 0, g: 0, b: 255 },
			{ r: 255, g: 0, b: 255 },
			{ r: 0, g: 255, b: 255 },
			{ r: 255, g: 255, b: 255 },
		];
		return basicColors[index];
	}
	if (index >= 232) {
		const value = 8 + (index - 232) * 10;
		return { r: value, g: value, b: value };
	}
	const cubeIndex = index - 16;
	return {
		r: CUBE_VALUES[Math.floor(cubeIndex / 36)]!,
		g: CUBE_VALUES[Math.floor((cubeIndex % 36) / 6)]!,
		b: CUBE_VALUES[cubeIndex % 6]!,
	};
}

function colorValueToRgb(value: string | number | undefined): Rgb | undefined {
	if (typeof value === "number") {
		return ansi256ToRgb(value);
	}
	if (!value || !value.startsWith("#")) {
		return undefined;
	}
	try {
		return hexToRgb(value);
	} catch {
		// Malformed theme colors (e.g. 3-character hex shorthand) should not crash rendering.
		return undefined;
	}
}

function luminance(rgb: Rgb): number {
	return 0.299 * rgb.r + 0.587 * rgb.g + 0.114 * rgb.b;
}

function hexTo256(hex: string): number {
	return rgbTo256(hexToRgb(hex));
}

function fgAnsi(color: string | number, mode: ColorMode): string {
	if (mode === "none") return "";
	if (color === "") return "\x1b[39m";
	if (typeof color === "number") return `\x1b[38;5;${color}m`;
	if (color.startsWith("#")) {
		if (mode === "truecolor") {
			const { r, g, b } = hexToRgb(color);
			return `\x1b[38;2;${r};${g};${b}m`;
		} else {
			const index = hexTo256(color);
			return `\x1b[38;5;${index}m`;
		}
	}
	throw new Error(`Invalid color value: ${color}`);
}

function bgAnsi(color: string | number, mode: ColorMode): string {
	if (mode === "none") return "";
	if (color === "") return "\x1b[49m";
	if (typeof color === "number") return `\x1b[48;5;${color}m`;
	if (color.startsWith("#")) {
		if (mode === "truecolor") {
			const { r, g, b } = hexToRgb(color);
			return `\x1b[48;2;${r};${g};${b}m`;
		} else {
			const index = hexTo256(color);
			return `\x1b[48;5;${index}m`;
		}
	}
	throw new Error(`Invalid color value: ${color}`);
}

function resolveVarRefs(
	value: ColorValue,
	vars: Record<string, ColorValue>,
	visited = new Set<string>(),
): string | number {
	if (typeof value === "number" || value === "" || value.startsWith("#")) {
		return value;
	}
	if (visited.has(value)) {
		throw new Error(`Circular variable reference detected: ${value}`);
	}
	if (!(value in vars)) {
		throw new Error(`Variable reference not found: ${value}`);
	}
	visited.add(value);
	return resolveVarRefs(vars[value], vars, visited);
}

/**
 * What a role falls back to when a theme predates it.
 *
 * A theme file written last week cannot name a role invented today, and making
 * the slot required would reject that file outright rather than degrade. Each
 * fallback is the role the new one was carved out of, so an old theme renders
 * exactly as it did before this vocabulary existed.
 */
const FALLBACK_ROLES: Readonly<Record<string, string>> = {
	working: "accent",
	tag: "muted",
	timestamp: "dim",
	toolStderr: "muted",
	successDim: "success",
	prompt: "accent",
	info: "mdLink",
};

function resolveThemeColors<T extends Record<string, ColorValue>>(
	colors: T,
	vars: Record<string, ColorValue> = {},
): Record<keyof T, string | number> {
	const resolved: Record<string, string | number> = {};
	for (const [key, value] of Object.entries(colors)) {
		resolved[key] = resolveVarRefs(value, vars);
	}
	for (const [role, fallback] of Object.entries(FALLBACK_ROLES)) {
		if (resolved[role] === undefined && resolved[fallback] !== undefined) {
			resolved[role] = resolved[fallback];
		}
	}
	return resolved as Record<keyof T, string | number>;
}

// ============================================================================
// Display options: colour per stream, ASCII, diff palette
// ============================================================================

const DEFAULT_DISPLAY_OPTIONS: DisplayOptions = {
	color: true,
	colorStderr: true,
	ascii: false,
	diffPalette: "default",
};

let displayOptions: DisplayOptions = { ...DEFAULT_DISPLAY_OPTIONS };
// chalk's own detection, kept so resetDisplayOptions can hand it back.
const detectedChalkLevels = { stdout: chalk.level, stderr: chalkStderr.level };

/** The display options in force. Components read `ascii` to choose word markers over reverse. */
export function getDisplayOptions(): DisplayOptions {
	return { ...displayOptions };
}

/**
 * Put display options into force: the terminal's output filter (colour off,
 * ASCII), chalk on each stream, and the current theme rebuilt in the new mode.
 * Called once at startup with resolveDisplayOptions(); tests call it directly.
 */
export function applyDisplayOptions(options: Partial<DisplayOptions>): void {
	displayOptions = { ...displayOptions, ...options };
	setOutputStyle({ color: displayOptions.color, ascii: displayOptions.ascii });
	chalk.level = displayOptions.color ? detectedChalkLevels.stdout : 0;
	chalkStderr.level = displayOptions.colorStderr ? detectedChalkLevels.stderr : 0;
	const current = (globalThis as Record<symbol, Theme | undefined>)[THEME_KEY];
	if (current && currentThemeName && currentThemeName !== "<in-memory>") {
		try {
			setGlobalTheme(loadTheme(currentThemeName));
		} catch {
			// Keep the theme already showing.
		}
		onThemeChangeCallback?.();
	}
}

/** Back to the defaults: colour on, Unicode, default diff palette. For tests. */
export function resetDisplayOptions(): void {
	displayOptions = { ...DEFAULT_DISPLAY_OPTIONS };
	setOutputStyle({ color: true, ascii: false });
	chalk.level = detectedChalkLevels.stdout;
	chalkStderr.level = detectedChalkLevels.stderr;
}

/**
 * Diff colours. The tint is this colour blended into the probed background at
 * DIFF_TINT_ALPHA; the line colour is drawn on top. Light and dark get their own
 * line colours so each pair holds 4.5:1 (tested in theme-display.test.ts).
 */
const DIFF_TINT_ALPHA = 0.15;
const DIFF_BASE: Record<DiffPalette, { added: Rgb; removed: Rgb }> = {
	// Removed is a purer red than GitHub's #f85149 (31 Oct 2026, canvas round 2, C05): at 15% on a dark background
	// that one blends to a grey-brown, which reads as no tint at all; this one reads red and is darker, so the red
	// line colour on it holds more contrast, not less.
	default: { added: { r: 46, g: 160, b: 67 }, removed: { r: 255, g: 40, b: 40 } },
	"colour-blind": { added: { r: 56, g: 139, b: 253 }, removed: { r: 240, g: 136, b: 62 } },
};
const COLOUR_BLIND_LINE: Record<"dark" | "light", { added: string; removed: string }> = {
	dark: { added: "#79b8ff", removed: "#f0a35e" },
	light: { added: "#0b4fb3", removed: "#9a3c00" },
};

export type DiffSide = "added" | "removed";

// ============================================================================
// Theme Class
// ============================================================================

export class Theme {
	readonly name?: string;
	readonly sourcePath?: string;
	sourceInfo?: SourceInfo;
	private fgColors: Map<ThemeColor, string>;
	private bgColors: Map<ThemeBg, string>;
	private bgColorValues: Map<ThemeBg, string | number>;
	private mode: ColorMode;

	constructor(
		fgColors: Record<ThemeColor, string | number>,
		bgColors: Record<ThemeBg, string | number>,
		mode: ColorMode,
		options: { name?: string; sourcePath?: string; sourceInfo?: SourceInfo } = {},
	) {
		this.name = options.name;
		this.sourcePath = options.sourcePath;
		this.sourceInfo = options.sourceInfo;
		this.mode = mode;
		this.fgColors = new Map();
		for (const [key, value] of Object.entries(fgColors) as [ThemeColor, string | number][]) {
			this.fgColors.set(key, fgAnsi(value, mode));
		}
		this.bgColors = new Map();
		for (const [key, value] of Object.entries(bgColors) as [ThemeBg, string | number][]) {
			this.bgColors.set(key, bgAnsi(value, mode));
		}
		this.bgColorValues = new Map(Object.entries(bgColors) as [ThemeBg, string | number][]);
	}

	fg(color: ThemeColor, text: string): string {
		const ansi = this.fgColors.get(color);
		if (ansi === undefined) throw new Error(`Unknown theme color: ${color}`);
		if (this.mode === "none") return text;
		return `${ansi}${text}\x1b[39m`; // Reset only foreground color
	}

	bg(color: ThemeBg, text: string): string {
		const ansi = this.getBgAnsi(color);
		if (this.mode === "none") return text;
		return `${ansi}${text}\x1b[49m`; // Reset only background color
	}

	/**
	 * The tint behind an added or removed diff line, or undefined for none.
	 * Derived from the background the terminal reported (OSC 11), never a fixed
	 * RGB: with no reply, no tint, and the line is told apart by its +/− and
	 * its colour. Truecolor only, because a 256-colour cube flattens a 15%
	 * blend into black or white.
	 */
	diffTintAnsi(side: DiffSide): string | undefined {
		if (this.mode !== "truecolor") return undefined;
		const background = getDefaultTerminalColors()?.background;
		if (!background) return undefined;
		const base = DIFF_BASE[displayOptions.diffPalette][side];
		return bgAnsi(rgbToHex(blendColor(base, background, DIFF_TINT_ALPHA)), "truecolor");
	}

	/**
	 * Added 31 Oct 2026 (canvas round 2, T14): the words that changed inside a changed line, on the line's tint at twice
	 * its strength, so they read as green or red under the selection. Without truecolor, `diffWord` (reverse).
	 */
	diffWordTint(side: DiffSide, text: string): string {
		if (this.mode !== "truecolor") return this.diffWord(side, text);
		const background = getDefaultTerminalColors()?.background;
		if (!background) return this.diffWord(side, text);
		const base = DIFF_BASE[displayOptions.diffPalette][side];
		return `${bgAnsi(rgbToHex(blendColor(base, background, DIFF_TINT_ALPHA * 2)), "truecolor")}${text}\x1b[49m`;
	}

	/** The colour an added or removed line's +/− and text take: the theme's `diff.*` key, the palette, then the role. */
	diffLine(side: DiffSide, text: string): string {
		if (this.mode === "none") return text;
		const custom = this.fgColors.get((side === "added" ? "diff.added" : "diff.removed") as ThemeColor);
		if (custom !== undefined) return `${custom}${text}\x1b[39m`;
		if (displayOptions.diffPalette === "colour-blind") {
			const kind = getTerminalBackgroundKind() ?? (this.name === "light" ? "light" : "dark");
			return `${fgAnsi(COLOUR_BLIND_LINE[kind][side], this.mode)}${text}\x1b[39m`;
		}
		return this.fg(side === "added" ? "toolDiffAdded" : "toolDiffRemoved", text);
	}

	/** Whether a custom theme set `diff.added` / `diff.removed`, which win over syntax colours on diff lines. */
	hasDiffLineOverride(side: DiffSide): boolean {
		return this.fgColors.has((side === "added" ? "diff.added" : "diff.removed") as ThemeColor);
	}

	/** A changed word inside a changed line: the theme's `diff.addedWord` / `diff.removedWord`, else reverse. */
	diffWord(side: DiffSide, text: string): string {
		const custom = this.fgColors.get((side === "added" ? "diff.addedWord" : "diff.removedWord") as ThemeColor);
		if (custom !== undefined && this.mode !== "none") return `${custom}${this.bold(text)}\x1b[39m`;
		return this.inverse(text);
	}

	/** High contrast: full foreground, no dim text, state words in bold. */
	get highContrast(): boolean {
		return this.name === "high-contrast";
	}

	/** Active color depth (truecolor vs 256color). */
	get colorMode(): ColorMode {
		return this.mode;
	}

	getEditorBackgroundColor(): ((str: string) => string) | undefined {
		return this.surfaceBackgroundColor("userMessageBg");
	}

	getUserMessageBackgroundColor(): (str: string) => string {
		return this.surfaceBackgroundColor("userMessageBg");
	}

	getPopupBackgroundColor(): (str: string) => string {
		return this.surfaceBackgroundColor("toolPanelBg");
	}

	getSelectionBackgroundColor(): (str: string) => string {
		// Without colour a selection is reverse video: it survives NO_COLOR.
		if (this.mode === "none") return (str: string) => `\x1b[7m${str}\x1b[27m`;
		const terminalBg = getDefaultTerminalColors()?.background;
		const selectedBgValue = this.bgColorValues.get("selectedBg");
		// Basic ANSI colors (0-15) are terminal-defined; their rendered color is
		// unknown, so no reliable contrast computation (or blend base) exists.
		if (!terminalBg || (typeof selectedBgValue === "number" && selectedBgValue < 16)) {
			return (str: string) => this.bg("selectedBg", str);
		}
		// An empty selectedBg renders as the terminal background itself; blend
		// from there so the selection still gets an explicit contrasting color.
		const selectionRgb = colorValueToRgb(selectedBgValue) ?? terminalBg;

		// Compare against what actually renders: on 256-color terminals the
		// palette quantization can erase the contrast of the configured value,
		// and gives the blends a quantized baseline to beat.
		const terminalLuminance = luminance(terminalBg);
		const renderedSelection = colorValueToRgb(bestAnsiColor(selectionRgb, this.mode)) ?? selectionRgb;
		const selectionLuminance = luminance(renderedSelection);
		const delta = Math.abs(selectionLuminance - terminalLuminance);
		if (delta >= SELECTION_MIN_LUMINANCE_DELTA) {
			return (str: string) => this.bg("selectedBg", str);
		}

		// Blend away from the terminal background toward the endpoint on the
		// selection's side of it. When that direction cannot reach the minimum
		// delta (e.g. the selection already sits at the endpoint), fall back to
		// the opposite endpoint, which requires crossing the background.
		const endpoints = selectionLuminance >= terminalLuminance ? [WHITE, BLACK] : [BLACK, WHITE];
		let bestColor: string | number | undefined;
		let bestDelta = delta;
		for (const top of endpoints) {
			const spread = luminance(top) - selectionLuminance;
			if (spread === 0) {
				continue;
			}
			const targetLuminance = terminalLuminance + Math.sign(spread) * SELECTION_MIN_LUMINANCE_DELTA;
			const baseAlpha = Math.min(SELECTION_MAX_BLEND_ALPHA, (targetLuminance - selectionLuminance) / spread);
			// Quantize before evaluating: on 256-color terminals the palette
			// rounding can otherwise erase the delta the blend was chosen for.
			// If the direct hit undershoots, keep stepping toward the cap —
			// a stronger blend may quantize to a palette color that passes.
			const alphas: number[] = [];
			for (let alpha = baseAlpha; alpha < SELECTION_MAX_BLEND_ALPHA; alpha += SELECTION_BLEND_STEP) {
				alphas.push(alpha);
			}
			alphas.push(SELECTION_MAX_BLEND_ALPHA);
			for (const alpha of alphas) {
				const adjustedColor = bestAnsiColor(blendColor(top, selectionRgb, alpha), this.mode);
				const adjustedRgb = colorValueToRgb(adjustedColor);
				if (adjustedColor === "" || !adjustedRgb) {
					continue;
				}
				const resultDelta = Math.abs(luminance(adjustedRgb) - terminalLuminance);
				if (resultDelta >= SELECTION_MIN_LUMINANCE_DELTA - 1) {
					bestColor = adjustedColor;
					bestDelta = resultDelta;
					break;
				}
				if (resultDelta > bestDelta) {
					bestColor = adjustedColor;
					bestDelta = resultDelta;
				}
			}
			if (bestColor !== undefined && bestDelta >= SELECTION_MIN_LUMINANCE_DELTA - 1) {
				break;
			}
		}
		if (bestColor === undefined) {
			return (str: string) => this.bg("selectedBg", str);
		}
		const ansi = bgAnsi(bestColor, this.mode);
		return (str: string) => `${ansi}${str}\x1b[49m`;
	}

	private surfaceBackgroundColor(color: ThemeBg): (str: string) => string {
		if (this.mode === "none") return (str: string) => str;
		const terminalBg = getDefaultTerminalColors()?.background;
		const surfaceRgb = colorValueToRgb(this.bgColorValues.get(color));
		if (!terminalBg || !surfaceRgb) {
			return (str: string) => this.bg(color, str);
		}

		const delta = Math.abs(luminance(surfaceRgb) - luminance(terminalBg));
		if (delta >= SURFACE_MIN_LUMINANCE_DELTA) {
			return (str: string) => this.bg(color, str);
		}

		const top = isLightColor(terminalBg) ? BLACK : WHITE;
		const adjustedColor = bestAnsiColor(blendColor(top, surfaceRgb, SURFACE_CONTRAST_ALPHA), this.mode);
		if (adjustedColor === "") {
			return (str: string) => this.bg(color, str);
		}
		const ansi = bgAnsi(adjustedColor, this.mode);
		return (str: string) => `${ansi}${str}\x1b[49m`;
	}

	getAdaptiveAccentColor(): (str: string) => string {
		if (this.mode === "none") return (str: string) => `\x1b[1m${str}\x1b[22m`;
		const ansi =
			getTerminalBackgroundKind() === "light"
				? fgAnsi(bestAnsiColor(ADAPTIVE_LIGHT_BG_ACCENT, this.mode), this.mode)
				: "\x1b[36m";
		return (str: string) => `${ansi}\x1b[1m${str}\x1b[22m\x1b[39m`;
	}

	/* With colour off, chalk is at level 0 and would drop these too; NO_COLOR
	   removes colour only, so the attributes are written directly. */
	bold(text: string): string {
		return this.mode === "none" ? `\x1b[1m${text}\x1b[22m` : chalk.bold(text);
	}

	italic(text: string): string {
		return this.mode === "none" ? `\x1b[3m${text}\x1b[23m` : chalk.italic(text);
	}

	underline(text: string): string {
		return this.mode === "none" ? `\x1b[4m${text}\x1b[24m` : chalk.underline(text);
	}

	inverse(text: string): string {
		return this.mode === "none" ? `\x1b[7m${text}\x1b[27m` : chalk.inverse(text);
	}

	strikethrough(text: string): string {
		return this.mode === "none" ? `\x1b[9m${text}\x1b[29m` : chalk.strikethrough(text);
	}

	getFgAnsi(color: ThemeColor): string {
		const ansi = this.fgColors.get(color);
		if (ansi === undefined) throw new Error(`Unknown theme color: ${color}`);
		return ansi;
	}

	getBgAnsi(color: ThemeBg): string {
		const ansi = this.bgColors.get(color);
		if (ansi === undefined) throw new Error(`Unknown theme background color: ${color}`);
		// Diff backgrounds are derived from the probed background, never the theme's fixed RGB.
		if (color === "toolDiffAddedBg" || color === "toolDiffRemovedBg") {
			return (
				this.diffTintAnsi(color === "toolDiffAddedBg" ? "added" : "removed") ??
				(this.mode === "none" ? "" : "\x1b[49m")
			);
		}
		return ansi;
	}

	getColorMode(): ColorMode {
		return this.mode;
	}

	getThinkingBorderColor(
		level: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max",
	): (str: string) => string {
		// Map thinking levels to dedicated theme colors
		switch (level) {
			case "off":
				return (str: string) => this.fg("thinkingOff", str);
			case "minimal":
				return (str: string) => this.fg("thinkingMinimal", str);
			case "low":
				return (str: string) => this.fg("thinkingLow", str);
			case "medium":
				return (str: string) => this.fg("thinkingMedium", str);
			case "high":
				return (str: string) => this.fg("thinkingHigh", str);
			case "xhigh":
				return (str: string) => this.fg("thinkingXhigh", str);
			case "max":
				// Reuse the xhigh color: a dedicated max color would touch every theme preset.
				return (str: string) => this.fg("thinkingXhigh", str);
			default:
				return (str: string) => this.fg("thinkingOff", str);
		}
	}

	getBashModeBorderColor(): (str: string) => string {
		return (str: string) => this.fg("bashMode", str);
	}
}

// ============================================================================
// Theme Loading
// ============================================================================

let BUILTIN_THEMES: Record<string, ThemeJson> | undefined;

function getBuiltinThemes(): Record<string, ThemeJson> {
	if (!BUILTIN_THEMES) {
		const themesDir = getThemesDir();
		const relayPath = path.join(themesDir, "relay.json");
		const darkPath = path.join(themesDir, "dark.json");
		const lightPath = path.join(themesDir, "light.json");
		const highContrastPath = path.join(themesDir, "high-contrast.json");
		BUILTIN_THEMES = {
			relay: JSON.parse(fs.readFileSync(relayPath, "utf-8")) as ThemeJson,
			dark: JSON.parse(fs.readFileSync(darkPath, "utf-8")) as ThemeJson,
			light: JSON.parse(fs.readFileSync(lightPath, "utf-8")) as ThemeJson,
			"high-contrast": JSON.parse(fs.readFileSync(highContrastPath, "utf-8")) as ThemeJson,
		};
	}
	return BUILTIN_THEMES;
}

/**
 * `~/.relay/themes`: the short home for a person's own themes (M05). A file
 * here may set only the colours it changes and name the theme it builds on
 * with `"extends"` (relay, dark, light or high-contrast; relay by default).
 * RELAY_THEMES_DIR moves it, for tests.
 */
export function getUserThemesDir(): string {
	return process.env.RELAY_THEMES_DIR || path.join(os.homedir(), ".relay", "themes");
}

/** Where a person's own themes live, the newest place first. */
function getCustomThemeDirs(): string[] {
	return [getUserThemesDir(), getCustomThemesDir()];
}

function findCustomThemeFile(name: string): string | undefined {
	for (const dir of getCustomThemeDirs()) {
		const file = path.join(dir, `${name}.json`);
		if (fs.existsSync(file)) return file;
	}
	return undefined;
}

export function getAvailableThemes(): string[] {
	const themes = new Set<string>(Object.keys(getBuiltinThemes()));
	for (const customThemesDir of getCustomThemeDirs()) {
		if (!fs.existsSync(customThemesDir)) continue;
		for (const file of fs.readdirSync(customThemesDir)) {
			if (file.endsWith(".json")) {
				themes.add(file.slice(0, -5));
			}
		}
	}
	for (const name of registeredThemes.keys()) {
		themes.add(name);
	}
	return Array.from(themes).sort();
}

export interface ThemeInfo {
	name: string;
	path: string | undefined;
}

export function getAvailableThemesWithPaths(): ThemeInfo[] {
	const themesDir = getThemesDir();
	const customThemesDir = getCustomThemesDir();
	const result: ThemeInfo[] = [];

	// Built-in themes
	for (const name of Object.keys(getBuiltinThemes())) {
		result.push({ name, path: path.join(themesDir, `${name}.json`) });
	}

	// Custom themes, ~/.relay/themes first
	for (const dir of [getUserThemesDir(), customThemesDir]) {
		if (!fs.existsSync(dir)) continue;
		for (const file of fs.readdirSync(dir)) {
			if (file.endsWith(".json")) {
				const name = file.slice(0, -5);
				if (!result.some((t) => t.name === name)) {
					result.push({ name, path: path.join(dir, file) });
				}
			}
		}
	}

	for (const [name, theme] of registeredThemes.entries()) {
		if (!result.some((t) => t.name === name)) {
			result.push({ name, path: theme.sourcePath });
		}
	}

	return result.sort((a, b) => a.name.localeCompare(b.name));
}

function parseThemeJson(label: string, json: unknown): ThemeJson {
	if (!validateThemeJson) {
		// Validator not loaded yet (first custom-theme parse during startup):
		// apply a minimal structural check now and report full schema errors
		// asynchronously once the validator is ready.
		const colors = (json as Partial<ThemeJson> | null)?.colors;
		if (!json || typeof json !== "object" || !colors || typeof colors !== "object") {
			throw new Error(`Invalid theme "${label}": expected a JSON object with a "colors" object`);
		}
		void preloadThemeValidator().then(() => {
			try {
				parseThemeJson(label, json);
			} catch (error) {
				console.error(error instanceof Error ? error.message : String(error));
			}
		});
		return json as ThemeJson;
	}
	if (!validateThemeJson.Check(json)) {
		const errors = Array.from(validateThemeJson.Errors(json));
		const missingColors = new Set<string>();
		const otherErrors: string[] = [];

		for (const error of errors) {
			if (error.keyword === "required" && error.instancePath === "/colors") {
				const requiredProperties = (error.params as { requiredProperties?: string[] }).requiredProperties;
				for (const requiredProperty of requiredProperties ?? []) {
					missingColors.add(requiredProperty);
				}
				continue;
			}

			const path = error.instancePath || "/";
			otherErrors.push(`  - ${path}: ${error.message}`);
		}

		let errorMessage = `Invalid theme "${label}":\n`;
		if (missingColors.size > 0) {
			errorMessage += "\nMissing required color tokens:\n";
			errorMessage += Array.from(missingColors)
				.sort()
				.map((color) => `  - ${color}`)
				.join("\n");
			errorMessage += '\n\nPlease add these colors to your theme\'s "colors" object.';
			errorMessage += "\nSee the built-in themes (dark.json, light.json) for reference values.";
		}
		if (otherErrors.length > 0) {
			errorMessage += `\n\nOther errors:\n${otherErrors.join("\n")}`;
		}

		throw new Error(errorMessage);
	}

	return json as ThemeJson;
}

function parseThemeJsonContent(label: string, content: string): ThemeJson {
	let json: unknown;
	try {
		json = JSON.parse(content);
	} catch (error) {
		throw new Error(`Failed to parse theme ${label}: ${error}`);
	}
	return parseThemeJson(label, json);
}

function loadThemeJson(name: string): ThemeJson {
	const builtinThemes = getBuiltinThemes();
	if (name in builtinThemes) {
		return builtinThemes[name];
	}
	const registeredTheme = registeredThemes.get(name);
	if (registeredTheme?.sourcePath) {
		const content = fs.readFileSync(registeredTheme.sourcePath, "utf-8");
		return parseThemeJsonContent(registeredTheme.sourcePath, content);
	}
	if (registeredTheme) {
		throw new Error(`Theme "${name}" does not have a source path for export`);
	}
	const themePath = findCustomThemeFile(name);
	if (!themePath) {
		throw new Error(`Theme not found: ${name}`);
	}
	const content = fs.readFileSync(themePath, "utf-8");
	return parseThemeJsonContent(name, extendThemeContent(name, content, themePath));
}

/**
 * Lay a short theme over the one it extends. A file in ~/.relay/themes extends
 * relay unless it says otherwise; a file elsewhere extends only when it names
 * `"extends"`, so a full theme written for the old place reads exactly as before.
 */
function extendThemeContent(name: string, content: string, themePath: string): string {
	let json: Record<string, unknown>;
	try {
		json = JSON.parse(content) as Record<string, unknown>;
	} catch {
		return content; // parseThemeJsonContent reports the syntax error
	}
	if (!json || typeof json !== "object") return content;
	const inUserDir = path.dirname(themePath) === getUserThemesDir();
	const extendsName = typeof json.extends === "string" ? json.extends : inUserDir ? "relay" : undefined;
	if (!extendsName) return content;
	const builtins = getBuiltinThemes();
	const base = builtins[extendsName];
	if (!base || extendsName === name) {
		throw new Error(`Theme "${name}" extends "${extendsName}", which is not a built-in theme`);
	}
	const { extends: _extends, ...rest } = json;
	const merged = {
		...base,
		...rest,
		name: typeof rest.name === "string" ? rest.name : name,
		vars: { ...(base.vars ?? {}), ...((rest.vars as Record<string, unknown> | undefined) ?? {}) },
		colors: { ...base.colors, ...((rest.colors as Record<string, unknown> | undefined) ?? {}) },
	};
	return JSON.stringify(merged);
}

function createTheme(themeJson: ThemeJson, mode?: ColorMode, sourcePath?: string): Theme {
	const colorMode = mode ?? (displayOptions.color ? detectColorMode() : "none");
	const resolvedColors = resolveThemeColors(themeJson.colors, themeJson.vars);
	const fgColors: Record<ThemeColor, string | number> = {} as Record<ThemeColor, string | number>;
	const bgColors: Record<ThemeBg, string | number> = {} as Record<ThemeBg, string | number>;
	const bgColorKeys: Set<string> = new Set([
		"selectedBg",
		"userMessageBg",
		"customMessageBg",
		"toolPendingBg",
		"toolSuccessBg",
		"toolErrorBg",
		"toolDiffAddedBg",
		"toolDiffRemovedBg",
		"toolPanelBg",
	]);
	for (const [key, value] of Object.entries(resolvedColors)) {
		if (bgColorKeys.has(key)) {
			bgColors[key as ThemeBg] = value;
		} else {
			fgColors[key as ThemeColor] = value;
		}
	}
	return new Theme(fgColors, bgColors, colorMode, {
		name: themeJson.name,
		sourcePath,
	});
}

export function loadThemeFromPath(themePath: string, mode?: ColorMode): Theme {
	const content = fs.readFileSync(themePath, "utf-8");
	const name = path.basename(themePath, ".json");
	const themeJson = parseThemeJsonContent(themePath, extendThemeContent(name, content, themePath));
	return createTheme(themeJson, mode, themePath);
}

function loadTheme(name: string, mode?: ColorMode): Theme {
	const registeredTheme = registeredThemes.get(name);
	if (registeredTheme) {
		return registeredTheme;
	}
	const themeJson = loadThemeJson(name);
	return createTheme(themeJson, mode);
}

export function getThemeByName(name: string): Theme | undefined {
	try {
		return loadTheme(name);
	} catch {
		return undefined;
	}
}

function detectTerminalBackground(): "dark" | "light" {
	return getTerminalBackgroundKind() ?? "dark";
}

function getDefaultTheme(): string {
	// Relay's brand theme is dark-first; only fall back to light when the
	// terminal is light.
	return detectTerminalBackground() === "light" ? "light" : "relay";
}

// ============================================================================
// Global Theme Instance
// ============================================================================

// Use globalThis to share theme across module loaders (tsx + jiti in dev mode)
const THEME_KEY = Symbol.for("@relay/coding-agent:theme");

// Export theme as a getter that reads from globalThis
// This ensures all module instances (tsx, jiti) see the same theme
export const theme: Theme = new Proxy({} as Theme, {
	get(_target, prop) {
		const t = (globalThis as Record<symbol, Theme>)[THEME_KEY];
		if (!t) throw new Error("Theme not initialized. Call initTheme() first.");
		return (t as unknown as Record<string | symbol, unknown>)[prop];
	},
});

function setGlobalTheme(t: Theme): void {
	(globalThis as Record<symbol, Theme>)[THEME_KEY] = t;
}

let currentThemeName: string | undefined;
let currentThemeIsAutomatic = false;
let themeWatcher: fs.FSWatcher | undefined;
let themeReloadTimer: NodeJS.Timeout | undefined;
let onThemeChangeCallback: (() => void) | undefined;
const registeredThemes = new Map<string, Theme>();

onDefaultTerminalColorsChange(() => {
	if (currentThemeIsAutomatic) {
		const name = getDefaultTheme();
		if (name !== currentThemeName) {
			currentThemeName = name;
			try {
				setGlobalTheme(loadTheme(name));
			} catch {
				currentThemeName = "dark";
				setGlobalTheme(loadTheme("dark"));
			}
		}
	}
	if (onThemeChangeCallback) {
		onThemeChangeCallback();
	}
});

export function setRegisteredThemes(themes: Theme[]): void {
	registeredThemes.clear();
	for (const theme of themes) {
		if (theme.name) {
			registeredThemes.set(theme.name, theme);
		}
	}
}

type CodeHighlighterModule = typeof import("./code-highlighter.js");
let codeHighlighter: CodeHighlighterModule | undefined;
let codeHighlighterPromise: Promise<void> | undefined;

/**
 * Start loading the syntax highlighter (cli-highlight pulls in all of
 * highlight.js, ~350ms) off the startup-critical import path. highlightCode
 * falls back to unhighlighted output until the load completes; await this
 * before the first render to guarantee highlighted code blocks.
 */
export function preloadCodeHighlighter(): Promise<void> {
	codeHighlighterPromise ??= import("./code-highlighter.js").then((module) => {
		codeHighlighter = module;
	});
	return codeHighlighterPromise;
}

let themeFallbackWarned = false;

export function initTheme(themeName?: string, enableWatcher: boolean = false): void {
	void preloadCodeHighlighter();
	void preloadThemeValidator();
	const name = themeName ?? getDefaultTheme();
	currentThemeName = name;
	currentThemeIsAutomatic = themeName === undefined;
	try {
		setGlobalTheme(loadTheme(name));
		if (enableWatcher) {
			startThemeWatcher();
		}
	} catch (error) {
		/* Fall back to dark, but SAY SO. Silence here means a single bad reference
		   in a theme file swaps the user's entire palette for another one with no
		   explanation — which is exactly how a one-word typo in relay.json served
		   the dark theme to everybody and looked like nothing had happened. Warned
		   once so a broken custom theme cannot spam a render loop. */
		if (!themeFallbackWarned) {
			themeFallbackWarned = true;
			const reason = error instanceof Error ? error.message : String(error);
			console.error(`Could not load theme "${name}" — using dark instead. ${reason}`);
		}
		currentThemeName = "dark";
		setGlobalTheme(loadTheme("dark"));
		// Don't start watcher for fallback theme
	}
}

export function setTheme(name: string, enableWatcher: boolean = false): { success: boolean; error?: string } {
	currentThemeName = name;
	currentThemeIsAutomatic = false;
	try {
		setGlobalTheme(loadTheme(name));
		if (enableWatcher) {
			startThemeWatcher();
		}
		if (onThemeChangeCallback) {
			onThemeChangeCallback();
		}
		return { success: true };
	} catch (error) {
		// Theme is invalid - fall back to dark theme
		currentThemeName = "dark";
		setGlobalTheme(loadTheme("dark"));
		// Don't start watcher for fallback theme
		return {
			success: false,
			error: error instanceof Error ? error.message : String(error),
		};
	}
}

export function setThemeInstance(themeInstance: Theme): void {
	setGlobalTheme(themeInstance);
	currentThemeName = "<in-memory>";
	currentThemeIsAutomatic = false;
	stopThemeWatcher(); // Can't watch a direct instance
	if (onThemeChangeCallback) {
		onThemeChangeCallback();
	}
}

export function onThemeChange(callback: () => void): void {
	onThemeChangeCallback = callback;
	if (getDefaultTerminalColors()) {
		callback();
	}
}

function startThemeWatcher(): void {
	stopThemeWatcher();

	// Only watch if it's a custom theme (not built-in)
	if (!currentThemeName || currentThemeName in getBuiltinThemes()) {
		return;
	}

	const watchedThemeName = currentThemeName;
	const watchedFileName = `${watchedThemeName}.json`;
	// Only watch if the file exists
	const themeFile = findCustomThemeFile(watchedThemeName);
	if (!themeFile) {
		return;
	}
	const customThemesDir = path.dirname(themeFile);

	const scheduleReload = () => {
		if (themeReloadTimer) {
			clearTimeout(themeReloadTimer);
		}
		themeReloadTimer = setTimeout(() => {
			themeReloadTimer = undefined;

			// Ignore stale timers after switching themes or stopping the watcher
			if (currentThemeName !== watchedThemeName) {
				return;
			}

			// Keep the last successfully loaded theme active if the file is temporarily missing
			if (!fs.existsSync(themeFile)) {
				return;
			}

			try {
				// Reload the theme from disk and refresh the registry cache
				const reloadedTheme = loadThemeFromPath(themeFile);
				registeredThemes.set(watchedThemeName, reloadedTheme);
				setGlobalTheme(reloadedTheme);
				// Notify callback (to invalidate UI)
				if (onThemeChangeCallback) {
					onThemeChangeCallback();
				}
			} catch (_error) {
				// Ignore errors (file might be in invalid state while being edited)
			}
		}, 100);
	};

	themeWatcher =
		watchWithErrorHandler(
			customThemesDir,
			(_eventType, filename) => {
				if (currentThemeName !== watchedThemeName) {
					return;
				}
				if (!filename) {
					scheduleReload();
					return;
				}
				if (filename !== watchedFileName) {
					return;
				}
				scheduleReload();
			},
			() => {
				closeWatcher(themeWatcher);
				themeWatcher = undefined;
			},
		) ?? undefined;
}

export function stopThemeWatcher(): void {
	if (themeReloadTimer) {
		clearTimeout(themeReloadTimer);
		themeReloadTimer = undefined;
	}
	closeWatcher(themeWatcher);
	themeWatcher = undefined;
}

// ============================================================================
// HTML Export Helpers
// ============================================================================

/**
 * Convert a 256-color index to hex string.
 * Indices 0-15: basic colors (approximate)
 * Indices 16-231: 6x6x6 color cube
 * Indices 232-255: grayscale ramp
 */
function ansi256ToHex(index: number): string {
	// Basic colors (0-15) - approximate common terminal values
	const basicColors = [
		"#000000",
		"#800000",
		"#008000",
		"#808000",
		"#000080",
		"#800080",
		"#008080",
		"#c0c0c0",
		"#808080",
		"#ff0000",
		"#00ff00",
		"#ffff00",
		"#0000ff",
		"#ff00ff",
		"#00ffff",
		"#ffffff",
	];
	if (index < 16) {
		return basicColors[index];
	}

	// Color cube (16-231): 6x6x6 = 216 colors
	if (index < 232) {
		const cubeIndex = index - 16;
		const r = Math.floor(cubeIndex / 36);
		const g = Math.floor((cubeIndex % 36) / 6);
		const b = cubeIndex % 6;
		const toHex = (n: number) => (n === 0 ? 0 : 55 + n * 40).toString(16).padStart(2, "0");
		return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
	}

	// Grayscale (232-255): 24 shades
	const gray = 8 + (index - 232) * 10;
	const grayHex = gray.toString(16).padStart(2, "0");
	return `#${grayHex}${grayHex}${grayHex}`;
}

/**
 * Get resolved theme colors as CSS-compatible hex strings.
 * Used by HTML export to generate CSS custom properties.
 */
export function getResolvedThemeColors(themeName?: string): Record<string, string> {
	const name = themeName ?? currentThemeName ?? getDefaultTheme();
	const isLight = name === "light";
	const themeJson = loadThemeJson(name);
	const resolved = resolveThemeColors(themeJson.colors, themeJson.vars);

	// Default text color for empty values (terminal uses default fg color)
	const defaultText = isLight ? "#000000" : "#e5e5e7";

	const cssColors: Record<string, string> = {};
	for (const [key, value] of Object.entries(resolved)) {
		if (typeof value === "number") {
			cssColors[key] = ansi256ToHex(value);
		} else if (value === "") {
			// Empty means default terminal color - use sensible fallback for HTML
			cssColors[key] = defaultText;
		} else {
			cssColors[key] = value;
		}
	}
	return cssColors;
}

/**
 * Check if a theme is a "light" theme (for CSS that needs light/dark variants).
 */
export function isLightTheme(themeName?: string): boolean {
	// Currently just check the name - could be extended to analyze colors
	return themeName === "light";
}

/**
 * Get explicit export colors from theme JSON, if specified.
 * Returns undefined for each color that isn't explicitly set.
 */
export function getThemeExportColors(themeName?: string): {
	pageBg?: string;
	cardBg?: string;
	infoBg?: string;
} {
	const name = themeName ?? currentThemeName ?? getDefaultTheme();
	try {
		const themeJson = loadThemeJson(name);
		const exportSection = themeJson.export;
		if (!exportSection) return {};

		const vars = themeJson.vars ?? {};
		const resolve = (value: ColorValue | undefined): string | undefined => {
			if (value === undefined) return undefined;
			const resolved = resolveVarRefs(value, vars);
			if (typeof resolved === "number") return ansi256ToHex(resolved);
			if (resolved === "") return undefined;
			return resolved;
		};

		return {
			pageBg: resolve(exportSection.pageBg),
			cardBg: resolve(exportSection.cardBg),
			infoBg: resolve(exportSection.infoBg),
		};
	} catch {
		return {};
	}
}

// ============================================================================
// TUI Helpers
// ============================================================================

type CliHighlightTheme = Record<string, (s: string) => string>;

let cachedHighlightThemeFor: Theme | undefined;
let cachedCliHighlightTheme: CliHighlightTheme | undefined;

function buildCliHighlightTheme(t: Theme): CliHighlightTheme {
	return {
		keyword: (s: string) => t.fg("syntaxKeyword", s),
		built_in: (s: string) => t.fg("syntaxType", s),
		literal: (s: string) => t.fg("syntaxNumber", s),
		number: (s: string) => t.fg("syntaxNumber", s),
		string: (s: string) => t.fg("syntaxString", s),
		comment: (s: string) => t.fg("syntaxComment", s),
		function: (s: string) => t.fg("syntaxFunction", s),
		title: (s: string) => t.fg("syntaxFunction", s),
		class: (s: string) => t.fg("syntaxType", s),
		type: (s: string) => t.fg("syntaxType", s),
		attr: (s: string) => t.fg("syntaxVariable", s),
		variable: (s: string) => t.fg("syntaxVariable", s),
		params: (s: string) => t.fg("syntaxVariable", s),
		operator: (s: string) => t.fg("syntaxOperator", s),
		punctuation: (s: string) => t.fg("syntaxPunctuation", s),
	};
}

function getCliHighlightTheme(t: Theme): CliHighlightTheme {
	if (cachedHighlightThemeFor !== t || !cachedCliHighlightTheme) {
		cachedHighlightThemeFor = t;
		cachedCliHighlightTheme = buildCliHighlightTheme(t);
	}
	return cachedCliHighlightTheme;
}

/**
 * Highlight code with syntax coloring based on file extension or language.
 * Returns array of highlighted lines.
 */
/** Past about 512 KB or 10k lines a file is drawn without syntax colours (M05); diff colours stay. */
export const SYNTAX_HIGHLIGHT_MAX_BYTES = 512 * 1024;
export const SYNTAX_HIGHLIGHT_MAX_LINES = 10_000;

export function isTooLargeToHighlight(code: string): boolean {
	if (code.length > SYNTAX_HIGHLIGHT_MAX_BYTES) return true;
	let lines = 1;
	for (let i = code.indexOf("\n"); i !== -1; i = code.indexOf("\n", i + 1)) {
		if (++lines > SYNTAX_HIGHLIGHT_MAX_LINES) return true;
	}
	return false;
}

export function highlightCode(code: string, lang?: string): string[] {
	// The highlighter loads lazily; until then render the block unhighlighted.
	const highlighter = isTooLargeToHighlight(code) ? undefined : codeHighlighter;
	// Validate language before highlighting to avoid stderr spam from cli-highlight
	const validLang = lang && highlighter?.supportsLanguage(lang) ? lang : undefined;
	// Skip highlighting when no valid language is specified. cli-highlight's
	// auto-detection is unreliable and can misidentify prose as AppleScript,
	// LiveCodeServer, etc., coloring random English words as keywords.
	if (!highlighter || !validLang) {
		return code.split("\n").map((line) => theme.fg("mdCodeBlock", line));
	}
	const opts = {
		language: validLang,
		ignoreIllegals: true,
		theme: getCliHighlightTheme(theme),
	};
	try {
		return highlighter.highlight(code, opts).split("\n");
	} catch {
		return code.split("\n");
	}
}

/**
 * Get language identifier from file path extension.
 */
export function getLanguageFromPath(filePath: string): string | undefined {
	const ext = filePath.split(".").pop()?.toLowerCase();
	if (!ext) return undefined;

	const extToLang: Record<string, string> = {
		ts: "typescript",
		tsx: "typescript",
		js: "javascript",
		jsx: "javascript",
		mjs: "javascript",
		cjs: "javascript",
		py: "python",
		rb: "ruby",
		rs: "rust",
		go: "go",
		java: "java",
		kt: "kotlin",
		swift: "swift",
		c: "c",
		h: "c",
		cpp: "cpp",
		cc: "cpp",
		cxx: "cpp",
		hpp: "cpp",
		cs: "csharp",
		php: "php",
		sh: "bash",
		bash: "bash",
		zsh: "bash",
		fish: "fish",
		ps1: "powershell",
		sql: "sql",
		html: "html",
		htm: "html",
		css: "css",
		scss: "scss",
		sass: "sass",
		less: "less",
		json: "json",
		yaml: "yaml",
		yml: "yaml",
		toml: "toml",
		xml: "xml",
		md: "markdown",
		markdown: "markdown",
		dockerfile: "dockerfile",
		makefile: "makefile",
		cmake: "cmake",
		lua: "lua",
		perl: "perl",
		r: "r",
		scala: "scala",
		clj: "clojure",
		ex: "elixir",
		exs: "elixir",
		erl: "erlang",
		hs: "haskell",
		ml: "ocaml",
		vim: "vim",
		graphql: "graphql",
		proto: "protobuf",
		tf: "hcl",
		hcl: "hcl",
	};

	return extToLang[ext];
}

export function getMarkdownTheme(): MarkdownTheme {
	return {
		heading: (text: string) => theme.fg("mdHeading", text),
		link: (text: string) => theme.fg("mdLink", text),
		linkUrl: (text: string) => theme.fg("mdLinkUrl", text),
		code: (text: string) => theme.fg("mdCode", text),
		codeBlock: (text: string) => theme.fg("mdCodeBlock", text),
		codeBlockBorder: (text: string) => theme.fg("mdCodeBlockBorder", text),
		quote: (text: string) => theme.fg("mdQuote", text),
		quoteBorder: (text: string) => theme.fg("mdQuoteBorder", text),
		hr: (text: string) => theme.fg("mdHr", text),
		listBullet: (text: string) => theme.fg("mdListBullet", text),
		bold: (text: string) => theme.bold(text),
		italic: (text: string) => theme.italic(text),
		underline: (text: string) => theme.underline(text),
		strikethrough: (text: string) => chalk.strikethrough(text),
		math: (text: string) => theme.fg("mdCode", text),
		mathBlock: (text: string) => theme.fg("mdCodeBlock", text),
		highlightCode: (code: string, lang?: string): string[] => {
			// The highlighter loads lazily; until then render the block unhighlighted.
			const highlighter = isTooLargeToHighlight(code) ? undefined : codeHighlighter;
			// Validate language before highlighting to avoid stderr spam from cli-highlight
			const validLang = lang && highlighter?.supportsLanguage(lang) ? lang : undefined;
			// Skip highlighting when no valid language is specified. cli-highlight's
			// auto-detection is unreliable and can misidentify prose as AppleScript,
			// LiveCodeServer, etc., coloring random English words as keywords.
			if (!highlighter || !validLang) {
				return code.split("\n").map((line) => theme.fg("mdCodeBlock", line));
			}
			const opts = {
				language: validLang,
				ignoreIllegals: true,
				theme: getCliHighlightTheme(theme),
			};
			try {
				return highlighter.highlight(code, opts).split("\n");
			} catch {
				return code.split("\n").map((line) => theme.fg("mdCodeBlock", line));
			}
		},
	};
}

export function getSelectListTheme(): FileListTheme {
	return {
		selectedPrefix: (text: string) => theme.fg("accent", text),
		selectedText: (text: string) => theme.fg("accent", text),
		// T05: the @ list's selected row, on the selection tint.
		selectedRow: (text: string) => theme.bg("selectedBg", theme.fg("text", text)),
		description: (text: string) => theme.fg("muted", text),
		argumentHint: (text: string) => theme.fg("mdCode", text),
		sourceTag: (text: string) => theme.fg("dim", text),
		scrollInfo: (text: string) => theme.fg("muted", text),
		noMatch: (text: string) => theme.fg("muted", text),
	};
}

export function getEditorTheme(): EditorTheme {
	return {
		borderColor: (text: string) => theme.fg("borderMuted", text),
		backgroundColor: theme.getEditorBackgroundColor(),
		autocompleteBackgroundColor: (text: string) => theme.getPopupBackgroundColor()(text),
		selectList: getSelectListTheme(),
		commandColor: (text: string) => theme.fg("accent", text),
	};
}

/**
 * The chat's own prompt (T00, the bottom three rows): the input between two rules in the rule colour, on the terminal's
 * own background, never a painted surface.
 */
export function getPromptEditorTheme(): EditorTheme {
	return { ...getEditorTheme(), backgroundColor: undefined };
}

export function getSettingsListTheme(): import("@relay/tui").SettingsListTheme {
	return {
		label: (text: string, selected: boolean) => (selected ? theme.fg("accent", text) : text),
		value: (text: string, selected: boolean) => (selected ? theme.fg("accent", text) : theme.fg("muted", text)),
		description: (text: string) => theme.fg("dim", text),
		cursor: theme.fg("accent", "› "),
		hint: (text: string) => theme.fg("dim", text),
	};
}
