/**
 * What the code says Relay is (D-91): every relay.arch value that is read from the code, as the code holds it now.
 *
 * Used by the generator (`npm run arch`) and the drift test, in a checkout of the harness: prompts are rendered or read
 * from their source files, and the shipped skills hashed from `packages/coding-agent/skills`. An installed Relay never
 * calls it; it reads relay.arch as it was compiled in.
 *
 * A prompt Relay sends as a value it exports is hashed as Relay sends it: a builder is rendered with fixed stand-in
 * input. One the code keeps unexported is hashed from its source text, so a change to it is seen without opening its
 * module. A queue rule is tied to the code that carries it by the hash of that code's source text.
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import {
	DEFAULT_SCOPE_ALLOW,
	DEFAULT_SCOPE_DENY,
	DEFAULT_TURN_BUDGET,
	GATE_FIELDS,
	MAX_ATTEMPTS,
	MAX_DONE_CRITERIA,
	MAX_PLANNED_TASKS,
	MAX_RECOVERIES,
	type RunRequest,
	SETUP_GUARD_MS,
	type Task,
} from "@relay/supervisor";
import { AGENT_STATUS_SYSTEM_PROMPT } from "../../modes/daemon/daemon-session-summarizer.js";
import { FIRST_RUN_SPEND_CAP } from "../../modes/interactive/onboarding-steps.js";
import { DEFAULT_AUTONOMOUS_CONTINUATION_PROMPT } from "../autonomous.js";
import { standInAboutThePerson } from "../client/block.js";
import { SUMMARIZATION_SYSTEM_PROMPT } from "../compaction/utils.js";
import { armPrompt } from "../meta/arms/run-arms.js";
import { PLAN_FIRST_INSTRUCTIONS, REPRODUCE_FIRST_INSTRUCTIONS } from "../meta/arms/strategy.js";
import { LESSON_SYSTEM_PROMPT } from "../meta/lessons/propose.js";
import { META_ENV, META_PARTS, META_SWITCH_WORDS } from "../meta/switch.js";
import { CONTRACT_SYSTEM_PROMPT } from "../meta/understand/contract.js";
import { CLASSIFY_SYSTEM_PROMPT, REPAIR_SYSTEM_PROMPT } from "../meta/understand/model.js";
import { PICK_SYSTEM_PROMPT } from "../meta/verify/pick.js";
import {
	REPRODUCE_JUDGE_SYSTEM_PROMPT,
	REPRODUCE_SYSTEM_PROMPT,
	TEST_COMMAND_SYSTEM_PROMPT,
} from "../meta/verify/reproduce.js";
import { REQUIREMENT_CHECK_SYSTEM_PROMPT, REQUIREMENTS_SYSTEM_PROMPT } from "../meta/verify/requirements.js";
import { CROSS_REVIEW_SYSTEM_PROMPT } from "../meta/verify/review.js";
import { buildRlmPrompt, buildSubagentGuidance } from "../prompts/rlm.js";
import { ASK_DECIDER_TOOL, askDeciderTool } from "../queue/consults.js";
import {
	ASSESS_SYSTEM_PROMPT,
	CONSULT_SYSTEM_PROMPT,
	MAX_PLAN_FILES,
	PLAN_SYSTEM_PROMPT,
	RUN_REVIEW_SYSTEM_PROMPT,
	SETUP_FIX_SYSTEM_PROMPT,
	SETUP_PROPOSALS_SYSTEM_PROMPT,
	TASK_REVIEW_SYSTEM_PROMPT,
} from "../queue/decider.js";
import { FINAL_CHECK_SYSTEM_PROMPT } from "../queue/final-check.js";
import { releaseCeilings } from "../queue/release-ceilings.js";
import { REQUEST_CHECK_SYSTEM_PROMPT } from "../queue/request-check.js";
import { buildAttemptPrompt, buildHandoffPrompt, checkedPlanText, DEFAULT_QUEUE_LIMITS } from "../queue/task-runner.js";
import { VIABILITY_SYSTEM_PROMPT } from "../queue/unstick.js";
import { DEFAULT_LEARNING_MODE } from "../refinement/learning-mode.js";
import { SettingsManager } from "../settings-manager.js";
import { createAllToolDefinitions } from "../tools/index.js";
import { templateEntries } from "../workflows/templates.js";
import type { RelayArchPrompt } from "./schema.js";

/** The harness's root, from this file's place in a source checkout. */
export function harnessRoot(): string {
	return join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..", "..");
}

