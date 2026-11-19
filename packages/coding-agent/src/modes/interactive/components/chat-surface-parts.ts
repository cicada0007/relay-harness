/**
 * THE CHAT'S PARTS (wave 2 of the redesign). Every piece of the redesigned chat registers here, once, in the order the
 * chat installs them; each lives in its own component file and reaches the chat only through `ChatSurface` (see
 * `chat-surface.ts`). Add a part with one import and one entry; nothing else in `interactive-mode.ts` changes.
 *
 * C-a's Home block is put in by the chat itself (`homePart`), because it needs the banner's What's new under it; the
 * parts below are everything else.
 */

import { answerLinePart } from "./answer-line.js";
import { armBlocksPart } from "./arm-blocks.js";
import { recapPart } from "./away-recap.js";
import { chatModePart } from "./chat-mode.js";
import type { ChatSurfacePart } from "./chat-surface.js";
import { controlPart } from "./control-part.js";
import { creditsPart } from "./credits-part.js";
import { learnedPart } from "./learned-card.js";
import { overlaysPart } from "./overlays-part.js";
import { questionNotifyPart } from "./question-notify.js";
import { taskCardPart } from "./task-card.js";
import { taskCardsPart } from "./task-cards.js";

/**
 * The chat installs these, in this order, after the Home block. Key handlers are asked newest first, so the arm blocks
 * (whose s and w ask a question of their own) come last: while they ask, their keys come before a card's menu.
 */
export const CHAT_SURFACE_PARTS: readonly ChatSurfacePart[] = [
	// C-b: a chat message that reads as a task opens its card and gate (C03, T06, T07, T20).
	taskCardPart(),
	// T20: /chat, the chat's own model on read-only tools (decision 15); its ↵ is asked before the task card's.
	chatModePart(),
	// C02: the answer line under each reply of the chat's own agent (who answered, tool calls, plan share, changes).
	answerLinePart(),
	// C-d, C-e: the question, plan-limit, main-is-red, verifying, proven and stop cards (`task-cards.ts`).
	taskCardsPart,
	// C-h: the "While you were away" recap (P3, M03) and the after-merge "Relay learned" card (C12).
	recapPart(),
	learnedPart(),
	// D-108's amendment: a question from a run outside this chat (the background service) is told once, through the hub.
	questionNotifyPart(),
	// C-f: the Esc overlays: / palette, ? keys, /watch, /diff, /why, /lessons, /keys, /config.
	overlaysPart(),
	// M04: the provider-retry box, and the pre-turn snapshot /undo files restores.
	controlPart(),
	// Pricing v5 (D-118): credits on the status line, the welcome bonus once, running low once.
	creditsPart(),
	// C-c: the live arm blocks above the prompt while a task is worked (C04, T08), and C05's transcript on ctrl+o.
	armBlocksPart(),
];
