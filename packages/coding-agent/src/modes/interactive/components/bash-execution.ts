import { Container, Loader, Spacer, Text, type TUI } from "@relay/tui";
import stripAnsi from "strip-ansi";
import {
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	type TruncationResult,
	truncateTail,
} from "../../../core/tools/truncate.js";
import { theme } from "../theme/theme.js";
import { WORKING_ICON_FRAMES, WORKING_ICON_INTERVAL_MS } from "../theme/working-icon.js";
import { detailsHint, keyText, saysDetailsHint } from "./keybinding-hints.js";
import { truncateToVisualLines } from "./visual-truncate.js";

const PREVIEW_LINES = 20;

export class BashExecutionComponent extends Container {
	private command: string;
	private outputLines: string[] = [];
	private status: "running" | "complete" | "cancelled" | "error" = "running";
	private exitCode: number | undefined = undefined;
	private errorMessage: string | undefined = undefined;
	private loader: Loader;
	private truncationResult?: TruncationResult;
	private fullOutputPath?: string;
	private expanded = false;
	private contentContainer: Container;

	constructor(command: string, ui: TUI, excludeFromContext = false, options: { suppressLeadingSpace?: boolean } = {}) {
		super();
		this.command = command;

		// `!!` excludes the command from context, and reads dimmer for it.
		const colorKey = excludeFromContext ? "dim" : "bashMode";

		// Keep tool activity tight against a preceding agent-message notification.
		if (!options.suppressLeadingSpace) this.addChild(new Spacer(1));

		/* No rules. This block used to be fenced above and below by full-width
		   lines in bash green — two rows of chrome around one row of command. The
		   `$ ` prefix already says where it starts, and the output's own indent
		   says where it ends. */
		this.contentContainer = new Container();
		this.addChild(this.contentContainer);

		const header = new Text(theme.fg(colorKey, theme.bold(`$ ${command}`)), 1, 0);
		this.contentContainer.addChild(header);

		/* The working pulse, not a braille spinner. Relay has exactly one motion —
		   ◇◈◆◈ meaning work in flight — and a second animation for the same idea
		   was two vocabularies for one fact. Loader still drives the clock and the
		   re-render; only the frames and the colour change. */
		this.loader = new Loader(
			ui,
			(spinner) => theme.fg("working", spinner),
			(text) => theme.fg("muted", text),
			`(${keyText("tui.select.cancel")} to cancel)`,
			{ frames: [...WORKING_ICON_FRAMES], intervalMs: WORKING_ICON_INTERVAL_MS },
		);
		this.contentContainer.addChild(this.loader);
	}

	/**
	 * Set whether the output is expanded (shows full output) or collapsed (preview only).
	 */
	setExpanded(expanded: boolean): void {
		this.expanded = expanded;
		this.updateDisplay();
	}

	override invalidate(): void {
		super.invalidate();
		this.updateDisplay();
	}

	appendOutput(chunk: string): void {
		// Note: binary data is already sanitized in tui-renderer.ts executeBashCommand
		const clean = stripAnsi(chunk).replace(/\r\n/g, "\n").replace(/\r/g, "\n");

		const newLines = clean.split("\n");
		if (this.outputLines.length > 0 && newLines.length > 0) {
			this.outputLines[this.outputLines.length - 1] += newLines[0];
			this.outputLines.push(...newLines.slice(1));
		} else {
			this.outputLines.push(...newLines);
		}

		this.updateDisplay();
	}

	setComplete(
		exitCode: number | undefined,
		cancelled: boolean,
		truncationResult?: TruncationResult,
		fullOutputPath?: string,
	): void {
		this.exitCode = exitCode;
		this.status = cancelled
			? "cancelled"
			: exitCode !== 0 && exitCode !== undefined && exitCode !== null
				? "error"
				: "complete";
		this.truncationResult = truncationResult;
		this.fullOutputPath = fullOutputPath;

		this.loader.stop();

		this.updateDisplay();
	}

