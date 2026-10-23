/**
 * THE WORKFLOW FILE (D-97): `.relay/workflows/<name>.yaml`, in the repository, beside the blueprint.
 *
 * YAML, not JSON: a workflow is written and read by people. YAML keeps a request of several lines readable as a block,
 * takes comments, and Relay already reads YAML (the blueprint's commands, the `yaml` package). When Relay changes a file
 * (a kept improvement), it edits that one value in place, so the person's comments and layout stay. One name is one
 * file: only `.yaml` is read.
 *
 * Every file is checked against `WORKFLOW_SCHEMA` and then for what a schema cannot say (a schedule Relay reads, tasks
 * that build on tasks that exist, the limits in relay.arch). Every problem is one sentence that names the field.
 */

import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";
import { parseDocument } from "yaml";
import { RELAY_ARCH } from "../arch/relay-arch.generated.js";
import { parseAgentCronSchedule } from "../cron-jobs.js";

/** Where a repository keeps its workflows, from its root. */
export const WORKFLOWS_DIR = ".relay/workflows";

/** The format a workflow file is written in. A file may say `version: 1`; a later version is refused. */
export const WORKFLOW_VERSION = 1;

/** A workflow's name: what its file is called, and what `relay workflow run <name>` takes. */
export const WORKFLOW_NAME = /^[a-z0-9][a-z0-9-]{0,39}$/u;

const TASK_ID = /^[a-z0-9][a-z0-9-]{0,39}$/u;
const MAX_DESCRIPTION = 200;
const MAX_TITLE = 200;
const MAX_REQUEST = 20_000;

/** The limits every workflow is held to: relay.arch's `workflows.limits` ("set here", D-91). */
export interface WorkflowLimits {
	/** The most one run may spend, in US dollars. */
	maxRunUsd: number;
	/** The least a run's budget may be lowered to, in US dollars. */
	minRunUsd: number;
	/** The most turns a task's attempt may be given. */
	maxTurns: number;
	/** The fewest turns a task's attempt may be given. */
	minTurns: number;
	/** The most tasks one run may add. */
	maxTasks: number;
	/** Finished runs of one version of a workflow before Relay may propose a change to it. */
	improveAfterRuns: number;
	/** How often an issue-label workflow looks for new issues when its file does not say. */
	defaultPoll: string;
}

export const WORKFLOW_LIMITS: WorkflowLimits = RELAY_ARCH.workflows?.limits ?? {
	maxRunUsd: 50,
	minRunUsd: 0.5,
	maxTurns: 400,
	minTurns: 10,
	maxTasks: 20,
	improveAfterRuns: 5,
	defaultPoll: "every 1h",
};

const Line = (maxLength: number) => Type.String({ minLength: 1, maxLength });

/** The file's shape, as a JSON Schema. Plain-word checks run first; this one is the backstop every file must also pass. */
export const WORKFLOW_SCHEMA = Type.Object(
	{
		version: Type.Optional(Type.Literal(WORKFLOW_VERSION)),
		name: Type.String({ pattern: WORKFLOW_NAME.source }),
		description: Type.Optional(Line(MAX_DESCRIPTION)),
		trigger: Type.Union([
			Type.Literal("manual"),
			Type.Object({ manual: Type.Literal(true) }, { additionalProperties: false }),
			Type.Object({ schedule: Line(200) }, { additionalProperties: false }),
			Type.Object({ "issue-label": Line(100), poll: Type.Optional(Line(200)) }, { additionalProperties: false }),
		]),
		request: Type.Optional(Type.String({ minLength: 1, maxLength: MAX_REQUEST })),
		tasks: Type.Optional(
			Type.Array(
				Type.Object(
					{
						id: Type.String({ pattern: TASK_ID.source }),
						title: Line(MAX_TITLE),
						brief: Type.Optional(Type.String({ minLength: 1, maxLength: MAX_REQUEST })),
						after: Type.Optional(Type.Union([Type.String(), Type.Array(Type.String())])),
					},
					{ additionalProperties: false },
				),
				{ minItems: 1 },
			),
		),
		issues: Type.Optional(Type.Object({ label: Line(100) }, { additionalProperties: false })),
		budget: Type.Optional(
			Type.Object(
				{
					usd: Type.Optional(Type.Number({ exclusiveMinimum: 0 })),
					turns: Type.Optional(Type.Integer({ minimum: 1 })),
				},
				{ additionalProperties: false },
			),
		),
		checks: Type.Optional(
			Type.Object({ add: Type.Optional(Type.Array(Line(500))) }, { additionalProperties: false }),
		),
		results: Type.Optional(
			Type.Object(
				{ pr: Type.Union([Type.Literal("draft"), Type.Literal("ready")]) },
				{ additionalProperties: false },
			),
		),
	},
	{ additionalProperties: false, title: "Relay workflow" },
);

