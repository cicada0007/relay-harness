/**
 * A chat's status, as the chat list `relay remote` sends shows it (`sessions.ts`), worked out from what its daemon says.
 * Its own module, so the daemons can wake a sync when it changes without loading the snapshot's readers.
 */

import type { SessionSummary } from "../../modes/daemon/daemon-session-list.js";

/** What a chat is doing: a turn running, the agent waiting on its person, ready for the next message, or not loaded. */
export type FleetChatStatus = "working" | "needs_you" | "idle" | "closed";

/** What the daemons' `list` says about a session, as far as its status goes. */
export type ChatLiveSummary = Pick<
	SessionSummary,
	"activeSessionId" | "isStreaming" | "isSessionActive" | "isCompacting" | "isBashRunning" | "hasRunningRlmChildren"
> & { taskState?: SessionSummary["taskState"] };

/**
 * A chat's status from what its daemon says, or `closed` when no worker holds it. The one formula the snapshot and the
 * daemons' wake-ups both use, so a sync is woken exactly when the status it sends would change.
 */
export function chatStatus(summary: ChatLiveSummary | undefined): FleetChatStatus {
	if (!summary || summary.activeSessionId === undefined) return "closed";
	if (
		summary.isStreaming ||
		summary.isSessionActive ||
		summary.isCompacting ||
		summary.isBashRunning === true ||
		summary.hasRunningRlmChildren === true
	) {
		return "working";
	}
	// The summarizer's verdict on an idle chat: a question, an approval or an error the agent stopped at.
	return summary.taskState === "needs_input" ? "needs_you" : "idle";
}

/** A row of a daemon's roster, as far as the chat list goes. */
export type ChatRosterSummary = ChatLiveSummary &
	Pick<SessionSummary, "sessionId" | "runtimeKind" | "rlmDepth" | "lifecycle">;

/** Each chat's status by session id. A subagent's session is part of a chat, and a draft is not one until it has a message. */
export function chatStatuses(summaries: Iterable<ChatRosterSummary>): Map<string, FleetChatStatus> {
	const statuses = new Map<string, FleetChatStatus>();
	for (const summary of summaries) {
		if (summary.runtimeKind === "subagent" || (summary.rlmDepth ?? 0) > 0 || summary.lifecycle === "draft") continue;
		statuses.set(summary.sessionId, chatStatus(summary));
	}
	return statuses;
}

/** Whether two readings list the same chats with the same statuses. */
export function sameChatStatuses(
	left: ReadonlyMap<string, FleetChatStatus>,
	right: ReadonlyMap<string, FleetChatStatus>,
): boolean {
	return left.size === right.size && [...left].every(([id, status]) => right.get(id) === status);
}
