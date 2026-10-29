/**
 * Living inside tmux (M07 §04). tmux eats OSC sequences it does not know
 * unless they are wrapped in its DCS passthrough, and three of its options
 * decide whether Relay's keys, notifications and focus reports get through.
 */

import { execFile } from "node:child_process";

export function isInsideTmux(env: NodeJS.ProcessEnv = process.env): boolean {
	return Boolean(env.TMUX);
}

/** Wraps one escape sequence for tmux's passthrough: ESC P tmux; … ESC \, with every inner ESC doubled. */
export function wrapTmuxPassthrough(sequence: string): string {
	return `\x1bPtmux;${sequence.replaceAll("\x1b", "\x1b\x1b")}\x1b\\`;
}

/** The three tmux options Relay needs, and the value each needs. */
export const TMUX_REQUIRED_OPTIONS = [
	{ name: "allow-passthrough", want: ["on", "all"] },
	{ name: "extended-keys", want: ["on", "always"] },
	{ name: "focus-events", want: ["on"] },
] as const;

/** The hint, printed once ever when any of the three is off. */
export const TMUX_HINT_LINES = [
	"tmux: add these to ~/.tmux.conf so notifications, keys and focus reach Relay:",
	"  set -g allow-passthrough on",
	"  set -g extended-keys on",
	"  set -g focus-events on",
] as const;

export type TmuxOptionReader = (name: string) => Promise<string | undefined>;

/** Reads one global tmux option with `tmux show-options -gv`; undefined when tmux will not say. */
export const readTmuxOption: TmuxOptionReader = (name) =>
	new Promise((resolve) => {
		execFile("tmux", ["show-options", "-gv", name], { timeout: 1000 }, (error, stdout) => {
			resolve(error ? undefined : stdout.trim() || undefined);
		});
	});

/** The options that are off, by name. Empty when all three are set. */
export async function missingTmuxOptions(read: TmuxOptionReader = readTmuxOption): Promise<string[]> {
	const values = await Promise.all(TMUX_REQUIRED_OPTIONS.map((option) => read(option.name)));
	return TMUX_REQUIRED_OPTIONS.filter(
		(option, i) => !(option.want as readonly string[]).includes(values[i] ?? ""),
	).map((option) => option.name);
}
