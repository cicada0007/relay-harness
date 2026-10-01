/**
 * Lineage: how Relay's context maps onto a persisted Claude Code transcript (S9).
 *
 * Every AssistantMessage the live path produces carries `providerState` ({@link ClaudePlanProviderState}): the Claude
 * Code session it came from, the transcript entry it ended on (`leafUuid`), the CLI version, and a hash of the Relay
 * messages up to and including it (`lineageHash`). The state is persisted with the message in the session file, so the
 * next call can find its place in the transcript even after the process restarted.
 *
 * {@link planSync} is pure. It finds the newest message carrying claude-plan state (the anchor), checks that the
 * history before it is unchanged, and says how to bring the transcript level with Relay's context:
 *
 * - extend: Relay appended tool results and/or user messages after the anchor. Delivered to the live conversation when
 *   it is still at the anchor, else by resuming the transcript at the anchor's leaf.
 * - reissue: Relay dropped a failed reply and asks again (the retry drop, the refused-model drop). The live transcript
 *   holds the failed attempt, so resume at the anchor's leaf (resumeSessionAt), validated with resumeDropsTurn when the
 *   attempt began with a prompt this process sent, and with the request's model.
 * - rewind: Relay removed a turn the CLI already saw (a cancelled turn). resumeSessionAt the anchor's leaf plus
 *   resumeDropsTurn with that turn's client uuid; a rejection goes straight to reseed.
 * - restart: the system prompt or tool set changed (refine, the date rollover, a tool toggle): resume with the new
 *   options.
 * - reseed: the transcript cannot continue Relay's history (compaction, another provider answered, a context edit, a
 *   missing transcript, a rejected rewind): a new session whose first prompt replays the history as text.
 *
 * Facts this relies on (CLI 2.1.286, docs/claude-plan-spike.md): resumeSessionAt accepts any transcript-entry uuid
 * (assistant frames and tool_result user frames carry theirs); resumeDropsTurn takes the client uuid of the turn's user
 * message and refuses with "Resume rejected by --resume-drops-turn:" and zero requests; a resumed transcript whose leaf
 * is a tool_use takes Relay's tool results as a client user message of tool_result blocks with nothing synthesized; the
 * CLI keeps API-error replies out of later requests.
 */
import { createHash } from "node:crypto";
import type {
	AssistantMessage,
	AssistantMessageProviderState,
	Context,
	ImageContent,
	Message,
	TextContent,
	Tool,
	ToolResultMessage,
	UserMessage,
} from "@relay/ai";
import { COMPACTION_SUMMARY_PREFIX } from "../messages.js";
import { toolSetSignature } from "./tools.js";

export const CLAUDE_PLAN_STATE_KIND = "claude-plan";

/** The providerState of an AssistantMessage the Claude-plan live path produced. */
export interface ClaudePlanProviderState extends AssistantMessageProviderState {
	kind: typeof CLAUDE_PLAN_STATE_KIND;
	/** Claude Code's session id: the transcript `<sdkSessionId>.jsonl`. */
	sdkSessionId: string;
	/** The transcript entry the turn ended on (resumeSessionAt target). */
	leafUuid: string;
	/** The Claude Code version that wrote the transcript. */
	cliVersion: string;
	/** Hash of Relay's messages up to and including this one ({@link lineageHashOf}). */
	lineageHash: string;
	/** Hashes of the system prompt and tool set the turn ran with (restart detection after a process restart). */
	systemPromptHash: string;
	toolsHash: string;
}

/** The claude-plan state of a message, or undefined (other providers, sessions from before S9, malformed state). */
export function readClaudePlanState(message: Message | undefined): ClaudePlanProviderState | undefined {
	if (!message || message.role !== "assistant") return undefined;
	const state = message.providerState;
	if (!state || state.kind !== CLAUDE_PLAN_STATE_KIND) return undefined;
	for (const key of ["sdkSessionId", "leafUuid", "lineageHash"] as const) {
		if (typeof state[key] !== "string" || !state[key]) return undefined;
	}
	return state as ClaudePlanProviderState;
}

// Hashing

export const LINEAGE_ROOT = "relay-claude-plan-lineage-v1";

export function sha256(text: string): string {
	return createHash("sha256").update(text).digest("hex");
}