/** One value relay.arch reads from the code: where in the file it goes, what the code holds, and where. */
export interface ObservedValue {
	path: readonly string[];
	value: unknown;
	/** Where the code holds it: `<file> <symbol>`. */
	from: string;
}

/** What the code says, for every field the generator writes. */
export interface Observed {
	values: ObservedValue[];
	prompts: RelayArchPrompt[];
	skills: Array<{ name: string; dir: string; files: number; sha256: string }>;
	/** The hash of the code that carries each queue rule, keyed by `<file> <symbol>`. */
	codeHash: (file: string, symbol: string) => string;
}

const CA = "packages/coding-agent/src/core";
const SV = "packages/supervisor/src";

/** The code as it is now, under `root`. */
export function observeArchitecture(root: string = harnessRoot()): Observed {
	const source = (file: string) => readFileSync(join(root, file), "utf8");
	const settings = SettingsManager.inMemory();
	const autoRefine = settings.getAutoRefineSettings();
	const ceilings = releaseCeilings();
	const values: ObservedValue[] = [
		{
			path: ["tools", "builtIn"],
			value: Object.keys(createAllToolDefinitions(root)),
			from: `${CA}/tools/index.ts createAllToolDefinitions`,
		},
		{ path: ["tools", "queueTask"], value: [ASK_DECIDER_TOOL], from: `${CA}/queue/consults.ts ASK_DECIDER_TOOL` },
		{
			path: ["routing", "newSessionsPlan"],
			value: settings.getAutoPlanner(),
			from: `${CA}/settings-manager.ts getAutoPlanner`,
		},
		{
			path: ["memory", "learningMode"],
			value: DEFAULT_LEARNING_MODE,
			from: `${CA}/refinement/learning-mode.ts DEFAULT_LEARNING_MODE`,
		},
		{
			path: ["memory", "refineKinds"],
			value: typeLiterals(source(`${CA}/refinement/refinement.ts`), "RefinementKind"),
			from: `${CA}/refinement/refinement.ts RefinementKind`,
		},
		{
			path: ["memory", "autoRefine"],
			value: {
				enabled: autoRefine.enabled,
				everyTurns: autoRefine.turnInterval,
				onCompact: autoRefine.compact,
				cooldownMinutes: autoRefine.cooldownMs / 60_000,
			},
			from: `${CA}/settings-manager.ts getAutoRefineSettings`,
		},
		{ path: ["queue", "maxAttempts"], value: MAX_ATTEMPTS, from: `${SV}/store.ts MAX_ATTEMPTS` },
		{ path: ["queue", "maxRecoveries"], value: MAX_RECOVERIES, from: `${SV}/store.ts MAX_RECOVERIES` },
		{
			path: ["queue", "plan"],
			value: { maxTasks: MAX_PLANNED_TASKS, maxDoneCriteria: MAX_DONE_CRITERIA, filesShown: MAX_PLAN_FILES },
			from: `${SV}/route.ts MAX_PLANNED_TASKS, MAX_DONE_CRITERIA and ${CA}/queue/decider.ts MAX_PLAN_FILES`,
		},
		{ path: ["checks", "gates"], value: [...GATE_FIELDS], from: `${SV}/types.ts GATE_FIELDS` },
		{
			path: ["checks", "scopeAllow"],
			value: [...DEFAULT_SCOPE_ALLOW],
			from: `${SV}/blueprint.ts DEFAULT_SCOPE_ALLOW`,
		},
		{ path: ["checks", "scopeDeny"], value: [...DEFAULT_SCOPE_DENY], from: `${SV}/blueprint.ts DEFAULT_SCOPE_DENY` },
		{
			path: ["checks", "inSessionRetries"],
			value: DEFAULT_QUEUE_LIMITS.gateRetries,
			from: `${CA}/queue/task-runner.ts DEFAULT_QUEUE_LIMITS`,
		},
		{
			path: ["checks", "gateTimeoutMinutes"],
			value: DEFAULT_QUEUE_LIMITS.gateTimeoutMs / 60_000,
			from: `${CA}/queue/task-runner.ts DEFAULT_QUEUE_LIMITS`,
		},
		{ path: ["checks", "setupGuardMinutes"], value: SETUP_GUARD_MS / 60_000, from: `${SV}/setup.ts SETUP_GUARD_MS` },
		{ path: ["budgets", "turnsPerAttempt"], value: DEFAULT_TURN_BUDGET, from: `${SV}/store.ts DEFAULT_TURN_BUDGET` },
		{
			path: ["budgets", "tokensPerAttempt"],
			value: DEFAULT_QUEUE_LIMITS.maxTokens,
			from: `${CA}/queue/task-runner.ts DEFAULT_QUEUE_LIMITS`,
		},
		{
			path: ["budgets", "firstRunSpendCap"],
			value: { perTaskUsd: FIRST_RUN_SPEND_CAP.perTaskUsd, perDayUsd: FIRST_RUN_SPEND_CAP.perDayUsd },
			from: "packages/coding-agent/src/modes/interactive/onboarding-steps.ts FIRST_RUN_SPEND_CAP",
		},
		{
			path: ["budgets", "releaseCeilings"],
			value: { ...ceilings },
			from: "scripts/release-ceilings.json, compiled into core/queue/release-ceilings.generated.ts",
		},
		{
			path: ["workflows", "templates"],
			value: templateEntries(),
			from: `${CA}/workflows/templates.ts WORKFLOW_TEMPLATES`,
		},
		{
			path: ["meta"],
			value: { switch: META_ENV, words: META_SWITCH_WORDS, parts: META_PARTS.map((part) => ({ ...part })) },
			from: `${CA}/meta/switch.ts META_ENV, META_SWITCH_WORDS and META_PARTS`,
		},
	];
	return {
		values,
		prompts: observePrompts(source, root),
		skills: observeSkills(root),
		codeHash: (file, symbol) => sha256(declarationSource(source(file), symbol, file)),
	};
}

