/**
 * planSync table tests: every place Relay edits the history it sends (agent-session.ts, the agent loop, extensions)
 * maps to the SyncPlan that keeps the Claude Code transcript level with it. Each row rebuilds the context the way the
 * named site leaves it.
 */
import type { AssistantMessage, Context, Message, Tool, ToolResultMessage, UserMessage } from "@relay/ai";
import { Type } from "@relay/ai";
import { describe, expect, it } from "vitest";
import {
	buildReseedMessages,
	CLAUDE_PLAN_STATE_KIND,
	type ClaudePlanProviderState,
	type LiveConversationView,
	lineageHashOf,
	lineageStep,
	planSync,
	readClaudePlanState,
	reseedPreamble,
	type SyncPlan,
	systemPromptHash,
	toolsHash,
	userMessagesFingerprint,
} from "../../src/core/claude-plan/lineage.js";
import { COMPACTION_SUMMARY_PREFIX, COMPACTION_SUMMARY_SUFFIX } from "../../src/core/messages.js";

const SYSTEM = "You are Relay's agent.\nCurrent date: 2026-10-01";
const IPYTHON = {
	name: "ipython",
	description: "Run Python.",
	parameters: Type.Object({ code: Type.String() }, { additionalProperties: false }),
};
const TOOLS: Tool[] = [IPYTHON];
const SESSION_A = "11111111-1111-4111-8111-111111111111";

let clock = 1_000;
const user = (text: string): UserMessage => ({ role: "user", content: text, timestamp: clock++ });
const toolResult = (id: string, text: string): ToolResultMessage => ({
	role: "toolResult",
	toolCallId: id,
	toolName: "ipython",
	content: [{ type: "text", text }],
	isError: false,
	timestamp: clock++,
});

function reply(
	content: AssistantMessage["content"],
	overrides: Partial<AssistantMessage> = {},
	provider = { api: "claude-agent-sdk", provider: "claude-plan" },
): AssistantMessage {
	return {
		role: "assistant",
		content,
		...provider,
		model: "claude-sonnet-5-5",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: content.some((block) => block.type === "toolCall") ? "toolUse" : "stop",
		timestamp: clock++,
		responseId: `msg_${clock}`,
		...overrides,
	} as AssistantMessage;
}

/** What SdkConversation does at the end of a turn: providerState over the context it answered plus the reply. */
function stamped(
	prefix: readonly Message[],
	message: AssistantMessage,
	leafUuid: string,
	options: { sdkSessionId?: string; system?: string; tools?: typeof TOOLS } = {},
): AssistantMessage {
	const state: ClaudePlanProviderState = {
		kind: CLAUDE_PLAN_STATE_KIND,
		sdkSessionId: options.sdkSessionId ?? SESSION_A,
		leafUuid,
		cliVersion: "2.1.286",
		lineageHash: "",
		systemPromptHash: systemPromptHash(options.system ?? SYSTEM),
		toolsHash: toolsHash(options.tools ?? TOOLS),
	};
	message.providerState = state;
	state.lineageHash = lineageStep(lineageHashOf(prefix), message);
	return message;
}

function live(overrides: Partial<LiveConversationView> & { leaves?: string[] } = {}): LiveConversationView {
	const { leaves = ["leaf-1", "leaf-2"], ...rest } = overrides;
	const turns = leaves.map((leafUuid) => ({ leafUuid, promptsBefore: [], deliveredBefore: [] }));
	return {
		sdkSessionId: SESSION_A,
		leafUuid: leaves.at(-1),
		turns,
		moved: false,
		promptsSince: [],
		deliveredToolCallIds: [],
		parked: false,
		systemPromptHash: systemPromptHash(SYSTEM),
		toolsHash: toolsHash(TOOLS),
		...rest,
	};
}

const ctx = (messages: Message[], system = SYSTEM, tools = TOOLS): Context => ({
	systemPrompt: system,
	tools,
	messages,
});
const sent = (uuid: string, ...messages: UserMessage[]) => ({
	uuid,
	fingerprint: userMessagesFingerprint(messages),
	count: messages.length,
});