function contentFingerprint(content: string | ReadonlyArray<TextContent | ImageContent>): unknown {
	if (typeof content === "string") return [["text", content]];
	return content.map((block) =>
		block.type === "image" ? ["image", block.mimeType, sha256(block.data)] : ["text", block.text],
	);
}

/**
 * What identifies a message for lineage. Timestamps, usage, diagnostics and error text are left out (Relay rewrites
 * some of them after the fact); an assistant message is identified by its response id, timestamp and visible content.
 */
export function messageFingerprint(message: Message): string {
	switch (message.role) {
		case "user":
			return JSON.stringify(["user", contentFingerprint(message.content)]);
		case "toolResult":
			return JSON.stringify([
				"toolResult",
				message.toolCallId,
				message.isError,
				contentFingerprint(message.content),
			]);
		case "assistant":
			return JSON.stringify([
				"assistant",
				message.responseId ?? null,
				message.timestamp,
				message.content.map((block) =>
					block.type === "text"
						? ["text", block.text]
						: block.type === "toolCall"
							? ["toolCall", block.id, block.name]
							: ["thinking", block.thinking.length],
				),
			]);
	}
}

/** One step of the lineage chain. */
export function lineageStep(previous: string, message: Message): string {
	return sha256(`${previous}\n${messageFingerprint(message)}`);
}

/** The lineage hash of a message list (the anchor's `lineageHash` covers everything up to and including it). */
export function lineageHashOf(messages: readonly Message[]): string {
	let hash = LINEAGE_ROOT;
	for (const message of messages) hash = lineageStep(hash, message);
	return hash;
}

/** Identifies the Relay user messages delivered with one prompt (to tell a retry from a cancelled turn). */
export function userMessagesFingerprint(messages: readonly UserMessage[]): string {
	return sha256(JSON.stringify(messages.map((message) => contentFingerprint(message.content))));
}

export function systemPromptHash(systemPrompt: string | undefined): string {
	return sha256(systemPrompt ?? "");
}

export function toolsHash(tools: readonly Tool[] | undefined): string {
	return sha256(toolSetSignature(tools ?? []));
}

// The live conversation, as planSync sees it

/** A prompt the live conversation sent after its last stamped turn. */
export interface SentPrompt {
	/** The client uuid of the SDK user message (resumeDropsTurn takes it). */
	uuid: string;
	/** userMessagesFingerprint of the Relay messages it carried. */
	fingerprint: string;
	/** How many Relay user messages it carried. */
	count: number;
}

/** A turn the live conversation stamped, and what reached the transcript between the previous stamp and it. */
export interface StampedTurn {
	leafUuid: string;
	promptsBefore: readonly SentPrompt[];
	deliveredBefore: readonly string[];
}

export interface LiveConversationView {
	sdkSessionId: string | undefined;
	/** The leaf of the last turn this process stamped onto an AssistantMessage (turns.at(-1)). */
	leafUuid: string | undefined;
	/** The turns this process stamped (or resumed at), oldest first; bounded. */
	turns: readonly StampedTurn[];
	/** True when anything reached the transcript after the last stamped turn (a prompt, tool results, a failure). */
	moved: boolean;
	/** Prompts sent since that turn, oldest first. */
	promptsSince: readonly SentPrompt[];
	/** Tool results handed to parked handlers since that turn (their tool call ids). */
	deliveredToolCallIds: readonly string[];
	/** The CLI is waiting on Relay's tool results (handlers parked). */
	parked: boolean;
	systemPromptHash: string;
	toolsHash: string;
}

// Plans

export type ReseedReason =
	| "compaction"
	| "provider-switch"
	| "context-edit"
	| "no-claude-state"
	| "transcript-missing"
	| "rewind-rejected"
	| "resume-failed"
	| "session-in-use";

const RESEED_REASON_TEXT: Record<ReseedReason, string> = {
	compaction: "compaction",
	"provider-switch": "provider switch",
	"context-edit": "context edit",
	"no-claude-state": "no Claude Code transcript for this history",
	"transcript-missing": "missing transcript",
	"rewind-rejected": "rewind rejected",
	"resume-failed": "resume failed",
	"session-in-use": "the transcript is open in another Relay session",
};

export type OptionChange = "system-prompt" | "tools";

/** The tail Relay appended after the anchor. */
export interface SyncTail {
	toolResults: ToolResultMessage[];
	userMessages: UserMessage[];
	/** The anchor's tool calls the CLI's transcript is waiting on (their results go first, Relay's or an error). */
	openToolCalls: ReadonlyArray<{ id: string; name: string }>;
}

