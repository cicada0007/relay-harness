/**
 * What the queue runner uses when a session looks stuck (D-43). It sums up each turn for the stuck signals, and asks
 * the task's own model whether the task can still be finished. It also describes the worktree for that question and
 * for the note a fresh session starts from.
 */

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { type Api, type AssistantMessage, completeSimple, type Model, type ToolResultMessage } from "@relay/ai";
import type { StuckFinding, TurnSummary } from "@relay/supervisor";
import type { ModelRegistry } from "../model-registry.js";

const execFileAsync = promisify(execFile);

const MAX_TURN_TEXT_CHARS = 300;
const MAX_CHANGE_LINES = 40;
const VIABILITY_MAX_TOKENS = 400;

export const VIABILITY_SYSTEM_PROMPT = [
	"You check on an unattended coding agent that seems to be stuck, and decide whether it can still finish its task from where it is.",
	'Answer with one JSON object and nothing else: {"viable": true or false, "reason": "one sentence", "next_step": "the single most useful next action"}.',
	"Answer false only when the task cannot be finished from here: something outside the worktree blocks it, or it asks for something the repository's own rules forbid.",
].join("\n");

/** The reason recorded when the model's answer could not be had or read. Such an answer counts as viable. */
export const UNREADABLE_VIABILITY_ANSWER = "the model's answer could not be read";

export interface RecentTurn {
	turn: number;
	/** What the model wrote in the turn, cut short. */
	text: string;
	tools: string[];
}

export interface ViabilityAnswer {
	viable: boolean;
	reason: string;
	nextStep?: string;
	/** Who answered, when it was not the task's own model (D-48). */
	by?: string;
}

export interface ViabilityQuestion {
	brief: string;
	finding: StuckFinding;
	recentTurns: readonly RecentTurn[];
	worktreeChanges: string;
}

/** What one turn did, for the stuck signals: its tool calls, with digests of their arguments, and its tool errors. */
export function summarizeTurn(message: AssistantMessage, toolResults: readonly ToolResultMessage[]): TurnSummary {
	return {
		actions: message.content.flatMap((block) =>
			block.type === "toolCall"
				? [
						{
							tool: block.name,
							argsDigest: createHash("sha1")
								.update(JSON.stringify(block.arguments ?? {}))
								.digest("hex")
								.slice(0, 12),
						},
					]
				: [],
		),
		errors: toolResults
			.filter((result) => result.isError)
			.map((result) => result.content.map((part) => (part.type === "text" ? part.text : "")).join(" ")),
	};
}

/** A turn as the viability question and the handoff note show it: what the model wrote, and which tools it called. */
export function recentTurn(turn: number, message: AssistantMessage): RecentTurn {
	const text = message.content
		.map((block) => (block.type === "text" ? block.text : ""))
		.join(" ")
		.replace(/\s+/gu, " ")
		.trim();
	return {
		turn,
		text: text.length > MAX_TURN_TEXT_CHARS ? `${text.slice(0, MAX_TURN_TEXT_CHARS - 3)}...` : text,
		tools: message.content.flatMap((block) => (block.type === "toolCall" ? [block.name] : [])),
	};
}

export function formatRecentTurns(turns: readonly RecentTurn[]): string {
	if (turns.length === 0) {
		return "- none";
	}
	return turns
		.map(
			(turn) =>
				`- Turn ${turn.turn}: ${turn.text || "(no text)"}; ${turn.tools.length > 0 ? `tools: ${turn.tools.join(", ")}` : "no tool calls"}`,
		)
		.join("\n");
}

/** The worktree's uncommitted changes as `git status --short` lists them, or "none". */
export async function describeWorktreeChanges(cwd: string, signal?: AbortSignal): Promise<string> {
	try {
		const { stdout } = await execFileAsync("git", ["status", "--short", "--untracked-files=all"], {
			cwd,
			signal,
			timeout: 10_000,
		});
		const lines = stdout.split("\n").filter(Boolean);
		if (lines.length === 0) {
			return "none";
		}
		const shown = lines.slice(0, MAX_CHANGE_LINES);
		return lines.length > shown.length
			? `${shown.join("\n")}\n... and ${lines.length - shown.length} more`
			: shown.join("\n");
	} catch {
		return "unknown: git could not read the worktree";
	}
}

export function buildViabilityQuestion(question: ViabilityQuestion): string {
	return [
		`The task:\n<task>\n${question.brief}\n</task>`,
		`Why it seems stuck: ${question.finding.detail}, as of turn ${question.finding.turn} of this session.`,
		`Its latest turns:\n${formatRecentTurns(question.recentTurns)}`,
		`Uncommitted changes in its worktree:\n${question.worktreeChanges}`,
	].join("\n\n");
}

/** The model's JSON answer. One that cannot be read counts as viable, so no task is parked on a garbled reply. */
export function parseViabilityAnswer(text: string): ViabilityAnswer {
	const json = text.match(/\{[\s\S]*\}/u)?.[0];
	if (json) {
		try {
			const value: unknown = JSON.parse(json);
			if (value && typeof value === "object" && typeof (value as { viable?: unknown }).viable === "boolean") {
				const answer = value as { viable: boolean; reason?: unknown; next_step?: unknown };
				const reason =
					typeof answer.reason === "string" && answer.reason.trim() ? answer.reason.trim() : "no reason given";
				const nextStep = typeof answer.next_step === "string" ? answer.next_step.trim() : "";
				return { viable: answer.viable, reason, ...(nextStep ? { nextStep } : {}) };
			}
		} catch {
			// Not JSON after all: read below as no answer.
		}
	}
	return { viable: true, reason: UNREADABLE_VIABILITY_ANSWER };
}

/** Asks the task's own model whether the stuck task can still be finished (D-17, D-43). */
export async function askViability(options: {
	model: Model<Api> | undefined;
	registry: ModelRegistry;
	question: ViabilityQuestion;
	signal?: AbortSignal;
	/** Receives the model's reply, so its cost counts toward the attempt. */
	onMessage?: (message: AssistantMessage) => void;
}): Promise<ViabilityAnswer> {
	const { model, registry, question, signal } = options;
	if (!model) {
		return { viable: true, reason: UNREADABLE_VIABILITY_ANSWER };
	}
	const auth = await registry.getApiKeyAndHeaders(model);
	if (!auth.ok || !auth.apiKey) {
		return { viable: true, reason: UNREADABLE_VIABILITY_ANSWER };
	}
	try {
		const response = await completeSimple(
			model,
			{
				systemPrompt: VIABILITY_SYSTEM_PROMPT,
				messages: [
					{
						role: "user",
						content: [{ type: "text", text: buildViabilityQuestion(question) }],
						timestamp: Date.now(),
					},
				],
			},
			{ maxTokens: VIABILITY_MAX_TOKENS, apiKey: auth.apiKey, headers: auth.headers, signal },
		);
		options.onMessage?.(response);
		if (response.stopReason === "error") {
			return { viable: true, reason: UNREADABLE_VIABILITY_ANSWER };
		}
		return parseViabilityAnswer(
			response.content.map((block) => (block.type === "text" ? block.text : "")).join("\n"),
		);
	} catch {
		signal?.throwIfAborted();
		return { viable: true, reason: UNREADABLE_VIABILITY_ANSWER };
	}
}
