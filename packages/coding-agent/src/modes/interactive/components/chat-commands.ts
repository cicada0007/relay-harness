/**
 * THE CHAT'S OWN COMMANDS FROM THE CANVAS (match the canvas, 30 Oct 2026). Commands C11's and T18's palette lists that
 * the chat runs through its parts rather than through `interactive-mode.ts`: the overlays part takes a typed line on
 * Enter when its name is here, and the palette runs a chosen row the same way. Each command lives in its own file.
 *
 *   /queue <what>     hand a task to Relay and keep going (`relay queue "…"`)
 *   /open [task]      open a task's pull request (`relay open`)
 *   /snapshot         build or check the snapshot (`relay snapshot`)
 *   /undo [scope]     M04: turn, files or effects
 *   /theme [choice]   M05: auto, light, dark, high-contrast; colour-blind safe or default diffs
 *   /chat [question]  T20: talk about the code, change nothing (decision 15; `chat-mode.ts`)
 *
 * A command returns false when the line is not for it (the chat's own command, if any, runs it then).
 */

import { parseSlashCommand, resolveSlashCommand } from "../../../core/slash-commands.js";
import { chatModeOf } from "./chat-mode.js";
import type { ChatViewContext } from "./overlay-ports.js";
import { runOpenCommand, runQueueCommand, runSnapshotCommand } from "./task-commands.js";
import { runThemeCommand } from "./theme-command.js";
import { runUndoCommand } from "./undo-command.js";

export type ChatCommandRun = (context: ChatViewContext, args: string) => boolean;

export const CHAT_COMMANDS: Readonly<Record<string, ChatCommandRun>> = {
	queue: runQueueCommand,
	open: runOpenCommand,
	snapshot: runSnapshotCommand,
	undo: runUndoCommand,
	theme: runThemeCommand,
	chat: runChatModeCommand,
};

/** `/chat [question]`: into /chat, asking the question when there is one (T20). */
export function runChatModeCommand(context: ChatViewContext, args: string): boolean {
	const mode = chatModeOf(context.surface);
	if (!mode) return false;
	mode.enter(args);
	return true;
}

/** Runs a typed line ("/queue fix the flaky test") when it is one of these. True when it was. */
export function runChatCommand(context: ChatViewContext, text: string): boolean {
	const parsed = parseSlashCommand(text.trim());
	if (!parsed) return false;
	const resolved = resolveSlashCommand(parsed);
	const run = CHAT_COMMANDS[resolved.name];
	return run ? run(context, resolved.args.trim()) : false;
}
