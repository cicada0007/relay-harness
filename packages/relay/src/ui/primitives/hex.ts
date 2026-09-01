import type { ThemeColor } from "@earendil-works/pi-coding-agent";
import type { ThemePaint } from "../theme/paint.js";

/** The four states the mockup's hexagon bullet distinguishes. */
export type HexState = "idle" | "live" | "err" | "warn";

export const HEX_GLYPH = "⬢";

const HEX_COLOR: Readonly<Record<HexState, ThemeColor>> = {
	idle: "dim",
	live: "accent",
	err: "error",
	warn: "warning",
};

/**
 * The status bullet, colored by state.
 *
 * Returns a string rather than string[]: the bullet is an inline fragment that
 * sits inside a card title or an agent row, never on a line of its own. The
 * mockup pulses the "live" state; a pulse is a timer, so it belongs to whatever
 * owns the render loop, not to a pure function.
 */
export function hex(state: HexState, theme: ThemePaint): string {
	return theme.fg(HEX_COLOR[state], HEX_GLYPH);
}
