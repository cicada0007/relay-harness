/**
 * A session file's entries as a task session's timeline lines (DASH-11), in DASHBOARD §4's words. The harness writes
 * one JSON entry per line (`core/session-manager.ts`); each becomes none, one or several lines:
 *
 * - context built: the session's header, each prompt, a change of model, thinking level or service tier, a name, a git
 *   state, a status, a note shown to the person, and the queue's own records of an attempt starting or a person's
 *   command (`relay.queue` entries, which the supervisor writes into the session);
 * - model call: each reply, with its model, tokens by bucket and cost when the entry has them, and its turn: the model
 *   calls since the attempt started in this file, as `attempt.progress` counts turns;
 * - action: each tool call in a reply, with its name and a short summary of its arguments; a command a person ran;
 * - observation: each tool result, cut to fit with its whole size;
 * - commit: the commit an attempt ended with, and a `git commit` a tool ran;
 * - check: the queue's gates and tests, verdicts and reviews;
 * - compaction: a compaction and its summary;
 * - checkpoint: a mark, going back to an earlier point, and an attempt paused or put back in the queue, which the
 *   next run resumes from;
 * - subagent: a child session started (`rlm(...)`), a child's model call counted here, and a message or notice
 *   between agents.
 *
 * Anything else gets a line of its own saying what it is, and a line that is not JSON says so: nothing is dropped and
 * nothing throws. A model's thinking is never read. Texts are cut to `limits.text` characters, and a record over
 * `limits.large` bytes is named by its size from its first bytes, never parsed; Show more reads it again, whole.
 */

import type { PanelSessionRecord, PanelTokenBuckets } from "./api-types.js";
import { contentText, isBlock, sniffRecord } from "./sessions-view.js";
import { tildePath } from "./state.js";

/** What reading a session so far says about where the next line is: the attempt it is in and the turns it took. */
export interface SessionReading {
	attempt?: number;
	turn: number;
}

export interface RecordLimits {
	/** Characters of a text a line keeps. */
	text: number;
	/** A record bigger than this is named by its size, not read. */
	large: number;
}