	/** Mark the execution as failed before producing a result (e.g. spawn failure). */
	setFailed(message: string): void {
		this.errorMessage = message;
		this.status = "error";
		this.loader.stop();
		this.updateDisplay();
	}

	private updateDisplay(): void {
		// Apply truncation for LLM context limits (same limits as bash tool)
		const fullOutput = this.outputLines.join("\n");
		const contextTruncation = truncateTail(fullOutput, {
			maxLines: DEFAULT_MAX_LINES,
			maxBytes: DEFAULT_MAX_BYTES,
		});

		// Recompute wrapping from the render width so resizes and split panes cannot use stale columns.
		const availableLines = contextTruncation.content ? contextTruncation.content.split("\n") : [];

		const previewLogicalLines = availableLines.slice(-PREVIEW_LINES);
		const hiddenLineCount = availableLines.length - previewLogicalLines.length;

		this.contentContainer.clear();

		const header = new Text(theme.fg("bashMode", theme.bold(`$ ${this.command}`)), 1, 0);
		this.contentContainer.addChild(header);

		if (availableLines.length > 0) {
			if (this.expanded) {
				const displayText = availableLines.map((line) => theme.fg("muted", line)).join("\n");
				this.contentContainer.addChild(new Text(`\n${displayText}`, 1, 0));
			} else {
				// Use shared visual truncation utility with width-aware caching
				const styledOutput = previewLogicalLines.map((line) => theme.fg("muted", line)).join("\n");
				const styledInput = `\n${styledOutput}`;
				let cachedWidth: number | undefined;
				let cachedLines: string[] | undefined;
				this.contentContainer.addChild({
					render: (width: number) => {
						if (cachedLines === undefined || cachedWidth !== width) {
							const result = truncateToVisualLines(styledInput, PREVIEW_LINES, width, 1);
							cachedLines = result.visualLines;
							cachedWidth = width;
						}
						return cachedLines ?? [];
					},
					invalidate: () => {
						cachedWidth = undefined;
						cachedLines = undefined;
					},
				});
			}
		}

		if (this.status === "running") {
			this.contentContainer.addChild(this.loader);
		} else {
			const statusParts: string[] = [];

			if (hiddenLineCount > 0) {
				// §6: the key is said once per session, as "<Key> shows details".
				const says = saysDetailsHint("app.tools.expand", this);
				if (this.expanded) {
					if (says) statusParts.push(detailsHint("app.tools.expand", true));
				} else {
					statusParts.push(
						`${theme.fg("muted", `… ${hiddenLineCount} earlier lines`)}${says ? `${theme.fg("dim", " · ")}${detailsHint("app.tools.expand", false)}` : ""}`,
					);
				}
			}

			/* Grammar, not parentheses: "✗ exit 1" rather than "(exit 1)". The
			   glyph carries the state and the words carry the detail, the same way
			   every other tool row now reads. */
			if (this.status === "cancelled") {
				statusParts.push(`${theme.fg("warning", "✗")} ${theme.fg("warning", "cancelled")}`);
			} else if (this.status === "error") {
				const detail = this.errorMessage !== undefined ? this.errorMessage : `exit ${this.exitCode}`;
				statusParts.push(`${theme.fg("error", "✗")} ${theme.fg("error", detail)}`);
			}

			// Add truncation warning (context truncation, not preview truncation)
			const wasTruncated = this.truncationResult?.truncated || contextTruncation.truncated;
			if (wasTruncated && this.fullOutputPath) {
				statusParts.push(theme.fg("warning", `Output truncated. Full output: ${this.fullOutputPath}`));
			}

			if (statusParts.length > 0) {
				this.contentContainer.addChild(new Text(`\n${statusParts.join("\n")}`, 1, 0));
			}
		}
	}

	/**
	 * Get the raw output for creating BashExecutionMessage.
	 */
	getOutput(): string {
		return this.outputLines.join("\n");
	}

	/**
	 * Get the command that was executed.
	 */
	getCommand(): string {
		return this.command;
	}
}
