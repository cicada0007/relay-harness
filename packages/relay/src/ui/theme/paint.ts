import type { ThemeColor } from "@earendil-works/pi-coding-agent";

/**
 * The single method the primitives need from a theme.
 *
 * Narrower than `Theme` on purpose. `Theme` is a class holding resolved colour
 * maps, so a test would have to build one to exercise a pure string function;
 * against this interface a test passes `{ fg: (_c, t) => t }` and asserts on
 * plain text, or a fake that emits ANSI and asserts the width maths still holds.
 * The real `Theme` satisfies this structurally, so callers pass it unchanged.
 */
export interface ThemePaint {
	fg(color: ThemeColor, text: string): string;
}

/**
 * A painter that applies no colour.
 *
 * `ctx.ui.theme` is a Proxy that throws "Theme not initialized. Call
 * initTheme() first." when touched before the core has initialised it, which
 * is the case in an extension's session_start handler — measured on 0.8.1.
 * Anything that must render at that moment paints through this instead, and
 * gets uncoloured but correct output rather than an exception.
 */
export const PLAIN_PAINT: ThemePaint = { fg: (_color, text) => text };
