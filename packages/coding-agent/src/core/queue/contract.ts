/**
 * THE CONTRACT, AND THE FIRST RESULT (LOGIN_PLAN §2 F5 and F6, REPO-12).
 *
 * Before a queue's first task runs, the person is shown what it is held to and what they will get back: the goal,
 * what makes it done, the budgets, the branch and the result. They run it, change its brief or budgets, or leave it
 * queued. When its run ends, one summary says how it went, which budget bound, where the work is, and how to add more.
 *
 * The terminal and the panel show the same contract from the same facts, read here: the terminal before `relay queue
 * run` works the task, the panel on its first-task screen and Get started's run step.
 *
 * ── ONLY WHAT IS TRUE ON THIS MACHINE ──
 *
 * - Done when: the gates verified on this machine, from the verified-only blueprint (REPO-03), never a command that
 *   failed at setup. A task chosen to fix one has that command too, as its own gate (REPO-12, fix-command.ts).
 * - Budgets: D-08's. The turns bind first; the attempt's time limit and the spend ceilings in `policies.json`, which
 *   first run's spend-cap question writes (PROV-07), are the outer limits.
 * - Result: a pull request only when origin is on GitHub and the person's token can push there; otherwise a branch.
 * - On Free, the run lives as long as whatever runs it is open (D-64), and the contract says so before it starts.
 */

import {
	type Blueprint,
	type BlueprintScope,
	type CommandToFix,
	canPushTo,
	commandToFix,
	formatUsd,
	GitHubError,
	gateCommands,
	type QueueFile,
	resolveGitHubToken,
	type StopReason,
	type Task,
} from "@relay/supervisor";
import { APP_NAME } from "../../config.js";
import { CLAUDE_PLAN_COST_LABEL } from "../claude-plan/unattended.js";
import { type PlanState, refusalLine } from "../relay-account/plan.js";
import { clampBudgets, type EffectivePolicy } from "./policy.js";
import { DEFAULT_QUEUE_LIMITS } from "./task-runner.js";

/** How long the contract waits for GitHub to say whether the token can push. */
export const PUSH_CHECK_MS = 10_000;
/** How much of GitHub's error the contract repeats: its first line, which names the request and the status. */
const MAX_ERROR_CHARS = 120;

export interface TaskContract {
	taskId: string;
	title: string;
	/** The brief's first line, when it says more than the title. */
	goal?: string;
	/** The gates verified on this machine, in the order they run. */
	gates: string[];
	/** The failing setup command the task was chosen to fix: a gate for this task alone (REPO-12). */
	fixes?: CommandToFix;
	/** What the task itself says must hold, from a plan (D-47). */
	criteria: string[];
	scope: BlueprintScope;
	/** The repository has no blueprint yet: setup works out the gates before the task runs. */
	setupFirst?: boolean;
	/**
	 * Something can check the task: a gate verified here, the command it fixes, or setup still to come. Without one a
	 * run refuses to start it (D-09), so the contract offers no Run.
	 */
	checkable: boolean;
	budgets: ContractBudgets;
	branch: string;
	result: ContractResult;
	/** On Free, the run lives as long as the terminal or panel that runs it (D-64). */
	attached: boolean;
	/**
	 * The task runs on the Claude plan route: its dollar figures are an estimate at API list price, and what it uses
	 * counts against the person's Claude plan limits rather than a provider account.
	 */
	claudePlan?: boolean;
}

export interface ContractBudgets {
	/** Assistant turns per attempt: the budget that binds first (D-08). */
	turns: number;
	/** Wall clock per attempt, in hours. */
	hours: number;
	/** Model spend per attempt: the task's own budget, held to the per-task ceiling. */
	usdPerTask?: number;
	/** Model spend across every queue on this machine in one day. */
	usdPerDay?: number;
	/** This run's `--spend-cap`. */
	runCapUsd?: number;
}

export type ContractResult =
	| {
			kind: "pull_request";
			repo: string;
			/** The autonomy level is propose, so verified tasks open drafts (D-56). */
			draft: boolean;
			/** GitHub did not say whether the token can push, and why. */
			unconfirmed?: string;
	  }
	| { kind: "branch"; why: string };

/** One line of the contract, as the terminal pads it and the panel lists it. */
export interface ContractRow {
	label: string;
	value: string;
}

/**
 * THE QUEUE'S FIRST TASK: the one task it holds, waiting, in a queue that has never started one. The contract comes
 * before this task only. Later tasks run as a queue does, without asking, which is the point of a queue.
 */