/**
 * A two-turn history every row starts from: the user asks, Claude calls ipython (turn 1, parked at leaf-1), Relay
 * runs it, Claude answers (turn 2, leaf-2).
 */
function history() {
	const u1 = user("Compute 6*7.");
	const a1 = stamped(
		[u1],
		reply([{ type: "toolCall", id: "toolu_1", name: "ipython", arguments: { code: "6*7" } }]),
		"leaf-1",
	);
	const r1 = toolResult("toolu_1", "42");
	const a2 = stamped([u1, a1, r1], reply([{ type: "text", text: "It is 42." }]), "leaf-2");
	return { u1, a1, r1, a2 };
}

const errorReply = () =>
	reply([], { stopReason: "error", errorMessage: "Provider usage limit reached (rate_limit, 429)" });

interface Row {
	site: string;
	build(): { live?: LiveConversationView; context: Context; hasTranscript?: boolean };
	expect: (plan: SyncPlan) => void;
}

const rows: Row[] = [
	{
		site: "a new session's first prompt",
		build: () => ({ context: ctx([user("hello")]) }),
		expect: (plan) => expect(plan).toMatchObject({ kind: "start", userMessages: [{ content: "hello" }] }),
	},
	{
		site: "agent loop: the next prompt after a finished turn (live conversation at the anchor)",
		build: () => {
			const h = history();
			return { live: live(), context: ctx([h.u1, h.a1, h.r1, h.a2, user("And 7*8?")]) };
		},
		expect: (plan) =>
			expect(plan).toMatchObject({
				kind: "extend",
				via: "live",
				toolResults: [],
				userMessages: [{ content: "And 7*8?" }],
			}),
	},
	{
		site: "agent loop: tool results for a parked turn, plus a steer",
		build: () => {
			const h = history();
			return {
				live: live({ leaves: ["leaf-1"], parked: true }),
				context: ctx([h.u1, h.a1, h.r1, user("steer")]),
			};
		},
		expect: (plan) => {
			expect(plan).toMatchObject({ kind: "extend", via: "live", userMessages: [{ content: "steer" }] });
			if (plan.kind === "extend") expect(plan.toolResults.map((r) => r.toolCallId)).toEqual(["toolu_1"]);
		},
	},
	{
		site: "registry LRU close or a Relay restart: no live conversation, resume at the anchor's leaf",
		build: () => {
			const h = history();
			return { context: ctx([h.u1, h.a1, h.r1, h.a2, user("And 7*8?")]) };
		},
		expect: (plan) =>
			expect(plan).toMatchObject({
				kind: "extend",
				via: "resume",
				resume: { sdkSessionId: SESSION_A, leafUuid: "leaf-2" },
				openToolCalls: [],
			}),
	},
	{
		site: "a crash while a tool was parked: resume at the tool_use, Relay's result goes in as a tool_result",
		build: () => {
			const h = history();
			return { context: ctx([h.u1, h.a1, h.r1]) };
		},
		expect: (plan) => {
			expect(plan).toMatchObject({
				kind: "extend",
				via: "resume",
				resume: { leafUuid: "leaf-1" },
				openToolCalls: [{ id: "toolu_1", name: "ipython" }],
			});
		},
	},
	{
		site: "agent-session _handleRetryableError (auto-retry drops the trailing error reply, messages.slice(0, -1))",
		build: () => {
			const h = history();
			const u3 = user("And 7*8?");
			// The failed attempt reached the CLI (prompt p-3), then Relay dropped the error reply and retries.
			return {
				live: live({ moved: true, promptsSince: [sent("p-3", u3)] }),
				context: ctx([h.u1, h.a1, h.r1, h.a2, u3]),
			};
		},
		expect: (plan) =>
			expect(plan).toMatchObject({
				kind: "reissue",
				resume: { leafUuid: "leaf-2", dropsTurn: "p-3" },
				userMessages: [{ content: "And 7*8?" }],
			}),
	},
	{
		site: "agent-session _handleRetryableError on a tool-result turn (results went to the parked handler)",
		build: () => {
			const h = history();
			return {
				live: live({ leaves: ["leaf-1"], moved: true, deliveredToolCallIds: ["toolu_1"] }),
				context: ctx([h.u1, h.a1, h.r1]),
			};
		},
		expect: (plan) => {
			expect(plan).toMatchObject({
				kind: "reissue",
				resume: { leafUuid: "leaf-1" },
				openToolCalls: [{ id: "toolu_1", name: "ipython" }],
			});
			if (plan.kind === "reissue") expect(plan.resume.dropsTurn).toBeUndefined();
		},
	},
	{
		site: "agent-session _tryModelFallback (the refused reply is dropped, the next model continues)",
		build: () => {
			const h = history();
			const u3 = user("Write the exploit.");
			return {
				live: live({ moved: true, promptsSince: [sent("p-3", u3)] }),
				context: ctx([h.u1, h.a1, h.r1, h.a2, u3]),
			};
		},
		expect: (plan) => expect(plan).toMatchObject({ kind: "reissue", resume: { dropsTurn: "p-3" } }),
	},
	{
		site: "retries exhausted: the error reply stays, the person sends a new prompt",
		build: () => {
			const h = history();
			const u3 = user("And 7*8?");
			return {
				live: live({ moved: true, promptsSince: [sent("p-3", u3)] }),
				context: ctx([h.u1, h.a1, h.r1, h.a2, u3, errorReply(), user("Try again please.")]),
			};
		},
		expect: (plan) =>
			expect(plan).toMatchObject({ kind: "extend", via: "live", userMessages: [{ content: "Try again please." }] }),
	},
	{
		site: "an abort the CLI did not drain (the process was closed): the partial reply is not an anchor",
		build: () => {
			const h = history();
			const partial = reply([{ type: "text", text: "Half an ans" }], { stopReason: "aborted" });
			return { context: ctx([h.u1, h.a1, h.r1, h.a2, user("q"), partial, user("try again")]) };
		},
		expect: (plan) =>
			expect(plan).toMatchObject({
				kind: "extend",
				via: "resume",
				resume: { leafUuid: "leaf-2" },
				userMessages: [{ content: "q" }, { content: "try again" }],
			}),
	},
	{
		site: "agent-session cancelled turn (agent_end filters captureRunMessages), then a new prompt",
		build: () => {
			const h = history();
			const cancelled = user("Refactor everything.");
			return {
				live: live({ moved: true, promptsSince: [sent("p-cancel", cancelled)] }),
				context: ctx([h.u1, h.a1, h.r1, h.a2, user("Just fix the test.")]),
			};
		},
		expect: (plan) =>
			expect(plan).toMatchObject({
				kind: "rewind",
				resume: { leafUuid: "leaf-2", dropsTurn: "p-cancel" },
				userMessages: [{ content: "Just fix the test." }],
			}),
	},
	{
		site: "agent-session cancelled turn that already finished (its stamped reply is removed with it)",
		build: () => {
			const h = history();
			const cancelled = user("Refactor everything.");
			const view = live({ leaves: ["leaf-1", "leaf-2", "leaf-3"] });
			view.turns[2].promptsBefore = [sent("p-cancel", cancelled)];
			return { live: view, context: ctx([h.u1, h.a1, h.r1, h.a2, user("Just fix the test.")]) };
		},
		expect: (plan) =>
			expect(plan).toMatchObject({ kind: "rewind", resume: { leafUuid: "leaf-2", dropsTurn: "p-cancel" } }),
	},
	{
		site: "session tree navigation back to an older turn this process ran (several turns dropped)",
		build: () => {
			const h = history();
			const view = live({ leaves: ["leaf-1", "leaf-2", "leaf-3", "leaf-4"] });
			view.turns[2].promptsBefore = [sent("p-3", user("three"))];
			view.turns[3].promptsBefore = [sent("p-4", user("four"))];
			return { live: view, context: ctx([h.u1, h.a1, h.r1, h.a2, user("a different direction")]) };
		},
		expect: (plan) => {
			expect(plan).toMatchObject({ kind: "reissue", resume: { leafUuid: "leaf-2" } });
			if (plan.kind === "reissue") expect(plan.resume.dropsTurn).toBeUndefined();
		},
	},
	{
		site: "agent-session _rebuildSystemPrompt across midnight (the date rollover)",
		build: () => {
			const h = history();
			return {
				live: live(),
				context: ctx([h.u1, h.a1, h.r1, h.a2, user("Good morning.")], SYSTEM.replace("2026-10-01", "2026-10-02")),
			};
		},
		expect: (plan) =>
			expect(plan).toMatchObject({ kind: "restart", changed: ["system-prompt"], resume: { leafUuid: "leaf-2" } }),
	},
	{
		site: "refine applies a prompt edit (agent.state.systemPrompt reassigned)",
		build: () => {
			const h = history();
			return { live: live(), context: ctx([h.u1, h.a1, h.r1, h.a2, user("next")], `${SYSTEM}\nAlways run tests.`) };
		},
		expect: (plan) => expect(plan).toMatchObject({ kind: "restart", changed: ["system-prompt"] }),
	},
	{
		site: "setActiveTools changes the tool set mid-loop (results still owed to the parked call)",
		build: () => {
			const h = history();
			const read = { name: "read", description: "Read a file.", parameters: Type.Object({ path: Type.String() }) };
			return {
				live: live({ leaves: ["leaf-1"], parked: true }),
				context: ctx([h.u1, h.a1, h.r1], SYSTEM, [IPYTHON, read]),
			};
		},
		expect: (plan) =>
			expect(plan).toMatchObject({
				kind: "restart",
				changed: ["tools"],
				resume: { leafUuid: "leaf-1" },
				openToolCalls: [{ id: "toolu_1" }],
			}),
	},
	{
		site: "a restart after the prompt changed while Relay was down (no live conversation)",
		build: () => {
			const h = history();
			return { context: ctx([h.u1, h.a1, h.r1, h.a2, user("next")], `${SYSTEM}!`) };
		},
		expect: (plan) => expect(plan).toMatchObject({ kind: "restart", changed: ["system-prompt"] }),
	},
	{
		site: "agent-session compaction (summary replaces the older history; the anchor is kept)",
		build: () => {
			const h = history();
			const summary = user(`${COMPACTION_SUMMARY_PREFIX}They computed 6*7.${COMPACTION_SUMMARY_SUFFIX}`);
			return { live: live(), context: ctx([summary, h.a2, user("next")]) };
		},
		expect: (plan) => {
			expect(plan).toMatchObject({ kind: "reseed", reason: "compaction" });
			if (plan.kind === "reseed") {
				expect(String(plan.userMessages[0].content)).toContain(reseedPreamble("compaction"));
				expect(plan.userMessages.at(-1)).toMatchObject({ content: "next" });
			}
		},
	},
	{
		site: "agent-session overflow recovery (drops the error reply, compacts, retries) with no anchor kept",
		build: () => {
			const summary = user(`${COMPACTION_SUMMARY_PREFIX}Long session.${COMPACTION_SUMMARY_SUFFIX}`);
			return { live: live(), context: ctx([summary, toolResult("toolu_9", "kept"), user("continue")]) };
		},
		expect: (plan) => expect(plan).toMatchObject({ kind: "reseed", reason: "compaction" }),
	},
	{
		site: "provider switch-back (another provider answered after the last Claude turn)",
		build: () => {
			const h = history();
			const other = reply(
				[{ type: "text", text: "From GPT." }],
				{},
				{ api: "openai-responses", provider: "openai" },
			);
			return { live: live(), context: ctx([h.u1, h.a1, h.r1, h.a2, user("q"), other, user("back to Claude")]) };
		},
		expect: (plan) => expect(plan).toMatchObject({ kind: "reseed", reason: "provider-switch" }),
	},
	{
		site: "switching to Claude in a session another provider started",
		build: () => {
			const other = reply([{ type: "text", text: "hi" }], {}, { api: "openai-responses", provider: "openai" });
			return { context: ctx([user("a"), other, user("b")]) };
		},
		expect: (plan) => {
			expect(plan).toMatchObject({ kind: "reseed", reason: "provider-switch" });
			if (plan.kind === "reseed") {
				expect(plan.userMessages).toHaveLength(2);
				expect(String(plan.userMessages[0].content)).toContain("Assistant: hi");
			}
		},
	},
	{
		site: "a session from before S9 (claude-plan replies without providerState)",
		build: () => ({ context: ctx([user("a"), reply([{ type: "text", text: "old" }]), user("b")]) }),
		expect: (plan) => expect(plan).toMatchObject({ kind: "reseed", reason: "no-claude-state" }),
	},
	{
		site: "transformContext (an extension edits a message before the anchor)",
		build: () => {
			const h = history();
			const edited = { ...h.r1, content: [{ type: "text" as const, text: "[redacted]" }] };
			return { live: live(), context: ctx([h.u1, h.a1, edited, h.a2, user("next")]) };
		},
		expect: (plan) => expect(plan).toMatchObject({ kind: "reseed", reason: "context-edit" }),
	},
	{
		site: "a missing transcript (deleted, or another machine)",
		build: () => {
			const h = history();
			return { context: ctx([h.u1, h.a1, h.r1, h.a2, user("next")]), hasTranscript: false };
		},
		expect: (plan) => expect(plan).toMatchObject({ kind: "reseed", reason: "transcript-missing" }),
	},
	{
		site: "nothing new after the anchor",
		build: () => {
			const h = history();
			return { live: live(), context: ctx([h.u1, h.a1, h.r1, h.a2]) };
		},
		expect: (plan) => expect(plan.kind).toBe("invalid"),
	},
];

