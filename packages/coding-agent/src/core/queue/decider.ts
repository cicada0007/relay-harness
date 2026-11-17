/**
 * The Decider's calls for `relay queue`: planning a request into tasks (D-47), assessing one task so it can be routed
 * (D-46), directing a session that consults it (D-48), and reviewing a verified task or a finished run (D-49). Each call asks for one JSON object and checks it with the supervisor's own checks. An answer that fails is sent
 * back once with its problems; a second failure is reported, never guessed around.
 *
 * Setup's model pass (REPO-05) asks through the same plumbing, for commands the repository's files do not name and for
 * one fix to a command that failed. It is one request each, never sent back: setup is cheap and optional, and it tries
 * whatever comes back before trusting it.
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
	type ModelThinkingLevel,
	parseJsonWithRepair,
	RELAY_MODELS_PROVIDER,
} from "@relay/ai";
import {
	BLUEPRINT_PATH,
	type Checked,
	type CommandProposal,
	type ConsultAnswer,
	checkAssessment,
	checkDirection,
	checkPlan,
	checkRunReview,
	checkSetupFix,
	checkSetupProposals,
	checkTaskReview,
	type FixRequest,
	isSecretPath,
	MAX_DONE_CRITERIA,
	MAX_PLANNED_TASKS,
	type PlannedTask,
	type ProposalRequest,
	type RunReview,
	type RunReviewInput,
	redactSecrets,
	requestParts,
	type SetupContextFile,
	type Task,
	type TaskAssessment,
	type TaskReview,
	type TaskReviewInput,
	type TokenBuckets,
} from "@relay/supervisor";
import { claudePlanOverheadUsage } from "../claude-plan/overhead.js";
import { followedOf } from "../client/block.js";
import type { ModelRegistry } from "../model-registry.js";
import { type ModelRefusal, modelName, modelRefusal } from "../model-team.js";
import { type RelayTaskContext, relayTaskHeaders } from "../relay-models/registry.js";
import { taskText } from "./task-text.js";

const execFileAsync = promisify(execFile);

const PLAN_MAX_TOKENS = 16_000;
const ASSESS_MAX_TOKENS = 2_000;
/** Rounds per call: the first answer, and one more after an answer that failed its check. */
const MAX_ROUNDS = 2;
const MAX_CONTEXT_FILE_CHARS = 12_000;
const MAX_BRIEF_CHARS = 12_000;
/** A request a review is shown whole, up to this: a long request's last parts are reviewed too. */
const MAX_REQUEST_CHARS = 200_000;
/** Tracked files a plan request lists (D-47). */
export const MAX_PLAN_FILES = 400;
const CONTEXT_FILES = ["AGENTS.md", "CLAUDE.md"];
const README_FILES = ["README.md", "README"];
const MAX_README_CHARS = 12_000;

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
	"Split the request where each task can be verified on its own. When the request has numbered parts, split along them: a part that can be verified alone is a task of its own, and parts that change the same files go in one task, or are chained with depends_on. Every part of the request must be in some task. Every task must change at least one file, so a research task writes its findings to a Markdown file that its brief names.",
	"A task may build on at most one earlier task, and then starts from that task's branch. List tasks so that the one a task builds on comes first.",
	"Tasks that do not build on one another start from the same branch and are merged one by one, so two of them must not change the same file: their branches would conflict. When two tasks would change the same file, make the later one build on the earlier one, or make them one task. The queue makes a task that shares a file with an earlier one build on it, so name every file each task will touch.",
	`Answer with one JSON object and nothing else: {"tasks": [...]}, with 1 to ${MAX_PLANNED_TASKS} tasks. Each task has these fields:`,
	'- "key": a short name, unique in the plan, such as "a" or "api"',
	'- "title": one line of at most 72 characters, in the imperative',
	'- "brief": what to change, where, and how to check it. The agent also sees the whole request, so say which of it is this task\'s part',
	'- "depends_on": null, or the key of the one earlier task this task builds on',
	'- "files": every file the task will change or add, including tests and docs, as paths from the repository root',
	'- "parts": the numbers of the request\'s numbered parts this task covers, such as [1, 2], or [] when the request has no numbered parts',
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
	/**
	 * Called when the provider refuses the model itself (D-61). A model it returns takes the call over; undefined ends the
	 * call with the provider's error.
	 */
	onRefused?: (model: Model<Api>, refusal: ModelRefusal) => Promise<Model<Api> | undefined>;
	/** How hard the model thinks. Unset leaves it at the lowest level the model allows. */
	reasoning?: ModelThinkingLevel;
	/** Receives each response as it arrives, so a caller can count it toward its own spend (D-75). */
	onResponse?: (response: AssistantMessage) => void;
	/** How long to wait before sending a flagged prompt again, one wait per resend. Tests set it to [0, 0]. */
	flaggedPromptWaitsMs?: readonly number[];
	/**
	 * Added 17 Nov 2026 (D-117). The task the call is made for (the run's id for a call about the whole request): on a
	 * Relay model it goes to Relay's gateway, which counts the call against that task's spend limit. Never sent to
	 * another provider.
	 */
	relayTask?: RelayTaskContext;
}

