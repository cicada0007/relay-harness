/**
 * Tool calls a stopped process left without results (D-18).
 *
 * An assistant message reaches the session file before any of its tool calls runs, and each result is written when its
 * tool finishes. So a call on the current branch with no result was still running when the process stopped. Resume
 * gives it an "outcome unknown" result: the model checks the environment, and the call is never run a second time.
 */

import type { ToolResultMessage } from "@relay/ai";
import type { SessionManager } from "./session-manager.js";

export const IN_FLIGHT_TOOL_RESULT =
	"Outcome unknown: the process stopped while this tool was running, so it may or may not have taken effect. Check the environment before repeating it.";

export interface InFlightToolCall {
	toolCallId: string;
	toolName: string;
}

/** Calls in the last assistant message on the current branch that have no result yet. */
export function findInFlightToolCalls(sessionManager: SessionManager): InFlightToolCall[] {
	const branch = sessionManager.getBranch();
	const answered = new Set<string>();
	for (let index = branch.length - 1; index >= 0; index--) {
		const entry = branch[index];
		if (entry?.type !== "message") {
			continue;
		}
		const message = entry.message;
		if (message.role === "toolResult") {
			answered.add(message.toolCallId);
			continue;
		}
		if (message.role !== "assistant") {
			// The conversation already moved on past the last assistant message.
			return [];
		}
		if (message.stopReason === "error" || message.stopReason === "aborted") {
			// No tool runs from a message that failed or was stopped while streaming.
			return [];
		}
		return message.content.flatMap((block) =>
			block.type === "toolCall" && !answered.has(block.id) ? [{ toolCallId: block.id, toolName: block.name }] : [],
		);
	}
	return [];
}

/** Appends an "outcome unknown" result for each call left in flight, and returns those calls. Nothing is executed. */
export function closeInFlightToolCalls(sessionManager: SessionManager, now = Date.now()): InFlightToolCall[] {
	const calls = findInFlightToolCalls(sessionManager);
	for (const call of calls) {
		const result: ToolResultMessage = {
			role: "toolResult",
			toolCallId: call.toolCallId,
			toolName: call.toolName,
			content: [{ type: "text", text: IN_FLIGHT_TOOL_RESULT }],
			isError: true,
			timestamp: now,
		};
		sessionManager.appendMessage(result);
	}
	return calls;
}