/** Tool names whose arguments are shell commands. */
const SHELL_TOOLS = new Set(["bash", "shell", "exec", "run", "terminal"]);
/** The argument that says most about a call, in the order they are looked for. */
const SUMMARY_KEYS = ["command", "path", "file_path", "filePath", "pattern", "query", "url", "code", "prompt"];
const SUMMARY_CHARS = 160;
/** `await rlm('…')` or `rlm.rlm(…)`: the call that starts a subagent's session. */
const SPAWN = /(?:^|[^\w.])(?:rlm\.)?rlm\s*\(/mu;
const GIT_COMMIT = /\bgit\b[^\n;&|]*\bcommit\b/u;

/**
 * The lines one entry of a session makes. `line` is the entry's bytes (only the first `limits.large` of a bigger one),
 * `size` its whole size, `at` the byte it starts at. `reading` is moved on past it.
 */
export function sessionRecords(
	line: Buffer,
	size: number,
	at: number,
	reading: SessionReading,
	limits: RecordLimits,
): PanelSessionRecord[] {
	if (size > limits.large) return [largeRecord(line, size, at, reading)];
	let entry: Record<string, unknown>;
	try {
		const value: unknown = JSON.parse(line.toString("utf8"));
		if (!value || typeof value !== "object" || Array.isArray(value)) {
			return [{ ts: "", type: "session.other", at, what: "unreadable", bytes: size }];
		}
		entry = value as Record<string, unknown>;
	} catch {
		return [{ ts: "", type: "session.other", at, what: "unreadable", bytes: size }];
	}
	const ts = timestampOf(entry.timestamp);
	const base = { ts, at };
	switch (entry.type) {
		case "session": {
			const cwd = text(entry.cwd);
			return [
				{
					...base,
					type: "session.context",
					what: "start",
					...(cwd ? { cwd: tildePath(cwd) } : {}),
					// A subagent's session sits below its parent's; a fork names a parent too, at depth 0.
					...((number(entry.rlmDepth) ?? 0) > 0 ? { subagent: true } : {}),
				},
			];
		}
		case "message":
			return isObject(entry.message) ? messageRecords(entry.message, base, reading, limits) : [other(base, entry)];
		case "model_change": {
			const provider = text(entry.provider);
			const model = text(entry.modelId);
			return [
				{
					...base,
					type: "session.context",
					what: "model",
					...(model ? { model: joinModel(provider, model) } : {}),
				},
			];
		}
		case "thinking_level_change":
			return [
				{ ...base, type: "session.context", what: "thinking", ...optional("level", text(entry.thinkingLevel)) },
			];
		case "service_tier_change":
			return [{ ...base, type: "session.context", what: "tier", ...optional("tier", text(entry.serviceTier)) }];
		case "session_info":
			return [{ ...base, type: "session.context", what: "name", ...optional("name", text(entry.name).trim()) }];
		case "session_state": {
			const state = isObject(entry.state) ? text(entry.state.status) : "";
			return [{ ...base, type: "session.context", what: "state", ...optional("status", state) }];
		}
		case "agent_status": {
			const status = isObject(entry.status) ? entry.status : {};
			return [{ ...base, type: "session.context", what: "status", ...clipped(text(status.summary), limits) }];
		}
		case "git_state": {
			// The branch and commit only: a remote's address can carry a token.
			const git = isObject(entry.git) ? entry.git : {};
			return [
				{
					...base,
					type: "session.context",
					what: "git",
					...optional("branch", text(git.branch)),
					...optional("commit", text(git.commit)),
				},
			];
		}
		case "compaction":
			return [
				{
					...base,
					type: "session.compaction",
					what: "compaction",
					...(number(entry.tokensBefore) === undefined ? {} : { tokensBefore: number(entry.tokensBefore) }),
					...clipped(text(entry.summary), limits),
				},
			];
		case "branch_summary":
			return [{ ...base, type: "session.checkpoint", what: "branch", ...clipped(text(entry.summary), limits) }];
		case "label":
			return [{ ...base, type: "session.checkpoint", what: "label", ...optional("label", text(entry.label)) }];
		case "child_usage_attributed": {
			const usage = isObject(entry.childUsage) ? entry.childUsage : {};
			const tokens = tokensOf(usage);
			const cost = isObject(usage.cost) ? number(usage.cost.total) : undefined;
			return [
				{
					...base,
					type: "session.subagent",
					what: "usage",
					...(tokens ? { tokens } : {}),
					...(cost === undefined ? {} : { costUsd: cost }),
					...optional("origin", text(entry.origin)),
				},
			];
		}
		case "custom":
			return customRecords(entry, base, reading);
		case "custom_message":
			return customMessageRecords(text(entry.customType), entry.display === true, entry.content, base, limits);
		default:
			return [other(base, entry)];
	}
}

/** A record too big to read, sorted by what its first bytes say it is. */
function largeRecord(line: Buffer, size: number, at: number, reading: SessionReading): PanelSessionRecord {
	const sniffed = sniffRecord(line);
	const base = {
		ts: sniffed.at === undefined ? "" : new Date(sniffed.at).toISOString(),
		at,
		large: true,
		bytes: size,
	};
	if (sniffed.type === "message") {
		switch (sniffed.role) {
			case "assistant":
				// Still a turn, so the turns after it keep their numbers.
				reading.turn++;
				return { ...base, type: "session.model", turn: reading.turn, ...attemptOf(reading) };
			case "toolResult":
				return { ...base, type: "session.observation", ...optional("tool", sniffed.tool ?? "") };
			case "user":
				return { ...base, type: "session.context", what: "prompt" };
			case "bashExecution":
				return { ...base, type: "session.action", what: "shell" };
			default:
				break;
		}
	}
	if (sniffed.type === "compaction") return { ...base, type: "session.compaction", what: "compaction" };
	return { ...base, type: "session.other", ...optional("entryType", sniffed.type ?? "") };
}

function messageRecords(
	message: Record<string, unknown>,
	base: { ts: string; at: number },
	reading: SessionReading,
	limits: RecordLimits,
): PanelSessionRecord[] {
	switch (message.role) {
		case "user": {
			const content = contentText(message.content);
			return [
				{
					...base,
					type: "session.context",
					what: "prompt",
					...clipped(content.text, limits),
					...(content.images ? { images: content.images } : {}),
				},
			];
		}
		case "assistant":
			return replyRecords(message, base, reading, limits);
		case "toolResult": {
			const content = contentText(message.content);
			return [
				{
					...base,
					type: "session.observation",
					...optional("tool", text(message.toolName)),
					...(message.isError === true ? { error: true } : {}),
					...clipped(content.text, limits),
					...(content.images ? { images: content.images } : {}),
				},
			];
		}
		case "bashExecution": {
			const exitCode = number(message.exitCode);
			const output = clipped(text(message.output), limits);
			return [
				{
					...base,
					type: "session.action",
					what: "shell",
					args: summaryLine(text(message.command)),
					...(exitCode === undefined ? {} : { exitCode }),
					...(exitCode !== undefined && exitCode !== 0 ? { error: true } : {}),
					...output,
				},
			];
		}
		case "custom":
			return customMessageRecords(text(message.customType), message.display === true, message.content, base, limits);
		case "compactionSummary":
			return [{ ...base, type: "session.compaction", what: "summary", ...clipped(text(message.summary), limits) }];
		case "branchSummary":
			return [{ ...base, type: "session.checkpoint", what: "branch", ...clipped(text(message.summary), limits) }];
		default:
			return [{ ...base, type: "session.other", what: "message", ...optional("role", text(message.role)) }];
	}
}

/** A reply: its model call, then a line for each tool call in it. Thinking blocks are passed over unread. */
function replyRecords(
	message: Record<string, unknown>,
	base: { ts: string; at: number },
	reading: SessionReading,
	limits: RecordLimits,
): PanelSessionRecord[] {
	const content = Array.isArray(message.content) ? (message.content as unknown[]) : [];
	const reply = content
		.flatMap((block) => (isBlock(block, "text") && typeof block.text === "string" ? [block.text] : []))
		.join("\n\n")
		.trim();
	const calls = content.filter((block): block is Record<string, unknown> => isBlock(block, "toolCall"));
	const usage = isObject(message.usage) ? message.usage : {};
	const tokens = tokensOf(usage);
	const cost = isObject(usage.cost) ? number(usage.cost.total) : undefined;
	const stop = text(message.stopReason);
	const error = stop === "error" || stop === "aborted" ? text(message.errorMessage) : "";
	reading.turn++;
	const records: PanelSessionRecord[] = [
		{
			...base,
			type: "session.model",
			part: 0,
			turn: reading.turn,
			...attemptOf(reading),
			...(text(message.model) ? { model: joinModel(text(message.provider), text(message.model)) } : {}),
			...(tokens ? { tokens } : {}),
			...(cost === undefined ? {} : { costUsd: cost }),
			...optional("stop", stop),
			...optional("error", error),
			...(calls.length > 0 ? { calls: calls.length } : {}),
			...clipped(reply, limits),
		},
	];
	calls.forEach((call, index) => {
		records.push(toolCallRecord(call, { ...base, part: index + 1 }, limits));
	});
	return records;
}

/** A tool call: an action, or the start of a subagent, or a commit. */
function toolCallRecord(
	call: Record<string, unknown>,
	base: { ts: string; at: number; part: number },
	limits: RecordLimits,
): PanelSessionRecord {
	const tool = text(call.name);
	const args = isObject(call.arguments) ? call.arguments : {};
	const input = clipped(jsonOf(call.arguments ?? {}), limits);
	const code = text(args.code);
	if (code && SPAWN.test(code)) {
		return {
			...base,
			type: "session.subagent",
			what: "spawn",
			...optional("tool", tool),
			...optional("name", /\bname\s*=\s*(["'])([^"'\n]{1,80})\1/u.exec(code)?.[2] ?? ""),
			...optional("task", /\brlm\s*\(\s*(?:[fr]?)(["'])([^\n]*?)\1/u.exec(code)?.[2] ?? ""),
			...input,
		};
	}
	const command = text(args.command);
	if (command && SHELL_TOOLS.has(tool) && GIT_COMMIT.test(command)) {
		const message = /\s-(?:[a-zA-Z]*m)\s+(["'])(.*?)\1/u.exec(command)?.[2] ?? "";
		return { ...base, type: "session.commit", what: "git", tool, ...optional("message", message), ...input };
	}
	return {
		...base,
		type: "session.action",
		...optional("tool", tool),
		args: summaryOf(args, call.arguments),
		...input,
	};
}

/** A `custom` entry: the queue's records in the session, refine's, and anything else a line of its own. */
function customRecords(
	entry: Record<string, unknown>,
	base: { ts: string; at: number },
	reading: SessionReading,
): PanelSessionRecord[] {
	const customType = text(entry.customType);
	if (customType === "relay.refinement") return [{ ...base, type: "session.context", what: "refine" }];
	if (customType === "sdk_overhead_usage" && isObject(entry.data)) {
		// Claude Code's own model use beside a reply on the Claude plan route; not a turn of its own.
		const usage = isObject(entry.data.usage) ? entry.data.usage : {};
		const tokens = tokensOf(usage);
		const cost = isObject(usage.cost) ? number(usage.cost.total) : undefined;
		const model = joinModel(text(entry.data.provider), text(entry.data.model));
		return [
			{
				...base,
				type: "session.model",
				what: "overhead",
				...(model ? { model } : {}),
				...(tokens ? { tokens } : {}),
				...(cost === undefined ? {} : { costUsd: cost }),
				...attemptOf(reading),
			},
		];
	}
	if (customType !== "relay.queue" || !isObject(entry.data) || !text(entry.data.type)) {
		return [{ ...base, type: "session.other", what: "custom", ...optional("customType", customType) }];
	}
	// The queue event, as the run's log has it, apart from the path of the session it is in.
	const { sessionFile: _path, ...queue } = entry.data;
	const type = text(queue.type);
	const attempt = number(queue.attempt);
	switch (type) {
		case "attempt.started":
			// A new attempt counts its turns from one; the same attempt resumed by a later run counts on (D-40).
			if (attempt !== undefined && attempt !== reading.attempt) {
				reading.attempt = attempt;
				reading.turn = 0;
			}
			return [{ ...base, type: "session.context", queue, ...(attempt === undefined ? {} : { attempt }) }];
		case "attempt.finished": {
			const commit = text(queue.commit);
			return [
				...(commit
					? [{ ...base, type: "session.commit", what: "queue", sha: commit, ...(attempt ? { attempt } : {}) }]
					: []),
				{ ...base, type: "session.check", queue },
			];
		}
		case "check.tests":
		case "check.sandbox":
		case "check.fallback":
		case "check.artifact":
		case "fix.tried":
		case "task.verified":
		case "task.parked":
		case "task.retry":
		case "review.final":
			return [{ ...base, type: "session.check", queue }];
		case "task.paused":
		case "task.interrupted":
		case "task.requeued":
			return [{ ...base, type: "session.checkpoint", queue }];
		default:
			return [{ ...base, type: "session.context", queue }];
	}
}

/** A message the harness adds beside the model's: between agents, about a subagent, a compaction's outcome, a note. */
function customMessageRecords(
	customType: string,
	display: boolean,
	content: unknown,
	base: { ts: string; at: number },
	limits: RecordLimits,
): PanelSessionRecord[] {
	const body = clipped(contentText(content).text, limits);
	switch (customType) {
		case "agent_message":
			return [{ ...base, type: "session.subagent", what: "message", ...body }];
		case "rlm_child_failure":
		case "rlm_child_terminal_notice":
			return [{ ...base, type: "session.subagent", what: "notice", ...body }];
		case "compaction_outcome":
			return [{ ...base, type: "session.compaction", what: "outcome", ...body }];
		default:
			// What the harness hides from the person (a heartbeat, a kernel's state) stays hidden here too.
			return display ? [{ ...base, type: "session.context", what: "note", customType, ...body }] : [];
	}
}

function other(base: { ts: string; at: number }, entry: Record<string, unknown>): PanelSessionRecord {
	return { ...base, type: "session.other", what: "entry", ...optional("entryType", text(entry.type)) };
}

/** A text as a line keeps it: the start of it, its whole size, and whether that is all of it. */
function clipped(value: string, limits: RecordLimits): { text?: string; bytes?: number; cut?: boolean } {
	if (!value) return {};
	const size = Buffer.byteLength(value, "utf8");
	return value.length > limits.text
		? { text: value.slice(0, limits.text), bytes: size, cut: true }
		: { text: value, bytes: size };
}

/** A tool call's arguments on one line: the argument that says most, else the first text one, else the JSON. */
function summaryOf(args: Record<string, unknown>, raw: unknown): string {
	for (const key of SUMMARY_KEYS) {
		if (typeof args[key] === "string" && args[key]) return summaryLine(args[key]);
	}
	const first = Object.values(args).find((value): value is string => typeof value === "string" && value.length > 0);
	if (first) return summaryLine(first);
	const json = jsonOf(raw ?? {});
	return json === "{}" ? "" : summaryLine(json);
}

function summaryLine(value: string): string {
	const line = value.replace(/\s+/gu, " ").trim();
	return line.length > SUMMARY_CHARS ? `${line.slice(0, SUMMARY_CHARS - 1)}…` : line;
}

function jsonOf(value: unknown): string {
	try {
		return JSON.stringify(value, null, 2) ?? "";
	} catch {
		return "";
	}
}

function tokensOf(usage: Record<string, unknown>): PanelTokenBuckets | undefined {
	const input = number(usage.input);
	const output = number(usage.output);
	const cacheRead = number(usage.cacheRead);
	const cacheWrite = number(usage.cacheWrite);
	return input === undefined || output === undefined || cacheRead === undefined || cacheWrite === undefined
		? undefined
		: { input, output, cacheRead, cacheWrite };
}

function attemptOf(reading: SessionReading): { attempt?: number } {
	return reading.attempt === undefined ? {} : { attempt: reading.attempt };
}

function joinModel(provider: string, model: string): string {
	return provider ? `${provider}/${model}` : model;
}

function timestampOf(value: unknown): string {
	if (typeof value === "string" && Number.isFinite(Date.parse(value))) return value;
	return typeof value === "number" && Number.isFinite(value) ? new Date(value).toISOString() : "";
}

function optional<K extends string>(key: K, value: string): { [P in K]?: string } {
	return (value ? { [key]: value } : {}) as { [P in K]?: string };
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): string {
	return typeof value === "string" ? value : "";
}

function number(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}