/**
 * OpenAI sometimes flags an ordinary prompt as "potentially violating our usage policy" and passes the same prompt a
 * moment later. Replaying one planning request from Relay's small benchmark (8 Nov 2026): 21 sent, 1 flagged, the others
 * answered, all byte for byte the same. So a flagged prompt is sent again, unchanged, after a wait, at most twice;
 * a third flag ends the call with the provider's words, as before.
 */
const FLAGGED_PROMPT_WAITS_MS = [3_000, 10_000];
const FLAGGED_PROMPT = /flagged as potentially violating|\binvalid_prompt\b/i;

/** Whether the provider flagged the prompt itself, rather than refusing the model or failing. */
export function promptFlagged(response: AssistantMessage): boolean {
	if (response.stopReason !== "error") return false;
	const failure = response.diagnostics?.find((diagnostic) => diagnostic.type === "provider_stream_failure");
	const type = (failure?.details as { providerErrorType?: unknown } | undefined)?.providerErrorType;
	return FLAGGED_PROMPT.test(response.errorMessage ?? "") || (typeof type === "string" && FLAGGED_PROMPT.test(type));
}

function wait(ms: number, signal?: AbortSignal): Promise<void> {
	if (ms <= 0) return Promise.resolve();
	return new Promise((resolve) => {
		const timer = setTimeout(done, ms);
		function done() {
			clearTimeout(timer);
			signal?.removeEventListener("abort", done);
			resolve();
		}
		signal?.addEventListener("abort", done, { once: true });
	});
}

export interface DeciderAnswer<T> {
	/** The answer, once it passed its check. */
	value?: T;
	/** Why there is no answer. */
	error?: string;
	/** What the calls cost, in US dollars. */
	costUsd: number;
	/**
	 * The same calls' tokens by bucket, summed from the same responses as `costUsd` (PRO-04). Kept beside the spend so
	 * a page can price the Decider's usage at another model's list prices; spend itself is never worked out from them.
	 */
	tokens: TokenBuckets;
	calls: number;
	/** `provider/id` of the model the call ended on, which differs from the one asked when a refusal moved it (D-61). */
	model: string;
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
	/** What the queue does before the planned tasks, when it does something: a new project's set-up task (D-84). */
	note?: string;
}

export async function planRequest(
	call: DeciderCall,
	request: string,
	context: PlanContext,
	/** D-96: what Relay knows about the person, as the client model's "About the person" block for a plan. */
	aboutThePerson?: string,
): Promise<DeciderAnswer<PlannedTask[]> & { followed?: string[] }> {
	const parts = requestParts(request);
	let followed: string[] = [];
	const systemPrompt = aboutThePerson?.trim()
		? `${PLAN_SYSTEM_PROMPT}\n\n${aboutThePerson.trim()}`
		: PLAN_SYSTEM_PROMPT;
	const answer = await askForJson(call, systemPrompt, buildPlanRequest(request, context), PLAN_MAX_TOKENS, (value) => {
		const checked = checkPlan(value, { parts });
		if (checked.ok && aboutThePerson?.trim()) followed = followedOf(value);
		return checked;
	});
	return answer.value && followed.length > 0 ? { ...answer, followed } : answer;
}

