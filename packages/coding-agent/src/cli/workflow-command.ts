/**
 * `relay workflow` (D-97): saved workflows, plans that run again on a schedule, on an issue label, or when asked.
 *
 *   relay workflow list [--json]
 *   relay workflow add <name> --template <nightly|weekly|on-label>
 *   relay workflow add <name> [--schedule <when> | --label <label>] <what each run asks>
 *   relay workflow run <name> [--no-start]
 *   relay workflow show <name> [--json]
 *   relay workflow history <name> [--json]
 *
 * `/workflow` in the chat takes the same verbs. The command exists only while RELAY_WORKFLOWS is on.
 */

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import {
	defaultBaseBranch,
	type IssueDetails,
	listOpenIssuesWithLabel,
	QueueStore,
	queueDirFor,
	type RepoIdentity,
	resolveGitHubToken,
	resolveRepoIdentity,
	runningSupervisorPid,
} from "@relay/supervisor";
import { APP_NAME, getAgentDir } from "../config.js";
import { ModelHealth } from "../core/model-team.js";
import { startUnattendedRun } from "../core/queue/control.js";
import { planRequest, readPlanContext } from "../core/queue/decider.js";
import { planSetUp, SET_UP_PLAN_NOTE } from "../core/queue/fresh-setup.js";
import { resolveModel } from "../core/queue/models.js";
import { checkQueuePlan } from "../core/queue/plan-gate.js";
import { checkTaskBudgets } from "../core/queue/policy.js";
import { loadRouting } from "../core/queue/router.js";
import { createAgentSessionServices } from "../core/sdk.js";
import { describeTrigger, describeWork, listWorkflows, loadWorkflow, workflowPath } from "../core/workflows/format.js";
import { describeRun, readWorkflowRuns, viewWorkflowRuns, type WorkflowFiredBy } from "../core/workflows/history.js";
import { workflowOverview } from "../core/workflows/overview.js";
import { runWorkflow, type WorkflowRunDeps } from "../core/workflows/run.js";
import { syncWorkflowSchedules } from "../core/workflows/schedule.js";
import { promptText, templateText, WORKFLOW_TEMPLATES } from "../core/workflows/templates.js";
import { addPlannedTasks, policyOf, runQueueCommand, supervisorHome } from "./queue-command.js";

export const WORKFLOW_VERBS = ["list", "add", "run", "show", "history"] as const;

export const WORKFLOW_USAGE = [
	`Usage: ${APP_NAME} workflow <list|add|run|show|history>`,
	"",
	"  list                                   the repository's workflows, when each runs next, and how its last run went",
	`  add <name> --template <${WORKFLOW_TEMPLATES.map((template) => template.name).join("|")}>   a new workflow from a template`,
	"  add <name> [--schedule <when> | --label <label>] <what each run asks>",
	"                                         a new workflow from a short prompt; without a schedule or label you run it",
	"  run <name> [--no-start]                run it now: its tasks join the queue, and the queue starts",
	"  show <name>                            what it does, and the change Relay proposes to it",
	"  history <name>                         its runs, and how their tasks went",
	"",
	`Workflows are files in .relay/workflows/<name>.yaml. Commit them to share them.`,
].join("\n");

export interface WorkflowCommandOptions {
	/** Where its lines go. The terminal by default; the chat's notice for /workflow. */
	print?: (line: string) => void;
	/** Run from the chat: the queue is never worked in this process. */
	inChat?: boolean;
	/** Stands in for the Decider, the label import and the queue's start, in tests. */
	deps?: WorkflowRunDeps;
	startQueue?: (queue: OpenWorkflowQueue, usd: number | undefined, unattended: boolean) => Promise<string>;
}

interface OpenWorkflowQueue {
	identity: RepoIdentity;
	dir: string;
	store: QueueStore;
}

export async function runWorkflowCommand(
	args: string[],
	cwd = process.cwd(),
	options: WorkflowCommandOptions = {},
): Promise<number> {
	const print = options.print ?? ((line: string) => console.log(line));
	const [verb, ...rest] = args;
	switch (verb) {
		case "list":
			return workflowList(rest, cwd, print);
		case "add":
			return workflowAdd(rest, cwd, print);
		case "run":
			return workflowRun(rest, cwd, print, options);
		case "show":
			return workflowShow(rest, cwd, print);
		case "history":
			return workflowHistory(rest, cwd, print);
		case undefined:
		case "help":
		case "--help":
		case "-h":
			print(WORKFLOW_USAGE);
			return verb === undefined ? 1 : 0;
		default:
			throw new Error(`There is no workflow command ${verb}.\n\n${WORKFLOW_USAGE}`);
	}
}

