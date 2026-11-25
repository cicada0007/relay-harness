/**
 * QUESTIONS AN AGENT ASKS THE PERSON (E7, D-108; the canvas's C06 and T04). Nothing blocks: an agent that needs the
 * person parks its question, the other agents keep going, and the question closes itself if another attempt is proven
 * first. This file is what a question is and how one is found; the desk that parks it and waits for the answer is
 * `question-desk.ts`, and the arm runner (`run-arms.ts`) goes on with the answer.
 *
 * Three ways an agent asks, one shape (`ArmQuestion`):
 * - **In its own words** (every harness: Relay's own agent, Claude Code, Codex, a declared one). Its prompt says how
 *   (`questionContract`): write `QUESTION.md` at the root of its copy, a question line, up to four numbered answers
 *   with the recommended one marked, and the command it wants to run and why, then stop. The arm runner reads the file
 *   once the round ends and removes it, so it never reaches the change (`takeQuestionFile`).
 * - **A permission Claude Code was refused** (its stream-json): a `tool_result` with `is_error` whose words are Claude
 *   Code's permission refusal ("Claude requested permissions to use …, but you haven't granted it yet", "Permission
 *   to use Bash with command … has been denied"), or the `permission_denials` its `result` lists
 *   (`ClaudeQuestionReader`). Nobody can grant it in print mode, so the arm is stopped there: nothing ran.
 * - **An approval Codex asked for**: the protocol's `exec_approval_request` and `apply_patch_approval_request` events
 *   (bare, or in an `{ msg }` envelope), and the app server's `item/commandExecution/requestApproval`,
 *   `item/fileChange/requestApproval`, `execCommandApproval` and `applyPatchApproval` requests, the names Codex 0.146's
 *   own binary carries (`codexApprovalQuestion`). `codex exec` itself never waits for an approval, so this is read
 *   only when a run says one; the arm is stopped there too.
 *
 * The choices (`questionChoices`, C06): the agent's own, or for a refusal "No, find another way without it"
 * (recommended), "Allow `<command>` for this task only", "No, and tell it what to do instead…"; then always "Stop
 * <agent> and let <the others> finish alone". Allowing runs exactly that command once, by Relay, in the agent's copy,
 * and the agent is told what came of it: the same for every harness, and no harness's permissions are widened.
 */