// ── Prompts ──

/** Stand-ins for what a real session or task would put into a prompt, so a rendering is the same every time. */
const STAND_IN = {
	cwd: "<working directory>",
	log: "<conversation log>",
	worktree: "<worktree>",
	request: "<the request the task was planned from>",
	failure: "<what the failed check printed>",
};

function standInTask(): Task {
	return {
		id: "t0001",
		slug: "the-task",
		title: "<the task's title>",
		brief: "<the task's brief>",
		doneCriteria: ["<a done-criterion>"],
		source: { kind: "text" },
		priority: "normal",
		seq: 1,
		status: "running",
		attempts: 0,
		maxAttempts: MAX_ATTEMPTS,
		branch: "relay/the-task",
		budgets: { turns: DEFAULT_TURN_BUDGET },
		history: [],
		createdAt: 0,
		updatedAt: 0,
	};
}

function standInRequest(attempt: number, retry?: RunRequest["retry"]): RunRequest {
	return {
		task: standInTask(),
		cwd: STAND_IN.worktree,
		attempt,
		gates: ["<the test command>"],
		planRequest: STAND_IN.request,
		...(retry ? { retry } : {}),
		signal: new AbortController().signal,
	};
}

/** The Python skills a session has by default: their import names, from the shipped skills' `src/` folders. */
function shippedPythonSkills(root: string): string[] {
	const skills = join(root, "packages/coding-agent/skills");
	return readdirSync(skills, { withFileTypes: true })
		.filter((entry) => entry.isDirectory())
		.flatMap((entry) => {
			try {
				return readdirSync(join(skills, entry.name, "src"), { withFileTypes: true })
					.filter((child) => child.isDirectory() && !isJunk(child.name))
					.map((child) => child.name);
			} catch {
				return [];
			}
		})
		.sort();
}

