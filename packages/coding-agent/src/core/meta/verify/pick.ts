/**
 * THE BLIND PICKER (D-99), ported from relay-bench's `meta/pick.mjs`. Given attempts that pass the same checks, it
 * chooses the one most likely to be right.
 *
 * An attempt is shown as evidence only: the actions it took and what came back, the change it made, and the results of
 * the checks run on a clean copy of it. Never what the harness wrote about its own work: its prose, its final message
 * and its reasoning never reach an `ArmStep` (D-98), and the readers below drop them from a transcript. The attempts are
 * shown in an order fixed by the task, not by which harness made them, and unnamed (A, B, ...), so the picker cannot
 * prefer a harness by name or by position.
 *
 * On relay-bench's round 1 (results/meta-pick-round-1.md) this picker chose 86 to 87 percent right on Terminal-Bench
 * pairs where Claude Code alone scored 83 percent. Its instructions here are the exam's, with one sentence changed:
 * there the attempts' results were checked by a hidden test suite, here they are checked once one is chosen.
 */

import { createHash } from "node:crypto";
import type { Checked } from "@relay/supervisor";
import type { ArmStep } from "../types.js";
import { diffPath } from "./git.js";

/** Characters of evidence per attempt, at most (about 12,000 tokens). */
export const ATTEMPT_BUDGET_CHARS = 48_000;
const CALL_CHARS = 1_200;
const OUTPUT_HEAD_CHARS = 500;
const OUTPUT_TAIL_CHARS = 1_000;
const FIRST_STEPS_KEPT = 4;

function clip(value: string, max: number): string {
	return value.length <= max ? value : `${value.slice(0, max)} [… ${value.length - max} more characters]`;
}

function clipMiddle(value: string, head: number, end: number): string {
	if (value.length <= head + end) return value;
	return `${value.slice(0, head)}\n[… ${value.length - head - end} characters …]\n${value.slice(-end)}`;
}

/** One action as the picker reads it: the call, then what came back. */
function renderStep(step: ArmStep, n: number): string {
	const call = clip(step.call.trim(), CALL_CHARS);
	const output =
		step.output === undefined
			? "(no output recorded)"
			: clipMiddle(String(step.output).trim(), OUTPUT_HEAD_CHARS, OUTPUT_TAIL_CHARS) || "(empty)";
	return `[${n}] ${call}\n→ ${output}`;
}

/**
 * The actions as one log within `budget` characters. When they do not fit, the first few stay (what the attempt found)
 * and then as many of the last as fit (the state it left), with the gap marked.
 */
export function workLog(steps: readonly ArmStep[], budget = ATTEMPT_BUDGET_CHARS): string {
	if (steps.length === 0) return "(no actions recorded)";
	const rendered = steps.map((step, index) => renderStep(step, index + 1));
	const total = rendered.reduce((sum, entry) => sum + entry.length + 2, 0);
	if (total <= budget) return rendered.join("\n\n");
	const head = rendered.slice(0, FIRST_STEPS_KEPT);
	let used = head.reduce((sum, entry) => sum + entry.length + 2, 0) + 80;
	const end: string[] = [];
	for (let index = rendered.length - 1; index >= FIRST_STEPS_KEPT; index--) {
		const entry = rendered[index] ?? "";
		if (used + entry.length + 2 > budget) break;
		end.unshift(entry);
		used += entry.length + 2;
	}
	const omitted = rendered.length - head.length - end.length;
	return [...head, `[… ${omitted} actions omitted …]`, ...end].join("\n\n");
}

type Args = Record<string, unknown> | string | undefined;

/** A short form of a tool call's arguments: the command or code when there is one, else the path and sizes. */
export function describeCall(name: string, args: Args = {}): string {
	if (typeof args === "string") return `${name}: ${args}`;
	const command = args.command ?? args.cmd ?? args.code ?? args.script;
	if (typeof command === "string") return `${name}: ${command}`;
	const path = args.file_path ?? args.path ?? args.filePath;
	if (typeof args.content === "string") {
		return `${name} ${path ?? ""} (${args.content.length} characters):\n${args.content}`;
	}
	if (typeof args.old_string === "string" || typeof args.oldText === "string") {
		return `${name} ${path ?? ""}:\n- ${args.old_string ?? args.oldText}\n+ ${args.new_string ?? args.newText ?? ""}`;
	}
	return `${name} ${JSON.stringify(args)}`;
}

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		return content
			.map((entry) => {
				if (typeof entry === "string") return entry;
				const block = (entry ?? {}) as { text?: unknown; content?: unknown };
				return String(block.text ?? block.content ?? "");
			})
			.join("\n");
	}
	return content === undefined || content === null ? "" : JSON.stringify(content);
}

function parseLine(line: string): Record<string, unknown> | undefined {
	if (!line.trim()) return undefined;
	try {
		const value: unknown = JSON.parse(line);
		return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;
	} catch {
		return undefined;
	}
}

