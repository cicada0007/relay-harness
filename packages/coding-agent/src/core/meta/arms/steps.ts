/**
 * AN ARM'S ACTIONS, AS THE VERIFIER READS THEM (D-98). Each harness leaves a record of what it did: Relay its session
 * file, Claude Code its stream-json output, Codex its `exec --json` events. Each is read here into the same list of
 * steps: the call, and what came back. What the harness wrote about its own work (its prose, its final message, its
 * reasoning) is dropped, so a verifier judges the work by what was done, never by what the arm says it did (D-99).
 *
 * Ported from the meta picker of the benchmark (relay-bench `meta/pick.mjs`), so an attempt reads the same here as in
 * the measurement that chose this design.
 */

import type { ArmStep } from "../types.js";

/** A short form of a tool call's arguments: the command or code when there is one, else the path and the edit. */
export function describeCall(name: string, args: unknown = {}): string {
	if (typeof args === "string") return `${name}: ${args}`;
	const record = isRecord(args) ? args : {};
	const command = record.command ?? record.cmd ?? record.code ?? record.script;
	if (typeof command === "string") return `${name}: ${command}`;
	if (Array.isArray(command) && command.every((part) => typeof part === "string")) {
		return `${name}: ${command.join(" ")}`;
	}
	const path = record.file_path ?? record.path ?? record.filePath;
	const where = typeof path === "string" ? path : "";
	if (typeof record.content === "string") {
		return `${name} ${where} (${record.content.length} characters):\n${record.content}`;
	}
	const oldText = record.old_string ?? record.oldText;
	if (typeof oldText === "string") {
		const newText = record.new_string ?? record.newText ?? "";
		return `${name} ${where}:\n- ${oldText}\n+ ${typeof newText === "string" ? newText : JSON.stringify(newText)}`;
	}
	return `${name} ${JSON.stringify(args)}`;
}

/** The text of a tool result, whatever shape the harness gave it. */
export function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		return content
			.map((part) => {
				if (typeof part === "string") return part;
				if (!isRecord(part)) return "";
				const text = part.text ?? part.content;
				return typeof text === "string" ? text : "";
			})
			.join("\n");
	}
	return content === undefined || content === null ? "" : JSON.stringify(content);
}

/** Actions from a Relay session file (one JSON entry per line). Assistant text and thinking are dropped. */
export function stepsFromRelaySession(jsonl: string): ArmStep[] {
	const steps: ArmStep[] = [];
	const byId = new Map<string, ArmStep>();
	for (const entry of jsonLines(jsonl)) {
		const message = entry.type === "message" || entry.type === "message_end" ? entry.message : undefined;
		if (!isRecord(message)) continue;
		if (message.role === "assistant" && Array.isArray(message.content)) {
			for (const part of message.content) {
				if (!isRecord(part) || part.type !== "toolCall" || typeof part.name !== "string") continue;
				const step: ArmStep = { call: describeCall(part.name, part.arguments) };
				if (typeof part.id === "string") byId.set(part.id, step);
				steps.push(step);
			}
		} else if (message.role === "toolResult" && typeof message.toolCallId === "string") {
			const step = byId.get(message.toolCallId);
			if (step) step.output = textOf(message.content);
		}
	}
	return steps;
}

/**
 * The model a Relay session ran on, `provider/id`: the one its last reply came from, else its last model change.
 * Undefined when the session names none.
 */
export function modelFromRelaySession(jsonl: string): string | undefined {
	let model: string | undefined;
	let changed: string | undefined;
	for (const entry of jsonLines(jsonl)) {
		if (entry.type === "model_change" && typeof entry.provider === "string" && typeof entry.modelId === "string") {
			changed = `${entry.provider}/${entry.modelId}`;
			continue;
		}
		const message = entry.type === "message" || entry.type === "message_end" ? entry.message : undefined;
		if (!isRecord(message) || message.role !== "assistant") continue;
		if (typeof message.provider === "string" && typeof message.model === "string" && message.model) {
			model = `${message.provider}/${message.model}`;
		}
	}
	return model ?? changed;
}