export async function assessTask(call: DeciderCall, task: Task): Promise<DeciderAnswer<TaskAssessment>> {
	return askForJson(call, ASSESS_SYSTEM_PROMPT, buildAssessRequest(task), ASSESS_MAX_TOKENS, checkAssessment);
}

export function buildPlanRequest(request: string, context: PlanContext): string {
	const sections = [`The request:\n<request>\n${request.trim()}\n</request>`];
	const parts = requestParts(request);
	if (parts > 0) {
		sections.push(
			`The request has ${parts} numbered parts, 1 to ${parts}. Give each task the parts it covers in "parts"; every part must be covered by a task.`,
		);
	}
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
	if (context.note) {
		sections.push(context.note);
	}
	return sections.join("\n\n");
}

export function buildAssessRequest(task: Task): string {
	return `The task:\n<task>\n${cut(task.brief, MAX_BRIEF_CHARS)}\n</task>`;
}

/** The repository as a plan request shows it: its blueprint, its AGENTS.md or CLAUDE.md, and its first tracked files. */
export async function readPlanContext(repo: string): Promise<PlanContext> {
	const blueprint = await readFile(join(repo, BLUEPRINT_PATH), "utf8").catch(() => undefined);
	const contextFile = await readFirstFile(repo, CONTEXT_FILES);
	const { stdout } = await execFileAsync("git", ["ls-files", "-z"], { cwd: repo, maxBuffer: 64 * 1024 * 1024 });
	const tracked = stdout.split("\0").filter(Boolean);
	return {
		...(blueprint?.trim() ? { blueprint } : {}),
		...(contextFile ? { contextFile } : {}),
		files: tracked.slice(0, MAX_PLAN_FILES),
		fileCount: tracked.length,
	};
}

/** What a setup request is shown (REPO-05): what a plan request is, and the README, which often names the commands. */
export interface SetupContext extends PlanContext {
	/** README.md, or README, at the root of the repository. */
	readme?: { name: string; content: string };
}

export async function readSetupContext(repo: string): Promise<SetupContext> {
	const context = await readPlanContext(repo);
	const readme = await readFirstFile(repo, README_FILES);
	return { ...context, ...(readme ? { readme } : {}) };
}

/** The first of these files at the root of the repository that has any text. */
async function readFirstFile(
	repo: string,
	names: readonly string[],
): Promise<{ name: string; content: string } | undefined> {
	for (const name of names) {
		const content = await readFile(join(repo, name), "utf8").catch(() => undefined);
		if (content?.trim()) {
			return { name, content };
		}
	}
	return undefined;
}

/** Small, as a routing assessment's is: a few lines of JSON, with room for a light model's brief reasoning. */
const SETUP_PROPOSALS_MAX_TOKENS = 2_000;
const SETUP_FIX_MAX_TOKENS = 1_500;
/** Tracked files a setup request lists: fewer than a plan's, since the manifests say most of what it needs. */
const MAX_SETUP_FILES = 200;

const SETUP_RULES =
	"Each command is one line of shell, run from the repository root. Name only files the listing shows. No sudo, no downloads (curl, wget), no global installs or other setup of the machine, nothing that publishes, deploys, pushes, releases or uploads, and nothing that writes outside the repository. Join commands only with `&&`: no `;`, `||`, pipes or `&`, and never write a command so it cannot fail, as with `|| true`. Run the project's own scripts and installed tools, never code written into the command (`node -e`, `python -c`, `sh -c`), never a package fetched to run (`npx --yes`, `pnpm dlx`, `uvx`) and never an install of a package the project's files do not list.";