async function openWorkflowQueue(cwd: string): Promise<OpenWorkflowQueue> {
	let identity: RepoIdentity;
	try {
		identity = await resolveRepoIdentity(cwd);
	} catch {
		throw new Error(`Workflows belong to a git repository, and ${cwd} is not inside one. Run it inside one.`);
	}
	const dir = queueDirFor(supervisorHome(), identity);
	const store = await QueueStore.init(dir, { repo: identity, baseBranch: await defaultBaseBranch(identity.path) });
	return { identity, dir, store };
}

async function workflowList(args: string[], cwd: string, print: (line: string) => void): Promise<number> {
	const { values } = parseArgs({
		args,
		strict: true,
		allowPositionals: false,
		options: { json: { type: "boolean" } },
	});
	const queue = await openWorkflowQueue(cwd);
	const overview = await workflowOverview({
		agentDir: getAgentDir(),
		repo: queue.identity.path,
		queueDir: queue.dir,
		queue: await queue.store.read(),
	});
	if (values.json) {
		print(
			JSON.stringify(
				{
					workflows: overview.workflows.map(({ loaded, runs, waiting, ...row }) => ({
						...row,
						lastRun: runs[0] ? { run: runs[0].run, at: runs[0].at, outcome: runs[0].outcome } : null,
						runs: runs.length,
						...(waiting ? { waiting: { id: waiting.id, line: waiting.line } } : {}),
						sha256: loaded.sha256,
					})),
					broken: overview.broken,
					notFiring: overview.notFiring,
				},
				null,
				2,
			),
		);
		return 0;
	}
	if (overview.workflows.length === 0 && overview.broken.length === 0) {
		print(
			`No workflows in this repository yet. Add one from a template with ${APP_NAME} workflow add <name> --template <${WORKFLOW_TEMPLATES.map((template) => template.name).join("|")}>, or from a short prompt with ${APP_NAME} workflow add <name> "<what each run asks>".`,
		);
		return 0;
	}
	for (const row of overview.workflows) {
		print(`${row.name}  ${row.trigger}${row.nextRunAt ? `  ·  next ${when(row.nextRunAt)}` : ""}`);
		print(`  ${row.work}`);
		print(`  last run: ${row.runs[0] ? describeRun(row.runs[0]) : "none yet"}`);
		if (row.waiting)
			print(`  waits for you: ${row.waiting.line} (Keep or Forget it on ${APP_NAME} panel's Learning page)`);
	}
	for (const entry of overview.broken) {
		print(`${entry.file} is not a workflow, so it does not run: ${entry.problems.join(" ")}`);
	}
	if (overview.notFiring) {
		print(
			"Nothing fires them by themselves right now: Relay's background service runs scheduled workflows while it runs with RELAY_WORKFLOWS=1.",
		);
	}
	return 0;
}