export function firstTaskOf(queue: QueueFile): Task | undefined {
	if (queue.tasks.some((task) => task.history.length > 0 || task.attempts > 0)) {
		return undefined;
	}
	const waiting = queue.tasks.filter((task) => task.status !== "removed");
	const [only] = waiting;
	return waiting.length === 1 && only?.status === "queued" ? only : undefined;
}

export function taskContract(input: {
	task: Task;
	/** What a run may use: only the commands verified on this machine. Undefined when there is no blueprint yet. */
	blueprint: Blueprint | undefined;
	policy: EffectivePolicy;
	result: ContractResult;
	attached: boolean;
	runCapUsd?: number;
	/** The task runs on the Claude plan route. */
	claudePlan?: boolean;
}): TaskContract {
	const { task, blueprint, policy } = input;
	const fixes = commandToFix(task.fixes);
	const goal = task.brief
		.split("\n")
		.map((line) => line.trim())
		.find(Boolean);
	const budgets = clampBudgets(policy, task.budgets);
	return {
		taskId: task.id,
		title: task.title,
		...(goal && goal !== task.title ? { goal } : {}),
		gates: blueprint ? gateCommands(blueprint).filter((gate) => gate !== fixes?.command) : [],
		...(fixes ? { fixes } : {}),
		criteria: [...(task.doneCriteria ?? [])],
		scope: blueprint ? blueprint.scope : { allow: ["**"], deny: [] },
		...(blueprint ? {} : { setupFirst: true }),
		checkable: !blueprint || gateCommands(blueprint).length > 0 || fixes !== undefined,
		budgets: {
			turns: budgets.turns,
			hours:
				Math.min(DEFAULT_QUEUE_LIMITS.timeoutMs, (policy.maxMinutesPerTask?.value ?? Infinity) * 60_000) /
				3_600_000,
			...(budgets.usd === undefined ? {} : { usdPerTask: budgets.usd }),
			...(policy.maxUsdPerDay ? { usdPerDay: policy.maxUsdPerDay.value } : {}),
			...(input.runCapUsd === undefined ? {} : { runCapUsd: input.runCapUsd }),
		},
		branch: task.branch,
		result: input.result,
		attached: input.attached,
		...(input.claudePlan ? { claudePlan: true } : {}),
	};
}

export interface PushPorts {
	token: () => Promise<{ token: string } | undefined>;
	canPush: (token: string, fullName: string, signal: AbortSignal) => Promise<boolean | undefined>;
}

const GITHUB_PORTS: PushPorts = {
	token: () => resolveGitHubToken(),
	canPush: (token, fullName, signal) => canPushTo(token, fullName, { signal }),
};

/**
 * What the task's run hands back: a pull request when origin is on GitHub and the person's token can push there, as
 * GitHub says; otherwise its branch, and why. A token GitHub refuses, or one that cannot see the repository, will not
 * push either. GitHub is asked for a few seconds at most, and one that does not answer leaves the pull request
 * promised with that said, since the run will try it.
 */
export async function contractResult(
	input: { github?: string; draft: boolean },
	ports: PushPorts = GITHUB_PORTS,
	timeoutMs = PUSH_CHECK_MS,
): Promise<ContractResult> {
	const { github, draft } = input;
	if (!github) {
		return { kind: "branch", why: "origin is not a GitHub repository" };
	}
	const token = await ports.token().catch(() => undefined);
	if (!token) {
		return {
			kind: "branch",
			why: "there is no GitHub token to open a pull request with (GH_TOKEN, GITHUB_TOKEN, or `gh auth login`)",
		};
	}
	let push: boolean | undefined;
	try {
		push = await ports.canPush(token.token, github, AbortSignal.timeout(timeoutMs));
	} catch (error) {
		if (error instanceof GitHubError && error.status === 401) {
			return { kind: "branch", why: "GitHub refused your token" };
		}
		if (error instanceof GitHubError && (error.status === 403 || error.status === 404)) {
			return { kind: "branch", why: `your GitHub token cannot see ${github}` };
		}
		const why = (error instanceof Error ? error.message : String(error)).split("\n", 1)[0]?.slice(0, MAX_ERROR_CHARS);
		return { kind: "pull_request", repo: github, draft, unconfirmed: `GitHub could not be asked (${why})` };
	}
	if (push === false) {
		return { kind: "branch", why: `your GitHub token cannot push to ${github}` };
	}
	return {
		kind: "pull_request",
		repo: github,
		draft,
		...(push === undefined ? { unconfirmed: "GitHub did not say" } : {}),
	};
}