export const SETUP_PROPOSALS_SYSTEM_PROMPT = [
	"You help set up a repository so an unattended coding queue can prepare a fresh checkout of it and check every change. The repository's own files named no command for the fields you are asked about. For each of them, propose the command the files show the project uses: a script, a target, or a tool it configures.",
	"- initialize: installs the project's dependencies in a fresh checkout.",
	"- test: runs the project's tests.",
	"- lint: runs its linter or type checker.",
	"- build: builds it.",
	"A command the repository's README, AGENTS.md or CLAUDE.md gives for a field is the one to propose, as it is written there, when the rules below allow it.",
	"Each command runs once, in a clean checkout on the developer's own machine, after the initialize command, and is kept only if it exits 0.",
	SETUP_RULES,
	"Leave a field out when the files do not show how the project does it: a guess that fails only costs time.",
	'Answer with one JSON object and nothing else: {"commands": [{"field": "test", "command": "...", "reason": "..."}]}, at most one command per field. reason is one short line naming what in the files shows the command.',
].join("\n");

export const SETUP_FIX_SYSTEM_PROMPT = [
	"You help set up a repository so an unattended coding queue can check every change. One setup command failed when it was tried once in a clean checkout. Propose one command to use in its place, for the same field, that runs what the project means to run: the script or target it really has, say, or the flag or folder the tool needs.",
	"When the repository's README, AGENTS.md or CLAUDE.md gives a command for the field, that is what the project means to run.",
	"If the command ran and the code itself failed, as with failing tests, lint errors or a compile error in the code, the command is right: answer with a null command. Never skip, deselect or ignore tests or files, and never make the command check less than it did.",
	SETUP_RULES,
	'Answer with one JSON object and nothing else: {"command": "..." or null, "reason": "..."}, where reason is one short line.',
].join("\n");

/** Commands for the fields the repository's files left empty (REPO-05): one request, never sent back. */
export async function proposeSetupCommands(
	call: DeciderCall,
	request: ProposalRequest,
	context: SetupContext,
): Promise<DeciderAnswer<CommandProposal[]>> {
	return askForJson(
		call,
		SETUP_PROPOSALS_SYSTEM_PROMPT,
		buildSetupProposalRequest(request, context),
		SETUP_PROPOSALS_MAX_TOKENS,
		checkSetupProposals,
		1,
	);
}

/** One command in place of one that failed (REPO-05): one request, never sent back. */
export async function proposeSetupFix(
	call: DeciderCall,
	request: FixRequest,
	context: SetupContext,
): Promise<DeciderAnswer<{ command?: string; because: string }>> {
	return askForJson(
		call,
		SETUP_FIX_SYSTEM_PROMPT,
		buildSetupFixRequest(request, context),
		SETUP_FIX_MAX_TOKENS,
		checkSetupFix,
		1,
	);
}

export function buildSetupProposalRequest(request: ProposalRequest, context: SetupContext): string {
	const found = Object.entries(request.found).flatMap(([field, commands]) =>
		(commands ?? []).map((command) => `${field} \`${command}\``),
	);
	return [
		`The fields to propose a command for: ${request.fields.join(", ")}.`,
		found.length > 0
			? `Found in the files already, and staying as they are: ${found.join("; ")}.`
			: "The files named no other command.",
		...setupSections(request, context),
	].join("\n\n");
}

export function buildSetupFixRequest(request: FixRequest, context: SetupContext): string {
	return [
		`The ${request.field} command \`${request.command}\` failed in a clean checkout (${request.outcome}).`,
		`The end of its output:\n<output>\n${request.output.trim() || "(no output)"}\n</output>`,
		...setupSections(request, context),
	].join("\n\n");
}

/**
 * What a setup request shows of the repository: what detection read, its AGENTS.md or CLAUDE.md, its README, its
 * tracked files and the manifests and workflows themselves (D-64: all of it stays between this machine and the
 * person's own model). A file of secrets is neither listed nor shown, and a line that names one of the blueprint's
 * secrets is cut after it.
 */