/** Actions from Claude Code's stream-json output (`claude -p --output-format stream-json`). Prose is dropped. */
export function stepsFromClaudeStream(text: string): ArmStep[] {
	const reader = new ClaudeStepReader();
	for (const entry of jsonLines(text)) reader.add(entry);
	return reader.steps;
}

/** Reads Claude Code's stream one event at a time, as an arm's output comes. */
export class ClaudeStepReader {
	readonly steps: ArmStep[] = [];
	private readonly byId = new Map<string, ArmStep>();

	add(entry: Record<string, unknown>): void {
		const message = entry.message;
		if (!isRecord(message) || !Array.isArray(message.content)) return;
		for (const part of message.content) {
			if (!isRecord(part)) continue;
			if (entry.type === "assistant" && part.type === "tool_use" && typeof part.name === "string") {
				const step: ArmStep = { call: describeCall(part.name, part.input) };
				if (typeof part.id === "string") this.byId.set(part.id, step);
				this.steps.push(step);
			} else if (entry.type === "user" && part.type === "tool_result" && typeof part.tool_use_id === "string") {
				const step = this.byId.get(part.tool_use_id);
				if (step) step.output = textOf(part.content);
			}
		}
	}
}

/**
 * Actions from Codex's `codex exec --json` events: each completed command, file change, tool call and web search.
 * Its messages and reasoning are dropped.
 */
export function stepsFromCodexEvents(text: string): ArmStep[] {
	const steps: ArmStep[] = [];
	for (const entry of jsonLines(text)) {
		const step = codexStep(entry);
		if (step) steps.push(step);
	}
	return steps;
}

/** The step one Codex event records, when it records one: only `item.completed` does. */
export function codexStep(entry: Record<string, unknown>): ArmStep | undefined {
	if (entry.type !== "item.completed" || !isRecord(entry.item)) return undefined;
	const item = entry.item;
	switch (item.type) {
		case "command_execution": {
			const command = typeof item.command === "string" ? item.command : JSON.stringify(item.command);
			const output = typeof item.aggregated_output === "string" ? item.aggregated_output : "";
			const exit = typeof item.exit_code === "number" ? `\n(exit ${item.exit_code})` : "";
			return { call: `shell: ${command}`, output: `${output}${exit}` };
		}
		case "file_change": {
			const changes = Array.isArray(item.changes) ? item.changes.filter(isRecord) : [];
			const listed = changes.map((change) => `${String(change.kind ?? "change")} ${String(change.path ?? "")}`);
			return {
				call: `edit: ${listed.join(", ") || "files"}`,
				...(typeof item.status === "string" ? { output: item.status } : {}),
			};
		}
		case "mcp_tool_call": {
			const name = `${String(item.server ?? "mcp")}.${String(item.tool ?? "tool")}`;
			const failure = isRecord(item.error) ? item.error.message : item.error;
			const output =
				typeof failure === "string" ? failure : item.result === undefined ? undefined : textOf(item.result);
			return { call: describeCall(name, item.arguments), ...(output === undefined ? {} : { output }) };
		}
		case "web_search":
			return { call: `web_search: ${String(item.query ?? "")}` };
		default:
			return undefined;
	}
}

/** Each line of `text` that is a JSON object. */
export function* jsonLines(text: string): Generator<Record<string, unknown>> {
	for (const line of text.split("\n")) {
		const entry = parseJsonLine(line);
		if (entry) yield entry;
	}
}

/** One line as a JSON object, or undefined when it is not one. */
export function parseJsonLine(line: string): Record<string, unknown> | undefined {
	const trimmed = line.trim();
	if (!trimmed.startsWith("{")) return undefined;
	try {
		const value: unknown = JSON.parse(trimmed);
		return isRecord(value) ? value : undefined;
	} catch {
		return undefined;
	}
}

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