/** Where a resume forks the transcript. */
export interface ResumeTarget {
	sdkSessionId: string;
	/** resumeSessionAt: the anchor's leaf. */
	leafUuid: string;
	/** resumeDropsTurn: the client uuid of the one turn the fork drops, when known. */
	dropsTurn?: string;
}

export type SyncPlan =
	| { kind: "start"; userMessages: UserMessage[] }
	| ({ kind: "extend"; via: "live" } & SyncTail)
	| ({ kind: "extend"; via: "resume"; resume: ResumeTarget } & SyncTail)
	| ({ kind: "reissue"; resume: ResumeTarget; optionsChanged: OptionChange[] } & SyncTail)
	| ({ kind: "rewind"; resume: ResumeTarget & { dropsTurn: string }; optionsChanged: OptionChange[] } & SyncTail)
	| ({ kind: "restart"; resume: ResumeTarget; changed: OptionChange[] } & SyncTail)
	| { kind: "reseed"; reason: ReseedReason; detail: string; userMessages: UserMessage[] }
	| { kind: "invalid"; message: string };

export interface PlanSyncOptions {
	/** Whether the anchor's transcript (with its leaf entry) is on disk. Asked only when a resume is planned. */
	hasTranscript?: (state: ClaudePlanProviderState) => boolean;
	/** Clock for the reseed message's timestamp (tests). */
	now?: () => number;
}

function isSkippableAssistant(message: AssistantMessage): boolean {
	// A failed reply (the CLI keeps API errors out of later requests too), an empty aborted one, or an aborted Claude
	// plan reply that never reached the transcript as an anchor (the CLI did not stop and was closed).
	if (message.stopReason === "error") return true;
	if (message.stopReason !== "aborted") return false;
	return message.content.length === 0 || (message.api === "claude-agent-sdk" && !readClaudePlanState(message));
}

function hasCompactionSummary(messages: readonly Message[]): boolean {
	return messages.some((message) => {
		if (message.role !== "user") return false;
		const first = typeof message.content === "string" ? message.content : message.content[0];
		const text = typeof first === "string" ? first : first?.type === "text" ? first.text : "";
		return text.startsWith(COMPACTION_SUMMARY_PREFIX.slice(0, 40));
	});
}

/**
 * Decides how Relay's context maps onto the Claude Code transcript. `live` is the session's live conversation, if
 * there is one. Pure: the transcript check is injected.
 */
