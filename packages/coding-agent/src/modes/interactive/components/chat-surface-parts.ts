/**
 * THE CHAT'S PARTS (wave 2 of the redesign). Every piece of the redesigned chat registers here, once, in the order the
 * chat installs them; each lives in its own component file and reaches the chat only through `ChatSurface` (see
 * `chat-surface.ts`). Add a part with one import and one entry; nothing else in `interactive-mode.ts` changes.
 *
 * C-a's Home block is put in by the chat itself (`homePart`), because it needs the banner's What's new under it; the
 * parts below are everything else.
 */

import { recapPart } from "./away-recap.js";
import type { ChatSurfacePart } from "./chat-surface.js";
import { learnedPart } from "./learned-card.js";

/** The chat installs these, in this order, after the Home block. */
export const CHAT_SURFACE_PARTS: readonly ChatSurfacePart[] = [
	// C-h: the "While you were away" recap (P3, M03) and the after-merge "Relay learned" card (C12).
	recapPart(),
	learnedPart(),
];
