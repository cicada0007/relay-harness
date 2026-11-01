/**
 * THE ESC OVERLAYS, AS ONE CHAT PART (wave 2 of the redesign, C-f; 30 Oct 2026). Registers through the chat surface
 * hooks (`chat-surface.ts`) and nothing else, so `interactive-mode.ts` is untouched:
 *
 *   /            on an empty prompt   T18/C11 the command palette over every slash command
 *   ?            on an empty prompt   T19 keys, from the person's own bindings
 *   /watch [t]   enter                T09 the task's log, with filters and a steer composer
 *   /diff [t]    enter                T14/C09 review the change here; comments become follow-ups, proven again
 *   /why [t]     enter                T17 the router's and verifier's reasons
 *   /lessons     enter                T16 accept or remove what Relay learned
 *   /keys        enter                T19
 *   /config      enter                T24 this repository's .relay/config.toml
 *
 * A typed command is taken on Enter only when the overlay has something to show: its task is on the board (or, with
 * no task named, there is one to pick). Anything else (`--json`, a task that is not there, `/lessons accept 1`) goes
 * on to the chat's own command, which prints exactly what `relay <verb>` would. Every overlay closes with Esc and
 * gives the keyboard back to the prompt; nothing here is a full-screen mode (decision 2).
 *
 * `openTaskOverlay` is exported for other parts (C-c's `w`, C-e's `d` on a result) to open the same overlays.
 */

import { matchesKey } from "@relay/tui";
import { matchTask, type TaskBoard } from "../../../cli/task-verbs.js";
import { parseSlashCommand, resolveSlashCommand } from "../../../core/slash-commands.js";
import type { TaskView } from "../../../core/tasks/view.js";
import { runChatCommand } from "./chat-commands.js";
import type { ChatSurface, ChatSurfaceHost, ChatSurfacePart } from "./chat-surface.js";
import { CommandPalette } from "./command-palette.js";
import { openConfig } from "./config-overlay.js";
import { DiffReviewOverlay, defaultDiffTask } from "./diff-review-overlay.js";
import { openKeys } from "./keys-overlay.js";
import { openLessons } from "./lessons-overlay.js";
import { keyChar } from "./overlay-frame.js";
import { chatOverlayPorts, type OverlayPorts } from "./overlay-ports.js";
import { defaultWatchTask, WatchOverlay } from "./watch-overlay.js";
import { openWhy } from "./why-overlay.js";

/** The commands an overlay answers. */
export const OVERLAY_COMMANDS = ["watch", "diff", "why", "lessons", "keys", "config"] as const;
export type OverlayCommand = (typeof OVERLAY_COMMANDS)[number];

/** What a typed line opens, or undefined when the chat's own command should run it. */
export interface OverlayRequest {
	command: OverlayCommand;
	/** The task it is about, for watch, diff and why. */
	taskId?: string;
}

/** Which task a command names, or picks with none named. */
function taskFor(command: OverlayCommand, ref: string | undefined, board: TaskBoard | undefined): TaskView | undefined {
	if (!board) return undefined;
	if (ref) return matchTask(board.views, ref);
	if (command === "watch") return defaultWatchTask(board.views);
	if (command === "diff") return defaultDiffTask(board.views);
	return defaultWatchTask(board.views.filter((view) => view.arms.length > 0)) ?? defaultWatchTask(board.views);
}

/** Reads a typed line: "/watch 231", "/keys", "/hotkeys". Undefined for anything the chat's command should run. */
export function overlayRequest(text: string, board: TaskBoard | undefined): OverlayRequest | undefined {
	const parsed = parseSlashCommand(text.trim());
	if (!parsed) return undefined;
	const resolved = resolveSlashCommand(parsed);
	// Decision 20: /settings is the one place for settings, so a bare /settings opens the settings block (/config).
	const name = (resolved.name === "settings" ? "config" : resolved.name) as OverlayCommand;
	if (!(OVERLAY_COMMANDS as readonly string[]).includes(name)) return undefined;
	const words = resolved.args.split(/\s+/u).filter(Boolean);
	if (words.includes("--json")) return undefined;
	if (name === "keys" || name === "config" || name === "lessons")
		return words.length === 0 ? { command: name } : undefined;
	if (words.length > 1) return undefined;
	const view = taskFor(name, words[0], board);
	return view ? { command: name, taskId: view.id } : undefined;
}