import { existsSync, readFileSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { unwrapShell } from "./activity.js";
import { isRecord, textOf } from "./steps.js";

/** The file an agent writes to ask the person, at the root of its copy of the repository. */
export const QUESTION_FILE = "QUESTION.md";

/** How many questions one arm may park in one attempt; after that its next one closes at once and it ends. */
export const MAX_QUESTIONS_PER_ARM = 3;

/** Where a question came from. */
export type QuestionSource = "asked" | "permission" | "approval";

/** What picking a choice does: give the agent the answer, run the command it asked for, or stop the agent. */
export type QuestionAction = "answer" | "allow" | "stop";

/** One choice of a parked question. */
export interface ArmQuestionChoice {
	label: string;
	action: QuestionAction;
	/** Text beside it: "it picks up in ~1 minute" (C06). */
	detail?: string;
}

/** A question an agent asked, before it is parked. */
export interface ArmQuestion {
	/** "Can I run pnpm add -D ioredis-mock?" */
	text: string;
	source: QuestionSource;
	/** The agent's own answers, in order: only those it wrote. The desk adds the rest (`questionChoices`). */
	choices: ArmQuestionChoice[];
	/** Index into `choices` of the one it recommends. */
	recommended?: number;
	/** The exact command it wants to run, when it asks to run one. */
	command?: string;
	/** The reason it gave. */
	why?: string;
	/** The person's rule it ran into: "never: add packages". */
	blockedBy?: string;
}

/**
 * What an arm is told about asking, in place of "No one will answer questions": when to ask, how, and the person's
 * rules ("never" lines of `.relay/config.toml`), so it asks before it does what they rule out.
 */
export function questionContract(never: readonly string[] = []): string {
	const lines = [
		"Nobody is watching as you work: make reasonable assumptions and check them.",
		`If you need the person to decide something before you can go on (a choice only they can make, or something their rules forbid), do not guess and do not do it. Write ${QUESTION_FILE} at the root of your copy in this form, then stop:`,
		"",
		"Question: Can I run pnpm add -D ioredis-mock?",
		"1. No, use the Redis that's already in the sandbox (recommended)",
		"2. Allow ioredis-mock for this task only",
		"Run: pnpm add -D ioredis-mock",
		"Why: to mock Redis in the limit tests",
		"Rule: never: add packages",
		"",
		"Only the Question line is needed. Give at most three answers and mark the one you recommend. Run is the exact command you want run, when you are asking to run one; Rule is the person's rule it would break, if any. Your work so far is kept, and the person's answer comes back to you as your next instruction.",
	];
	if (never.length > 0) {
		lines.push(
			`The person's rules for this repository say never: ${never.join("; ")}. Ask before doing any of these.`,
		);
	}
	return lines.join("\n");
}

/** Reads `QUESTION.md` the way the contract asks for it. Undefined when it holds no question. */
export function parseQuestionFile(text: string): ArmQuestion | undefined {
	let question: string | undefined;
	const choices: ArmQuestionChoice[] = [];
	let recommended: number | undefined;
	let command: string | undefined;
	let why: string | undefined;
	let blockedBy: string | undefined;
	const loose: string[] = [];
	for (const raw of text.split(/\r?\n/u)) {
		const line = raw.trim();
		if (!line || /^```/u.test(line)) continue;
		const field = /^(question|run|command|why|reason|rule)\s*:\s*(.*)$/iu.exec(line);
		if (field) {
			const value = stripTicks(field[2] ?? "");
			const name = (field[1] ?? "").toLowerCase();
			if (!value) continue;
			if (name === "question") question ??= value;
			else if (name === "run" || name === "command") command ??= value;
			else if (name === "why" || name === "reason") why ??= value;
			else blockedBy ??= ruleWords(value);
			continue;
		}
		const numbered = /^(?:\d+[.)]|[-*])\s+(.*)$/u.exec(line);
		if (numbered) {
			let label = (numbered[1] ?? "").trim();
			const marked = /\s*[(–—-]*\s*\(?recommended\)?\s*$/iu;
			if (marked.test(label)) {
				label = label.replace(marked, "").trim();
				recommended ??= choices.length;
			}
			if (label) choices.push({ label: clip(label, 120), action: "answer" });
			continue;
		}
		loose.push(line.replace(/^#+\s*/u, ""));
	}
	const asked = question ?? loose.find((line) => line.length > 0);
	if (!asked) return undefined;
	const kept = choices.slice(0, 3);
	return {
		text: clip(asked, 300),
		source: "asked",
		choices: kept,
		...(recommended !== undefined && recommended < kept.length ? { recommended } : {}),
		...(command ? { command: clip(command, 500) } : {}),
		...(why ? { why: clip(why, 300) } : {}),
		...(blockedBy ? { blockedBy } : {}),
	};
}

/**
 * The question an arm left in its copy, if it left one: read, then removed, so it is never part of its change.
 * Undefined when there is none, or it says nothing.
 */
export async function takeQuestionFile(worktree: string): Promise<ArmQuestion | undefined> {
	const path = join(worktree, QUESTION_FILE);
	let text: string;
	try {
		text = await readFile(path, "utf8");
	} catch {
		return undefined;
	}
	await rm(path, { force: true }).catch(() => undefined);
	return parseQuestionFile(text);
}

/** The rules every task keeps unless the repository's `.relay/config.toml` says otherwise. */
export const DEFAULT_NEVER_RULES = ["push to main", "read ~ or .env", "add packages", "reach the internet"] as const;

/**
 * The person's rules: the `never` list of the repository's `.relay/config.toml` (written by first run, O08). With no file
 * the default rules, which the first screen in a repository shows whether or not the person saves them (25 Nov 2026:
 * "not now" no longer writes the file, and must not drop the rules). Empty when the file has no list. Only that one line
 * is read; nothing else of the file matters here.
 */
export function readNeverRules(repoDir: string): string[] {
	const path = join(repoDir, ".relay", "config.toml");
	if (!existsSync(path)) return [...DEFAULT_NEVER_RULES];
	try {
		const text = readFileSync(path, "utf8");
		// The [rules] table runs to the next table's header.
		const table = /^\s*\[rules\]\s*$([\s\S]*?)(?=^\s*\[[^\]]+\]\s*$|(?![\s\S]))/mu.exec(text)?.[1] ?? "";
		const rules = /^\s*never\s*=\s*\[([^\]]*)\]/mu.exec(table)?.[1] ?? "";
		return [...rules.matchAll(/"((?:[^"\\]|\\.)*)"/gu)].map((match) => JSON.parse(`"${match[1]}"`) as string);
	} catch {
		return [];
	}
}

/** The rule of the person's a command runs into: "never: add packages". Undefined when it runs into none. */
export function ruleOfCommand(command: string | undefined, never: readonly string[]): string | undefined {
	if (!command) return undefined;
	const words = unwrapShell(command);
	const tests: Array<[RegExp, RegExp]> = [
		[
			/add packages/iu,
			/\b(?:(?:npm|pnpm|yarn|bun)\s+(?:add|install|i)\s+\S|pip3?\s+install\b|uv\s+(?:add|pip\s+install)\b|cargo\s+add\b|go\s+get\b|gem\s+install\b|poetry\s+add\b)/iu,
		],
		[/push to main/iu, /\bgit\s+push\b[^|;&]*\b(?:main|master)\b/iu],
		[/reach the internet/iu, /\b(?:curl|wget)\s/iu],
		[/read ~ or \.env/iu, /(?:^|\s)(?:~\/|\$HOME)|\.env\b/iu],
	];
	for (const rule of never) {
		for (const [names, matches] of tests) {
			if (names.test(rule) && matches.test(words)) return `never: ${rule}`;
		}
	}
	return undefined;
}

/** The choices of a parked question as the person sees them (C06), the agent's own first. */
export function questionChoices(question: ArmQuestion, agent: string, others: readonly string[]): ArmQuestionChoice[] {
	const choices: ArmQuestionChoice[] = [];
	if (question.choices.length > 0) {
		for (const choice of question.choices) {
			// A choice that says yes to the command it asked to run is that command, run by Relay.
			const allows =
				question.command !== undefined && /^\s*(?:yes|allow|ok(?:ay)?|go ahead|run it)\b/iu.test(choice.label);
			choices.push({ ...choice, action: allows ? "allow" : "answer" });
		}
	} else if (question.command || question.source !== "asked") {
		choices.push({ label: "No, find another way without it", action: "answer" });
		if (question.command) {
			choices.push({ label: `Allow ${question.command} for this task only`, action: "allow" });
		}
		choices.push({ label: "No, and tell it what to do instead…", action: "answer" });
	}
	choices.push({
		label: others.length > 0 ? `Stop ${agent} and let ${listWords(others)} finish alone` : `Stop ${agent}`,
		action: "stop",
	});
	return choices;
}

/** The recommended choice's index among `questionChoices`: the agent's own, else "No, find another way" for a refusal. */
export function recommendedChoice(question: ArmQuestion): number | undefined {
	if (question.choices.length > 0) return question.recommended;
	return question.command || question.source !== "asked" ? 0 : undefined;
}

/** What the agent is told when it goes on with the person's answer: one more round, its work already in its copy. */
export function answerSendBack(
	question: ArmQuestion,
	answer: string,
	ran?: { command: string; exitCode: number | null; output: string },
): string {
	const lines = [`You asked the person: "${question.text}"`];
	if (ran) {
		lines.push(
			`They allowed \`${ran.command}\` for this task only, and Relay ran it for you in your copy: ${ran.exitCode === 0 ? "exit 0" : ran.exitCode === null ? "it did not finish" : `exit ${ran.exitCode}`}.`,
		);
		const tail = lastLines(ran.output, 20);
		if (tail) lines.push("", tail);
		lines.push("", "Do not run it again. Carry on from there.");
		return lines.join("\n");
	}
	lines.push(`Their answer: "${answer}"`, "", "Carry on with that. If it says not to do something, do not do it.");
	return lines.join("\n");
}

/**
 * Claude Code's stream-json, read for a permission it was refused: the tool call its refusal answers, as a question.
 * The first refusal is the question; the arm is stopped there.
 */
export class ClaudeQuestionReader {
	private readonly calls = new Map<string, { name: string; input: unknown }>();
	question: ArmQuestion | undefined;

	constructor(private readonly never: readonly string[] = []) {}

	add(entry: Record<string, unknown>): void {
		if (this.question) return;
		const message = entry.message;
		if (isRecord(message) && Array.isArray(message.content)) {
			for (const part of message.content) {
				if (!isRecord(part)) continue;
				if (entry.type === "assistant" && part.type === "tool_use" && typeof part.id === "string") {
					this.calls.set(part.id, {
						name: typeof part.name === "string" ? part.name : "a tool",
						input: part.input,
					});
				} else if (
					entry.type === "user" &&
					part.type === "tool_result" &&
					part.is_error === true &&
					typeof part.tool_use_id === "string" &&
					isPermissionRefusal(textOf(part.content))
				) {
					const call = this.calls.get(part.tool_use_id);
					this.question = refusalQuestion(call?.name ?? "a tool", call?.input, this.never);
					return;
				}
			}
		}
		if (entry.type === "result" && Array.isArray(entry.permission_denials)) {
			const denied = entry.permission_denials.find(isRecord);
			if (denied) {
				const name = typeof denied.tool_name === "string" ? denied.tool_name : "a tool";
				this.question = refusalQuestion(name, denied.tool_input, this.never);
			}
		}
	}
}

/** Claude Code's words when it refuses a tool call nobody granted. */
export function isPermissionRefusal(text: string): boolean {
	return /requested permissions? to|haven'?t granted it yet|permission to use .{0,400}(?:has been|was) denied|permission denied by (?:the )?(?:user|settings|a rule)/isu.test(
		text,
	);
}