async function workflowAdd(args: string[], cwd: string, print: (line: string) => void): Promise<number> {
	const { values, positionals } = parseArgs({
		args,
		strict: true,
		allowPositionals: true,
		options: {
			template: { type: "string" },
			schedule: { type: "string" },
			label: { type: "string" },
		},
	});
	const [name, ...words] = positionals;
	if (!name) throw new Error(`Usage: ${APP_NAME} workflow add <name> --template <template> | <what each run asks>`);
	const prompt = words.join(" ").trim();
	if (values.template !== undefined && (prompt || values.schedule !== undefined || values.label !== undefined)) {
		throw new Error("Give a template, or a short prompt with its trigger, not both: a template says its own.");
	}
	if (values.template === undefined && !prompt) {
		throw new Error(
			`Say what each run asks, or name a template: ${APP_NAME} workflow add ${name} "<what each run asks>", or --template <${WORKFLOW_TEMPLATES.map((template) => template.name).join("|")}>.`,
		);
	}
	const text =
		values.template !== undefined
			? templateText(values.template, name)
			: promptText({
					name,
					prompt,
					...(values.schedule === undefined ? {} : { schedule: values.schedule }),
					...(values.label === undefined ? {} : { label: values.label }),
				});
	const queue = await openWorkflowQueue(cwd);
	const file = workflowPath(name);
	const path = join(queue.identity.path, file);
	if (existsSync(path)) {
		throw new Error(`There is a workflow ${name} already. Edit ${file} to change it.`);
	}
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, text);
	const loaded = loadWorkflow(queue.identity.path, name);
	const listing = listWorkflows(queue.identity.path);
	const { jobs } = syncWorkflowSchedules({
		agentDir: getAgentDir(),
		repo: queue.identity.path,
		workflows: listing.workflows,
		keep: listing.broken.map((entry) => entry.name),
	});
	const next = jobs.get(name)?.nextRunAt;
	print(`Wrote ${file}. It runs ${describeTrigger(loaded.workflow.trigger)}${next ? `, next ${when(next)}` : ""}.`);
	print(`Each run ${describeWork(loaded.workflow)}.`);
	print(`Run it now with ${APP_NAME} workflow run ${name}. Commit the file to share it.`);
	return 0;
}

async function workflowRun(
	args: string[],
	cwd: string,
	print: (line: string) => void,
	options: WorkflowCommandOptions,
): Promise<number> {
	const { values, positionals } = parseArgs({
		args,
		strict: true,
		allowPositionals: true,
		options: {
			"no-start": { type: "boolean" },
			// Relay's background service passes it when the workflow's schedule or label polling fired it. Not in the help.
			"fired-by": { type: "string" },
		},
	});
	const [name] = positionals;
	if (!name || positionals.length > 1) throw new Error(`Usage: ${APP_NAME} workflow run <name> [--no-start]`);
	const firedBy = firedByOf(values["fired-by"]);
	const unattended = firedBy !== "manual" || options.inChat === true || !process.stdout.isTTY;
	const queue = await openWorkflowQueue(cwd);
	const agentDir = getAgentDir();
	// D-63: a run nobody is at is asked the unattended question before anything is added, so a refused one adds nothing.
	if (unattended && values["no-start"] !== true) {
		try {
			await checkQueuePlan({
				agentDir,
				home: supervisorHome(),
				repo: queue.identity,
				what: "run",
				unattended: true,
			});
		} catch (error) {
			const { record } = await runWorkflow({
				repo: queue.identity.path,
				queueDir: queue.dir,
				store: queue.store,
				name,
				firedBy,
				deps: {},
				refusal: errorText(error),
			});
			print(`${name} did not run: ${record.detail ?? errorText(error)}`);
			return 1;
		}
	}
	const deps = options.deps ?? realDeps(queue);
	const { record, loaded } = await runWorkflow({
		repo: queue.identity.path,
		queueDir: queue.dir,
		store: queue.store,
		name,
		firedBy,
		deps,
		...(queue.identity.github ? { github: queue.identity.github } : {}),
	});
	// The file may have changed since its schedule was last read; the jobs follow it.
	const listing = listWorkflows(queue.identity.path);
	syncWorkflowSchedules({
		agentDir,
		repo: queue.identity.path,
		workflows: listing.workflows,
		keep: listing.broken.map((entry) => entry.name),
	});
	if (record.outcome === "failed" || record.outcome === "refused") {
		print(`${name} did not run: ${record.detail ?? "no reason recorded"}`);
		return 1;
	}
	if (record.outcome === "nothing") {
		print(`${name} had nothing to do: ${record.detail ?? "nothing new"}.`);
		return 0;
	}
	print(
		`${name} run ${record.run} added ${record.taskIds.length === 1 ? "1 task" : `${record.taskIds.length} tasks`}: ${record.taskIds.join(", ")}.`,
	);
	if (values["no-start"]) {
		print(`They wait in the queue. Run them with ${APP_NAME} queue run.`);
		return 0;
	}
	const usd = loaded?.workflow.budget.usd;
	const start = options.startQueue ?? startWorkflowQueue;
	print(await start(queue, usd, unattended));
	return 0;
}

