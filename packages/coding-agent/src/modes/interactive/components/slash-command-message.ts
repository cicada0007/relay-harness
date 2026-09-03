import { Container, Text } from "@relay/tui";
import { parseSlashCommand } from "../../../core/slash-commands.js";
import { theme } from "../theme/theme.js";
import { renderUserRow, userRowContentWidth } from "./user-row.js";

const OSC133_ZONE_START = "\x1b]133;A\x07";
const OSC133_ZONE_END = "\x1b]133;B\x07";
const OSC133_ZONE_FINAL = "\x1b]133;C\x07";

export function isLeadingSlashCommand(text: string, isRecognized: (name: string) => boolean): boolean {
	const command = parseSlashCommand(text);
	return command !== undefined && isRecognized(command.name);
}

export function styleSlashCommandText(text: string, styleRest: (rest: string) => string = (rest) => rest): string {
	const parsed = parseSlashCommand(text);
	const commandEnd = parsed ? parsed.name.length + 1 : text.length;
	return `${theme.fg("accent", text.slice(0, commandEnd))}${styleRest(text.slice(commandEnd))}`;
}

/** Renders a durable session command with the same layout as a user message. */
export class SlashCommandMessageComponent extends Container {
	private readonly timestamp: number | undefined;

	constructor(text: string, timestamp?: number) {
		super();
		this.timestamp = timestamp;
		this.addChild(new Text(styleSlashCommandText(text), 0, 0));
	}

	setExpanded(_expanded: boolean): void {}

	override render(width: number): string[] {
		const lines = renderUserRow(super.render(userRowContentWidth(width)), width, { timestamp: this.timestamp });
		if (lines.length === 0) return lines;
		// Upstream prefixed the closing markers onto the last line, which worked
		// because the padded bar always ended in a blank row: the markers landed
		// after the words. Without the bar a short prompt is one line, and
		// prefixing put the zone's end before its start. Appending is correct in
		// both shapes, and cannot change the height — OSC sequences carry no width.
		lines[0] = OSC133_ZONE_START + lines[0];
		lines[lines.length - 1] += OSC133_ZONE_END + OSC133_ZONE_FINAL;
		return lines;
	}
}