export type WorkflowFile = Static<typeof WORKFLOW_SCHEMA>;

export type WorkflowTrigger =
	| { kind: "manual" }
	| { kind: "schedule"; schedule: string }
	| { kind: "issue-label"; label: string; poll: string };

export interface WorkflowTaskTemplate {
	id: string;
	title: string;
	brief: string;
	after: string[];
}

/** A workflow as Relay works from it: every default filled in. */
export interface Workflow {
	name: string;
	description?: string;
	trigger: WorkflowTrigger;
	/** What to ask: planned into tasks, or, with `issues`, said to every issue's task. */
	request?: string;
	/** Tasks added as they are written, each building on the ones it names. */
	tasks?: WorkflowTaskTemplate[];
	/** Open issues with this label become one task each, through the label import (D-28). */
	issues?: { label: string };
	budget: { usd?: number; turns?: number };
	checks: { add: string[] };
	results: { pr: "draft" | "ready" };
}

export interface LoadedWorkflow {
	workflow: Workflow;
	/** Its path from the repository's root. */
	file: string;
	text: string;
	/** SHA-256 of the file's text: the version of the workflow a run worked from. */
	sha256: string;
}

/** A workflow file that is not one, with every reason in plain words. */
export class WorkflowFileError extends Error {
	constructor(
		readonly file: string,
		readonly problems: string[],
	) {
		super(
			problems.length === 1
				? `${file}: ${problems[0]}`
				: `${file}:\n${problems.map((line) => `  - ${line}`).join("\n")}`,
		);
		this.name = "WorkflowFileError";
	}
}

export function workflowPath(name: string): string {
	return `${WORKFLOWS_DIR}/${name}.yaml`;
}

export function workflowSha256(text: string): string {
	return createHash("sha256").update(text).digest("hex");
}

/** Refuses a name that cannot be a workflow's, in plain words. */
export function checkWorkflowName(name: string): string {
	if (!WORKFLOW_NAME.test(name)) {
		throw new Error(
			`"${name}" cannot be a workflow's name: use lower-case letters, digits and hyphens, at most 40, starting with a letter or digit.`,
		);
	}
	return name;
}

const FIELDS = [
	"version",
	"name",
	"description",
	"trigger",
	"request",
	"tasks",
	"issues",
	"budget",
	"checks",
	"results",
];

/**
 * Reads a workflow from its text. Throws WorkflowFileError naming every problem. `expectedName` is the file's own name:
 * a file must be called what it says it is.
 */
