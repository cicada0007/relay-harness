import { type Component, truncateToWidth, visibleWidth } from "@relay/tui";
import { theme } from "../theme/theme.js";

const LABEL = "Hint:";

/**
 * Kept so callers that drive the animation clock keep compiling; nothing moves.
 *
 * The label used to shimmer — a highlight travelling through "Hint:" on a 160ms
 * timer, forever, next to text the user has already read. The only motion in
 * Relay is a thing that is actually happening: work in flight. A hint is not
 * happening.
 */
export const FEATURE_HINT_ANIMATION_INTERVAL_MS = 160;

export class FeatureHintComponent implements Component {
	constructor(private readonly text: string) {}

	advance(): void {
		// Nothing animates.
	}

	invalidate(): void {}

	render(width: number): string[] {
		const paddingX = width > 2 ? 1 : 0;
		const availableWidth = Math.max(1, width - paddingX * 2);
		const displayText = truncateToWidth(`${LABEL} ${this.text}`, availableWidth);
		const characters = Array.from(displayText);
		const labelLength = Math.min(LABEL.length, characters.length);
		const label = theme.fg("dim", characters.slice(0, labelLength).join(""));
		const hint = theme.fg("muted", characters.slice(labelLength).join(""));
		const line = `${" ".repeat(paddingX)}${label}${hint}`;

		return [line + " ".repeat(Math.max(0, width - visibleWidth(line))), " ".repeat(width)];
	}
}