function observePrompts(source: (file: string) => string, root: string): RelayArchPrompt[] {
	const installedSkills = shippedPythonSkills(root);
	const session = (depth: number) =>
		buildRlmPrompt({
			cwd: STAND_IN.cwd,
			messagesPath: STAND_IN.log,
			installedSkills,
			activeTools: ["ipython"],
			allowRecursion: true,
			depth,
			...(depth > 0 ? { parentAgent: "<parent>" } : {}),
		});
	const ipython = createAllToolDefinitions(root).ipython;
	const askDecider = askDeciderTool(async () => "");
	const tool = (definition: { description: string; promptSnippet?: string; parameters: unknown }) =>
		[definition.description, definition.promptSnippet ?? "", JSON.stringify(definition.parameters)].join("\n");
	const unexported = (file: string, symbol: string) => templateLiteral(source(file), symbol, file);
	const catalogue: Array<{ id: string; words: string; file: string; symbol: string; text: () => string }> = [
		{
			id: "session.base",
			words: "The system prompt of a top-level session, with the shipped skills installed.",
			file: `${CA}/prompts/rlm.ts`,
			symbol: "buildRlmPrompt",
			text: () => session(0),
		},
		{
			id: "session.child",
			words: "The system prompt of a child agent one level down.",
			file: `${CA}/prompts/rlm.ts`,
			symbol: "buildRlmPrompt",
			text: () => session(1),
		},
		{
			id: "session.delegation",
			words: "When and how a session hands work to sub-agents.",
			file: `${CA}/prompts/rlm.ts`,
			symbol: "buildSubagentGuidance",
			text: () =>
				buildSubagentGuidance({ includeRefineExamples: true, hasAgentMessage: true, hasAgentObserve: true }),
		},
		{
			id: "session.continue",
			words: "What an autonomous session is told when it stops before its checks pass.",
			file: `${CA}/autonomous.ts`,
			symbol: "DEFAULT_AUTONOMOUS_CONTINUATION_PROMPT",
			text: () => DEFAULT_AUTONOMOUS_CONTINUATION_PROMPT,
		},
		{
			id: "tool.ipython",
			words: "The ipython tool as the model sees it: its description and parameters.",
			file: `${CA}/tools/ipython.ts`,
			symbol: "createIpythonToolDefinition",
			text: () => tool(ipython),
		},
		{
			id: "tool.askDecider",
			words: "The ask_decider tool a queue task gets when a Decider oversees it (D-48).",
			file: `${CA}/queue/consults.ts`,
			symbol: "askDeciderTool",
			text: () => tool(askDecider),
		},
		{
			id: "queue.plan",
			words: "The Decider's instructions for planning a request into tasks (D-47).",
			file: `${CA}/queue/decider.ts`,
			symbol: "PLAN_SYSTEM_PROMPT",
			text: () => PLAN_SYSTEM_PROMPT,
		},
		{
			id: "queue.assess",
			words: "The Decider's instructions for sizing a task added as text or from an issue (D-46).",
			file: `${CA}/queue/decider.ts`,
			symbol: "ASSESS_SYSTEM_PROMPT",
			text: () => ASSESS_SYSTEM_PROMPT,
		},
		{
			id: "queue.attempt",
			words: "A task's first prompt: the request, the task, where to work and what the checks are.",
			file: `${CA}/queue/task-runner.ts`,
			symbol: "buildAttemptPrompt",
			text: () => buildAttemptPrompt(standInRequest(1), false),
		},
		{
			id: "queue.retry",
			words: "A second attempt's prompt after a failed check (D-11).",
			file: `${CA}/queue/task-runner.ts`,
			symbol: "buildAttemptPrompt",
			text: () =>
				buildAttemptPrompt(
					standInRequest(2, {
						failure: STAND_IN.failure,
						failingCommand: "<the test command>",
						changedFiles: ["<a changed file>"],
					}),
					false,
				),
		},
		{
			id: "queue.blockedRetry",
			words: "A second attempt's prompt after the first wrote BLOCKED.md (D-74).",
			file: `${CA}/queue/task-runner.ts`,
			symbol: "buildAttemptPrompt",
			text: () =>
				buildAttemptPrompt(
					standInRequest(2, { failure: STAND_IN.failure, changedFiles: [], blockedNoteRemoved: true }),
					false,
				),
		},
		{
			id: "queue.handoff",
			words: "The first prompt of a fresh session after a stuck one was stopped (D-43).",
			file: `${CA}/queue/task-runner.ts`,
			symbol: "buildHandoffPrompt",
			text: () =>
				buildHandoffPrompt(standInRequest(1), {
					finding: { signal: "idle", turn: 3, detail: "<what the stuck signal saw>" },
					answer: { viable: true, reason: "<why it can still be finished>" },
					turns: 3,
					worktreeChanges: "<the uncommitted changes>",
					recentTurns: [{ turn: 3, text: "<what the model wrote>", tools: [] }],
				}),
		},
		{
			id: "queue.checkedPlan",
			words: "What a task the adapter gave a checked plan is told: plan first, check the plan with the Decider (D-92).",
			file: `${CA}/queue/task-runner.ts`,
			symbol: "checkedPlanText",
			text: () => checkedPlanText(true),
		},
		{
			id: "queue.consult",
			words: "The Decider's instructions when a working session consults it (D-48).",
			file: `${CA}/queue/decider.ts`,
			symbol: "CONSULT_SYSTEM_PROMPT",
			text: () => CONSULT_SYSTEM_PROMPT,
		},
		{
			id: "queue.taskReview",
			words: "The Decider's review of a task when it claims done (D-49).",
			file: `${CA}/queue/decider.ts`,
			symbol: "TASK_REVIEW_SYSTEM_PROMPT",
			text: () => TASK_REVIEW_SYSTEM_PROMPT,
		},
		{
			id: "queue.runReview",
			words: "The Decider's review of a whole run (D-49).",
			file: `${CA}/queue/decider.ts`,
			symbol: "RUN_REVIEW_SYSTEM_PROMPT",
			text: () => RUN_REVIEW_SYSTEM_PROMPT,
		},
		{
			id: "queue.viability",
			words: "Whether a stuck task can still be finished, asked of its own model (D-43).",
			file: `${CA}/queue/unstick.ts`,
			symbol: "VIABILITY_SYSTEM_PROMPT",
			text: () => VIABILITY_SYSTEM_PROMPT,
		},
		{
			id: "queue.requestCheck",
			words: "The check of a claim of done against the request (D-75), which the verifier also asks of every attempt (D-115).",
			file: `${CA}/queue/request-check.ts`,
			symbol: "REQUEST_CHECK_SYSTEM_PROMPT",
			text: () => REQUEST_CHECK_SYSTEM_PROMPT,
		},
		{
			id: "queue.finalCheck",
			words: "The one check of a planned request's combined result against the whole request, before a run's final summary (D-115).",
			file: `${CA}/queue/final-check.ts`,
			symbol: "FINAL_CHECK_SYSTEM_PROMPT",
			text: () => FINAL_CHECK_SYSTEM_PROMPT,
		},
		{
			id: "setup.proposals",
			words: "Setup's request for the commands a repository's files do not name (D-09, REPO-05).",
			file: `${CA}/queue/decider.ts`,
			symbol: "SETUP_PROPOSALS_SYSTEM_PROMPT",
			text: () => SETUP_PROPOSALS_SYSTEM_PROMPT,
		},
		{
			id: "setup.fix",
			words: "Setup's request for one fix to a command that failed (D-09, REPO-05).",
			file: `${CA}/queue/decider.ts`,
			symbol: "SETUP_FIX_SYSTEM_PROMPT",
			text: () => SETUP_FIX_SYSTEM_PROMPT,
		},
		{
			id: "understand.classify",
			words: "Understand's question about a task's kind and difficulty, asked only when its rules are not sure (D-100).",
			file: `${CA}/meta/understand/model.ts`,
			symbol: "CLASSIFY_SYSTEM_PROMPT",
			text: () => CLASSIFY_SYSTEM_PROMPT,
		},
		{
			id: "understand.requirements",
			words: "Understand's requirements for a task, R1 to Rn with what it assumed, written before any arm starts; the verifier holds every attempt to them (D-100, amended 30 Oct 2026).",
			file: `${CA}/meta/understand/contract.ts`,
			symbol: "CONTRACT_SYSTEM_PROMPT",
			text: () => CONTRACT_SYSTEM_PROMPT,
		},
		{
			id: "understand.repair",
			words: "Understand's one repair of a setup that failed in a clean machine (D-100).",
			file: `${CA}/meta/understand/model.ts`,
			symbol: "REPAIR_SYSTEM_PROMPT",
			text: () => REPAIR_SYSTEM_PROMPT,
		},
		{
			id: "refine.refine",
			words: "Refine's instructions for turning a session into prompt notes, memories, skills and subagents.",
			file: `${CA}/refinement/refinement.ts`,
			symbol: "REFINEMENT_SYSTEM_PROMPT",
			text: () => unexported(`${CA}/refinement/refinement.ts`, "REFINEMENT_SYSTEM_PROMPT"),
		},
		{
			id: "refine.review",
			words: "Whether a checkpoint is worth refining, asked before automatic refinement runs.",
			file: `${CA}/refinement/refinement.ts`,
			symbol: "AUTO_REFINE_REVIEW_SYSTEM_PROMPT",
			text: () => unexported(`${CA}/refinement/refinement.ts`, "AUTO_REFINE_REVIEW_SYSTEM_PROMPT"),
		},
		{
			id: "compaction.system",
			words: "The summarizer's role when a long session is compacted.",
			file: `${CA}/compaction/utils.ts`,
			symbol: "SUMMARIZATION_SYSTEM_PROMPT",
			text: () => SUMMARIZATION_SYSTEM_PROMPT,
		},
		{
			id: "compaction.summary",
			words: "The format of a compaction summary.",
			file: `${CA}/compaction/compaction.ts`,
			symbol: "SUMMARIZATION_PROMPT",
			text: () => unexported(`${CA}/compaction/compaction.ts`, "SUMMARIZATION_PROMPT"),
		},
		{
			id: "compaction.update",
			words: "How a later compaction folds new messages into the last summary.",
			file: `${CA}/compaction/compaction.ts`,
			symbol: "UPDATE_SUMMARIZATION_PROMPT",
			text: () => unexported(`${CA}/compaction/compaction.ts`, "UPDATE_SUMMARIZATION_PROMPT"),
		},
		{
			id: "compaction.branch",
			words: "The summary of a branch of the conversation left behind.",
			file: `${CA}/compaction/branch-summarization.ts`,
			symbol: "BRANCH_SUMMARY_PROMPT",
			text: () => unexported(`${CA}/compaction/branch-summarization.ts`, "BRANCH_SUMMARY_PROMPT"),
		},
		{
			id: "daemon.status",
			words: "The status line the agents view shows for a session.",
			file: "packages/coding-agent/src/modes/daemon/daemon-session-summarizer.ts",
			symbol: "AGENT_STATUS_SYSTEM_PROMPT",
			text: () => AGENT_STATUS_SYSTEM_PROMPT,
		},
		{
			id: "client.session",
			words: "About the person: what Relay knows about the person it works for, at most 600 characters of its surest facts, after the project's own instructions in a top-level session's system prompt, while the client model is on (D-96).",
			file: `${CA}/client/block.ts`,
			symbol: "aboutThePersonBlock",
			text: () => standInAboutThePerson("session"),
		},
		{
			id: "client.plan",
			words: "About the person for the planner: the same facts after the Decider's planning instructions, and a request to say which shaped the plan (D-96).",
			file: `${CA}/client/block.ts`,
			symbol: "aboutThePersonBlock",
			text: () => standInAboutThePerson("plan"),
		},
		{
			id: "meta.reproduce",
			words: "The meta-harness verifier's request for one failing test that shows a bug, from the request alone, before any attempt is read (D-99).",
			file: `${CA}/meta/verify/reproduce.ts`,
			symbol: "REPRODUCE_SYSTEM_PROMPT",
			text: () => REPRODUCE_SYSTEM_PROMPT,
		},
		{
			id: "meta.reproduceJudge",
			words: "Whether a reproducing test fails on the base commit because of the bug or because the test is wrong (D-99).",
			file: `${CA}/meta/verify/reproduce.ts`,
			symbol: "REPRODUCE_JUDGE_SYSTEM_PROMPT",
			text: () => REPRODUCE_JUDGE_SYSTEM_PROMPT,
		},
		{
			id: "meta.testCommand",
			words: "The command that runs only the tests an arm that works test first wrote (D-99).",
			file: `${CA}/meta/verify/reproduce.ts`,
			symbol: "TEST_COMMAND_SYSTEM_PROMPT",
			text: () => TEST_COMMAND_SYSTEM_PROMPT,
		},
		{
			id: "meta.requirements",
			words: "The request turned into a short list of checkable requirements, before any attempt is read (D-99).",
			file: `${CA}/meta/verify/requirements.ts`,
			symbol: "REQUIREMENTS_SYSTEM_PROMPT",
			text: () => REQUIREMENTS_SYSTEM_PROMPT,
		},
		{
			id: "meta.requirementCheck",
			words: "One attempt judged on every requirement, with the evidence for each (D-99).",
			file: `${CA}/meta/verify/requirements.ts`,
			symbol: "REQUIREMENT_CHECK_SYSTEM_PROMPT",
			text: () => REQUIREMENT_CHECK_SYSTEM_PROMPT,
		},
		{
			id: "meta.lessons",
			words: "At most two one-sentence lessons about the repository from what happened to a task, proposed for the person to accept (D-109).",
			file: `${CA}/meta/lessons/propose.ts`,
			symbol: "LESSON_SYSTEM_PROMPT",
			text: () => LESSON_SYSTEM_PROMPT,
		},
		{
			id: "meta.crossReview",
			words: "Every attempt's change reviewed without being told which harness made it, and compared (D-99).",
			file: `${CA}/meta/verify/review.ts`,
			symbol: "CROSS_REVIEW_SYSTEM_PROMPT",
			text: () => CROSS_REVIEW_SYSTEM_PROMPT,
		},
		{
			id: "meta.pick",
			words: "The blind picker: attempts that pass the same checks, shown only what each did and its result (D-99).",
			file: `${CA}/meta/verify/pick.ts`,
			symbol: "PICK_SYSTEM_PROMPT",
			text: () => PICK_SYSTEM_PROMPT,
		},
		{
			id: "meta.arm",
			words: "What the person's Claude Code or Codex is asked when it works an arm of a meta-harness task, unattended in its own copy of the repository; Relay's own arm is asked as a queue attempt is (D-98).",
			file: `${CA}/meta/arms/run-arms.ts`,
			symbol: "armPrompt",
			text: () =>
				armPrompt(
					{
						id: "t0001",
						repoDir: STAND_IN.cwd,
						projectKey: "<owner>/<name>",
						request: "<the task's request>",
						baseCommit: "<base commit>",
						budgetUsd: 1,
					},
					{ kind: "other", difficulty: "medium", runnable: { ok: true, checks: ["<a check>"] }, reason: "" },
					{ id: "a1", harness: "claude-code", model: "default", strategy: "direct", budgetUsd: 1, where: "local" },
					STAND_IN.worktree,
				),
		},
		{
			id: "meta.reproduceFirst",
			words: "What an arm that works test first is told, whichever harness it is: a failing test that shows the problem, confirmed failing, then the fix, with the test left in (D-98).",
			file: `${CA}/meta/arms/strategy.ts`,
			symbol: "REPRODUCE_FIRST_INSTRUCTIONS",
			text: () => REPRODUCE_FIRST_INSTRUCTIONS,
		},
		{
			id: "meta.planFirst",
			words: "What an arm that plans first is told, whichever harness it is: a short plan of the change in its own notes, left out of its change, then the work, following it (D-98).",
			file: `${CA}/meta/arms/strategy.ts`,
			symbol: "PLAN_FIRST_INSTRUCTIONS",
			text: () => PLAN_FIRST_INSTRUCTIONS,
		},
	];
	return catalogue.map(({ text, ...entry }) => {
		const value = text();
		return { ...entry, chars: value.length, sha256: sha256(value) };
	});
}