export function planSync(
	live: LiveConversationView | undefined,
	context: Context,
	options: PlanSyncOptions = {},
): SyncPlan {
	const messages = context.messages;
	const reseed = (reason: ReseedReason, detail: string): SyncPlan => ({
		kind: "reseed",
		reason,
		detail,
		userMessages: buildReseedMessages(messages, reason, options.now?.() ?? Date.now()),
	});
	if (messages.length === 0) return { kind: "invalid", message: "Nothing to send: the context has no messages." };

	let anchorIndex = -1;
	for (let index = messages.length - 1; index >= 0; index--) {
		if (readClaudePlanState(messages[index])) {
			anchorIndex = index;
			break;
		}
	}

	if (anchorIndex < 0) {
		const conversational = messages.filter(
			(message) => !(message.role === "assistant" && isSkippableAssistant(message)),
		);
		if (conversational.every((message) => message.role === "user")) {
			const userMessages = conversational as UserMessage[];
			// A first turn that failed and was kept (retries exhausted), then a new prompt: the live transcript already
			// holds the failed prompt (the CLI leaves API errors out of requests), so only the new one is sent.
			const rest =
				live && live.leafUuid === undefined ? continuationAfterFailure(live, [], userMessages) : undefined;
			if (rest) return { kind: "extend", via: "live", toolResults: [], userMessages: rest, openToolCalls: [] };
			return { kind: "start", userMessages };
		}
		if (hasCompactionSummary(messages)) return reseed("compaction", "the history was compacted");
		const other = messages.find(
			(message): message is AssistantMessage =>
				message.role === "assistant" && !isSkippableAssistant(message) && message.api !== "claude-agent-sdk",
		);
		if (other) return reseed("provider-switch", `history from ${other.provider}/${other.model}`);
		return reseed("no-claude-state", "history without Claude Code state");
	}

	const anchor = messages[anchorIndex] as AssistantMessage;
	const state = readClaudePlanState(anchor)!;
	if (lineageHashOf(messages.slice(0, anchorIndex + 1)) !== state.lineageHash) {
		return hasCompactionSummary(messages.slice(0, anchorIndex + 1))
			? reseed("compaction", "the history before the last Claude turn was compacted")
			: reseed("context-edit", "the history before the last Claude turn changed");
	}

	const toolResults: ToolResultMessage[] = [];
	const userMessages: UserMessage[] = [];
	for (const message of messages.slice(anchorIndex + 1)) {
		if (message.role === "assistant") {
			if (isSkippableAssistant(message)) continue;
			return reseed("provider-switch", `${message.provider}/${message.model} answered after the last Claude turn`);
		}
		if (message.role === "toolResult") {
			if (userMessages.length > 0) return reseed("context-edit", "a tool result follows a user message");
			toolResults.push(message);
		} else {
			userMessages.push(message);
		}
	}
	const openToolCalls = anchor.stopReason === "toolUse" ? toolCallsOf(anchor) : [];
	if (toolResults.length > 0 && openToolCalls.length === 0) {
		return reseed("context-edit", "tool results for a turn that called no tool");
	}
	if (toolResults.length === 0 && userMessages.length === 0) {
		return {
			kind: "invalid",
			message: "Nothing to send: no new user message and no tool result after the last Claude turn.",
		};
	}
	const tail: SyncTail = { toolResults, userMessages, openToolCalls };

	const promptHash = systemPromptHash(context.systemPrompt);
	const toolHash = toolsHash(context.tools);
	const changedFrom = (prompt: string, tools: string): OptionChange[] => [
		...(prompt !== promptHash ? (["system-prompt"] as const) : []),
		...(tools !== toolHash ? (["tools"] as const) : []),
	];

	const sameSession = live !== undefined && live.sdkSessionId === state.sdkSessionId;
	let turnIndex = -1;
	if (sameSession) {
		for (let index = live.turns.length - 1; index >= 0; index--) {
			if (live.turns[index].leafUuid === state.leafUuid) {
				turnIndex = index;
				break;
			}
		}
	}
	const atLatest = sameSession && turnIndex >= 0 && turnIndex === live.turns.length - 1;
	if (atLatest && !live.moved) {
		const changed = changedFrom(live.systemPromptHash, live.toolsHash);
		const needsResume = changed.length > 0 || (toolResults.length > 0 && !live.parked);
		if (!needsResume) return { kind: "extend", via: "live", ...tail };
		if (options.hasTranscript && !options.hasTranscript(state)) {
			return reseed("transcript-missing", `transcript ${state.sdkSessionId} has no entry ${state.leafUuid}`);
		}
		const resume = { sdkSessionId: state.sdkSessionId, leafUuid: state.leafUuid };
		return changed.length > 0
			? { kind: "restart", resume, changed, ...tail }
			: { kind: "extend", via: "resume", resume, ...tail };
	}

	if (options.hasTranscript && !options.hasTranscript(state)) {
		return reseed("transcript-missing", `transcript ${state.sdkSessionId} has no entry ${state.leafUuid}`);
	}
	const resume: ResumeTarget = { sdkSessionId: state.sdkSessionId, leafUuid: state.leafUuid };

	if (sameSession && turnIndex >= 0) {
		// The live transcript moved past the anchor: a failed attempt (retry, refused model) or turns Relay removed.
		const optionsChanged = changedFrom(live.systemPromptHash, live.toolsHash);
		if (atLatest && optionsChanged.length === 0) {
			const rest = continuationAfterFailure(live, toolResults, userMessages);
			if (rest) return { kind: "extend", via: "live", toolResults: [], userMessages: rest, openToolCalls: [] };
		}
		const sent = [...live.turns.slice(turnIndex + 1).flatMap((turn) => turn.promptsBefore), ...live.promptsSince];
		const dropsTurn = sent.length === 1 ? sent[0].uuid : undefined;
		if (sent.length === 0) return { kind: "reissue", resume, optionsChanged, ...tail };
		const first = sent[0];
		const retried =
			userMessages.length >= first.count &&
			userMessagesFingerprint(userMessages.slice(0, first.count)) === first.fingerprint;
		if (retried)
			return {
				kind: "reissue",
				resume: { ...resume, ...(dropsTurn ? { dropsTurn } : {}) },
				optionsChanged,
				...tail,
			};
		if (dropsTurn) return { kind: "rewind", resume: { ...resume, dropsTurn }, optionsChanged, ...tail };
		// Several turns past the anchor: an unvalidated fork (resumeDropsTurn covers one turn only).
		return { kind: "reissue", resume, optionsChanged, ...tail };
	}

	// No live conversation at this transcript (a restart, an LRU close, a crash, an older branch): resume it.
	const changed = changedFrom(state.systemPromptHash, state.toolsHash);
	return changed.length > 0
		? { kind: "restart", resume, changed, ...tail }
		: { kind: "extend", via: "resume", resume, ...tail };
}