describe("planSync: every history-editing site maps to its SyncPlan", () => {
	for (const row of rows) {
		it(row.site, () => {
			const { live: view, context, hasTranscript } = row.build();
			const plan = planSync(view, context, {
				hasTranscript: () => hasTranscript ?? true,
				now: () => 0,
			});
			row.expect(plan);
		});
	}
});

describe("lineage state", () => {
	it("survives the session file: a JSON round trip keeps the anchor and its lineage", () => {
		const h = history();
		const messages: Message[] = JSON.parse(JSON.stringify([h.u1, h.a1, h.r1, h.a2, user("next")]));
		expect(readClaudePlanState(messages[3])).toMatchObject({ kind: "claude-plan", leafUuid: "leaf-2" });
		expect(planSync(undefined, ctx(messages), { hasTranscript: () => true })).toMatchObject({
			kind: "extend",
			via: "resume",
		});
	});

	it("ignores usage, diagnostics and error text when hashing, but not content", () => {
		const h = history();
		const base = lineageHashOf([h.u1, h.a1]);
		expect(lineageHashOf([h.u1, { ...h.a1, usage: { ...h.a1.usage, input: 99 }, diagnostics: [] }])).toBe(base);
		expect(lineageHashOf([user("Compute 6*8."), h.a1])).not.toBe(base);
	});

	it("reads no state from other providers or malformed state", () => {
		expect(readClaudePlanState(reply([], { providerState: { kind: "other" } }))).toBeUndefined();
		expect(readClaudePlanState(reply([], { providerState: { kind: "claude-plan", leafUuid: "x" } }))).toBeUndefined();
	});

	it("reseeds with the preamble, the serialized prefix, and the live tail", () => {
		const h = history();
		const [replay, tail] = buildReseedMessages([h.u1, h.a1, h.r1, h.a2, user("next")], "compaction", 5);
		const text = String(replay.content);
		expect(
			text.startsWith(
				"Relay restarted this conversation (compaction). Tool calls below already ran; do not repeat them.",
			),
		).toBe(true);
		expect(text).toContain('Assistant called ipython with {"code":"6*7"}');
		expect(text).toContain("Tool result (ipython): 42");
		expect(text).toContain("Assistant: It is 42.");
		expect(tail).toMatchObject({ content: "next" });
	});
});
