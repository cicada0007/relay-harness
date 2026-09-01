import { truncateToWidth } from "@earendil-works/pi-tui";
import type { ThemePaint } from "../theme/paint.js";

/**
 * The uppercase letterspaced section label: CONTRACT, VERIFICATION GATE.
 *
 * The mockup gets its tracking from CSS letter-spacing, which a terminal does
 * not have. Letterspacing is therefore a literal space between characters. The
 * plan suggested U+2009 THIN SPACE; a normal space is used instead because
 * U+2009 renders inconsistently across terminals and its column width is
 * ambiguous, which would desynchronise every width calculation downstream.
 *
 * Word gaps become three spaces so that word boundaries still read as gaps
 * once every character is separated by one.
 */
export function eyebrow(label: string, theme: ThemePaint, width: number): string[] {
	const tracked = label
		.toUpperCase()
		.split(" ")
		.filter((word) => word.length > 0)
		.map((word) => [...word].join(" "))
		.join("   ");
	return [theme.fg("dim", truncateToWidth(tracked, Math.max(0, Math.trunc(width))))];
}