function setupSections(
	request: { detected: string; files: SetupContextFile[]; secrets: string[] },
	context: SetupContext,
): string[] {
	const listed = context.files.filter((path) => !isSecretPath(path, request.secrets)).slice(0, MAX_SETUP_FILES);
	return [
		`What detection read: ${request.detected}.`,
		...(context.contextFile
			? [
					`The repository's ${context.contextFile.name}:\n<context>\n${cut(redactSecrets(context.contextFile.content.trim(), request.secrets), MAX_CONTEXT_FILE_CHARS)}\n</context>`,
				]
			: []),
		...(context.readme
			? [
					`The repository's ${context.readme.name}:\n<readme>\n${cut(redactSecrets(context.readme.content.trim(), request.secrets), MAX_README_CHARS)}\n</readme>`,
				]
			: []),
		`${listed.length < context.fileCount ? `The first ${listed.length} of the ${context.fileCount} tracked files:` : "The tracked files:"}\n${listed.join("\n") || "(none)"}`,
		...request.files.map((file) => `<file path="${file.path}">\n${file.content}\n</file>`),
	];
}

const CONSULT_MAX_TOKENS = 1_500;
const REVIEW_MAX_TOKENS = 4_000;
const MAX_REQUEST_CHARS_EACH = 4_000;

export const CONSULT_SYSTEM_PROMPT = [
	"You are the Decider for an unattended coding queue. A coding agent working alone on one task has stopped to consult you. Give it a short direction.",
	"The queue commits the agent's worktree itself once the session ends, and then runs the repository's checks on that commit. Changes the agent has not committed are expected, so never ask it to stage or commit anything.",
	'Answer with one JSON object and nothing else: {"direction": "continue" | "change_approach" | "split" | "escalate", "instructions": "..."}.',
	"- continue: the agent is on track. instructions may add one short note, or be empty.",
	"- change_approach: say exactly what to do differently, in a few sentences.",
	"- split: the task is too big or too mixed for one change. List the parts, one per line.",
	"- escalate: only a person can settle this, such as missing access, a product decision, or a conflict in the request. Say what they must decide.",
	"Keep instructions under 120 words, and write no code.",
].join("\n");

export const TASK_REVIEW_SYSTEM_PROMPT = [
	"You are the Decider for an unattended coding queue. A coding agent finished a task, and the repository's own test, lint and build commands passed on it in a clean checkout. Review the change against the request, for the person who will merge it.",
	'Answer with one JSON object and nothing else: {"summary": "...", "changes": [{"path": "...", "major": true or false, "reason": "..."}], "needs_you": ["..."]}.',
	"- summary: three to six sentences on what was asked, what the change does, and what it leaves undone.",
	"- changes: every changed file, once. major is true for a change to behaviour, a public API, a schema or migration, or dependencies, and false for refactors, tests, docs and formatting. reason is one short line.",
	'- needs_you: what a person must do or check before merging, such as a secret to set, a migration to apply, or a choice the change made that they should confirm. Leave it empty when there is nothing; do not list "review and merge".',
	"When other tasks were planned from the same request, the parts they cover are theirs: do not list them as left undone or as needing a person.",
].join("\n");

export const RUN_REVIEW_SYSTEM_PROMPT = [
	"You are the Decider for an unattended coding queue. The run below has ended. Review what it delivered against what was asked, for the person who reads its report in the morning.",
	'Answer with one JSON object and nothing else: {"summary": "...", "needs_you": ["..."]}.',
	"- summary: three to six sentences on what was asked, what was delivered, and what was not.",
	"- needs_you: only what no task review lists already: work missing from every task, tasks whose branches will conflict, follow-up tasks worth adding. The task reviews' items are at the end of the request, and the report shows them; do not repeat one, reword one, or fold one into a new item. Leave it empty when there is nothing new, and do not list merging each pull request.",
].join("\n");

/** What a consult shows the Decider (D-48): a fixed, small packet. */
export interface ConsultPacket {
	/** Why the session consults it, in words. */
	why: string;
	/** The task's brief and done-criteria. */
	task: string;
	question?: string;
	/** The last turns, formatted. */
	recentTurns: string;
	/** `git diff --stat` against the task's base, with untracked files. */
	changes: string;
	failingCheck?: string;
}

export async function consultDecider(call: DeciderCall, packet: ConsultPacket): Promise<DeciderAnswer<ConsultAnswer>> {
	return askForJson(call, CONSULT_SYSTEM_PROMPT, buildConsultRequest(packet), CONSULT_MAX_TOKENS, checkDirection);
}