/** The contract's lines: what the task is, what makes it done, its budgets, its branch and what comes back. */
export function contractRows(contract: TaskContract): ContractRow[] {
	return [
		{ label: "Task", value: contract.goal ? `${contract.title}: ${contract.goal}` : contract.title },
		{ label: "Done when", value: describeDoneWhen(contract) },
		{ label: "Budget", value: describeBudgets(contract.budgets, contract.claudePlan === true) },
		{ label: "Branch", value: contract.branch },
		{ label: "Result", value: describeResult(contract.result) },
	];
}

/**
 * How long the run lives, said before it starts (D-64). On Free, as long as the terminal or the panel running it is
 * open. On a paid plan a run in a terminal still lives in it, and the way to one that outlives it is said instead.
 */
export function runLifetime(contract: Pick<TaskContract, "attached">, where: "terminal" | "panel"): string {
	if (where === "panel") {
		return contract.attached
			? "On Free, this run works while the panel is open. Closing the panel stops it and puts its task back in the queue."
			: "It runs in the background; closing the panel does not stop it.";
	}
	return contract.attached
		? "On Free, this run works while this terminal is open. Closing the terminal stops it and puts the task back in the queue."
		: `It runs in this terminal. To keep a run going after the terminal closes, start it with \`${APP_NAME} queue run --unattended\`.`;
}

function describeDoneWhen(contract: TaskContract): string {
	if (!contract.checkable) {
		return "nothing on this machine can check it yet: no test, lint or build command passed here";
	}
	const parts: string[] = [];
	if (contract.setupFirst) {
		parts.push("the test, lint and build commands setup finds passing, which it works out before the task runs");
	} else if (contract.gates.length > 0) {
		parts.push(
			`${joinAnd(contract.gates.map((gate) => `\`${gate}\``))} ${contract.gates.length === 1 ? "passes" : "pass"}`,
		);
	}
	if (contract.fixes) {
		parts.push(`\`${contract.fixes.command}\` passes (this is what the task fixes)`);
	}
	parts.push(...contract.criteria);
	parts.push(describeScope(contract.scope));
	return parts.join("; ");
}

function describeScope(scope: BlueprintScope): string {
	const everywhere = scope.allow.length === 0 || scope.allow.includes("**");
	const inside = everywhere ? "" : `changes only in ${joinOr(scope.allow)}`;
	const outside = scope.deny.length > 0 ? `no changes to ${joinOr(scope.deny)}` : "";
	if (inside && outside) return `${inside}, and ${outside}`;
	return inside || outside || "changes anywhere in the repository";
}

/** Where model spend is counted: a provider account, or, on the Claude plan route, the plan's usage limits. */
function spendWhere(claudePlan: boolean): string {
	return claudePlan
		? `(an ${CLAUDE_PLAN_COST_LABEL}), counted against your Claude plan's usage limits`
		: "on your provider account";
}

function describeBudgets(budgets: ContractBudgets, claudePlan: boolean): string {
	const spend = [
		budgets.usdPerTask === undefined ? "" : `${formatUsd(budgets.usdPerTask)} per task`,
		budgets.usdPerDay === undefined ? "" : `${formatUsd(budgets.usdPerDay)} per day`,
		budgets.runCapUsd === undefined ? "" : `${formatUsd(budgets.runCapUsd)} for this run`,
	].filter(Boolean);
	return [
		`${budgets.turns} ${budgets.turns === 1 ? "turn" : "turns"}, which bind first`,
		`${budgets.hours} h per attempt`,
		spend.length > 0
			? `${joinAnd(spend)} ${spendWhere(claudePlan)}`
			: claudePlan
				? "no spend cap; what it uses counts against your Claude plan's usage limits"
				: "no spend cap",
	].join("; ");
}

function describeResult(result: ContractResult): string {
	if (result.kind === "branch") {
		return `a branch only: ${result.why}`;
	}
	const pull = `${result.draft ? "a draft pull request" : "a pull request"} on ${result.repo}`;
	return result.unconfirmed ? `${pull}, if your GitHub token can push to it: ${result.unconfirmed}` : pull;
}

/* ── the first result (F6) ─────────────────────────────────────────────── */

export interface FirstResultInput {
	/** The task as the queue holds it now the run is over. */
	task: Task;
	/** When the run started: its attempts are the records since. */
	since: number;
	stopReason: StopReason;
	/** What stopped a provider_limit run when it was not a usage limit (ProviderLimit.what). */
	providerLimitWhat?: string;
	/** The spending ceiling that stopped the run, as the run described it. */
	ceiling?: string;
	spendCapUsd?: number;
	plan: PlanState;
	/** Why the contract promised a branch only, when it did. */
	branchOnly?: string;
	/** The task ran on the Claude plan route. */
	claudePlan?: boolean;
}

