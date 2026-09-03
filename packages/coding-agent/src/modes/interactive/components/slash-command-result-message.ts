import { Box, Container, Spacer, Text } from "@relay/tui";
import type { SessionSlashCommandResultMessage } from "../../../core/messages.js";
import { theme } from "../theme/theme.js";
import { customMessageLabel } from "./expandable-custom-message.js";

/**
 * What a session command answered.
 *
 * It used to wear the user's own bar and render its text in the terminal
 * default — so a command's OUTPUT looked exactly like the user typing it, one
 * row below the row where they actually had. The command bar above is already
 * the label for this; it needs no tag of its own, only the system's surface.
 */
export class SlashCommandResultMessageComponent extends Container {
	constructor(message: SessionSlashCommandResultMessage) {
		super();
		const contentBox = new Box(2, 1, (text: string) => theme.bg("customMessageBg", text));
		contentBox.addChild(new Text(theme.fg("customMessageText", message.content), 0, 0));
		this.addChild(contentBox);
	}
}

/** A session-command record Relay could not read. Its own failure, its own voice. */
export class MalformedSessionCommandMessageComponent extends Container {
	constructor() {
		super();
		const contentBox = new Box(1, 1, (text: string) => theme.bg("customMessageBg", text));
		// Tagged, like every other system card. Without a tag this reads as prose
		// from nobody in particular.
		contentBox.addChild(new Text(customMessageLabel("system"), 0, 0));
		contentBox.addChild(new Spacer(1));
		contentBox.addChild(new Text(theme.fg("error", "Malformed session command message"), 0, 0));
		this.addChild(contentBox);
	}
}
