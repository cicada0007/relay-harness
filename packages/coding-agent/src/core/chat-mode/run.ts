/**
 * ONE /CHAT TURN (T20; decision 15, 1 Nov 2026): the chat's own model answers a question about the code with
 * read-only tools. The turn runs on its own agent, built here for this turn alone: the chat's model, its stream and
 * keys, /chat's own instructions, the earlier /chat turns of this conversation, and `createReadOnlyChatTools` as its
 * whole tool list. The main session's tools (the kernel, edits, shell) are never handed to it, and nothing of the turn
 * is written to the session.
 *
 * Events go out as a side question's do (same id, question, answer, status), with the tool calls made so far, so the
 * chat can draw them collapsed to one line that names the targets (Foundations §8).
 */

import { Agent, type AgentMessage } from "@relay/agent-core";
import type { AssistantMessage, UserMessage } from "@relay/ai";
import { sideQuestionSessionId } from "../claude-plan/live.js";
import type { SideQuestionEvent, SideQuestionRun, SideQuestionTurn } from "../side-question.js";
import { createReadOnlyChatTools } from "./tools.js";

/** One tool call of a /chat turn: the tool, and what it read ("src/api/upload.ts", the pattern, the git args). */
export interface ChatToolCall {
	name: string;
	target: string;
}

/** A /chat turn's event: a side question's, with its tool calls. */
export interface ChatTurnEvent extends SideQuestionEvent {
	tools?: ChatToolCall[];
}

/** At most this many model turns (tool rounds) per question. */
const MAX_ROUNDS = 16;

export function chatInstructions(cwd: string): string {
	return [
		"You are Relay's chat in /chat mode: you answer questions about the code in the repository at " + `${cwd}.`,
		"You can read files, search them, list folders and read the git history with your tools. You cannot change anything: there is no tool that edits or writes a file, runs a command, commits or starts a task, so never offer to do those.",
		"Answer briefly and plainly in a few sentences: the answer first, then where it is (file:line). No headings, no bullet lists unless asked.",
		"If the person asks for a change, say in one sentence that it is a task.",
	].join("\n\n");
}

/** What a tool call read, as the chat names it. */
export function toolTarget(name: string, args: unknown): string {
	const input = (args && typeof args === "object" ? args : {}) as Record<string, unknown>;
	if (name === "read" || name === "ls") return typeof input.path === "string" && input.path ? input.path : ".";
	if (name === "grep") return typeof input.pattern === "string" ? input.pattern : "";
	if (name === "git") return Array.isArray(input.args) ? input.args.map(String).join(" ") : "";
	return "";
}