/**
 * THE FIRST RESULT (LOGIN_PLAN §2 F6): how the first task's run ended, where its work is, what it spent and which
 * budget bound, read from its attempt records. It ends with how to add more work and, on Free, the plan that keeps a
 * queue running with the terminal closed, in the same words, and with the same care for a machine that could not ask
 * which plan it is on, as a refusal (D-63).
 */
export function firstResultLines(input: FirstResultInput): string[] {
	const { task } = input;
	const records = task.history.filter((record) => record.startedAt >= input.since);
	const costUsd = records.reduce((total, record) => total + (record.costUsd ?? 0), 0);
	const turns = records.reduce((total, record) => total + (record.turns ?? 0), 0);
	const lines = [`First result: ${task.id} ${task.title} ${describeOutcome(input)}`];
	if (task.status === "verified" || task.status === "parked") {
		lines.push(
			task.pullRequest ? `  pull request  ${task.pullRequest.url}` : `  branch        ${describeBranch(input)}`,
		);
		if (task.reportPath) {
			lines.push(`  report        ${task.reportPath}, on ${task.branch}`);
		}
	}
	lines.push(
		`  spent         ${formatUsd(costUsd)} ${spendWhere(input.claudePlan === true)} over ${turns} ${turns === 1 ? "turn" : "turns"}; ${describeBound(input, records)}`,
	);
	lines.push(`Queue more with: ${APP_NAME} queue add "<what to do>"`);
	if (!input.plan.plan.limits.unattended) {
		lines.push(refusalLine("Running the queue while your laptop is closed", input.plan.freshness));
	}
	return lines;
}

function describeOutcome(input: FirstResultInput): string {
	const { task } = input;
	switch (task.status) {
		case "verified":
			return "was verified.";
		case "parked":
			return `was set aside: ${task.parkedReason ?? "no reason recorded"}.`;
		case "removed":
			return `was taken off the queue: ${task.removedReason ?? "cancelled"}.`;
		default:
			return `is back in the queue, since ${describeStop(input)}. \`${APP_NAME} queue run\` picks it up again.`;
	}
}

function describeStop(input: FirstResultInput): string {
	switch (input.stopReason) {
		case "stopped":
			return "the run was stopped";
		case "provider_limit":
			return input.providerLimitWhat ?? "the model provider's usage limit stopped the run";
		case "spend_cap":
			return "the run reached its spend cap";
		case "ceiling":
			return `a spending ceiling was reached${input.ceiling ? ` (${input.ceiling})` : ""}`;
		case "until":
			return "the run reached its --until time";
		case "paused":
			return "the queue was paused";
		default:
			return "the run ended before it was finished";
	}
}

function describeBranch(input: FirstResultInput): string {
	const { task } = input;
	if (task.publishError) return `${task.branch} (the pull request could not be opened: ${task.publishError})`;
	if (task.status === "verified" && input.branchOnly) return `${task.branch} (a branch only: ${input.branchOnly})`;
	return task.branch;
}

/** Which budget bound: the last one an attempt record names, else a limit that stopped the whole run, else none. */
function describeBound(input: FirstResultInput, records: Task["history"]): string {
	const { task } = input;
	const bound = [...records].reverse().find((record) => record.budget !== undefined)?.budget;
	switch (bound) {
		case "turns":
			return `the turn budget bound: it used all ${task.budgets.turns} turns`;
		case "spend":
			return `the spend budget bound${task.budgets.usd === undefined ? "" : `: it reached ${formatUsd(task.budgets.usd)}`}`;
		case "time":
			return "the time limit bound: it ran out of time";
	}
	if (input.stopReason === "spend_cap") {
		return `the run's spend cap bound${input.spendCapUsd === undefined ? "" : ` at ${formatUsd(input.spendCapUsd)}`}`;
	}
	if (input.stopReason === "ceiling") {
		return `a spending ceiling bound${input.ceiling ? `: ${input.ceiling}` : ""}`;
	}
	return `no budget ran out (the turns bind first, at ${task.budgets.turns})`;
}

function joinAnd(items: readonly string[]): string {
	if (items.length <= 1) return items.join("");
	return `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

function joinOr(items: readonly string[]): string {
	if (items.length <= 1) return items.join("");
	return `${items.slice(0, -1).join(", ")} or ${items.at(-1)}`;
}