// ── Skills ──

/** What a skill folder can hold that is not the skill: caches, virtual environments and lock files a build leaves. */
const JUNK = new Set(["__pycache__", ".venv", "node_modules", ".DS_Store", "uv.lock"]);

function isJunk(name: string): boolean {
	return JUNK.has(name) || name.endsWith(".pyc") || name.endsWith(".egg-info");
}

function observeSkills(root: string): Observed["skills"] {
	const skillsDir = join(root, "packages/coding-agent/skills");
	const tracked = trackedFiles(root, "packages/coding-agent/skills");
	return readdirSync(skillsDir, { withFileTypes: true })
		.filter((entry) => entry.isDirectory())
		.map((entry) => entry.name)
		.sort()
		.map((name) => {
			const dir = join(skillsDir, name);
			const files = (
				tracked ? tracked.filter((file) => file.startsWith(`${dir}/`) && existsSync(file)) : filesUnder(dir)
			).sort();
			const hash = createHash("sha256");
			for (const file of files) {
				hash.update(relative(dir, file).split("\\").join("/"));
				hash.update("\0");
				hash.update(readFileSync(file));
				hash.update("\0");
			}
			return {
				name,
				dir: relative(root, dir).split("\\").join("/"),
				files: files.length,
				sha256: hash.digest("hex"),
			};
		});
}