export function parseWorkflow(
	text: string,
	file: string,
	expectedName?: string,
	limits: WorkflowLimits = WORKFLOW_LIMITS,
): Workflow {
	const document = parseDocument(text, { uniqueKeys: true });
	if (document.errors.length > 0) {
		throw new WorkflowFileError(
			file,
			document.errors.map((error) => `it is not YAML Relay can read: ${error.message.split("\n")[0]}`),
		);
	}
	const value: unknown = document.toJS();
	const problems: string[] = [];
	if (value === null || typeof value !== "object" || Array.isArray(value)) {
		throw new WorkflowFileError(file, ["it should be a list of fields, starting with `name:` and `trigger:`."]);
	}
	const raw = value as Record<string, unknown>;
	for (const key of Object.keys(raw)) {
		if (key === "email" || key === "on-email") {
			problems.push(
				"email triggers are reserved for later and do not run yet: put `email` under `trigger` once they do.",
			);
		} else if (!FIELDS.includes(key)) {
			problems.push(`\`${key}\` is not a workflow field. The fields are ${FIELDS.slice(1).join(", ")}.`);
		}
	}
	if (raw.version !== undefined && raw.version !== WORKFLOW_VERSION) {
		problems.push(
			typeof raw.version === "number" && raw.version > WORKFLOW_VERSION
				? `version ${raw.version} is newer than this Relay reads (${WORKFLOW_VERSION}). Update Relay to run it.`
				: `version should be ${WORKFLOW_VERSION}.`,
		);
	}

	const name = typeof raw.name === "string" ? raw.name : undefined;
	if (name === undefined) problems.push("it needs a `name:`, the name `relay workflow run` takes.");
	else if (!WORKFLOW_NAME.test(name))
		problems.push(`name "${name}" should be lower-case letters, digits and hyphens, at most 40.`);
	else if (expectedName !== undefined && name !== expectedName)
		problems.push(`name is "${name}", but the file is called ${expectedName}.yaml: make them the same.`);

	const description = optionalLine(raw.description, "description", MAX_DESCRIPTION, problems);
	const trigger = readTrigger(raw.trigger, limits, problems);
	const request = optionalText(raw.request, "request", problems);
	const tasks = readTasks(raw.tasks, limits, problems);
	const issues = readIssues(raw.issues, problems);
	const budget = readBudget(raw.budget, limits, problems);
	const checks = readChecks(raw.checks, problems);
	const results = readResults(raw.results, problems);

	// What each run does: plan a request, add the tasks written, or take the labelled issues. What a field says is
	// checked above; here only which fields are there counts, so a broken one is not reported twice.
	const label = issues?.label ?? (trigger?.kind === "issue-label" ? trigger.label : undefined);
	const labelled = raw.issues !== undefined || trigger?.kind === "issue-label";
	if (raw.tasks !== undefined && (raw.request !== undefined || labelled)) {
		problems.push(
			"give `tasks`, or a `request` (with `issues` when it is said to each issue), not both: tasks are added as written.",
		);
	} else if (raw.tasks === undefined && raw.request === undefined && !labelled && raw.trigger !== undefined) {
		problems.push("it needs what each run does: a `request` to plan, a list of `tasks`, or `issues` with a label.");
	}
	if (issues && trigger?.kind === "issue-label" && issues.label !== trigger.label) {
		problems.push(
			`the trigger watches the label "${trigger.label}" and issues takes "${issues.label}": use one label, or leave out \`issues\`.`,
		);
	}

	if (problems.length > 0) throw new WorkflowFileError(file, problems);
	if (!Value.Check(WORKFLOW_SCHEMA, raw)) {
		// Not reached while the checks above say everything the schema says; kept so the schema is the backstop.
		throw new WorkflowFileError(
			file,
			Value.Errors(WORKFLOW_SCHEMA, raw)
				.slice(0, 10)
				.map((error) => `${error.instancePath || "the file"} ${error.message}.`),
		);
	}
	return {
		name: name as string,
		...(description ? { description } : {}),
		trigger: trigger as WorkflowTrigger,
		...(request !== undefined ? { request } : {}),
		...(tasks ? { tasks } : {}),
		...(label !== undefined ? { issues: { label } } : {}),
		budget,
		checks,
		results,
	};
}

/** Reads `.relay/workflows/<name>.yaml` under `repo`. Throws in plain words when it is missing or not a workflow. */
export function loadWorkflow(repo: string, name: string, limits: WorkflowLimits = WORKFLOW_LIMITS): LoadedWorkflow {
	checkWorkflowName(name);
	const file = workflowPath(name);
	const path = join(repo, file);
	if (!existsSync(path)) {
		throw new Error(
			`There is no workflow ${name}: ${file} does not exist. relay workflow list shows the ones there are.`,
		);
	}
	const text = readFileSync(path, "utf8");
	return { workflow: parseWorkflow(text, file, name, limits), file, text, sha256: workflowSha256(text) };
}

export interface WorkflowListing {
	workflows: LoadedWorkflow[];
	/** Files in the folder that are not workflows, each with why. */
	broken: Array<{ file: string; name: string; problems: string[] }>;
}

/** Every workflow in the repository, by name, and every file there that is not one. */
export function listWorkflows(repo: string, limits: WorkflowLimits = WORKFLOW_LIMITS): WorkflowListing {
	const dir = join(repo, WORKFLOWS_DIR);
	if (!existsSync(dir)) return { workflows: [], broken: [] };
	const workflows: LoadedWorkflow[] = [];
	const broken: WorkflowListing["broken"] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
		if (!entry.isFile() || !entry.name.endsWith(".yaml")) continue;
		const name = entry.name.slice(0, -".yaml".length);
		const file = workflowPath(name);
		if (!WORKFLOW_NAME.test(name)) {
			broken.push({ file, name, problems: ["its file name cannot be a workflow's name."] });
			continue;
		}
		try {
			workflows.push(loadWorkflow(repo, name, limits));
		} catch (error) {
			broken.push({
				file,
				name,
				problems: error instanceof WorkflowFileError ? error.problems : [errorText(error)],
			});
		}
	}
	return { workflows, broken };
}

