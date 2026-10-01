/**
 * The live Claude Code conversations of this Relay process: one per Relay session id (each rlm child has its own id),
 * and the process cap.
 *
 * Each conversation is a ~200 MB Claude Code child. The cap counts only conversations that are starting or streaming:
 * a parked conversation (an rlm parent waiting on its child's tool result) holds no model call open and is excluded, so
 * a nested rlm tree cannot deadlock on its own ancestors. Above the soft cap on live processes, idle conversations
 * (finished turns, nothing parked) are closed least recently used first. At the hard ceiling of streaming
 * conversations a new turn fails at once with an error the caller (an rlm parent's tool) sees, instead of waiting.
 */
import type { SdkConversation, SdkConversationState } from "./sdk-conversation.js";

export interface ClaudePlanRegistryLimits {
	/** Live processes above which idle conversations are closed, least recently used first. */
	softCap: number;
	/** Conversations starting or streaming at once; one more fails with ClaudePlanCapacityError. */
	maxStreaming: number;
}

export const DEFAULT_CLAUDE_PLAN_LIMITS: ClaudePlanRegistryLimits = { softCap: 6, maxStreaming: 4 };

export class ClaudePlanCapacityError extends Error {
	readonly streaming: number;
	readonly limit: number;

	constructor(streaming: number, limit: number) {
		super(
			`Claude plan: ${streaming} Claude Code conversations are already running a turn (limit ${limit}). Try again when one finishes, or run fewer parallel subagents.`,
		);
		this.name = "ClaudePlanCapacityError";
		this.streaming = streaming;
		this.limit = limit;
	}
}

const ACTIVE_STATES: ReadonlySet<SdkConversationState> = new Set(["starting", "streaming"]);

export class ClaudePlanConversationRegistry {
	private readonly conversations = new Map<string, SdkConversation>();
	limits: ClaudePlanRegistryLimits;

	constructor(limits: Partial<ClaudePlanRegistryLimits> = {}) {
		this.limits = { ...DEFAULT_CLAUDE_PLAN_LIMITS, ...limits };
	}

	get(sessionId: string): SdkConversation | undefined {
		const conversation = this.conversations.get(sessionId);
		if (conversation?.state === "closed") {
			this.conversations.delete(sessionId);
			return undefined;
		}
		return conversation;
	}

	/** Conversations whose process is alive. */
	liveCount(): number {
		return [...this.conversations.values()].filter((c) => c.state !== "closed").length;
	}

	/** Conversations starting or streaming (the ones the ceiling counts). */
	streamingCount(except?: SdkConversation): number {
		return [...this.conversations.values()].filter((c) => c !== except && ACTIVE_STATES.has(c.state)).length;
	}

	/** Throws ClaudePlanCapacityError when one more streaming conversation would pass the ceiling. */
	assertCanStream(conversation?: SdkConversation): void {
		const streaming = this.streamingCount(conversation);
		if (streaming >= this.limits.maxStreaming) throw new ClaudePlanCapacityError(streaming, this.limits.maxStreaming);
	}

	/**
	 * Registers a new conversation for `sessionId` (closing any previous one), after closing idle conversations above the
	 * soft cap. The caller checks assertCanStream() first.
	 */
	async create(sessionId: string, start: () => SdkConversation): Promise<SdkConversation> {
		await this.close(sessionId);
		await this.evictIdle(this.limits.softCap - 1);
		// Checked again here: a concurrent turn may have started streaming while the runtime loaded.
		this.assertCanStream();
		const conversation = start();
		this.conversations.set(sessionId, conversation);
		conversation.onStateChange((state) => {
			if (state === "closed" && this.conversations.get(sessionId) === conversation) {
				this.conversations.delete(sessionId);
			}
		});
		installExitHook(this);
		return conversation;
	}

	/** Closes idle conversations, least recently used first, until at most `keep` processes are live. */
	async evictIdle(keep: number): Promise<number> {
		const idle = [...this.conversations.values()]
			.filter((c) => c.state === "idle")
			.sort((a, b) => a.lastUsedAt - b.lastUsedAt);
		let live = this.liveCount();
		let closed = 0;
		for (const conversation of idle) {
			if (live <= keep) break;
			this.conversations.delete(conversation.sessionId);
			await conversation.close("idle above the Claude plan process cap");
			live--;
			closed++;
		}
		return closed;
	}

	/** Closes and forgets the conversation of a session (its process tree is killed). */
	async close(sessionId: string): Promise<void> {
		const conversation = this.conversations.get(sessionId);
		if (!conversation) return;
		this.conversations.delete(sessionId);
		await conversation.close("session closed");
	}

	async closeAll(): Promise<void> {
		const all = [...this.conversations.values()];
		this.conversations.clear();
		await Promise.all(all.map((conversation) => conversation.close("Relay is shutting down")));
	}

	/** Synchronous kill of every process tree, for process exit. */
	killAllNow(): void {
		for (const conversation of this.conversations.values()) conversation.killNow();
		this.conversations.clear();
	}
}

const registriesWithProcesses = new Set<ClaudePlanConversationRegistry>();
let exitHookInstalled = false;

/** One process "exit" listener kills every registry's process trees. */
function installExitHook(registry: ClaudePlanConversationRegistry): void {
	registriesWithProcesses.add(registry);
	if (exitHookInstalled) return;
	exitHookInstalled = true;
	process.once("exit", () => {
		for (const each of registriesWithProcesses) each.killAllNow();
	});
}

let defaultRegistry: ClaudePlanConversationRegistry | undefined;

/** The process-wide registry the live path uses. */
export function getClaudePlanConversationRegistry(): ClaudePlanConversationRegistry {
	defaultRegistry ??= new ClaudePlanConversationRegistry();
	return defaultRegistry;
}

/**
 * Closes a Relay session's Claude Code conversation, if it has one, and kills its process tree. Called from
 * AgentSession dispose; a no-op when the Claude-plan route never ran in this process.
 */
export function closeClaudePlanConversation(sessionId: string): Promise<void> {
	return defaultRegistry ? defaultRegistry.close(sessionId) : Promise.resolve();
}