export function buildConsultRequest(packet: ConsultPacket): string {
	return [
		`Why you are consulted: ${packet.why}.`,
		...(packet.question ? [`The agent's question:\n<question>\n${packet.question.trim()}\n</question>`] : []),
		`The task:\n<task>\n${cut(packet.task, MAX_BRIEF_CHARS)}\n</task>`,
		`Its latest turns:\n${packet.recentTurns}`,
		`Its changes so far:\n${packet.changes}`,
		...(packet.failingCheck ? [`The failing check:\n<check>\n${packet.failingCheck}\n</check>`] : []),
	].join("\n\n");
}

export async function reviewTaskWithDecider(
	call: DeciderCall,
	input: TaskReviewInput,
): Promise<DeciderAnswer<TaskReview>> {
	const paths = input.changes.map((change) => change.path);
	return askForJson(call, TASK_REVIEW_SYSTEM_PROMPT, buildTaskReviewRequest(input), REVIEW_MAX_TOKENS, (value) =>
		checkTaskReview(value, paths),
	);
}

export function buildTaskReviewRequest(input: TaskReviewInput): string {
	const { task } = input;
	const text = taskText(task);
	return [
		`The request:\n<request>\n${cut(input.request.trim(), MAX_REQUEST_CHARS)}\n</request>`,
		...(text.trim() === input.request.trim()
			? []
			: [`The task, ${task.id} "${task.title}":\n<task>\n${cut(text, MAX_BRIEF_CHARS)}\n</task>`]),
		...(input.plannedWith && input.plannedWith.length > 0
			? [
					`The other tasks planned from this request, which cover the rest of it:\n${cut(
						input.plannedWith
							.map(
								(other) =>
									`- ${other.id} "${other.title}"${other.doneCriteria?.length ? `, done when: ${other.doneCriteria.join("; ")}` : ""}`,
							)
							.join("\n"),
						MAX_BRIEF_CHARS,
					)}`,
				]
			: []),
		`The changed files:\n${input.changes.map((change) => `- ${change.path} (${change.status})`).join("\n") || "- none"}`,
		`The diff:\n<diff>\n${input.diff}\n</diff>`,
	].join("\n\n");
}

export async function reviewRunWithDecider(
	call: DeciderCall,
	input: RunReviewInput,
): Promise<DeciderAnswer<RunReview>> {
	return askForJson(call, RUN_REVIEW_SYSTEM_PROMPT, buildRunReviewRequest(input), REVIEW_MAX_TOKENS, checkRunReview);
}

export function buildRunReviewRequest(input: RunReviewInput): string {
	const sections = [
		input.requests.length === 1
			? `The request:\n<request>\n${cut((input.requests[0] ?? "").trim(), MAX_REQUEST_CHARS)}\n</request>`
			: `The requests:\n${input.requests
					.map(
						(request, index) =>
							`<request n="${index + 1}">\n${cut(request.trim(), MAX_REQUEST_CHARS_EACH)}\n</request>`,
					)
					.join("\n")}`,
	];
	for (const { task, changes, diff } of input.tasks) {
		sections.push(
			[
				`Task ${task.id}: ${task.title}`,
				`State: ${describeState(task)}`,
				`Changed files: ${changes.map((change) => change.path).join(", ") || "none"}`,
				`<diff>\n${diff}\n</diff>`,
			].join("\n"),
		);
	}
	const listed = input.tasks.flatMap(({ task, needsYou }) => (needsYou ?? []).map((item) => `- ${task.id}: ${item}`));
	if (listed.length > 0) {
		// Last, so the list the answer must not repeat is the nearest thing to the answer.
		sections.push(`Already under Needs you, from the task reviews. Do not repeat these:\n${listed.join("\n")}`);
	}
	return sections.join("\n\n");
}

