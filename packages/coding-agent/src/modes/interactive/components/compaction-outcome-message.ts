import { Box, Container, Spacer, Text } from "@relay/tui";
import type { CompactionOutcomeMessage } from "../../../core/messages.js";
import { theme } from "../theme/theme.js";
import { customMessageLabel } from "./expandable-custom-message.js";

/*
 * Compaction outcomes are the SYSTEM speaking, and they now look like it.
 *
 * Both of these wore `getUserMessageBackgroundColor()` — the bar that means
 * "the user typed this". A failed automatic compaction is not something the
 * user said; it is Relay reporting on itself. Wearing the user's voice for it
 * made the transcript lie about who was talking, and it was the odd one out
 * among its own siblings: compaction-summary, skill and branch all render as
 * [tagged] cards on customMessageBg.
 */
function systemCard(label: string, body: string): Box {
	const card = new Box(1, 1, (text: string) => theme.bg("customMessageBg", text));
	card.addChild(new Text(customMessageLabel(label), 0, 0));
	card.addChild(new Spacer(1));
	card.addChild(new Text(body, 0, 0));
	return card;
}

/** Renders a durable unsuccessful automatic-compaction outcome. */
export class CompactionOutcomeMessageComponent extends Container {
	constructor(message: CompactionOutcomeMessage) {
		super();
		const color = message.details.outcome === "skipped" ? "warning" : "error";
		this.addChild(systemCard("compaction", theme.fg(color, message.content)));
	}

	setExpanded(_expanded: boolean): void {}
}

export class MalformedCompactionOutcomeMessageComponent extends Container {
	constructor() {
		super();
		this.addChild(systemCard("compaction", theme.fg("error", "Malformed compaction outcome message")));
	}

	setExpanded(_expanded: boolean): void {}
}
