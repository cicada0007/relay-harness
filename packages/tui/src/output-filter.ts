/**
 * The last word on what reaches the screen: colour off, and ASCII only.
 *
 * Every frame the TUI draws passes through ProcessTerminal.write, so this is the
 * one place that can promise "no colour" and "no Unicode marks" for every
 * component at once, including the ones that write their own SGR codes.
 *
 * - Colour off strips only the colour parts of each SGR sequence (30–37, 39,
 *   40–47, 49, 90–97, 100–107, and the 38/48/58 extended forms). Bold, dim,
 *   italic, underline and reverse survive, because the design says NO_COLOR
 *   removes colour and nothing else: "needs your answer" is drawn in reverse.
 * - ASCII folds box drawing, the braille spinner and the state marks to one
 *   ASCII character each. Every mapping is one cell to one cell, so the
 *   renderer's width maths never moves.
 */

export interface OutputStyle {
	/** False strips colour from every SGR sequence written to the terminal. */
	color: boolean;
	/** True folds box drawing, spinner and marks to ASCII. */
	ascii: boolean;
}

let outputStyle: OutputStyle = { color: true, ascii: false };

export function setOutputStyle(style: Partial<OutputStyle>): void {
	outputStyle = { ...outputStyle, ...style };
}

export function getOutputStyle(): OutputStyle {
	return { ...outputStyle };
}

/** Apply the current output style to one write. A no-op in the default style. */
export function applyOutputStyle(data: string, style: OutputStyle = outputStyle): string {
	let out = data;
	if (!style.color) out = stripColorSgr(out);
	if (style.ascii) out = foldToAscii(out);
	return out;
}

const SGR = /\x1b\[([0-9;:]*)m/g;

/**
 * Remove colour from SGR sequences and keep every other attribute.
 * A sequence left with nothing is dropped; a reset (`ESC[m`, `ESC[0m`) is kept.
 */
export function stripColorSgr(data: string): string {
	if (!data.includes("\x1b[")) return data;
	return data.replace(SGR, (whole, params: string) => {
		if (params === "" || params === "0") return whole;
		const parts = params.split(/[;:]/);
		const kept: string[] = [];
		for (let i = 0; i < parts.length; i++) {
			const code = Number(parts[i] === "" ? "0" : parts[i]);
			if (code === 38 || code === 48 || code === 58) {
				// 38;5;n or 38;2;r;g;b (the colon forms split the same way).
				const kind = Number(parts[i + 1]);
				i += kind === 5 ? 2 : kind === 2 ? 4 : 1;
				continue;
			}
			if (
				(code >= 30 && code <= 37) ||
				code === 39 ||
				(code >= 40 && code <= 47) ||
				code === 49 ||
				code === 59 ||
				(code >= 90 && code <= 97) ||
				(code >= 100 && code <= 107)
			) {
				continue;
			}
			kept.push(String(code));
		}
		return kept.length === 0 ? "" : `\x1b[${kept.join(";")}m`;
	});
}

const SPINNER_ASCII = ["|", "/", "-", "\\"];

/** One-cell replacements. Anything not listed is left alone, so text in other scripts survives. */
const ASCII_MAP: Record<string, string> = {
	"✓": "v",
	"✔": "v",
	"✗": "x",
	"✘": "x",
	"×": "x",
	"○": "o",
	"◯": "o",
	"●": "*",
	"◌": "o",
	"◷": "@",
	"◇": "~",
	"◆": "*",
	"•": "*",
	"·": ".",
	"…": ".",
	"⋮": ":",
	"−": "-",
	"–": "-",
	"—": "-",
	"›": ">",
	"‹": "<",
	"❯": ">",
	"→": ">",
	"←": "<",
	"↑": "^",
	"↓": "v",
	"↻": "@",
	"↵": "<",
	"⇥": ">",
	"⇧": "^",
	"“": '"',
	"”": '"',
	"‘": "'",
	"’": "'",
	"▪": "#",
	"■": "#",
	"▮": "#",
	"▯": ".",
	"□": ".",
	"▫": ".",
	"⚠": "!",
	"░": ".",
	"▒": ":",
	"▓": "#",
	"█": "#",
};

function foldChar(ch: string): string | undefined {
	const mapped = ASCII_MAP[ch];
	if (mapped !== undefined) return mapped;
	const cp = ch.codePointAt(0) ?? 0;
	// Braille patterns: the spinner. Each frame folds to | / - \ in turn.
	if (cp >= 0x2800 && cp <= 0x28ff) {
		return SPINNER_ASCII[cp % SPINNER_ASCII.length];
	}
	// Box drawing.
	if (cp >= 0x2500 && cp <= 0x257f) {
		if (
			cp <= 0x2501 ||
			(cp >= 0x2504 && cp <= 0x2505) ||
			(cp >= 0x2508 && cp <= 0x2509) ||
			(cp >= 0x254c && cp <= 0x254d) ||
			cp === 0x2550 ||
			cp === 0x2574 ||
			cp === 0x2576 ||
			cp === 0x2578 ||
			cp === 0x257a ||
			cp === 0x257c ||
			cp === 0x257e
		) {
			return "-";
		}
		if (
			(cp >= 0x2502 && cp <= 0x2503) ||
			(cp >= 0x2506 && cp <= 0x2507) ||
			(cp >= 0x250a && cp <= 0x250b) ||
			(cp >= 0x254e && cp <= 0x254f) ||
			cp === 0x2551 ||
			cp === 0x2575 ||
			cp === 0x2577 ||
			cp === 0x2579 ||
			cp === 0x257b ||
			cp === 0x257d ||
			cp === 0x257f
		) {
			return "|";
		}
		return "+";
	}
	// Block elements other than the shades above: eighth blocks in meters.
	if (cp >= 0x2580 && cp <= 0x259f) return "=";
	return undefined;
}

// Only characters the map or the ranges cover; everything else is skipped quickly.
const FOLDABLE =
	/[\u00b7\u00d7\u2013\u2014\u2018\u2019\u201c\u201d\u2022\u2026\u2039\u203a\u2190-\u21ff\u2212\u22ee\u2500-\u25ff\u2713-\u2718\u276f\u26a0\u2800-\u28ff]/gu;

/** Fold box drawing, the braille spinner and Relay's marks to ASCII, one cell for one cell. */
export function foldToAscii(data: string): string {
	return data.replace(FOLDABLE, (ch) => foldChar(ch) ?? ch);
}
