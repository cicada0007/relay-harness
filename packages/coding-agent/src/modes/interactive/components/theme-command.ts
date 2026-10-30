/**
 * M05 · `/theme` (match the canvas, 30 Oct 2026). One command for how Relay looks, saved in the global settings and in
 * force at once:
 *
 *     /theme                    says what is in force: theme = auto · diff colours = default
 *     /theme auto               follows the terminal's background (OSC 11), re-probed on focus
 *     /theme light | dark       one palette whatever the background
 *     /theme high-contrast      full foreground, no dim text, state words in bold
 *     /theme colour-blind       diffs in blue (added) and orange (removed), following light and dark
 *     /theme default            diffs in green and red again
 *
 * NO_COLOR, --no-color, TERM=dumb and --ascii are the terminal's and the command line's, not settings: /theme does not
 * change them, and says so when colour is off.
 */

import { SettingsManager } from "../../../core/settings-manager.js";
import { parseDiffPalette } from "../theme/display.js";
import { applyDisplayOptions, getDisplayOptions, initTheme, setTheme } from "../theme/theme.js";
import type { ChatViewContext } from "./overlay-ports.js";

/** The theme names /theme takes, and the palette each loads ("dark" is Relay's own dark palette). */
const THEMES: Record<string, string | undefined> = {
	auto: undefined,
	light: "light",
	dark: "relay",
	"high-contrast": "high-contrast",
};

export interface ThemePorts {
	/** Saves the theme (undefined is auto) and the diff palette to the global settings. */
	saveTheme(name: string | undefined): void;
	saveDiffColors(value: "default" | "colour-blind"): void;
	/** The theme now in settings (undefined is auto). */
	savedTheme(): string | undefined;
}

function settingsPorts(cwd: string): ThemePorts {
	let manager: SettingsManager | undefined;
	const settings = () => {
		manager ??= SettingsManager.create(cwd);
		return manager;
	};
	return {
		saveTheme: (name) => (name === undefined ? settings().clearTheme() : settings().setTheme(name)),
		saveDiffColors: (value) => settings().setDiffColors(value),
		savedTheme: () => settings().getTheme(),
	};
}

/** What is in force, in M05's own words: "theme = auto · diff colours = colour-blind safe". */
export function themeState(savedTheme: string | undefined): string {
	const name =
		savedTheme === undefined
			? "auto"
			: (Object.entries(THEMES).find(([, file]) => file === savedTheme)?.[0] ?? savedTheme);
	const diff = getDisplayOptions().diffPalette === "colour-blind" ? "colour-blind safe" : "default";
	const colour = getDisplayOptions().color ? "" : " · NO_COLOR honoured";
	return `theme = ${name} · diff colours = ${diff}${colour}`;
}

/** Applies one /theme word. Returns the line to show, or undefined when the word is not one /theme takes. */
export function applyThemeWord(word: string, ports: ThemePorts): string | undefined {
	const choice = word
		.trim()
		.toLowerCase()
		.replace(/\s+safe$/u, "");
	if (choice in THEMES) {
		const file = THEMES[choice];
		if (file === undefined) initTheme(undefined, true);
		else setTheme(file, true);
		ports.saveTheme(file);
		return themeState(file);
	}
	const palette = parseDiffPalette(choice);
	if (palette) {
		applyDisplayOptions({ diffPalette: palette });
		ports.saveDiffColors(palette);
		return themeState(ports.savedTheme());
	}
	return undefined;
}

/** `/theme [auto|light|dark|high-contrast|colour-blind|default]`. Always the line's. */
export function runThemeCommand(context: ChatViewContext, args: string, ports?: ThemePorts): boolean {
	const use = ports ?? settingsPorts(context.host.cwd());
	const word = args.trim();
	if (word === "") {
		context.host.showStatus(themeState(use.savedTheme()));
		return true;
	}
	const said = applyThemeWord(word, use);
	context.host.showStatus(said ?? "/theme auto · light · dark · high-contrast · colour-blind · default");
	context.host.requestRender();
	return true;
}