/** The schedule a trigger fires on, when it fires by itself: a schedule's, or an issue label's polling. */
export function triggerSchedule(trigger: WorkflowTrigger): string | undefined {
	return trigger.kind === "schedule" ? trigger.schedule : trigger.kind === "issue-label" ? trigger.poll : undefined;
}

/** A trigger in plain words: "every night at 02:00 (0 2 * * *)", "when issues get the label bug", "when you run it". */
export function describeTrigger(trigger: WorkflowTrigger): string {
	switch (trigger.kind) {
		case "manual":
			return "when you run it";
		case "schedule":
			return `on the schedule ${trigger.schedule}`;
		case "issue-label":
			return `when open issues have the label "${trigger.label}" (looks ${trigger.poll})`;
	}
}

/** What each run does, in plain words. */
export function describeWork(workflow: Workflow): string {
	if (workflow.tasks) {
		return `adds ${workflow.tasks.length === 1 ? "1 task" : `${workflow.tasks.length} tasks`}: ${workflow.tasks.map((task) => task.title).join("; ")}`;
	}
	if (workflow.issues) {
		return `turns each new open issue labelled "${workflow.issues.label}" into a task${workflow.request ? ", with its request" : ""}`;
	}
	return "plans its request into tasks";
}

function readTrigger(value: unknown, limits: WorkflowLimits, problems: string[]): WorkflowTrigger | undefined {
	if (value === undefined) {
		problems.push("it needs a `trigger:` saying when it runs: `manual`, `schedule:` or `issue-label:`.");
		return undefined;
	}
	if (value === "manual") return { kind: "manual" };
	if (typeof value === "string") {
		problems.push(`trigger "${value}" is not one Relay knows: use \`manual\`, \`schedule:\` or \`issue-label:\`.`);
		return undefined;
	}
	if (value === null || typeof value !== "object" || Array.isArray(value)) {
		problems.push("trigger should be `manual`, `schedule: <when>` or `issue-label: <label>`.");
		return undefined;
	}
	const raw = value as Record<string, unknown>;
	const keys = Object.keys(raw);
	if (keys.includes("email")) {
		problems.push(
			"email triggers are reserved for later and do not run yet: use `manual`, `schedule:` or `issue-label:`.",
		);
		return undefined;
	}
	const kinds = keys.filter((key) => key === "manual" || key === "schedule" || key === "issue-label");
	const others = keys.filter((key) => !["manual", "schedule", "issue-label", "poll"].includes(key));
	if (others.length > 0) {
		problems.push(`trigger has ${others.map((key) => `\`${key}\``).join(", ")}, which it does not take.`);
		return undefined;
	}
	if (kinds.length !== 1) {
		problems.push("trigger should be exactly one of `manual`, `schedule:` and `issue-label:`.");
		return undefined;
	}
	if (raw.poll !== undefined && kinds[0] !== "issue-label") {
		problems.push("trigger.poll is only for `issue-label:`: it says how often Relay looks for new issues.");
		return undefined;
	}
	if (kinds[0] === "manual") {
		if (raw.manual !== true) problems.push("trigger.manual should be `true`, or write `trigger: manual`.");
		return { kind: "manual" };
	}
	if (kinds[0] === "schedule") {
		const schedule = recurring(raw.schedule, "trigger.schedule", problems);
		return schedule === undefined ? undefined : { kind: "schedule", schedule };
	}
	const label = typeof raw["issue-label"] === "string" ? raw["issue-label"].trim() : "";
	if (!label || label.length > 100) {
		problems.push("trigger.issue-label should be the label to watch for, such as bug.");
		return undefined;
	}
	const poll = raw.poll === undefined ? limits.defaultPoll : recurring(raw.poll, "trigger.poll", problems);
	return poll === undefined ? undefined : { kind: "issue-label", label, poll };
}

/** A recurring schedule Relay's scheduler reads (`parseAgentCronSchedule`): a cron expression or `every <n><unit>`. */
function recurring(value: unknown, field: string, problems: string[]): string | undefined {
	const text = typeof value === "string" ? value.trim() : "";
	if (!text) {
		problems.push(`${field} should say when it runs, such as "0 2 * * *" (every night at 02:00) or "every 6h".`);
		return undefined;
	}
	try {
		const { schedule } = parseAgentCronSchedule(text);
		if (schedule.kind === "once") {
			problems.push(
				`${field} "${text}" runs once; a workflow's schedule repeats, such as "0 2 * * *" or "every 6h".`,
			);
			return undefined;
		}
		if (schedule.kind === "interval" && (schedule.intervalMs ?? 0) < 10 * 60_000) {
			problems.push(`${field} "${text}" is too often: a workflow runs at most every 10 minutes.`);
			return undefined;
		}
		return schedule.expression;
	} catch (error) {
		problems.push(
			`${field} "${text}" is not a schedule Relay reads (${errorText(error)}). Use a cron expression such as "0 2 * * *", or "every 6h".`,
		);
		return undefined;
	}
}