/** A refused Claude Code tool call as a question: "Can I run …?", "Can I change …?", "Can I use …?". */
function refusalQuestion(name: string, input: unknown, never: readonly string[]): ArmQuestion {
	const fields = isRecord(input) ? input : {};
	const command = typeof fields.command === "string" && fields.command.trim() ? fields.command.trim() : undefined;
	const path =
		typeof fields.file_path === "string"
			? fields.file_path
			: typeof fields.path === "string"
				? fields.path
				: undefined;
	const url = typeof fields.url === "string" ? fields.url : undefined;
	const blockedBy = ruleOfCommand(command, never);
	const text = command
		? `Can I run ${clip(command, 200)}?`
		: path
			? `Can I change ${clip(path, 200)}?`
			: url
				? `Can I open ${clip(url, 200)}?`
				: `Can I use ${name}?`;
	return {
		text,
		source: "permission",
		choices: [],
		...(command ? { command } : {}),
		...(typeof fields.description === "string" && fields.description.trim()
			? { why: clip(fields.description.trim(), 300) }
			: {}),
		...(blockedBy ? { blockedBy } : {}),
	};
}

const CODEX_APPROVALS = new Set([
	"exec_approval_request",
	"apply_patch_approval_request",
	"item/commandExecution/requestApproval",
	"item/fileChange/requestApproval",
	"execCommandApproval",
	"applyPatchApproval",
]);

