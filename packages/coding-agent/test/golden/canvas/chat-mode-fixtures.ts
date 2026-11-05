/**
 * T20's sample data and a chat with /chat and the task card installed (the golden test and the behaviour tests share
 * them): a fake model behind /chat that answers T20's two questions, a running task on the board, and a task card whose
 * draft is T20's.
 */

import type { Component } from "@relay/tui";
import type { TaskDraft } from "../../../src/core/tasks/draft.js";
import { chatModePart } from "../../../src/modes/interactive/components/chat-mode.js";
import {
	ChatSurface,
	type ChatTurnRequest,
	type ChatTurnUpdate,
} from "../../../src/modes/interactive/components/chat-surface.js";
import type { OverlayPorts } from "../../../src/modes/interactive/components/overlay-ports.js";
import { taskCardPart } from "../../../src/modes/interactive/components/task-card.js";
import { canvasHost } from "./canvas-kit.js";
import { board, streamExports } from "./design-data.js";

/** T20's own sample: the task said in /chat, as the draft reads it. */
export function anonymousUploadsT20(): TaskDraft {
	return {
		request: "ok. limit anonymous uploads by IP, 5 a minute, signed-in users unaffected",
		title: "limit anonymous uploads by IP",
		name: "anonymous-upload-limit",
		profile: { kind: "feature", difficulty: "easy" },
		size: "src/api/upload.ts",
		requirements: [
			{ id: "R1", text: "6th anonymous upload in 60s from one IP returns 429" },
			{ id: "R2", text: "signed-in uploads are never limited by this rule" },
		],
		understanding: { assumptions: [], lessons: [], edited: false },
		writtenBy: "understand",
		read: ["src/api/upload.ts", "src/lib/share.ts"],
		tookMs: 3_000,
		route: [
			{ agent: "codex", plan: { provider: "codex", name: "ChatGPT Pro" }, estimatePct: 4, model: "gpt-6.1-sol" },
		],
		baseCommit: "a41e1c0",
		minutes: 5,
	};
}

/** The chat's model's two answers, as the /chat turns' events carry them. */
export const ANSWERS: Record<string, Omit<ChatTurnUpdate, "id" | "status">> = {
	"why does upload.ts accept anonymous uploads at all?": {
		answer:
			"Line 31 skips the session check when the request carries a share token (src/api/upload.ts:31). It came in with PR #142 so people with a share link can add files without an account. There's no limit on it today.",
		tools: [
			{ name: "read", target: "src/api/upload.ts" },
			{ name: "read", target: "src/lib/share.ts" },
			{ name: "git", target: "PR #142" },
		],
	},
	"so anyone with a link can upload as fast as they like?": {
		answer: "Yes. Each request is checked for a valid token and nothing else.",
	},
};

/** The chat at T20's size with /chat and the task card installed, a fake model behind /chat, and a running task. */
export async function t20Chat(
	options: { answer?: (turn: ChatTurnRequest, onEvent: (event: ChatTurnUpdate) => void) => Promise<void> } = {},
) {
	const kit = canvasHost({ columns: 137, rows: 40, board: board([streamExports]) });
	const asked: ChatTurnRequest[] = [];
	const started: string[] = [];
	let inPrompt: (Component & { handleInput?(data: string): void }) | undefined;
	const host = {
		...kit.host,
		// The question stands in the prompt's place (rows 36–38), as the chat puts it.
		replacePrompt: (component: Component | undefined) => {
			inPrompt = component;
		},
		promptReplacement: () => inPrompt,
		askChat: async (turn: ChatTurnRequest, onEvent: (event: ChatTurnUpdate) => void) => {
			asked.push(turn);
			if (options.answer) return options.answer(turn, onEvent);
			const reply = ANSWERS[turn.question] ?? { answer: "I can't say from the code." };
			onEvent({ id: turn.id, status: "complete", ...reply });
		},
		chatModel: () => ({ provider: "openai-codex", id: "gpt-6.1-sol" }),
		abortChat: undefined as undefined | ((id: string) => void),
	};
	const surface = new ChatSurface();
	surface.attach(host, [
		taskCardPart({
			askToStart: () => "every",
			understand: async () => anonymousUploadsT20(),
			start: () => ({
				add: async (draft) => {
					started.push(draft.name);
					return { taskId: "t1", name: draft.name };
				},
				run: async () => "started",
			}),
			check: async () => undefined,
		}),
		chatModePart(),
	]);
	const say = async (words: string) => {
		kit.calls.editor = words;
		const taken = surface.dispatchKey("\r", { editorFocused: true, editorEmpty: false, streaming: false });
		await new Promise((resolve) => setTimeout(resolve, 0));
		return taken;
	};
	const aborted: string[] = [];
	host.abortChat = (id: string) => {
		aborted.push(id);
	};
	return { ...kit, host, surface, asked, started, aborted, say, prompt: () => inPrompt, ports: {} as OverlayPorts };
}