export interface OverlaysPartOptions {
	/** Tests give fixture ports; the chat builds the real ones from the host. */
	ports?: (host: ChatSurfaceHost) => OverlayPorts;
}

/**
 * Opens one view in the chat. Returns false when it has nothing to show (no such task). With the surface, a view about
 * a task makes it the task in focus (C11's "ON THIS TASK").
 */
export function openTaskOverlay(
	host: ChatSurfaceHost,
	ports: OverlayPorts,
	request: OverlayRequest,
	surface?: ChatSurface,
): boolean {
	const context = { host, ports, ...(surface ? { surface } : {}) };
	const openLog = (taskId: string) => {
		new WatchOverlay({ host, ports, taskId }).open();
	};
	if (request.taskId) surface?.noteTask(request.taskId);
	switch (request.command) {
		case "watch":
			if (!request.taskId) return false;
			new WatchOverlay({ host, ports, taskId: request.taskId }).open();
			return true;
		case "diff":
			if (!request.taskId) return false;
			new DiffReviewOverlay({ host, ports, taskId: request.taskId, openLog }).open(true);
			return true;
		case "why":
			if (!request.taskId) return false;
			openWhy(context, request.taskId, openLog);
			return true;
		case "lessons":
			openLessons(context);
			return true;
		case "keys":
			openKeys(context);
			return true;
		case "config":
			openConfig(context);
			return true;
	}
}

/** The task verbs that have an overlay of their own: run from another part, they open it instead of printing. */
const OVERLAY_VERBS: ReadonlySet<string> = new Set(["watch", "diff", "why"]);

/**
 * The host as another part sees it, with `watch`, `diff` and `why` opening their overlay (`openTaskOverlay`) instead of
 * printing what `relay <verb>` would: C-c's `w` on the arm blocks and the cards' "Review the diff here" (C-d, C-e).
 * Any other verb, or one whose task is not on the board, runs as before. The real ports are made the first time one
 * opens. Added when the wave-2 stack put the cards, the arm blocks and the overlays on one branch (30 Oct 2026).
 */
export function withOverlayVerbs(host: ChatSurfaceHost, ports?: () => OverlayPorts): ChatSurfaceHost {
	let made: OverlayPorts | undefined;
	const portsNow = () => {
		made ??= ports ? ports() : chatOverlayPorts(host);
		return made;
	};
	const runTaskVerb: ChatSurfaceHost["runTaskVerb"] = async (verb, args) => {
		if (OVERLAY_VERBS.has(verb)) {
			const request = overlayRequest(`/${verb}${args ? ` ${args}` : ""}`, host.board());
			if (request && openTaskOverlay(host, portsNow(), request)) return true;
		}
		return host.runTaskVerb(verb, args);
	};
	return new Proxy(host, {
		get(target, key) {
			if (key === "runTaskVerb") return runTaskVerb;
			const value = Reflect.get(target, key, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

/** The part the chat installs (`chat-surface-parts.ts`). */
export function overlaysPart(options: OverlaysPartOptions = {}): ChatSurfacePart {
	return {
		id: "overlays",
		install(surface, host) {
			const ports = (options.ports ?? chatOverlayPorts)(host);
			/** Runs a palette choice: an overlay of ours opens; anything else is sent as if typed. */
			const run = (text: string) => {
				const request = overlayRequest(text, host.board());
				if (request && openTaskOverlay(host, ports, request, surface)) return;
				if (runChatCommand({ host, surface, ports }, text)) return;
				host.setEditorText(text);
				host.typeIntoEditor("\r");
			};
			return surface.addKeyHandler({
				id: "overlays",
				handle(data, context) {
					if (!context.editorFocused) return false;
					if (context.editorEmpty && data === "/") {
						new CommandPalette({
							host,
							surface,
							run,
							proposedLessons: async () => (await ports.lessons()).proposed.length,
						}).open();
						return true;
					}
					if (context.editorEmpty && keyChar(data) === "?") {
						return openTaskOverlay(host, ports, { command: "keys" }, surface);
					}
					if (matchesKey(data, "enter")) {
						const text = host.editorText();
						const request = overlayRequest(text, host.board());
						if (request) {
							host.setEditorText("");
							return openTaskOverlay(host, ports, request, surface);
						}
						if (runChatCommand({ host, surface, ports }, text)) {
							// A command that put words back in the prompt keeps them; else the line it ran goes.
							if (host.editorText() === text) host.setEditorText("");
							return true;
						}
						return false;
					}
					return false;
				},
			});
		},
	};
}
