import { type Component, Container, Markdown, type MarkdownTheme, visibleWidth } from "@relay/tui";
import { parseSlashCommand } from "../../../core/slash-commands.js";
import { getMarkdownTheme, theme } from "../theme/theme.js";
import { isLeadingSlashCommand } from "./slash-command-message.js";
import { renderChatUserRow, userRowContentWidth } from "./user-row.js";

const OSC133_ZONE_START = "\x1b]133;A\x07";
const OSC133_ZONE_END = "\x1b]133;B\x07";
const OSC133_ZONE_FINAL = "\x1b]133;C\x07";
const COMMAND_MASK_BASE = "\uE000";
const COMMAND_MASK_EXTRA_WIDTH = "\uFF9E";
const COMMAND_MASK_ZERO_WIDTH = "\u2060";
const COMMAND_MASK_PATTERN = /\u2060|\uE000\uFF9E*/gu;
const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

class SlashCommandMarkdown implements Component {
	private readonly markdown: Markdown;
	private readonly commandGraphemes: string[];

	constructor(text: string, markdownTheme: MarkdownTheme) {
		const parsed = parseSlashCommand(text);
		const commandEnd = parsed ? parsed.name.length + 1 : text.length;
		this.commandGraphemes = [...graphemeSegmenter.segment(text.slice(0, commandEnd))].map(({ segment }) => segment);
		const placeholder = this.commandGraphemes
			.map((grapheme) => {
				const width = visibleWidth(grapheme);
				return width === 0
					? COMMAND_MASK_ZERO_WIDTH
					: COMMAND_MASK_BASE + COMMAND_MASK_EXTRA_WIDTH.repeat(width - 1);
			})
			.join("");
		this.markdown = new Markdown(`${placeholder}${text.slice(commandEnd)}`, 0, 0, markdownTheme, {
			color: (content: string) => theme.fg("userMessageText", content),
		});
	}

	render(width: number): string[] {
		let commandOffset = 0;
		return this.markdown.render(width).map((line) => {
			const chunks: string[] = [];
			const replaced = line.replace(COMMAND_MASK_PATTERN, (placeholder) => {
				const grapheme = this.commandGraphemes[commandOffset];
				if (grapheme === undefined) return placeholder;
				commandOffset++;
				chunks.push(grapheme);
				return "";
			});
			return chunks.length === 0 ? replaced : `${theme.fg("accent", chunks.join(""))}${replaced}`;
		});
	}

	invalidate(): void {
		this.markdown.invalidate();
	}
}

export class UserMessageComponent extends Container {
	constructor(
		text: string,
		markdownTheme: MarkdownTheme = getMarkdownTheme(),
		isRecognizedSlashCommand: (name: string) => boolean = () => false,
		timestamp?: number,
	) {
		super();
		// The time it was sent is kept by the session; the chat row draws none (spec 1 Nov 2026, `.um`).
		void timestamp;
		this.addChild(
			isLeadingSlashCommand(text, isRecognizedSlashCommand)
				? new SlashCommandMarkdown(text, markdownTheme)
				: new Markdown(text, 0, 0, markdownTheme, {
						color: (content: string) => theme.fg("userMessageText", content),
					}),
		);
	}

	override render(width: number): string[] {
		// Children render into what the chevron's gutter leaves, so a wrapped
		// prompt stays inside the terminal rather than under the mark.
		const lines = renderChatUserRow(super.render(userRowContentWidth(width)), width);
		if (lines.length === 0) {
			return lines;
		}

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