/**
 * When Relay kept a failed attempt (retries exhausted) and then appended new user messages, the live transcript already
 * holds everything that attempt delivered; the CLI leaves the API error out of later requests. Returns the user
 * messages still to send, or undefined when the context is not that continuation.
 */
function continuationAfterFailure(
	live: LiveConversationView,
	toolResults: readonly ToolResultMessage[],
	userMessages: readonly UserMessage[],
): UserMessage[] | undefined {
	if (live.parked || !live.moved) return undefined;
	const delivered = new Set(live.deliveredToolCallIds);
	if (delivered.size !== toolResults.length || toolResults.some((result) => !delivered.has(result.toolCallId))) {
		return undefined;
	}
	let offset = 0;
	for (const prompt of live.promptsSince) {
		const slice = userMessages.slice(offset, offset + prompt.count);
		if (slice.length !== prompt.count || userMessagesFingerprint(slice) !== prompt.fingerprint) return undefined;
		offset += prompt.count;
	}
	if (offset === 0 && delivered.size === 0) return undefined;
	return offset < userMessages.length ? userMessages.slice(offset) : undefined;
}

function toolCallsOf(message: AssistantMessage): Array<{ id: string; name: string }> {
	return message.content
		.filter((block) => block.type === "toolCall")
		.map((block) => ({ id: block.id, name: block.name }));
}

// Reseed

const RESEED_RESULT_LIMIT = 20_000;

function textOf(content: UserMessage["content"] | ToolResultMessage["content"]): string {
	if (typeof content === "string") return content;
	return content.map((block) => (block.type === "text" ? block.text : `[image ${block.mimeType} omitted]`)).join("\n");
}

/** The first line of a reseeded conversation. */
export function reseedPreamble(reason: ReseedReason): string {
	return `Relay restarted this conversation (${RESEED_REASON_TEXT[reason]}). Tool calls below already ran; do not repeat them.`;
}

/**
 * A new session's first prompt: the preamble and the history as text (the serialized prefix), then the trailing user
 * messages as they are (the live tail, images kept).
 */
export function buildReseedMessages(messages: readonly Message[], reason: ReseedReason, now: number): UserMessage[] {
	let tailStart = messages.length;
	while (tailStart > 0 && messages[tailStart - 1].role === "user") tailStart--;
	const history = messages.slice(0, tailStart);
	const trailing = messages.slice(tailStart) as UserMessage[];
	if (history.length === 0) return [...trailing];
	const lines: string[] = [reseedPreamble(reason), "[Earlier in this conversation:]"];
	for (const message of history) {
		if (message.role === "user") lines.push(`User: ${textOf(message.content)}`);
		else if (message.role === "toolResult") {
			const text = textOf(message.content);
			const clipped = text.length > RESEED_RESULT_LIMIT ? `${text.slice(0, RESEED_RESULT_LIMIT)}…[truncated]` : text;
			lines.push(`Tool result (${message.toolName}${message.isError ? ", error" : ""}): ${clipped}`);
		} else {
			if (isSkippableAssistant(message)) continue;
			for (const block of message.content) {
				if (block.type === "text" && block.text.trim()) lines.push(`Assistant: ${block.text}`);
				else if (block.type === "toolCall") {
					lines.push(`Assistant called ${block.name} with ${JSON.stringify(block.arguments)}`);
				}
			}
		}
	}
	lines.push("[End of the earlier conversation.]");
	if (trailing.length === 0) lines.push("Continue from the last tool result.");
	return [{ role: "user", content: lines.join("\n\n"), timestamp: now }, ...trailing];
}