interface Trajectory {
	steps?: Array<{
		source?: string;
		tool_calls?: Array<{ tool_call_id?: string; function_name?: string; arguments?: Args }>;
		observation?: { results?: Array<{ source_call_id?: string; content?: unknown }> };
	}>;
}

/** Actions from an ATIF trajectory (Harbor's trajectory.json: Claude Code, Codex, and others). Prose is dropped. */
export function stepsFromTrajectory(trajectory: Trajectory): ArmStep[] {
	const steps: ArmStep[] = [];
	for (const step of trajectory.steps ?? []) {
		if (step.source !== "agent") continue;
		const results = new Map(
			(step.observation?.results ?? []).map((result) => [result.source_call_id, result.content]),
		);
		for (const call of step.tool_calls ?? []) {
			steps.push({
				call: describeCall(call.function_name ?? "", call.arguments),
				...(results.has(call.tool_call_id) ? { output: textOf(results.get(call.tool_call_id)) } : {}),
			});
		}
	}
	return steps;
}

interface ContentBlock {
	type?: string;
	id?: string;
	name?: string;
	arguments?: Args;
	input?: Args;
	tool_use_id?: string;
	content?: unknown;
}

/**
 * Actions from a Relay session file or its event stream (`relay --mode json`: the same messages, as message_end
 * events), one JSON entry per line. Assistant text and thinking are dropped.
 */
export function stepsFromRelaySession(jsonl: string): ArmStep[] {
	const steps: ArmStep[] = [];
	const byId = new Map<string, ArmStep>();
	for (const line of jsonl.split("\n")) {
		const entry = parseLine(line);
		const message =
			entry && (entry.type === "message" || entry.type === "message_end")
				? (entry.message as { role?: string; content?: ContentBlock[]; toolCallId?: string } | undefined)
				: undefined;
		if (!message) continue;
		if (message.role === "assistant") {
			for (const block of message.content ?? []) {
				if (block.type !== "toolCall") continue;
				const step: ArmStep = { call: describeCall(block.name ?? "", block.arguments) };
				byId.set(block.id ?? "", step);
				steps.push(step);
			}
		} else if (message.role === "toolResult") {
			const step = byId.get(message.toolCallId ?? "");
			if (step) step.output = textOf(message.content);
		}
	}
	return steps;
}

/** Actions from Claude Code's stream-json output (`claude -p --output-format stream-json`). Prose is dropped. */
export function stepsFromClaudeStream(stream: string): ArmStep[] {
	const steps: ArmStep[] = [];
	const byId = new Map<string, ArmStep>();
	for (const line of stream.split("\n")) {
		const entry = parseLine(line);
		const content = (entry?.message as { content?: unknown } | undefined)?.content;
		if (!entry || !Array.isArray(content)) continue;
		for (const block of content as ContentBlock[]) {
			if (entry.type === "assistant" && block.type === "tool_use") {
				const step: ArmStep = { call: describeCall(block.name ?? "", block.input) };
				byId.set(block.id ?? "", step);
				steps.push(step);
			} else if (entry.type === "user" && block.type === "tool_result") {
				const step = byId.get(block.tool_use_id ?? "");
				if (step) step.output = textOf(block.content);
			}
		}
	}
	return steps;
}

/**
 * Each harness names its tools its own way (Claude Code's `Bash` and `TodoWrite`, Codex's `shell` and `apply_patch`,
 * Relay's `ipython`), which would tell the picker who made an attempt. The picker sees one neutral word for each kind of
 * action; a plan or to-do list, which shows nothing of the work, is left out. The bench showed the names as they were.
 */
const NEUTRAL_TOOLS: Record<string, string | null> = {
	bash: "run",
	shell: "run",
	exec_command: "run",
	local_shell: "run",
	run_shell_command: "run",
	terminal: "run",
	ipython: "run python",
	python: "run python",
	write: "write",
	write_file: "write",
	create_file: "write",
	edit: "edit",
	multiedit: "edit",
	apply_patch: "edit",
	str_replace_editor: "edit",
	str_replace_based_edit_tool: "edit",
	notebookedit: "edit",
	read: "read",
	read_file: "read",
	view: "read",
	glob: "search",
	grep: "search",
	ls: "search",
	list_dir: "search",
	find: "search",
	search: "search",
	webfetch: "web",
	websearch: "web",
	web_search: "web",
	task: "delegate",
	agent: "delegate",
	rlm: "delegate",
	todowrite: null,
	todo_write: null,
	update_plan: null,
};

/** The steps with each tool's name made neutral, and plan-keeping steps left out. */
export function neutralSteps(steps: readonly ArmStep[]): ArmStep[] {
	const out: ArmStep[] = [];
	for (const step of steps) {
		const name = /^([A-Za-z_][\w.-]*)(?=[: \n]|$)/u.exec(step.call)?.[1];
		if (name === undefined) {
			out.push(step);
			continue;
		}
		const neutral = NEUTRAL_TOOLS[name.toLowerCase()];
		if (neutral === null) continue;
		out.push({ ...step, call: `${neutral ?? "tool"}${step.call.slice(name.length)}` });
	}
	return out;
}

