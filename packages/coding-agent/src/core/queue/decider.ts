/**
 * The Decider's calls for `relay queue`: planning a request into tasks (D-47), and assessing one task so it can be routed
 * (D-46). Each call asks for one JSON object and checks it with the supervisor's own checks. An answer that fails is sent
 * back once with its problems; a second failure is reported, never guessed around.
 */

import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import {
	type Api,
	type AssistantMessage,
	completeSimple,
	type Message,
	type Model,
	parseJsonWithRepair,
} from "@relay/ai";
import {
	BLUEPRINT_PATH,
	type Checked,
	checkAssessment,
	checkPlan,
	MAX_DONE_CRITERIA,
	MAX_PLANNED_TASKS,
	type PlannedTask,
	type Task,
	type TaskAssessment,
} from "@relay/supervisor";
import type { ModelRegistry } from "../model-registry.js";

const execFileAsync = promisify(execFile);

const PLAN_MAX_TOKENS = 16_000;
const ASSESS_MAX_TOKENS = 2_000;
/** Rounds per call: the first answer, and one more after an answer that failed its check. */
const MAX_ROUNDS = 2;
const MAX_CONTEXT_FILE_CHARS = 12_000;
const MAX_BRIEF_CHARS = 12_000;
/** Tracked files a plan request lists (D-47). */
export const MAX_PLAN_FILES = 400;
const CONTEXT_FILES = ["AGENTS.md", "CLAUDE.md"];

const TASK_FIELDS = [
	`"done_criteria": 1 to ${MAX_DONE_CRITERIA} short statements, each one checkable, that hold once the task is done`,
	'"size": "S" (under an hour of focused work), "M" (a few hours) or "L" (a day or more)',
	'"risk": "low", "medium", or "high" (authentication, payments, migrations, public APIs, anything that can lose data)',
	'"kind": "code" (changes behaviour), "tests" (writes tests) or "research" (finds something out and writes a note, changing no code)',
	'"cross_file": true when the change spans several files',
	'"single_language": true when the change is in one language',
	'"tests_exist": true when tests already cover the code the task changes',
	'"suggested_tier": "fast" for routine, well-specified work, or "strong" for work that needs care or a large context',
];

export const PLAN_SYSTEM_PROMPT = [
	"You are the Decider for an unattended coding queue. You split a request into tasks. Separate coding agents work them one at a time, each in its own git worktree and branch, and each task is accepted only when the repository's own test, lint and build commands pass on it.",
	"Split only where each task can be verified on its own; one task is often right. Every task must change at least one file, so a research task writes its findings to a Markdown file that its brief names.",
	"A task may build on at most one earlier task, and then starts from that task's branch. List tasks so that the one a task builds on comes first.",
	`Answer with one JSON object and nothing else: {"tasks": [...]}, with 1 to ${MAX_PLANNED_TASKS} tasks. Each task has these fields:`,
	'- "key": a short name, unique in the plan, such as "a" or "api"',
	'- "title": one line of at most 72 characters, in the imperative',
	'- "brief": everything the agent needs, since it sees nothing else: what to change, where, and how to check it',
	'- "depends_on": null, or the key of the one earlier task this task builds on',
	...TASK_FIELDS.map((field) => `- ${field}`),
].join("\n");

export const ASSESS_SYSTEM_PROMPT = [
	"You are the Decider for an unattended coding queue. A coding agent is about to work on the task below, alone, in its own git worktree. Describe the task so the queue can choose the model for it, and say what must hold for it to be done.",
	"Answer with one JSON object and nothing else, with these fields:",
	...TASK_FIELDS.map((field) => `- ${field}`),
].join("\n");

export interface DeciderCall {
	model: Model<Api>;
	registry: ModelRegistry;
	signal?: AbortSignal;
}

export interface DeciderAnswer<T> {
	/** The answer, once it passed its check. */
	value?: T;
	/** Why there is no answer. */
	error?: string;
	/** What the calls cost, in US dollars. */
	costUsd: number;
	calls: number;
}

/** What the Decider is given with a request to plan (D-47). */
export interface PlanContext {
	/** The blueprint's text, when the repository has one. */
	blueprint?: string;
	/** AGENTS.md or CLAUDE.md at the root of the repository. */
	contextFile?: { name: string; content: string };
	/** The first tracked files. */
	files: string[];
	/** How many files the repository tracks. */
	fileCount: number;
}

export async function planRequest(
	call: DeciderCall,
	request: string,
	context: PlanContext,
): Promise<DeciderAnswer<PlannedTask[]>> {
	return askForJson(call, PLAN_SYSTEM_PROMPT, buildPlanRequest(request, context), PLAN_MAX_TOKENS, checkPlan);
}

export async function assessTask(call: DeciderCall, task: Task): Promise<DeciderAnswer<TaskAssessment>> {
	return askForJson(call, ASSESS_SYSTEM_PROMPT, buildAssessRequest(task), ASSESS_MAX_TOKENS, checkAssessment);
}