/** Starts the queue for a run's tasks: at a terminal it works them here; anywhere else it starts unattended (D-22). */
async function startWorkflowQueue(
	queue: OpenWorkflowQueue,
	usd: number | undefined,
	unattended: boolean,
): Promise<string> {
	const running = await runningSupervisorPid(queue.dir);
	if (running) return `A run is already working the queue (pid ${running}); it takes these tasks next.`;
	const cap = usd === undefined ? [] : ["--spend-cap", String(usd)];
	if (!unattended) {
		await runQueueCommand(["run", ...cap], queue.identity.path);
		return "The run stopped. Its report says what was done.";
	}
	const started = await startUnattendedRun({
		repoPath: queue.identity.path,
		queueDir: queue.dir,
		...(usd === undefined ? {} : { spendCapUsd: usd }),
	});
	return started.alreadyRunning
		? `A run is already working the queue (pid ${started.alreadyRunning}); it takes these tasks next.`
		: `Working the queue unattended (pid ${started.pid})${usd === undefined ? "" : `, up to $${usd}`}. Follow it with ${APP_NAME} queue list.`;
}

/** The Decider, the label import and the ceilings, as `relay queue plan` and `relay queue add --from-label` use them. */
function realDeps(queue: OpenWorkflowQueue): WorkflowRunDeps {
	return {
		checkBudgets: async (budgets) => checkTaskBudgets(await policyOf(await queue.store.read()), budgets),
		issues: async (label): Promise<IssueDetails[]> => {
			const github = queue.identity.github;
			if (!github) throw new Error("origin is not a GitHub repository, so issues cannot be read.");
			const token = await resolveGitHubToken();
			if (!token) {
				throw new Error(
					"No GitHub token to read issues with. Set GH_TOKEN or GITHUB_TOKEN, or run `gh auth login`.",
				);
			}
			return listOpenIssuesWithLabel(token.token, github, label);
		},
		plan: async (request) => {
			const agentDir = getAgentDir();
			const plan = await checkQueuePlan({ agentDir, home: supervisorHome(), repo: queue.identity, what: "add" });
			const setUp = await planSetUp({ repo: queue.identity.path, queue: await queue.store.read() });
			const services = await createAgentSessionServices({ cwd: queue.identity.path, agentDir });
			const routing = await loadRouting({
				settings: services.settingsManager,
				registry: services.modelRegistry,
				health: ModelHealth.create(agentDir),
				router: plan.plan.limits.router,
			});
			const answer = await planRequest(
				{
					model: resolveModel(routing.registry, routing.policy.tiers.decider),
					registry: routing.registry,
					onRefused: (model, refusal) => routing.replaceDecider(model, refusal),
				},
				request,
				{ ...(await readPlanContext(queue.identity.path)), ...(setUp ? { note: SET_UP_PLAN_NOTE } : {}) },
			);
			if (!answer.value) throw new Error(`The plan could not be used: ${answer.error ?? "no answer"}.`);
			return {
				tasks: answer.value,
				decider: answer.model,
				costUsd: answer.costUsd,
				...(answer.tokens ? { tokens: answer.tokens } : {}),
				calls: answer.calls,
			};
		},
		addPlanned: async ({ request, answer, workflow, budgets }) => {
			const setUp = await planSetUp({ repo: queue.identity.path, queue: await queue.store.read() });
			const added = await addPlannedTasks({
				store: queue.store,
				dir: queue.dir,
				request,
				decider: answer.decider,
				tasks: answer.tasks,
				costUsd: answer.costUsd,
				...(answer.tokens ? { tokens: answer.tokens } : {}),
				calls: answer.calls,
				...(budgets.turns === undefined ? {} : { turns: budgets.turns }),
				...(budgets.usd === undefined ? {} : { usd: budgets.usd }),
				...(setUp ? { setUp } : {}),
				workflow,
			});
			const madeSetUp = setUp?.kind === "create" && added.setUpId ? [added.setUpId] : [];
			return { planId: added.planId, taskIds: [...madeSetUp, ...added.ids.values()] };
		},
	};
}