function readTasks(value: unknown, limits: WorkflowLimits, problems: string[]): WorkflowTaskTemplate[] | undefined {
	if (value === undefined) return undefined;
	if (!Array.isArray(value) || value.length === 0) {
		problems.push("tasks should be a list, each with an `id:` and a `title:`.");
		return undefined;
	}
	if (value.length > limits.maxTasks) {
		problems.push(`tasks has ${value.length}; a run adds at most ${limits.maxTasks}.`);
		return undefined;
	}
	const tasks: WorkflowTaskTemplate[] = [];
	const before = problems.length;
	for (const [index, item] of value.entries()) {
		const where = `tasks[${index + 1}]`;
		if (item === null || typeof item !== "object" || Array.isArray(item)) {
			problems.push(`${where} should have an \`id:\` and a \`title:\`.`);
			continue;
		}
		const raw = item as Record<string, unknown>;
		const extra = Object.keys(raw).filter((key) => !["id", "title", "brief", "after"].includes(key));
		if (extra.length > 0) {
			problems.push(
				`${where} has ${extra.map((key) => `\`${key}\``).join(", ")}; a task takes id, title, brief and after.`,
			);
		}
		const id = typeof raw.id === "string" ? raw.id.trim() : "";
		if (!TASK_ID.test(id)) {
			problems.push(`${where}.id should be a short name of lower-case letters, digits and hyphens, such as tests.`);
		} else if (tasks.some((task) => task.id === id)) {
			problems.push(`${where}.id "${id}" is used twice.`);
		}
		const title = optionalLine(raw.title, `${where}.title`, MAX_TITLE, problems);
		if (title === undefined && raw.title === undefined) problems.push(`${where} needs a \`title:\`.`);
		const brief = optionalText(raw.brief, `${where}.brief`, problems);
		const after = raw.after === undefined ? [] : typeof raw.after === "string" ? [raw.after] : raw.after;
		if (!Array.isArray(after) || after.some((entry) => typeof entry !== "string")) {
			problems.push(`${where}.after should name the ids of tasks it builds on.`);
			continue;
		}
		tasks.push({
			id,
			title: title ?? "",
			brief: brief ?? title ?? "",
			after: [...new Set(after.map((entry) => entry.trim()))],
		});
	}
	if (problems.length > before) return undefined;
	const ids = new Set(tasks.map((task) => task.id));
	for (const task of tasks) {
		for (const upstream of task.after) {
			if (upstream === task.id) problems.push(`task ${task.id} builds on itself.`);
			else if (!ids.has(upstream))
				problems.push(`task ${task.id} builds on "${upstream}", which is not one of its tasks.`);
		}
	}
	if (problems.length > before) return undefined;
	const cycle = findCycle(tasks);
	if (cycle) {
		problems.push(`tasks ${cycle.join(", ")} build on each other in a circle, so none could start.`);
		return undefined;
	}
	return tasks;
}

/** The ids of tasks that build on each other in a circle, or undefined when none do. */
function findCycle(tasks: readonly WorkflowTaskTemplate[]): string[] | undefined {
	const byId = new Map(tasks.map((task) => [task.id, task]));
	const state = new Map<string, "open" | "done">();
	const path: string[] = [];
	const visit = (id: string): string[] | undefined => {
		if (state.get(id) === "done") return undefined;
		if (state.get(id) === "open") return path.slice(path.indexOf(id));
		state.set(id, "open");
		path.push(id);
		for (const upstream of byId.get(id)?.after ?? []) {
			const found = visit(upstream);
			if (found) return found;
		}
		path.pop();
		state.set(id, "done");
		return undefined;
	};
	for (const task of tasks) {
		const found = visit(task.id);
		if (found) return found;
	}
	return undefined;
}