export function buildPlanRequest(request: string, context: PlanContext): string {
	const sections = [`The request:\n<request>\n${request.trim()}\n</request>`];
	if (context.contextFile) {
		sections.push(
			`The repository's ${context.contextFile.name}:\n<context>\n${cut(context.contextFile.content.trim(), MAX_CONTEXT_FILE_CHARS)}\n</context>`,
		);
	}
	sections.push(
		context.blueprint
			? `How the repository is prepared and verified (${BLUEPRINT_PATH}):\n<blueprint>\n${context.blueprint.trim()}\n</blueprint>`
			: `The repository has no ${BLUEPRINT_PATH} yet. The queue finds its test, lint and build commands before the first task runs.`,
	);
	const listed =
		context.files.length < context.fileCount
			? `The first ${context.files.length} of the ${context.fileCount} tracked files:`
			: "The tracked files:";
	sections.push(`${listed}\n${context.files.join("\n") || "(none)"}`);
	return sections.join("\n\n");
}

export function buildAssessRequest(task: Task): string {
	return `The task:\n<task>\n${cut(task.brief, MAX_BRIEF_CHARS)}\n</task>`;
}

/** The repository as a plan request shows it: its blueprint, its AGENTS.md or CLAUDE.md, and its first tracked files. */
export async function readPlanContext(repo: string): Promise<PlanContext> {
	const blueprint = await readFile(join(repo, BLUEPRINT_PATH), "utf8").catch(() => undefined);
	let contextFile: PlanContext["contextFile"];
	for (const name of CONTEXT_FILES) {
		const content = await readFile(join(repo, name), "utf8").catch(() => undefined);
		if (content?.trim()) {
			contextFile = { name, content };
			break;
		}
	}
	const { stdout } = await execFileAsync("git", ["ls-files", "-z"], { cwd: repo, maxBuffer: 64 * 1024 * 1024 });
	const tracked = stdout.split("\0").filter(Boolean);
	return {
		...(blueprint?.trim() ? { blueprint } : {}),
		...(contextFile ? { contextFile } : {}),
		files: tracked.slice(0, MAX_PLAN_FILES),
		fileCount: tracked.length,
	};
}

/** The JSON object in a reply, from its first `{` to its last `}`, or undefined. */
export function readJsonObject(text: string): unknown {
	const start = text.indexOf("{");
	const end = text.lastIndexOf("}");
	if (start < 0 || end <= start) {
		return undefined;
	}
	try {
		return parseJsonWithRepair<unknown>(text.slice(start, end + 1));
	} catch {
		return undefined;
	}
}

async function askForJson<T>(
	call: DeciderCall,
	systemPrompt: string,
	request: string,
	maxTokens: number,
	check: (value: unknown) => Checked<T>,
): Promise<DeciderAnswer<T>> {
	const { model, registry, signal } = call;
	const name = `${model.provider}/${model.id}`;
	const auth = await registry.getApiKeyAndHeaders(model);
	if (!auth.ok || !auth.apiKey) {
		return { error: `${name} has no credentials; connect it with /login`, costUsd: 0, calls: 0 };
	}
	const messages: Message[] = [userMessage(request)];
	let costUsd = 0;
	let calls = 0;
	let problems: string[] = [];
	for (let round = 0; round < MAX_ROUNDS; round++) {
		if (round > 0) {
			messages.push(
				userMessage(
					`That answer cannot be used:\n${problems.map((problem) => `- ${problem}`).join("\n")}\nAnswer again with the whole JSON object, and nothing else.`,
				),
			);
		}
		let response: AssistantMessage;
		try {
			response = await completeSimple(
				model,
				{ systemPrompt, messages },
				{ maxTokens, apiKey: auth.apiKey, headers: auth.headers, ...(signal ? { signal } : {}) },
			);
		} catch (error) {
			signal?.throwIfAborted();
			return { error: `${name} failed: ${errorText(error)}`, costUsd, calls };
		}
		calls++;
		const cost = response.usage.cost.total;
		costUsd += Number.isFinite(cost) ? cost : 0;
		signal?.throwIfAborted();
		if (response.stopReason === "error" || response.stopReason === "aborted") {
			return {
				error: `${name} failed: ${response.errorMessage ?? `the call ended with ${response.stopReason}`}`,
				costUsd,
				calls,
			};
		}
		const value = readJsonObject(
			response.content.map((block) => (block.type === "text" ? block.text : "")).join("\n"),
		);
		const checked: Checked<T> =
			value === undefined ? { ok: false, problems: ["The answer holds no JSON object."] } : check(value);
		if (checked.ok) {
			return { value: checked.value, costUsd, calls };
		}
		problems = checked.problems;
		messages.push(response);
	}
	return { error: `its answer failed the check twice: ${problems.join(" ")}`, costUsd, calls };
}

function userMessage(text: string): Message {
	return { role: "user", content: [{ type: "text", text }], timestamp: Date.now() };
}

function cut(text: string, max: number): string {
	return text.length > max ? `${text.slice(0, max - 3)}...` : text;
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
