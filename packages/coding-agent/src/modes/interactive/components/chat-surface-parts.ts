/**
 * THE CHAT'S PARTS (wave 2 of the redesign). Every piece of the redesigned chat registers here, once, in the order the
 * chat installs them; each lives in its own component file and reaches the chat only through `ChatSurface` (see
 * `chat-surface.ts`). Add a part with one import and one entry; nothing else in `interactive-mode.ts` changes.
 *
 * C-a's Home block is put in by the chat itself (`homePart`), because it needs the banner's What's new under it; the
 * parts below are everything else.
 */

import { armBlocksPart } from "./arm-blocks.js";
import type { ChatSurfacePart } from "./chat-surface.js";
import { taskCardPart } from "./task-card.js";

/** The chat installs these, in this order, after the Home block. */
export const CHAT_SURFACE_PARTS: readonly ChatSurfacePart[] = [
	// C-b: a chat message that reads as a task opens its card and gate (C03, T06, T07, T20).
	taskCardPart(),
	// C-c: the live arm blocks above the prompt while a task is worked (C04, T08), and C05's transcript on ctrl+o.
	armBlocksPart(),
];