/** "PR #142" (or "PR #142, #143") for the pull requests a git read's output names, the way merges and squashes say them. */
export function pullRequestsIn(result: unknown): string | undefined {
	const content = (result as { content?: Array<{ type?: string; text?: string }> } | undefined)?.content ?? [];
	const text = content.map((part) => (part.type === "text" ? (part.text ?? "") : "")).join("\n");
	const numbers = new Set<string>();
	for (const match of text.matchAll(/\(#(\d+)\)|Merge pull request #(\d+)/gu)) numbers.add(match[1] ?? match[2] ?? "");
	numbers.delete("");
	if (numbers.size === 0) return undefined;
	return `PR ${[...numbers]
		.slice(0, 3)
		.map((number) => `#${number}`)
		.join(", ")}`;
}

function assistantText(message: AgentMessage): string {
	if (message.role !== "assistant") return "";
	return message.content
		.filter((block) => block.type === "text")
		.map((block) => block.text)
		.join("");
}

function replayTurns(turns: readonly SideQuestionTurn[], model: NonNullable<Agent["state"]["model"]>): AgentMessage[] {
	return turns.flatMap((turn) => [
		{ role: "user", content: [{ type: "text", text: turn.question }], timestamp: Date.now() } satisfies UserMessage,
		{
			role: "assistant",
			content: [{ type: "text", text: turn.answer }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: Date.now(),
		} satisfies AssistantMessage,
	]);
}

/** The agent a /chat turn runs on: the chat's model and stream, read-only tools only. Exported for the tests. */
export function readOnlyChatAgent(parent: Agent, cwd: string, previousTurns: readonly SideQuestionTurn[] = []): Agent {
	const model = parent.state.model;
	if (!model) throw new Error("Select a model before using /chat");
	let rounds = 0;
	return new Agent({
		initialState: {
			model,
			systemPrompt: chatInstructions(cwd),
			messages: replayTurns(previousTurns, model),
			thinkingLevel: "off",
			serviceTier: parent.state.serviceTier,
			tools: createReadOnlyChatTools(cwd),
		},
		convertToLlm: parent.convertToLlm,
		streamFn: parent.streamFn,
		getApiKey: parent.getApiKey,
		onPayload: parent.onPayload,
		onResponse: parent.onResponse,
		shouldStopAfterTurn: () => ++rounds >= MAX_ROUNDS,
		sessionId: sideQuestionSessionId(parent.sessionId, model.api)?.replace(/#side$/u, "#chat"),
		thinkingBudgets: parent.thinkingBudgets,
		transport: "sse",
		maxRetryDelayMs: parent.maxRetryDelayMs,
		streamIdleTimeoutMs: parent.streamIdleTimeoutMs,
	});
}

/** Starts one /chat turn. `onEvent` hears it running (answer and tools so far), then how it ended. */
export function startReadOnlyChat(
	parent: Agent,
	input: { id: string; question: string; cwd: string; previousTurns?: SideQuestionTurn[] },
	onEvent: (event: ChatTurnEvent) => void | Promise<void>,
): SideQuestionRun {
	const agent = readOnlyChatAgent(parent, input.cwd, input.previousTurns);
	const tools: ChatToolCall[] = [];
	const callIndex = new Map<string, number>();
	let answer = "";
	let abortRequested = false;
	let started = false;
	const emit = (status: SideQuestionEvent["status"], errorMessage?: string) =>
		onEvent({
			id: input.id,
			question: input.question,
			answer,
			status,
			tools: [...tools],
			...(errorMessage ? { errorMessage } : {}),
		});

	const unsubscribe = agent.subscribe(async (event) => {
		if (event.type === "tool_execution_start") {
			callIndex.set(event.toolCallId, tools.length);
			tools.push({ name: event.toolName, target: toolTarget(event.toolName, event.args) });
			await emit("running");
			return;
		}
		if (event.type === "tool_execution_end") {
			// A git read that found pull requests is named by them ("PR #142"), as T20's tool row is.
			const index = callIndex.get(event.toolCallId);
			const found = event.toolName === "git" && !event.isError ? pullRequestsIn(event.result) : undefined;
			if (index !== undefined && found) {
				tools[index] = { name: "git", target: found };
				await emit("running");
			}
			return;
		}
		if (event.type !== "message_update" && event.type !== "message_end") return;
		const text = assistantText(event.message);
		if (!text || text === answer) return;
		answer = text;
		await emit("running");
	});

	const done = Promise.resolve()
		.then(() => emit("running"))
		.then(async () => {
			if (abortRequested) {
				await emit("cancelled");
				return;
			}
			started = true;
			await agent.prompt(input.question);
			if (abortRequested) await emit("cancelled");
			else if (agent.state.errorMessage) await emit("error", agent.state.errorMessage);
			else await emit("complete");
		})
		.catch(async (error) => {
			const message = error instanceof Error ? error.message : String(error);
			await Promise.resolve(
				emit(abortRequested ? "cancelled" : "error", abortRequested ? undefined : message),
			).catch(() => undefined);
		})
		.finally(unsubscribe);

	return {
		done,
		abort() {
			abortRequested = true;
			if (started) agent.abort();
		},
	};
}