/** The files git tracks under `dir`, as absolute paths, so what a build or a test left there is not counted. */
function trackedFiles(root: string, dir: string): string[] | undefined {
	try {
		const listed = execFileSync("git", ["ls-files", "-z", "--", dir], { cwd: root, encoding: "utf8" });
		const files = listed.split("\0").filter(Boolean);
		return files.length > 0 ? files.map((file) => join(root, file)) : undefined;
	} catch {
		return undefined;
	}
}

/** Without git: every file under `dir` but what builds and tests leave. */
function filesUnder(dir: string): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		if (isJunk(entry.name)) return [];
		const path = join(dir, entry.name);
		return entry.isDirectory() ? filesUnder(path) : entry.isFile() ? [path] : [];
	});
}

// ── Reading source text ──

function sha256(text: string): string {
	return createHash("sha256").update(text).digest("hex");
}

/**
 * The value of an unexported template literal, `const NAME = \`...\``, read from its source. Only literals without
 * `${...}` are read: the prompts kept this way have none.
 */
export function templateLiteral(source: string, name: string, file = "the source"): string {
	const opening = new RegExp(`(?:^|\\n)(?:export )?const ${name}(?:: string)? = \``, "u").exec(source);
	if (!opening) throw new Error(`${file} has no \`const ${name} = \\\`...\\\`\`.`);
	let raw = "";
	for (let index = opening.index + opening[0].length; index < source.length; index++) {
		const char = source[index];
		if (char === "\\") {
			raw += source.slice(index, index + 2);
			index++;
			continue;
		}
		if (char === "`") {
			return raw.replace(/\\(.)/gsu, (_, escaped: string) =>
				escaped === "n" ? "\n" : escaped === "t" ? "\t" : escaped,
			);
		}
		if (char === "$" && source[index + 1] === "{") {
			throw new Error(`${name} in ${file} has \${...} in it, which relay.arch cannot read from the source.`);
		}
		raw += char;
	}
	throw new Error(`${name} in ${file} never closes.`);
}

/**
 * A top-level declaration's source text: from the line that declares `name` to the line at the left margin that closes
 * it, or that line alone when it ends the statement. biome keeps every top-level declaration this shape.
 */
export function declarationSource(source: string, name: string, file = "the source"): string {
	const lines = source.split("\n");
	const declares = new RegExp(`^(export )?(async )?(function\\*?|const|let|class|interface|type) ${name}\\b`, "u");
	const start = lines.findIndex((line) => declares.test(line));
	if (start === -1) throw new Error(`${file} declares no ${name} at the top level.`);
	const first = lines[start] ?? "";
	if (/;\s*$/u.test(first)) return first;
	for (let index = start + 1; index < lines.length; index++) {
		if (/^[}\])`]/u.test(lines[index] ?? "")) return lines.slice(start, index + 1).join("\n");
	}
	throw new Error(`${name} in ${file} never closes.`);
}

/** The string literals of a type alias of literals, `type NAME = "a" | "b"`, read from its source. */
export function typeLiterals(source: string, name: string): string[] {
	const line = declarationSource(source, name);
	return [...line.matchAll(/"([^"]*)"/gu)].map((match) => match[1] ?? "");
}
