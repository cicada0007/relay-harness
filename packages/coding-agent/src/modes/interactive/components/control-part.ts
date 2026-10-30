/**
 * M04 · CONTROL, AS ONE CHAT PART (match the canvas, 30 Oct 2026). Registers through the chat surface hooks only:
 *
 * - the provider-retry box (`provider-retry.ts`) as a live block above the prompt while a retry waits, with `r` to
 *   retry now (where the connection can skip the wait) on an empty prompt; esc stops retrying through the ladder;
 * - the pre-turn snapshot `/undo files` restores (`turn-snapshot.ts`): taken as each message is sent from the prompt,
 *   before the chat's agent sees it. Slash commands take none.
 */

import { matchesKey } from "@relay/tui";
import type { ChatSurfacePart } from "./chat-surface.js";
import { keyChar } from "./overlay-frame.js";
import { ProviderRetryBlock, type ProviderRetryHub, providerRetryHub } from "./provider-retry.js";
import { rememberTurnSnapshot, takeTurnSnapshot } from "./turn-snapshot.js";

export interface ControlPartOptions {
	hub?: ProviderRetryHub;
	/** Tests give their own; the chat takes a real git snapshot. */
	snapshot?: (cwd: string) => void;
}

export function controlPart(options: ControlPartOptions = {}): ChatSurfacePart {
	const hub = options.hub ?? providerRetryHub;
	const snapshot = options.snapshot ?? ((cwd: string) => rememberTurnSnapshot(cwd, takeTurnSnapshot(cwd)));
	return {
		id: "control",
		install(surface, host) {
			const block = new ProviderRetryBlock(
				hub,
				() => host.now(),
				() => host.requestRender(),
			);
			const removeBlock = surface.addLiveBlock({ id: "provider-retry", order: 5, component: block });
			const unsubscribe = hub.subscribe(() => block.sync());
			block.sync();
			const removeKeys = surface.addKeyHandler({
				id: "control",
				handle(data, context) {
					if (!context.editorFocused) return false;
					if (hub.retry && hub.retryNow && context.editorEmpty && keyChar(data) === "r") {
						hub.retryNow();
						return true;
					}
					if (matchesKey(data, "enter") && !context.editorEmpty) {
						const text = host.editorText().trim();
						if (text && !text.startsWith("/")) snapshot(host.cwd());
					}
					return false;
				},
			});
			return () => {
				removeKeys();
				unsubscribe();
				block.dispose();
				removeBlock();
			};
		},
	};
}