function describeState(task: Task): string {
	switch (task.status) {
		case "verified":
			return `verified${task.pullRequest ? `, pull request ${task.pullRequest.url}` : ""}`;
		case "parked":
			return `parked: ${(task.parkedReason ?? "no reason recorded").split("\n", 1)[0]}`;
		default:
			return `not finished (${task.status})`;
	}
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

export async function askForJson<T>(
	call: DeciderCall,
	systemPrompt: string,
	request: string,
	maxTokens: number,
	check: (value: unknown) => Checked<T>,
	/** How many answers to ask for: one more after an answer that fails its check, unless it is 1. */
	rounds = MAX_ROUNDS,
): Promise<DeciderAnswer<T>> {
	const { registry, signal } = call;
	let model = call.model;
	let name = modelName(model);
	const tried = new Set([name]);
	const messages: Message[] = [userMessage(request)];
	let costUsd = 0;
	const tokens: TokenBuckets = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	let calls = 0;
	let problems: string[] = [];
	let round = 0;
	const flaggedWaits = call.flaggedPromptWaitsMs ?? FLAGGED_PROMPT_WAITS_MS;
	let flagged = 0;
	while (round < rounds) {
		const auth = await registry.getApiKeyAndHeaders(model);
		if (!auth.ok || !auth.apiKey) {
			return { error: `${name} has no credentials; connect it with /connect`, costUsd, tokens, calls, model: name };
		}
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
				{
					maxTokens,
					apiKey: auth.apiKey,
					headers:
						call.relayTask && model.provider === RELAY_MODELS_PROVIDER
							? { ...auth.headers, ...relayTaskHeaders(call.relayTask) }
							: auth.headers,
					...(call.reasoning ? { reasoning: call.reasoning } : {}),
					...(signal ? { signal } : {}),
				},
			);
		} catch (error) {
			signal?.throwIfAborted();
			return { error: `${name} failed: ${errorText(error)}`, costUsd, tokens, calls, model: name };
		}
		calls++;
		call.onResponse?.(response);
		// On the Claude plan route, what Claude Code used beyond the streamed request counts toward the queue's spend too.
		for (const usage of [response.usage, claudePlanOverheadUsage(response)]) {
			if (!usage) continue;
			const cost = usage.cost.total;
			costUsd += Number.isFinite(cost) ? cost : 0;
			addUsage(tokens, usage);
		}
		signal?.throwIfAborted();
		if (promptFlagged(response) && flagged < flaggedWaits.length) {
			// The same round, unchanged, after a wait: the flag comes and goes on the same prompt.
			await wait(flaggedWaits[flagged] ?? 0, signal);
			signal?.throwIfAborted();
			flagged++;
			if (round > 0) {
				messages.pop();
			}
			continue;
		}
		if (response.stopReason === "error" || response.stopReason === "aborted") {
			// D-61: a model the provider will not serve is replaced, and the same round is asked of its replacement.
			const refusal = response.stopReason === "error" && call.onRefused ? modelRefusal(response) : undefined;
			const next = refusal ? await call.onRefused?.(model, refusal) : undefined;
			if (next && !tried.has(modelName(next))) {
				if (round > 0) {
					messages.pop();
				}
				model = next;
				name = modelName(next);
				tried.add(name);
				continue;
			}
			return {
				error: `${name} failed: ${response.errorMessage ?? `the call ended with ${response.stopReason}`}`,
				costUsd,
				tokens,
				calls,
				model: name,
			};
		}
		const value = readJsonObject(
			response.content.map((block) => (block.type === "text" ? block.text : "")).join("\n"),
		);
		const checked: Checked<T> =
			value === undefined ? { ok: false, problems: ["The answer holds no JSON object."] } : check(value);
		if (checked.ok) {
			return { value: checked.value, costUsd, tokens, calls, model: name };
		}
		problems = checked.problems;
		messages.push(response);
		round++;
	}
	return {
		error: `its answer failed the check${rounds > 1 ? " twice" : ""}: ${problems.join(" ")}`,
		costUsd,
		tokens,
		calls,
		model: name,
	};
}

/** Adds one response's tokens to the call's tally. A count that is not a number adds nothing, as for an attempt's. */
function addUsage(tokens: TokenBuckets, usage: AssistantMessage["usage"]): void {
	const count = (value: number) => (Number.isFinite(value) && value > 0 ? value : 0);
	tokens.input += count(usage.input);
	tokens.output += count(usage.output);
	tokens.cacheRead += count(usage.cacheRead);
	tokens.cacheWrite += count(usage.cacheWrite);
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