/** A Codex approval request as a question, in any of the shapes its protocol has; undefined for any other event. */
export function codexApprovalQuestion(
	entry: Record<string, unknown>,
	never: readonly string[] = [],
): ArmQuestion | undefined {
	const kind =
		typeof entry.method === "string"
			? entry.method
			: isRecord(entry.msg) && typeof entry.msg.type === "string"
				? entry.msg.type
				: typeof entry.type === "string"
					? entry.type
					: undefined;
	if (!kind || !CODEX_APPROVALS.has(kind)) return undefined;
	const body = isRecord(entry.params) ? entry.params : isRecord(entry.msg) ? entry.msg : entry;
	const raw = body.command ?? (isRecord(body.item) ? body.item.command : undefined);
	const command = Array.isArray(raw)
		? unwrapShell(raw.filter((part): part is string => typeof part === "string").join(" "))
		: typeof raw === "string"
			? unwrapShell(raw)
			: undefined;
	const why = typeof body.reason === "string" && body.reason.trim() ? clip(body.reason.trim(), 300) : undefined;
	const files = isRecord(body.changes) ? Object.keys(body.changes) : [];
	const blockedBy = ruleOfCommand(command, never);
	const text = command
		? `Can I run ${clip(command, 200)}?`
		: files.length > 0
			? `Can I change ${clip(files.join(", "), 200)}?`
			: "Can I change files outside my copy?";
	return {
		text,
		source: "approval",
		choices: [],
		...(command ? { command } : {}),
		...(why ? { why } : {}),
		...(blockedBy ? { blockedBy } : {}),
	};
}

/** "never: add packages" from "add packages" or "never: add packages". */
function ruleWords(value: string): string {
	return /^never\s*:/iu.test(value) ? value.replace(/^never\s*:\s*/iu, "never: ") : `never: ${value}`;
}

/** "codex", "codex and relay", "a, b and c". */
function listWords(names: readonly string[]): string {
	if (names.length <= 1) return names[0] ?? "";
	return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

function stripTicks(value: string): string {
	return value
		.trim()
		.replace(/^`+|`+$/gu, "")
		.trim();
}

function clip(text: string, max: number): string {
	return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function lastLines(text: string, count: number): string {
	return text
		.split("\n")
		.map((line) => line.trimEnd())
		.filter(Boolean)
		.slice(-count)
		.join("\n")
		.slice(-2000);
}
