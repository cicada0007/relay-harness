/**
 * What the Claude-plan live path did to a session's Claude Code transcript: started one, resumed one, or reseeded a
 * new one. AgentSession records each as a `claude_plan_conversation` custom entry in the session file, so the session
 * remembers every transcript it used (deletion removes them) and why. Dependency-free so AgentSession can import it
 * without loading the route.
 */

export const CLAUDE_PLAN_CONVERSATION_CUSTOM_TYPE = "claude_plan_conversation";

export interface ClaudePlanConversationEvent {
	/** The Relay session (options.sessionId of the provider call). */
	relaySessionId: string;
	action: "start" | "resume" | "reseed";
	/** Why: the lineage outcome and its detail, e.g. "rewind", "restart: system-prompt", "compaction: …". */
	reason: string;
	/** The transcript now in use. */
	sdkSessionId: string;
	/** For a resume: the entry it forked at, and the turn it dropped. */
	resumeAt?: string;
	dropsTurn?: string;
	/** For a reseed: the transcript it replaced, when there was one. */
	previousSdkSessionId?: string;
	cliVersion?: string;
	sdkVersion?: string;
	timestamp: number;
}

type Listener = (event: ClaudePlanConversationEvent) => void;

const listeners = new Set<Listener>();

export function onClaudePlanConversationEvent(listener: Listener): () => void {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

export function emitClaudePlanConversationEvent(event: ClaudePlanConversationEvent): void {
	for (const listener of [...listeners]) {
		try {
			listener(event);
		} catch {
			// A listener's failure (a closed session file) must not fail the turn.
		}
	}
}

/** Every Claude Code session id a session file mentions (providerState and claude_plan_conversation entries). */
export function claudePlanSessionIdsIn(sessionFileText: string): string[] {
	const ids = new Set<string>();
	for (const match of sessionFileText.matchAll(/"sdkSessionId":"([0-9a-fA-F-]{36})"/g)) ids.add(match[1]);
	return [...ids];
}
