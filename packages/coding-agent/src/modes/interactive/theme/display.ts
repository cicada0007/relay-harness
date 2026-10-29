/**
 * How Relay draws, before any theme colour is chosen: colour on or off for each
 * output stream, ASCII only or not, and which diff palette.
 *
 * Colour is off for a stream when any of these holds (M05):
 * - NO_COLOR is set and not empty (https://no-color.org);
 * - `--no-color` is on the command line;
 * - TERM is `dumb`;
 * - that stream is not a TTY.
 * stdout and stderr are decided separately, so `relay 2>log` keeps a coloured
 * screen and a plain log. FORCE_COLOR does not override NO_COLOR or the flag;
 * it only lets colour through a stream that is not a TTY.
 *
 * `--ascii` (or RELAY_ASCII=1) folds box drawing, the spinner and the state
 * marks to ASCII.
 *
 * Diff colours are `default` (green added, red removed) or `colour-blind`
 * (blue added, orange removed), from the `diffColors` setting or
 * RELAY_DIFF_COLORS. Both follow light and dark.
 */

export type DiffPalette = "default" | "colour-blind";

export interface DisplayOptions {
	/** Colour on stdout, where the TUI draws. */
	color: boolean;
	/** Colour on stderr, where warnings and logs go. */
	colorStderr: boolean;
	ascii: boolean;
	diffPalette: DiffPalette;
}

export interface DisplayEnvironment {
	env?: NodeJS.ProcessEnv;
	argv?: readonly string[];
	stdoutIsTTY?: boolean;
	stderrIsTTY?: boolean;
}

function truthy(value: string | undefined): boolean {
	if (value === undefined) return false;
	const v = value.trim().toLowerCase();
	return v !== "" && v !== "0" && v !== "false" && v !== "no" && v !== "off";
}

/** Read the diff palette name, accepting the American and short spellings. */
export function parseDiffPalette(value: string | undefined): DiffPalette | undefined {
	if (!value) return undefined;
	const v = value
		.trim()
		.toLowerCase()
		.replace(/[\s_]+/g, "-");
	if (v === "default") return "default";
	if (v === "colour-blind" || v === "color-blind" || v === "colourblind" || v === "colorblind" || v === "cb") {
		return "colour-blind";
	}
	return undefined;
}

/** Whether colour is allowed on one stream. */
export function colorAllowed(isTTY: boolean | undefined, env: NodeJS.ProcessEnv, argv: readonly string[]): boolean {
	if ((env.NO_COLOR ?? "") !== "") return false;
	if (argv.includes("--no-color")) return false;
	if (env.TERM === "dumb") return false;
	if (isTTY === true) return true;
	const force = env.FORCE_COLOR;
	return force !== undefined && force !== "0" && force !== "false";
}

/** Work out the display options from the environment, the command line and the streams. */
export function resolveDisplayOptions(source: DisplayEnvironment = {}, diffColorsSetting?: string): DisplayOptions {
	const env = source.env ?? process.env;
	const argv = source.argv ?? process.argv;
	const stdoutIsTTY = source.stdoutIsTTY ?? process.stdout.isTTY;
	const stderrIsTTY = source.stderrIsTTY ?? process.stderr.isTTY;
	const ascii = argv.includes("--ascii") || truthy(env.RELAY_ASCII);
	const diffPalette =
		parseDiffPalette(env.RELAY_DIFF_COLORS) ?? parseDiffPalette(diffColorsSetting) ?? ("default" as const);
	return {
		color: colorAllowed(stdoutIsTTY, env, argv),
		colorStderr: colorAllowed(stderrIsTTY, env, argv),
		ascii,
		diffPalette,
	};
}