function readIssues(value: unknown, problems: string[]): { label: string } | undefined {
	if (value === undefined) return undefined;
	const raw =
		value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
	const extra = Object.keys(raw).filter((key) => key !== "label");
	const label = typeof raw.label === "string" ? raw.label.trim() : "";
	if (!label || label.length > 100 || extra.length > 0) {
		problems.push("issues should be `label: <label>`: the open issues with that label become tasks.");
		return undefined;
	}
	return { label };
}

function readBudget(value: unknown, limits: WorkflowLimits, problems: string[]): Workflow["budget"] {
	if (value === undefined) return {};
	if (value === null || typeof value !== "object" || Array.isArray(value)) {
		problems.push("budget should be `usd:` (the most a run spends) and `turns:` (per task's attempt).");
		return {};
	}
	const raw = value as Record<string, unknown>;
	const extra = Object.keys(raw).filter((key) => key !== "usd" && key !== "turns");
	if (extra.length > 0) {
		problems.push(`budget has ${extra.map((key) => `\`${key}\``).join(", ")}; it takes usd and turns.`);
	}
	const budget: Workflow["budget"] = {};
	if (raw.usd !== undefined) {
		if (typeof raw.usd !== "number" || !Number.isFinite(raw.usd) || raw.usd <= 0) {
			problems.push("budget.usd should be a number of US dollars above 0, such as 5.");
		} else if (raw.usd > limits.maxRunUsd) {
			problems.push(`budget.usd is $${raw.usd}; a run may spend at most $${limits.maxRunUsd}.`);
		} else {
			budget.usd = raw.usd;
		}
	}
	if (raw.turns !== undefined) {
		if (typeof raw.turns !== "number" || !Number.isInteger(raw.turns) || raw.turns < 1) {
			problems.push("budget.turns should be a whole number of turns, such as 80.");
		} else if (raw.turns > limits.maxTurns) {
			problems.push(`budget.turns is ${raw.turns}; a task's attempt may have at most ${limits.maxTurns}.`);
		} else {
			budget.turns = raw.turns;
		}
	}
	return budget;
}

/** Stricter only: a workflow can add checks, never take one away. */
function readChecks(value: unknown, problems: string[]): Workflow["checks"] {
	if (value === undefined) return { add: [] };
	if (value === null || typeof value !== "object" || Array.isArray(value)) {
		problems.push("checks should be `add:` and the commands every task must also pass.");
		return { add: [] };
	}
	const raw = value as Record<string, unknown>;
	const loosening = Object.keys(raw).filter((key) => key !== "add");
	if (loosening.length > 0) {
		problems.push(
			`checks has ${loosening.map((key) => `\`${key}\``).join(", ")}: a workflow can only add checks (\`add:\`), never turn one off or take one away.`,
		);
	}
	const add = raw.add ?? [];
	if (
		!Array.isArray(add) ||
		add.some((command) => typeof command !== "string" || !command.trim() || command.length > 500)
	) {
		problems.push("checks.add should be a list of commands, such as `npm run lint`.");
		return { add: [] };
	}
	return { add: [...new Set(add.map((command: string) => command.trim()))] };
}

function readResults(value: unknown, problems: string[]): Workflow["results"] {
	if (value === undefined) return { pr: "draft" };
	const pr =
		value !== null && typeof value === "object" && !Array.isArray(value)
			? (value as Record<string, unknown>).pr
			: undefined;
	const extra =
		value !== null && typeof value === "object" && !Array.isArray(value)
			? Object.keys(value).filter((key) => key !== "pr")
			: [];
	if ((pr !== "draft" && pr !== "ready") || extra.length > 0) {
		problems.push("results should be `pr: draft` or `pr: ready`: how each task's pull request opens.");
		return { pr: "draft" };
	}
	return { pr };
}

function optionalLine(value: unknown, field: string, max: number, problems: string[]): string | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "string" || !value.trim() || value.includes("\n") || value.length > max) {
		problems.push(`${field} should be one line of text, at most ${max} characters.`);
		return undefined;
	}
	return value.trim();
}

function optionalText(value: unknown, field: string, problems: string[]): string | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "string" || !value.trim() || value.length > MAX_REQUEST) {
		problems.push(`${field} should be text, at most ${MAX_REQUEST} characters.`);
		return undefined;
	}
	return value.trim();
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