async function workflowShow(args: string[], cwd: string, print: (line: string) => void): Promise<number> {
	const { values, positionals } = parseArgs({
		args,
		strict: true,
		allowPositionals: true,
		options: { json: { type: "boolean" } },
	});
	const [name] = positionals;
	if (!name) throw new Error(`Usage: ${APP_NAME} workflow show <name>`);
	const queue = await openWorkflowQueue(cwd);
	const loaded = loadWorkflow(queue.identity.path, name);
	const overview = await workflowOverview({
		agentDir: getAgentDir(),
		repo: queue.identity.path,
		queueDir: queue.dir,
		queue: await queue.store.read(),
	});
	const row = overview.workflows.find((candidate) => candidate.name === name);
	const { workflow } = loaded;
	if (values.json) {
		print(
			JSON.stringify(
				{
					workflow,
					file: loaded.file,
					sha256: loaded.sha256,
					...(row?.nextRunAt ? { nextRunAt: row.nextRunAt } : {}),
					...(row?.waiting ? { waiting: row.waiting } : {}),
				},
				null,
				2,
			),
		);
		return 0;
	}
	print(`${workflow.name} (${loaded.file})`);
	if (workflow.description) print(`  ${workflow.description}`);
	print(`  runs ${describeTrigger(workflow.trigger)}${row?.nextRunAt ? `, next ${when(row.nextRunAt)}` : ""}`);
	print(`  each run ${describeWork(workflow)}`);
	if (workflow.tasks) {
		for (const task of workflow.tasks) {
			print(`    ${task.id}  ${task.title}${task.after.length > 0 ? `  (after ${task.after.join(", ")})` : ""}`);
		}
	}
	print(
		`  budget: ${workflow.budget.usd === undefined ? "the queue's own" : `$${workflow.budget.usd} a run`}${workflow.budget.turns === undefined ? "" : `, ${workflow.budget.turns} turns a task's attempt`}`,
	);
	print(
		`  checks: the project's own${workflow.checks.add.length > 0 ? `, and ${workflow.checks.add.map((command) => `\`${command}\``).join(", ")}` : ""}`,
	);
	print(`  pull requests: ${workflow.results.pr === "draft" ? "drafts" : "ready for review"}`);
	print(`  last run: ${row?.runs[0] ? describeRun(row.runs[0]) : "none yet"}`);
	if (row?.waiting) {
		print(`  waits for you: ${row.waiting.line}`);
		print(`  Keep or Forget it on ${APP_NAME} panel's Learning page. The change:`);
		for (const line of row.waiting.diff.split("\n").slice(4)) print(`    ${line}`);
	}
	return 0;
}

async function workflowHistory(args: string[], cwd: string, print: (line: string) => void): Promise<number> {
	const { values, positionals } = parseArgs({
		args,
		strict: true,
		allowPositionals: true,
		options: { json: { type: "boolean" } },
	});
	const [name] = positionals;
	if (!name) throw new Error(`Usage: ${APP_NAME} workflow history <name>`);
	const queue = await openWorkflowQueue(cwd);
	const runs = viewWorkflowRuns(await readWorkflowRuns(queue.dir, name), await queue.store.read());
	if (values.json) {
		print(JSON.stringify({ workflow: name, runs }, null, 2));
		return 0;
	}
	if (runs.length === 0) {
		print(`${name} has not run yet. Run it with ${APP_NAME} workflow run ${name}.`);
		return 0;
	}
	print(`${name}: ${runs.length === 1 ? "1 run" : `${runs.length} runs`}, newest first`);
	for (const run of runs) {
		print(`  ${describeRun(run)}  (${run.run})`);
		for (const task of run.tasks) {
			const state = task.status === "parked" ? "set aside" : task.status;
			const why =
				task.status === "parked"
					? `: ${task.parkedReason ?? "no reason recorded"}${task.failingCommand ? ` (\`${task.failingCommand}\`)` : ""}`
					: "";
			print(`    ${task.id}  ${state}  ${task.title}${task.pullRequest ? `  ${task.pullRequest}` : ""}${why}`);
		}
	}
	return 0;
}

function firedByOf(value: string | undefined): WorkflowFiredBy {
	if (value === undefined) return "manual";
	if (value === "schedule" || value === "issue-label") return value;
	throw new Error("--fired-by is schedule or issue-label.");
}

function when(iso: string): string {
	const date = new Date(iso);
	return Number.isFinite(date.getTime())
		? date.toLocaleString(undefined, {
				weekday: "short",
				day: "numeric",
				month: "short",
				hour: "2-digit",
				minute: "2-digit",
			})
		: iso;
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
