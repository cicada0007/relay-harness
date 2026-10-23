/**
 * THE BUILT-IN WORKFLOW TEMPLATES (D-97), and new workflow files.
 *
 * `relay workflow add <name> --template <template>` writes one of these into `.relay/workflows/<name>.yaml` under the
 * name given. They are part of Relay's architecture: relay.arch lists each with its SHA-256, so the central improvement
 * loop can propose changes to them as it can to a prompt. It never changes a person's own workflow files; those change
 * only on this machine, by the person's Keep (`improve.ts`).
 */

import { createHash } from "node:crypto";
import { Document, parseDocument } from "yaml";
import { checkWorkflowName, parseWorkflow, type WorkflowTrigger } from "./format.js";

const HEADER =
	"# A saved workflow (D-97). Relay runs it on its trigger, and each run is an ordinary queue plan.\n# relay workflow show <name> says what it does; relay workflow history <name> says how its runs went.\n";

export const NIGHTLY_TEMPLATE = `${HEADER}name: nightly
description: Every night, triage and fix the new open issues labelled relay.
trigger:
  schedule: "0 2 * * *"
issues:
  label: relay
request: |
  Triage the issue first. If it is a bug you can reproduce, fix it and add a test that fails before the fix.
  If it is unclear, or needs something outside this repository, write BLOCKED.md saying exactly what you need.
budget:
  usd: 10
  turns: 80
results:
  pr: draft
`;

export const WEEKLY_TEMPLATE = `${HEADER}name: weekly
description: Every Monday morning, update the dependencies and keep every check passing.
trigger:
  schedule: "0 6 * * 1"
tasks:
  - id: updates
    title: Update the dependencies within their major versions
    brief: |
      Update every dependency to its latest version within its current major version, with the project's own package manager and lock file.
      Run the checks. Undo any one update that breaks them, and say which in your summary.
budget:
  usd: 5
  turns: 60
results:
  pr: draft
`;

export const ON_LABEL_TEMPLATE = `${HEADER}name: on-label
description: When an issue gets the label bug, fix it.
trigger:
  issue-label: bug
  poll: every 1h
request: |
  Fix the bug the issue describes. First write a test that fails because of the bug, then make it pass.
  Change only what the fix needs.
budget:
  usd: 5
  turns: 80
results:
  pr: draft
`;

export interface WorkflowTemplate {
	name: string;
	trigger: WorkflowTrigger["kind"];
	/** What it is for, in plain words. */
	words: string;
	/** The constant in this file that holds it, for relay.arch. */
	symbol: string;
	text: string;
}

export const WORKFLOW_TEMPLATES: readonly WorkflowTemplate[] = [
	{
		name: "nightly",
		trigger: "schedule",
		words: "Every night: triage and fix the new open issues with a label.",
		symbol: "NIGHTLY_TEMPLATE",
		text: NIGHTLY_TEMPLATE,
	},
	{
		name: "weekly",
		trigger: "schedule",
		words: "Every week: update the dependencies and keep the checks passing.",
		symbol: "WEEKLY_TEMPLATE",
		text: WEEKLY_TEMPLATE,
	},
	{
		name: "on-label",
		trigger: "issue-label",
		words: "When an issue gets a label: fix the bug it describes, test first.",
		symbol: "ON_LABEL_TEMPLATE",
		text: ON_LABEL_TEMPLATE,
	},
];

/** relay.arch's entry for each template: what it is, where it lives, its length and its SHA-256 (D-91). */
export function templateEntries(): Array<{
	name: string;
	trigger: WorkflowTrigger["kind"];
	words: string;
	file: string;
	symbol: string;
	chars: number;
	sha256: string;
}> {
	return WORKFLOW_TEMPLATES.map((template) => ({
		name: template.name,
		trigger: template.trigger,
		words: template.words,
		file: "packages/coding-agent/src/core/workflows/templates.ts",
		symbol: template.symbol,
		chars: template.text.length,
		sha256: createHash("sha256").update(template.text).digest("hex"),
	}));
}

export function findTemplate(name: string): WorkflowTemplate {
	const template = WORKFLOW_TEMPLATES.find((candidate) => candidate.name === name);
	if (!template) {
		throw new Error(
			`There is no template ${name}. The templates are ${WORKFLOW_TEMPLATES.map((entry) => entry.name).join(", ")}.`,
		);
	}
	return template;
}

/** A template's text under another name, its comments and layout kept. */
export function templateText(template: string, name: string): string {
	checkWorkflowName(name);
	const document = parseDocument(findTemplate(template).text);
	document.set("name", name);
	const text = document.toString();
	parseWorkflow(text, `${name}.yaml`, name);
	return text;
}

export interface NewWorkflowInput {
	name: string;
	/** The short prompt: what each run asks. Its first line is the description. */
	prompt: string;
	/** A recurring schedule, or an issue label to watch; neither is a workflow a person runs. */
	schedule?: string;
	label?: string;
}

/** A new workflow file from a short prompt. Checked as any file is before it is written. */
export function promptText(input: NewWorkflowInput): string {
	checkWorkflowName(input.name);
	const prompt = input.prompt.trim();
	if (!prompt) throw new Error("Say what the workflow does: relay workflow add <name> <what each run asks>.");
	if (input.schedule !== undefined && input.label !== undefined) {
		throw new Error("Give --schedule or --label, not both: a workflow has one trigger.");
	}
	const firstLine = prompt.split("\n", 1)[0] ?? prompt;
	const document = new Document({
		name: input.name,
		description: firstLine.length > 200 ? `${firstLine.slice(0, 197)}...` : firstLine,
		trigger:
			input.schedule !== undefined
				? { schedule: input.schedule }
				: input.label !== undefined
					? { "issue-label": input.label }
					: "manual",
		request: `${prompt}\n`,
		budget: { usd: 5 },
		results: { pr: "draft" },
	});
	const text = `${HEADER}${document.toString()}`;
	parseWorkflow(text, `${input.name}.yaml`, input.name);
	return text;
}