/**
 * Files a patch changes that say nothing about whether the work is right: lockfiles and a harness's own notes. The bench
 * dropped a harness's folder at the root only; here it is dropped at any depth, since it names the harness.
 */
const LOCKFILE_PATH = /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|Cargo\.lock|poetry\.lock)$/u;
const NOISE_PATH = new RegExp(`${LOCKFILE_PATH.source}|(^|\\/)\\.(relay|claude|codex)\\/`, "u");

/** Whether a path is one of the noise files a picker or reviewer is never shown. */
export function isNoisePath(path: string): boolean {
	return NOISE_PATH.test(path);
}

/** Whether a path is a lockfile, as the noise files name them (amended 29 Oct 2026). */
export function isLockfilePath(path: string): boolean {
	return LOCKFILE_PATH.test(path);
}

/** A git patch with the noise files removed, within `budget` characters (each file's diff kept whole while it fits). */
export function patchEvidence(patch: string, budget = ATTEMPT_BUDGET_CHARS): string {
	const files = patch.split(/(?=^diff --git )/mu).filter((file) => file.startsWith("diff --git "));
	const kept = files.filter((file) => !NOISE_PATH.test(diffPath(file) ?? ""));
	if (kept.length === 0) return "(the attempt changed no files)";
	const out: string[] = [];
	let used = 0;
	const skipped: string[] = [];
	for (const file of kept) {
		if (used + file.length <= budget) {
			out.push(file);
			used += file.length;
		} else {
			skipped.push(diffPath(file) ?? "?");
		}
	}
	if (skipped.length > 0) out.push(`[… diffs not shown for lack of room: ${skipped.join(", ")}]`);
	return out.join("");
}

export const PICK_SYSTEM_PROMPT = `You choose between attempts at one software task. Each attempt worked in its own fresh copy of the same environment.

You are shown the task and, for each attempt, only evidence: the actions it took and what the environment returned, or the change it made and the results of the project's own checks. You are not shown what any attempt said about its own work. Treat a success message printed by an attempt's own script as a claim, not a proof, unless the output shows it checked the exact thing the task asks for.

Once one attempt is chosen, its final result is checked against the task by tests you cannot see. Choose the attempt most likely to pass them.

Weigh: the exact names, paths, formats and values the task asks for; whether the attempt ran what it built and saw correct output; whether a later action undid or broke earlier work; whether it left the final state the task requires; any requirement it skipped or got wrong. Prefer evidence over effort: a long attempt is not better for being long.

Answer with JSON only, no other text: {"pick": "<letter>", "confidence": <number from 0.5 to 1>, "reason": "<one sentence>"}`;

/** The letters shown for attempts, in the order shown. */
export const LETTERS = "ABCDEFGH";

/** The order to show `n` attempts for a task: a permutation fixed by the task's key, so it does not favor any harness. */
export function showOrder(key: string, n: number): number[] {
	const order = [...Array(n).keys()];
	const hash = createHash("sha256").update(String(key)).digest();
	for (let i = n - 1; i > 0; i--) {
		const j = (hash[i % hash.length] ?? 0) % (i + 1);
		[order[i], order[j]] = [order[j] ?? 0, order[i] ?? 0];
	}
	return order;
}

/** The picker's input: the task, then each attempt's evidence under its letter, in the given order. */
export function pickerInput(task: string, evidence: readonly string[], order: readonly number[]): string {
	const parts = [`# The task\n\n${task.trim()}`];
	order.forEach((index, shown) => {
		parts.push(`# Attempt ${LETTERS[shown]}\n\n${evidence[index]}`);
	});
	parts.push("Which attempt is most likely to pass the tests you cannot see? Answer with JSON only.");
	return parts.join("\n\n");
}

/** The picker's answer: which shown letter it chose, how sure it is, and why. */
export interface PickAnswer {
	shown: number;
	confidence: number | null;
	reason: string;
}

/** Reads `{"pick", "confidence", "reason"}` for `n` attempts shown; a letter not shown is no answer. */
export function checkPick(value: unknown, n: number): Checked<PickAnswer> {
	const answer = typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
	const shown = LETTERS.indexOf(
		String(answer.pick ?? "")
			.trim()
			.toUpperCase(),
	);
	if (shown < 0 || shown >= n || String(answer.pick ?? "").trim().length !== 1) {
		return {
			ok: false,
			problems: [`"pick" must be one of the letters shown: ${LETTERS.slice(0, n).split("").join(", ")}.`],
		};
	}
	const confidence = Number(answer.confidence);
	return {
		ok: true,
		value: {
			shown,
			confidence: Number.isFinite(confidence) ? confidence : null,
			reason: String(answer.reason ?? "").slice(0, 400),
		},
	};
}
